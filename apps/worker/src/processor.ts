import { Prisma, type PrismaClient } from '@prisma/client';
import type { LLMProvider } from '@slideify/llm';
import { InvalidJSONResponseError } from '@slideify/llm';
import {
  CreditTransactionType,
  GenerationStatus,
  GenerationEventName,
  LLMResponseSchema,
  type LLMResponse,
  type Slide,
} from '@slideify/shared';
import {
  createStorageAdapter,
  createZip,
  renderCarousel as defaultRenderCarousel,
  slideFileName,
  type StorageAdapter,
} from '@slideify/renderer';
import { Logger } from './utils/logger';
import {
  acquireForProcessing,
  resetForRetry,
  shouldRetry,
  isTransientError,
  GENERATION_TIMEOUT_MS,
  STALE_PROCESSING_MS,
} from './claim';

const logger = new Logger('worker');

const PROCESSING_STATUSES: GenerationStatus[] = [
  GenerationStatus.PROCESSING_LLM,
  GenerationStatus.PROCESSING_RENDER,
];

class GenerationAlreadySettledError extends Error {
  constructor() {
    super('generation already settled by another attempt');
    this.name = 'GenerationAlreadySettledError';
  }
}

class InsufficientCreditsError extends Error {
  constructor() {
    super('NO_CREDITS');
    this.name = 'InsufficientCreditsError';
  }
}

function isPrismaCode(error: unknown, code: string): boolean {
  return (
    (error instanceof Prisma.PrismaClientKnownRequestError && error.code === code) ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: string }).code === code)
  );
}

function ledgerUniqueTarget(error: unknown): boolean {
  if (!isPrismaCode(error, 'P2002')) return false;
  const err = error as { meta?: { target?: unknown } };
  const target = err.meta?.target;
  if (Array.isArray(target)) {
    return (
      target.length === 3 &&
      target.includes('userId') &&
      target.includes('type') &&
      target.includes('reference')
    );
  }
  const text = JSON.stringify(target ?? '') + (err as { message?: string }).message;
  return /CreditTransaction_userId_type_reference_key/.test(text);
}

function truncateAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const words = text.split(' ');
  let out = '';
  for (const w of words) {
    const next = out ? out + ' ' + w : w;
    if (next.length + 1 > max) break;
    out = next;
  }
  return (out || text.slice(0, max - 1)) + '…';
}

export interface ProcessJobInput {
  generationId: string;
  attemptsMade: number;
  maxAttempts: number;
  /** Per-attempt budget override (tests). Defaults to GENERATION_TIMEOUT_MS. */
  budgetMs?: number;
  /** Clock override (tests). */
  now?: () => number;
}

/** Minimal structural storage surface used by the processor (real adapter in prod). */
export interface ProcessorStorage {
  upload(key: string, buffer: Buffer, contentType: string): Promise<void>;
}

/** Render + storage dependencies (injectable for tests; real Puppeteer/local or Supabase in prod). */
export interface ProcessDeps {
  renderCarousel(slides: Slide[]): Promise<{ pngs: Buffer[]; pdf: Buffer }>;
  storage: ProcessorStorage;
  retentionDays?: number;
}

let cachedDefaultDeps: ProcessDeps | null = null;

/** Real defaults: Puppeteer renderer + configured private storage adapter. */
export function createDefaultProcessDeps(): ProcessDeps {
  if (cachedDefaultDeps) return cachedDefaultDeps;
  const storage: StorageAdapter = createStorageAdapter();
  cachedDefaultDeps = {
    renderCarousel: (slides) => defaultRenderCarousel(slides),
    storage,
  };
  return cachedDefaultDeps;
}

export type ProcessOutcome = 'completed' | 'failed' | 'skipped';

/**
 * Production generation processor (M004/M007, M008 rendering).
 *
 * Pipeline: QUEUED → PROCESSING_LLM → PROCESSING_RENDER → COMPLETED.
 * - Transaction A persists the validated slides and moves to
 *   PROCESSING_RENDER (fenced by claimToken, no debit).
 * - Render + upload happen outside any transaction, under deterministic
 *   storage keys. A BullMQ redelivery after a render/storage failure finds
 *   the persisted slides and resumes at the render step — the LLM is never
 *   called again and no duplicate slides are created.
 * - Transaction B (outputs + COMPLETED + exact -1 debit + user_activated)
 *   runs only after every artefact is uploaded and verified.
 *
 * Ownership is fenced with `claimToken`: the token returned by the claim is
 * the ONLY value accepted by every later state transition.
 */
export async function processGeneration(
  db: PrismaClient,
  llm: LLMProvider,
  input: ProcessJobInput,
  depsArg?: ProcessDeps,
): Promise<ProcessOutcome> {
  const { generationId, attemptsMade, maxAttempts } = input;
  const now = input.now ?? Date.now;
  const budgetMs = input.budgetMs ?? GENERATION_TIMEOUT_MS;
  const attemptStartedAt = now();

  const remainingBudgetMs = () => budgetMs - (now() - attemptStartedAt);
  const checkBudget = () => {
    if (remainingBudgetMs() <= 0) {
      throw new Error('TIMEOUT');
    }
  };

  if (!generationId || typeof generationId !== 'string') {
    logger.error('Poison job: missing generationId, abandoning without retry');
    return 'skipped';
  }

  const acquired = await acquireForProcessing(
    db as never,
    generationId,
    STALE_PROCESSING_MS,
    attemptStartedAt,
  );
  if (acquired.outcome !== 'claimed') {
    logger.info(`Generation ${generationId} not claimed (${acquired.outcome}), skipping (idempotent)`);
    return 'skipped';
  }

  const claimToken = acquired.claimToken;
  logger.info(`Processing generation job ${generationId}`);

  const failTerminal = async (terminalCode: string): Promise<'terminal' | 'settled'> => {
    const updated = await db.generation.updateMany({
      where: {
        id: generationId,
        status: { in: PROCESSING_STATUSES },
        claimToken,
      },
      data: { status: GenerationStatus.FAILED, error: terminalCode },
    });
    return updated.count === 1 ? 'terminal' : 'settled';
  };

  const settleOrRetryTransient = async (
    error: unknown,
    terminalCode: string,
  ): Promise<'terminal' | 'settled'> => {
    const message = error instanceof Error ? error.message : String(error);
    if (shouldRetry(attemptsMade, maxAttempts)) {
      const reset = await resetForRetry(db as never, generationId, claimToken);
      if (!reset) {
        logger.info(`Generation ${generationId} settled/reclaimed concurrently, skipping retry`);
        return 'settled';
      }
      throw error;
    }
    logger.error(`Attempts exhausted for ${generationId}, marking FAILED: ${message}`);
    return failTerminal(terminalCode);
  };

  let generation: { id: string; userId: string; sourceText: string } | null;
  try {
    generation = await db.generation.findUnique({
      where: { id: generationId },
      select: { id: true, userId: true, sourceText: true },
    });
  } catch (error) {
    const outcome = await settleOrRetryTransient(error, 'LLM_ERROR');
    return outcome === 'settled' ? 'skipped' : 'failed';
  }
  if (!generation) {
    logger.error(`Generation ${generationId} vanished after claim, abandoning`);
    return 'skipped';
  }
  const sourceText: string = generation.sourceText;

  // --- Reprise éventuelle (M008) : des slides déjà persistées font foi.
  // Un retry après échec de rendu/stockage reprend directement au rendu,
  // sans rappeler le LLM et sans recréer de slides.
  let persistedSlides: Slide[] = [];
  try {
    const slideModel = db.slide as unknown as {
      findMany?: (args: unknown) => Promise<Array<{ order: number; title: string; body: string }>>;
    };
    if (typeof slideModel.findMany === 'function') {
      const rows = await slideModel.findMany({
        where: { generationId },
        orderBy: { order: 'asc' },
        select: { order: true, title: true, body: true },
      });
      persistedSlides = rows.map((r) => ({ order: r.order, title: r.title, body: r.body }));
    }
  } catch (error) {
    const outcome = await settleOrRetryTransient(error, 'TRANSACTION_ERROR');
    return outcome === 'settled' ? 'skipped' : 'failed';
  }

  if (persistedSlides.length > 0) {
    const moved = await db.generation.updateMany({
      where: {
        id: generationId,
        claimToken,
        status: { in: PROCESSING_STATUSES },
      },
      data: { status: GenerationStatus.PROCESSING_RENDER, startedAt: new Date(now()) },
    });
    if (moved.count !== 1) {
      logger.info(`Generation ${generationId} settled/reclaimed concurrently, skipping render resume`);
      return 'skipped';
    }
  } else {
    // --- Étape LLM ---
    let llmRaw: unknown;
    const generateWithBudget = async () => {
      const remaining = remainingBudgetMs();
      if (remaining <= 0) throw new Error('TIMEOUT');

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remaining);
      timer.unref?.();
      try {
        return await llm.generate(sourceText, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      llmRaw = await generateWithBudget();
      checkBudget();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const invalidJson =
        error instanceof InvalidJSONResponseError ||
        message.includes('Invalid JSON simulated');

      if (invalidJson) {
        logger.info(`Invalid JSON for ${generationId}, single silent retry`);
        try {
          llmRaw = await generateWithBudget();
          checkBudget();
        } catch (retryError) {
          const retryMessage =
            retryError instanceof Error ? retryError.message : String(retryError);
          const budgetOrTimeout =
            remainingBudgetMs() <= 0 ||
            retryMessage === 'TIMEOUT' ||
            isTransientError(retryError);
          if (budgetOrTimeout) {
            logger.error(`Global attempt budget/transient failure for ${generationId} during JSON retry`);
            const outcome = await settleOrRetryTransient(retryError, 'TIMEOUT');
            return outcome === 'settled' ? 'skipped' : 'failed';
          }
          logger.error(`LLM JSON retry failed for ${generationId}`);
          await db.generation.updateMany({
            where: {
              id: generationId,
              status: GenerationStatus.PROCESSING_LLM,
              claimToken,
            },
            data: { status: GenerationStatus.FAILED, error: 'INVALID_RESPONSE' },
          });
          return 'failed';
        }
      } else if (message === 'TIMEOUT' || isTransientError(error)) {
        const outcome = await settleOrRetryTransient(error, 'TIMEOUT');
        return outcome === 'settled' ? 'skipped' : 'failed';
      } else {
        logger.error(`LLM error for ${generationId}: ${message}`);
        await db.generation.updateMany({
          where: {
            id: generationId,
            status: GenerationStatus.PROCESSING_LLM,
            claimToken,
          },
          data: { status: GenerationStatus.FAILED, error: 'LLM_ERROR' },
        });
        return 'failed';
      }
    }

    // --- Couche 1 : structure (échec terminal, aucun retry, aucun débit) ---
    let validated: LLMResponse;
    const parsed = LLMResponseSchema.safeParse(llmRaw);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => i.path.join('.')).join(',');
      logger.error(`LLM validation failed for ${generationId}: ${issues}`);
      await db.generation.updateMany({
        where: {
          id: generationId,
          status: GenerationStatus.PROCESSING_LLM,
          claimToken,
        },
        data: { status: GenerationStatus.FAILED, error: 'MALFORMED_OUTPUT' },
      });
      return 'failed';
    }
    validated = parsed.data;

    // --- Couche 2 : longueurs (troncature, pas d'échec) ---
    const slides = validated.slides.map((s, i) => ({
      order: i + 1,
      title: truncateAtWord(s.title.trim(), 60),
      body: truncateAtWord(s.body.trim(), 220),
    }));

    if (slides.some((s) => !s.title || !s.body)) {
      await db.generation.updateMany({
        where: {
          id: generationId,
          status: GenerationStatus.PROCESSING_LLM,
          claimToken,
        },
        data: { status: GenerationStatus.FAILED, error: 'MALFORMED_OUTPUT' },
      });
      return 'failed';
    }

    try {
      checkBudget();
    } catch (error) {
      const outcome = await settleOrRetryTransient(error, 'TIMEOUT');
      return outcome === 'settled' ? 'skipped' : 'failed';
    }

    // --- Transaction A : slides + PROCESSING_RENDER (aucun débit) ---
    try {
      await db.$transaction(async (tx) => {
        const claimed = await tx.generation.updateMany({
          where: {
            id: generationId,
            claimToken,
            status: GenerationStatus.PROCESSING_LLM,
          },
          data: { status: GenerationStatus.PROCESSING_RENDER, startedAt: new Date(now()) },
        });
        if (claimed.count !== 1) {
          throw new GenerationAlreadySettledError();
        }
        await tx.slide.deleteMany({ where: { generationId } });
        await tx.slide.createMany({
          data: slides.map((s) => ({ generationId, ...s })),
        });
        await tx.generation.update({
          where: { id: generationId },
          data: { slideCount: slides.length },
        });
      });
      persistedSlides = slides;
    } catch (error) {
      if (error instanceof GenerationAlreadySettledError) {
        logger.info(`Generation ${generationId} settled/reclaimed concurrently, skipping`);
        return 'skipped';
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`Transaction A failed for ${generationId}: ${message}`);
      const outcome = await settleOrRetryTransient(error, 'TRANSACTION_ERROR');
      return outcome === 'settled' ? 'skipped' : 'failed';
    }
  }

  // --- Étape rendu + stockage (hors transaction, clés déterministes) ---
  let deps: ProcessDeps;
  try {
    deps = depsArg ?? createDefaultProcessDeps();
  } catch (error) {
    const outcome = await settleOrRetryTransient(error, 'STORAGE_ERROR');
    return outcome === 'settled' ? 'skipped' : 'failed';
  }
  const retentionDays = deps.retentionDays ?? 90;
  const slides = [...persistedSlides].sort((a, b) => a.order - b.order);

  let artefacts: {
    keys: ReturnType<typeof storageKeysFor>;
    pngs: Buffer[];
    pdf: Buffer;
    zip: Buffer;
  };
  try {
    checkBudget();
    const rendered = await deps.renderCarousel(slides);
    if (!rendered || rendered.pngs.length !== slides.length || !Buffer.isBuffer(rendered.pdf)) {
      throw new Error('RENDER_ERROR: renderer returned an incomplete carousel');
    }
    const zip = createZip(
      rendered.pngs.map((png, i) => ({ name: slideFileName(slides[i].order), data: png })),
    );
    const keys = storageKeysFor(generationId, slides);
    artefacts = { keys, pngs: rendered.pngs, pdf: rendered.pdf, zip };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`Render failed for ${generationId}: ${message}`);
    const outcome = await settleOrRetryTransient(error, 'RENDER_ERROR');
    return outcome === 'settled' ? 'skipped' : 'failed';
  }

  try {
    checkBudget();
    for (const [i, png] of artefacts.pngs.entries()) {
      await deps.storage.upload(artefacts.keys.pngs[i].key, png, 'image/png');
    }
    await deps.storage.upload(artefacts.keys.pdfKey, artefacts.pdf, 'application/pdf');
    await deps.storage.upload(artefacts.keys.zipKey, artefacts.zip, 'application/zip');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`Storage upload failed for ${generationId}: ${message}`);
    const outcome = await settleOrRetryTransient(error, 'STORAGE_ERROR');
    return outcome === 'settled' ? 'skipped' : 'failed';
  }

  // --- Transaction B : Output + COMPLETED + débit -1 + user_activated ---
  const expiresAt = new Date(now() + retentionDays * 24 * 60 * 60 * 1000);
  const outputRows = [
    ...artefacts.keys.pngs.map((entry, i) => ({
      generationId,
      format: 'PNG' as const,
      storageKey: entry.key,
      slideOrder: entry.order,
      url: null,
      expiresAt,
      size: artefacts.pngs[i].length,
      available: true,
    })),
    {
      generationId,
      format: 'PDF' as const,
      storageKey: artefacts.keys.pdfKey,
      slideOrder: null,
      url: null,
      expiresAt,
      size: artefacts.pdf.length,
      available: true,
    },
    {
      generationId,
      format: 'ZIP' as const,
      storageKey: artefacts.keys.zipKey,
      slideOrder: null,
      url: null,
      expiresAt,
      size: artefacts.zip.length,
      available: true,
    },
  ];

  try {
    await db.$transaction(async (tx) => {
      const claimed = await tx.generation.updateMany({
        where: {
          id: generationId,
          claimToken,
          status: GenerationStatus.PROCESSING_RENDER,
        },
        data: { status: GenerationStatus.COMPLETED, completedAt: new Date(now()) },
      });
      if (claimed.count !== 1) {
        throw new GenerationAlreadySettledError();
      }

      await tx.$queryRawUnsafe(
        'SELECT "id" FROM "User" WHERE "id" = $1 FOR UPDATE',
        generation.userId,
      );
      const balance = await tx.creditTransaction.aggregate({
        _sum: { amount: true },
        where: { userId: generation.userId },
      });
      if ((balance._sum.amount ?? 0) < 1) {
        throw new InsufficientCreditsError();
      }

      await tx.output.createMany({ data: outputRows, skipDuplicates: true });

      await tx.creditTransaction.create({
        data: {
          userId: generation.userId,
          amount: -1,
          type: CreditTransactionType.GENERATION_DEBIT,
          reference: `generation:${generationId}`,
        },
      });

      // D-07 : un seul événement d'activation par utilisateur. Le verrou
      // utilisateur ci-dessus sérialise les complétions concurrentes.
      const eventModel = tx.generationEvent as unknown as {
        findFirst?: (args: unknown) => Promise<unknown>;
        create: (args: { data: Record<string, unknown> }) => Promise<unknown>;
        createMany: (args: unknown) => Promise<unknown>;
      };
      const existingEvent =
        typeof eventModel.findFirst === 'function'
          ? await eventModel.findFirst({
              where: { actorId: generation.userId, name: GenerationEventName.USER_ACTIVATED },
              select: { id: true },
            })
          : null;
      if (!existingEvent) {
        await tx.generationEvent.createMany({
          data: [
            {
              name: GenerationEventName.USER_ACTIVATED,
              actorId: generation.userId,
              metadata: { generationId },
            },
          ],
          skipDuplicates: true,
        });
      }
    });
  } catch (error) {
    if (error instanceof GenerationAlreadySettledError) {
      const current = await db.generation.findUnique({
        where: { id: generationId },
        select: { status: true },
      });
      if (current?.status === GenerationStatus.COMPLETED) {
        logger.info(`Generation ${generationId} already completed (idempotent replay)`);
        return 'completed';
      }
      logger.info(`Generation ${generationId} settled/reclaimed concurrently, skipping`);
      return 'skipped';
    }

    if (ledgerUniqueTarget(error)) {
      const current = await db.generation.findUnique({
        where: { id: generationId },
        select: { status: true, userId: true },
      });
      const debit = await db.creditTransaction.findFirst({
        where: {
          userId: current?.userId ?? generation.userId,
          type: CreditTransactionType.GENERATION_DEBIT,
          reference: `generation:${generationId}`,
        },
        select: { id: true },
      });
      let outputCount = 0;
      try {
        const outputModel = db.output as unknown as {
          count?: (args: unknown) => Promise<number>;
        };
        if (typeof outputModel.count === 'function') {
          outputCount = await outputModel.count({ where: { generationId } });
        }
      } catch {
        outputCount = 0;
      }
      const slideCount = await db.slide.count({ where: { generationId } });
      if (current?.status === GenerationStatus.COMPLETED || (debit && outputCount > 0 && slideCount > 0)) {
        await db.generation.updateMany({
          where: {
            id: generationId,
            claimToken,
            status: { in: PROCESSING_STATUSES },
          },
          data: { status: GenerationStatus.COMPLETED, completedAt: new Date(now()) },
        });
        logger.info(`Generation ${generationId} already completed (idempotent replay)`);
        return 'completed';
      }
      await failTerminal('IDEMPOTENCY_CONFLICT');
      return 'failed';
    }

    if (isPrismaCode(error, 'P2002')) {
      logger.error(`Unrelated unique constraint violation for ${generationId}`);
      await failTerminal('UNIQUE_CONSTRAINT_VIOLATION');
      return 'failed';
    }
    if (error instanceof InsufficientCreditsError) {
      await failTerminal('NO_CREDITS');
      return 'failed';
    }
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`Completion transaction failed for ${generationId}: ${message}`);
    const outcome = await settleOrRetryTransient(error, 'TRANSACTION_ERROR');
    return outcome === 'settled' ? 'skipped' : 'failed';
  }

  logger.info(`Generation ${generationId} completed successfully`);
  return 'completed';
}

// Local deterministic key builder (mirrors @slideify/renderer, imported
// lazily above for the writer so unit tests can inject deps without loading
// Puppeteer — the keys themselves never depend on the renderer).
function storageKeysFor(generationId: string, slides: Slide[]) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    pngs: slides.map((s) => ({
      order: s.order,
      key: `generations/${generationId}/slide-${pad(s.order)}.png`,
    })),
    pdfKey: `generations/${generationId}/carousel.pdf`,
    zipKey: `generations/${generationId}/carousel.zip`,
  };
}

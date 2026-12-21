import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { GenerationStatus, countWords } from '@slideify/shared';
import {
  GenerationInProgressError,
  InputTooLongError,
  InputTooShortError,
  NoCreditsError,
  NotFoundError,
  QueueUnavailableError,
} from '../common/errors/http-error';

export interface GenerationStatusResult {
  id: string;
  status: GenerationStatus;
  slideCount?: number;
  error?: string;
  sourceText?: string;
  createdAt: Date;
}

export interface GenerationServiceInterface {
  create(
    userId: string,
    sourceText: string,
  ): Promise<{ generationId: string; status: GenerationStatus }>;
  getStatus(generationId: string, userId: string): Promise<GenerationStatusResult>;
  history(userId: string): Promise<unknown[]>;
  hasInProgress(userId: string): Promise<boolean>;
  hasCredits(userId: string): Promise<boolean>;
}

const WORD_MIN = 80;
const WORD_MAX = 3000;
const CREDIT_COST = 1;
const QUEUE_ADD_TIMEOUT_MS = 2000;

const ACTIVE_STATUSES: GenerationStatus[] = [
  GenerationStatus.QUEUED,
  GenerationStatus.PROCESSING_LLM,
  GenerationStatus.PROCESSING_RENDER,
];

function isPrismaKnownError(error: unknown, code: string): boolean {
  return (
    (error instanceof Prisma.PrismaClientKnownRequestError && error.code === code) ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: string }).code === code)
  );
}

/** Our own timeout: proves nothing about whether Redis accepted the job. */
export class QueueAddTimeoutError extends Error {
  constructor() {
    super('queue.add timeout');
    this.name = 'QueueAddTimeoutError';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new QueueAddTimeoutError()), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface QueueRejectionEvidence {
  /**
   * Whether the Redis client was ready (connection established) before queue.add()
   * was attempted. When false, a connection-establishment error proves the command
   * was never dispatched. When true, a connection-loss error is ambiguous: the
   * command may have been accepted before the close was observed.
   */
  clientReadyBeforeAdd: boolean;
}

function isConnectionEstablishmentError(error: unknown): boolean {
  if (!error) return false;
  const err = error as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof err.code === 'string' ? err.code : '';
  const name = typeof err.name === 'string' ? err.name : '';
  const message = typeof err.message === 'string' ? err.message : String(error);

  if (name === 'MaxRetriesPerRequestError') return false;
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH'
  ) {
    return true;
  }
  return /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|Connection is closed\.?/i.test(
    message,
  );
}

/**
 * True only when the error proves the job was NOT accepted by Redis.
 *
 * - Our own timeout is always uncertain (the command may still be in flight).
 * - A connection-establishment error is definitive only when the client was NOT
 *   ready before add() (the command was still in the offline queue and never
 *   dispatched). The same error after a ready connection is ambiguous: Redis may
 *   have accepted the command before the close/error was observed.
 * - Any other error (including max-retries-after-send, socket reset) is
 *   uncertain so we never fail a generation that might still be enqueued.
 */
export function isDefinitiveQueueRejection(
  error: unknown,
  evidence?: QueueRejectionEvidence,
): boolean {
  if (error instanceof QueueAddTimeoutError) return false;
  if (!error) return false;
  if (!isConnectionEstablishmentError(error)) return false;
  // Without dispatch/readiness evidence, stay conservative: a raw connection
  // error alone does not prove the command was never accepted by Redis.
  if (!evidence) return false;
  return evidence.clientReadyBeforeAdd === false;
}

@Injectable()
export class GenerationService implements GenerationServiceInterface {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue('generation') private readonly generationQueue: Queue,
  ) {}

  /**
   * Crée la génération dans une transaction verrouillée par utilisateur,
   * PUIS l'enfile hors transaction. Si Redis est indisponible, la ligne est
   * repassée en FAILED/QUEUE_UNAVAILABLE : l'utilisateur n'est pas bloqué par
   * l'index partiel "une seule génération active".
   */
  async create(
    userId: string,
    sourceText: string,
  ): Promise<{ generationId: string; status: GenerationStatus }> {
    const normalizedSourceText =
      typeof sourceText === 'string' ? sourceText : '';
    const wordCount = countWords(normalizedSourceText);
    if (wordCount < WORD_MIN) {
      throw new InputTooShortError(
        `Texte trop court — minimum ${WORD_MIN} mots. Vous manquez de ${
          WORD_MIN - wordCount
        } mot(s).`,
      );
    }
    if (wordCount > WORD_MAX) {
      throw new InputTooLongError(
        `Texte trop long — maximum ${WORD_MAX} mots. Vous en avez ${
          wordCount - WORD_MAX
        } de trop.`,
      );
    }

    const generation = await this.prisma.$transaction(async (tx) => {
      // Verrou sérialisé par utilisateur (SELECT FOR UPDATE).
      await tx.$queryRawUnsafe(
        'SELECT "id" FROM "User" WHERE "id" = $1 FOR UPDATE',
        userId,
      );

      const active = await tx.generation.findFirst({
        where: { userId, status: { in: ACTIVE_STATUSES } },
        select: { id: true },
      });
      if (active) {
        throw new GenerationInProgressError(
          'Une génération est déjà en cours.',
          active.id,
        );
      }

      const balance = await tx.creditTransaction.aggregate({
        _sum: { amount: true },
        where: { userId },
      });
      if ((balance._sum.amount ?? 0) < CREDIT_COST) {
        throw new NoCreditsError();
      }

      try {
        return await tx.generation.create({
          data: {
            userId,
            sourceText: normalizedSourceText,
            status: GenerationStatus.QUEUED,
          },
        });
      } catch (error) {
        // L'index partiel est la garde finale sous concurrence réelle.
        if (isPrismaKnownError(error, 'P2002')) {
          const current = await tx.generation.findFirst({
            where: { userId, status: { in: ACTIVE_STATUSES } },
            select: { id: true },
          });
          throw new GenerationInProgressError(
            'Une génération est déjà en cours.',
            current?.id,
          );
        }
        throw error;
      }
    });

    // Enfilage APRÈS commit : aucun job ne peut référencer une ligne
    // inexistante (rollback) ni bloquer la transaction PostgreSQL sur Redis.
    //
    // Un timeout de queue.add() n'est PAS une preuve de rejet : Redis peut
    // avoir accepté le job pendant que la promesse n'était pas encore résolue.
    // Seul un rejet *définitif* autorise un 503 + FAILED: une erreur de
    // connexion/établissement observée alors que le client Redis n'était jamais
    // prêt (la commande n'a jamais été dispatchée). Toute issue incertaine
    // (timeout, perte après connexion établie, max-retries, socket reset) laisse
    // la ligne QUEUED : elle reste récupérable par le réconciliateur périodique
    // du worker (jobId déterministe === generationId, donc ré-ajout idempotent).
    let clientReadyBeforeAdd: boolean | undefined;
    const enqueuePromise = (async () => {
      clientReadyBeforeAdd = await this.observeClientReadyBeforeAdd();
      await withTimeout(
        this.generationQueue.add(
          'generation',
          { generationId: generation.id },
          {
            jobId: generation.id,
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 },
          },
        ),
        QUEUE_ADD_TIMEOUT_MS,
      );
    })();
    try {
      await withTimeout(enqueuePromise, QUEUE_ADD_TIMEOUT_MS);
    } catch (error) {
      // The timeout may win while the inner async is still awaiting a hung
      // client. Attach a handler so its eventual settlement is not unhandled.
      void enqueuePromise.catch(() => undefined);
      if (
        !isDefinitiveQueueRejection(
          error,
          clientReadyBeforeAdd === undefined ? undefined : { clientReadyBeforeAdd },
        )
      ) {
        // Incertain : Redis a peut-être accepté le job. Ne jamais marquer
        // FAILED une génération potentiellement exécutable.
        return {
          generationId: generation.id,
          status: GenerationStatus.QUEUED,
        };
      }

      // Rejet définitif : on peut sûrement échouer la ligne et renvoyer 503.
      const changed = await this.markQueueUnavailable(generation.id);
      if (changed === 0) {
        const current = await this.prisma.generation.findUnique({
          where: { id: generation.id },
          select: { status: true },
        });
        if (
          current &&
          (current.status === GenerationStatus.PROCESSING_LLM ||
            current.status === GenerationStatus.PROCESSING_RENDER ||
            current.status === GenerationStatus.COMPLETED ||
            current.status === GenerationStatus.FAILED)
        ) {
          return {
            generationId: generation.id,
            status: current.status as GenerationStatus,
          };
        }
        // Impossible de prouver que la ligne est terminale : rester
        // récupérable plutôt que renvoyer 503 pour une génération exécutable.
        return {
          generationId: generation.id,
          status: GenerationStatus.QUEUED,
        };
      }
      throw new QueueUnavailableError();
    }

    return {
      generationId: generation.id,
      status: generation.status as GenerationStatus,
    };
  }

  /**
   * Tente de marquer la génération comme échec d'enfilage. Renvoie le nombre
   * de lignes réellement passées de QUEUED à FAILED. Un compte à 0 signifie
   * qu'un worker a pu réclamer/traiter la génération pendant l'incertitude.
   */
  /**
   * Observe Redis client readiness before add(). This is bounded by the caller's
   * enqueue timeout: if the client never becomes ready, the timeout makes the
   * outcome uncertain (never a definitive failure).
   */
  private async observeClientReadyBeforeAdd(): Promise<boolean> {
    const clientPromise = (
      this.generationQueue as unknown as { client?: Promise<{ status?: string }> }
    ).client;
    if (!clientPromise || typeof (clientPromise as Promise<unknown>).then !== 'function') {
      // No observable client state: stay conservative.
      return true;
    }

    let client: { status?: string } | undefined;
    let neverBecameReady = false;
    try {
      // Bound the wait: a hung never-ready client must not block the request.
      client = (await withTimeout(
        Promise.resolve(clientPromise),
        QUEUE_ADD_TIMEOUT_MS,
      )) as { status?: string };
    } catch (error) {
      if (error instanceof QueueAddTimeoutError) {
        // Never became ready within budget.
        return false;
      }
      // Promise rejected: the client never reached a ready state.
      neverBecameReady = true;
    }
    if (neverBecameReady) return false;

    const status = client?.status;
    // `ready`/`connect`: connection is (or was just) usable.
    // `end`/`close`/`reconnecting`: it was ready before; a connection-loss
    // error during add is ambiguous (command may have been accepted).
    // `wait`/`connecting`: never reached ready.
    return status !== 'wait' && status !== 'connecting';
  }

  private async markQueueUnavailable(generationId: string): Promise<number> {
    try {
      const result = await this.prisma.generation.updateMany({
        where: { id: generationId, status: GenerationStatus.QUEUED },
        data: { status: GenerationStatus.FAILED, error: 'QUEUE_UNAVAILABLE' },
      });
      return result.count;
    } catch (error) {
      // Le réconciliateur (5 min) reprendra la ligne si cette écriture échoue.
      console.error(`Unable to mark generation ${generationId} as QUEUE_UNAVAILABLE`, error);
      return 0;
    }
  }

  async getStatus(
    generationId: string,
    userId: string,
  ): Promise<GenerationStatusResult> {
    const generation = await this.prisma.generation.findFirst({
      where: { id: generationId, userId },
      select: {
        id: true,
        status: true,
        slideCount: true,
        error: true,
        createdAt: true,
        sourceText: true,
      },
    });

    if (!generation) {
      // Même réponse pour une ligne inexistante et pour une ligne d'autrui.
      throw new NotFoundError('Génération introuvable.');
    }

    return {
      id: generation.id,
      status: generation.status as GenerationStatus,
      slideCount: generation.slideCount ?? undefined,
      error: generation.error ?? undefined,
      // D-02 : sourceText n'est renvoyé qu'au propriétaire d'une génération
      // FAILED, pour préremplir "Réessayer" après rechargement de page.
      ...(generation.status === GenerationStatus.FAILED
        ? { sourceText: generation.sourceText }
        : {}),
      createdAt: generation.createdAt,
    };
  }

  async history(userId: string): Promise<unknown[]> {
    const generations = await this.prisma.generation.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        slideCount: true,
        error: true,
        createdAt: true,
        completedAt: true,
        outputs: { select: { expiresAt: true } },
        slides: {
          orderBy: { order: 'asc' },
          take: 1,
          select: { title: true },
        },
      },
    });

    const now = Date.now();
    return generations.map((g) => ({
      id: g.id,
      status: g.status,
      slideCount: g.slideCount,
      error: g.error,
      createdAt: g.createdAt,
      completedAt: g.completedAt,
      title: g.slides[0]?.title ?? null,
      filesAvailable: g.outputs.some(
        (o) => !o.expiresAt || o.expiresAt.getTime() > now,
      ),
      // sourceText est volontairement absent de la liste (E-18).
    }));
  }

  async hasInProgress(userId: string): Promise<boolean> {
    const count = await this.prisma.generation.count({
      where: { userId, status: { in: ACTIVE_STATUSES } },
    });
    return count > 0;
  }

  async hasCredits(userId: string): Promise<boolean> {
    const total = await this.prisma.creditTransaction.aggregate({
      _sum: { amount: true },
      where: { userId },
    });
    return (total._sum.amount ?? 0) > 0;
  }
}

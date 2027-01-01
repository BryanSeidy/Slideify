import { Queue, Worker } from 'bullmq';
import { config } from '@slideify/config';
import { createLLMProvider } from '@slideify/llm';
import { prisma } from '@slideify/schema';
import { GenerationJobSchema, GenerationStatus } from '@slideify/shared';
import { Logger } from './utils/logger';
import { processGeneration, createDefaultProcessDeps } from './processor';
import { reconcileStorage } from './storage-reconciler';
import { createStorageAdapter } from '@slideify/renderer';
import { MAX_ATTEMPTS } from './claim';

export interface WorkerHandle {
  worker: Worker;
  queue: Queue;
  close: () => Promise<void>;
}

/** D-18 : plafond absolu de 5 min entre création et état terminal. */
export const ABSOLUTE_CEILING_MS = 5 * 60 * 1000;
/** Réconciliateur de générations bloquées : tourne chaque minute. */
export const REAPER_INTERVAL_MS = 60 * 1000;
/** Ré-enfilage des générations QUEUED : périodique, jamais uniquement au boot. */
export const RECONCILE_INTERVAL_MS = 60 * 1000;
/** Réconciliation de stockage (M006 invariant 5) : horaire. */
export const STORAGE_RECONCILE_INTERVAL_MS = 60 * 60 * 1000;

const ACTIVE_STATUSES: GenerationStatus[] = [
  GenerationStatus.QUEUED,
  GenerationStatus.PROCESSING_LLM,
  GenerationStatus.PROCESSING_RENDER,
];

export interface ReaperDb {
  generation: {
    findMany(args: {
      where: {
        status: { in: GenerationStatus[] };
        createdAt: { lt: Date };
      };
      select: { id: true };
    }): Promise<Array<{ id: string }>>;
    updateMany(args: {
      where: { id: string; status: { in: GenerationStatus[] } };
      data: { status: GenerationStatus; error: string };
    }): Promise<{ count: number }>;
  };
}

/**
 * Échoue toute génération non terminale plus âgée que le plafond absolu.
 * L'horloge est injectable pour le test de non-régression (job QUEUED sans
 * worker, worker mort, Redis vidé).
 */
export async function reapStaleGenerations(
  db: ReaperDb,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - ABSOLUTE_CEILING_MS);
  const stale = await db.generation.findMany({
    where: { status: { in: ACTIVE_STATUSES }, createdAt: { lt: cutoff } },
    select: { id: true },
  });

  let failed = 0;
  for (const gen of stale) {
    const updated = await db.generation.updateMany({
      where: { id: gen.id, status: { in: ACTIVE_STATUSES } },
      data: { status: GenerationStatus.FAILED, error: 'TIMEOUT' },
    });
    if (updated.count === 1) {
      failed += 1;
      logger.warn(`Generation ${gen.id} failed by reaper (absolute 5-minute ceiling)`);
    }
  }
  return failed;
}

const logger = new Logger('worker');

/** Bound one reconciliation add so a dead Redis cannot stall future passes. */
const RECONCILE_ADD_TIMEOUT_MS = 2000;

async function addWithTimeout(queue: Queue, generationId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      queue.add(
        'generation',
        { generationId },
        {
          jobId: generationId,
          attempts: MAX_ATTEMPTS,
          backoff: { type: 'exponential', delay: 2000 },
        },
      ),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('reconcile queue.add timeout')),
          RECONCILE_ADD_TIMEOUT_MS,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Idempotent: every add uses jobId === generationId, BullMQ refuses to create a
 * second job with that id. Safe to run repeatedly and concurrently.
 */
export async function reconcileQueuedGenerations(queue: Queue): Promise<number> {
  const queued = await prisma.generation.findMany({
    where: { status: GenerationStatus.QUEUED },
    select: { id: true },
  });

  let enqueued = 0;
  for (const generation of queued) {
    try {
      await addWithTimeout(queue, generation.id);
      enqueued += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A job with the same deterministic jobId already exists: idempotent.
      // A timeout leaves the row QUEUED for the next periodic pass.
      if (!/already exists|duplicate|timeout/i.test(message)) {
        logger.error(`Unable to reconcile queued generation ${generation.id}`, error as Error);
      }
    }
  }
  return enqueued;
}

export interface WorkerMainOptions {
  /** Test override: how often queued generations are re-enqueued. */
  reconcileIntervalMs?: number;
}

export async function main(options: WorkerMainOptions = {}): Promise<WorkerHandle> {
  logger.info('Starting Slideify generation worker (M004: structured slides only, no rendering)...');

  // Fail before accepting jobs if a non-mock provider is configured but not
  // implemented. Never silently fall back to mock.
  const llmProvider = createLLMProvider();
  // M008 : le stockage est créé au démarrage ; une config Supabase explicite
  // mais incomplète fait échouer le démarrage (aucun repli local silencieux).
  const processDeps = createDefaultProcessDeps();
  const storageAdapter = createStorageAdapter();

  const connection = {
    host: config.redis.host,
    port: config.redis.port,
    password: config.redis.password,
  };

  const queue = new Queue('generation', {
    connection,
    defaultJobOptions: {
      attempts: MAX_ATTEMPTS,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 86400, count: 50 },
    },
  });

  let reconciling = false;
  const reconcile = () => {
    if (reconciling) return;
    reconciling = true;
    void reconcileQueuedGenerations(queue)
      .catch((error) => {
        logger.error(`Queued-generation reconciliation error: ${error}`);
      })
      .finally(() => {
        reconciling = false;
      });
  };

  // Boot pass + periodic pass. Periodic is mandatory: an enqueue whose outcome
  // was uncertain at API time may never have reached Redis, and only this
  // reconciler can recover it. jobId === generationId makes re-adds idempotent.
  reconcile();

  const worker = new Worker(
    'generation',
    async (job) => {
      const parsed = GenerationJobSchema.safeParse(job.data);
      if (!parsed.success) {
        logger.error(`Poison job ${job.id}: payload must contain only generationId`);
        return 'skipped';
      }
      const attemptsMade = job.attemptsMade ?? 0;
      const maxAttempts =
        typeof job.opts?.attempts === 'number' && job.opts.attempts > 0
          ? job.opts.attempts
          : MAX_ATTEMPTS;

      return processGeneration(
        prisma,
        llmProvider,
        {
          generationId: parsed.data.generationId,
          attemptsMade,
          maxAttempts,
        },
        processDeps,
      );
    },
    { connection, concurrency: 1 },
  );

  worker.on('failed', (job, error) => {
    logger.error(`Job ${job?.id} failed after ${job?.attemptsMade} attempts: ${error.message}`);
  });
  worker.on('completed', (job) => {
    logger.info(`Job ${job.id} completed successfully`);
  });

  const reaper = () => {
    void reapStaleGenerations(prisma).catch((error) => {
      logger.error(`Reaper error: ${error}`);
    });
  };
  const reaperInterval = setInterval(reaper, REAPER_INTERVAL_MS);
  const reconcileInterval = setInterval(
    reconcile,
    options.reconcileIntervalMs ?? RECONCILE_INTERVAL_MS,
  );
  const initialReaper = setTimeout(reaper, 5000);

  const close = async () => {
    clearInterval(reaperInterval);
    clearInterval(reconcileInterval);
    clearInterval(storageReconcileInterval);
    clearTimeout(initialStorageReconcile);
    clearTimeout(initialReaper);
    await worker.close();
    await queue.close();
    await prisma.$disconnect();
  };

  // M006 invariant 5 : réconciliation de stockage horaire (délai de grâce 1 h
  // intégré dans reconcileStorage). Jamais deux passages concurrents.
  let storageReconciling = false;
  const runStorageReconcile = () => {
    if (storageReconciling) return;
    storageReconciling = true;
    void reconcileStorage(prisma as never, storageAdapter)
      .then((summary) => {
        if (summary.orphanObjectsDeleted > 0 || summary.expiredOutputs > 0 || summary.missingOutputsMarked > 0) {
          logger.info(
            `storage-reconciler: ${summary.orphanObjectsDeleted} orphan(s) deleted, ${summary.expiredOutputs} expired, ${summary.missingOutputsMarked} missing`,
          );
        }
      })
      .catch((error) => {
        logger.error(`Storage reconciler error: ${error}`);
      })
      .finally(() => {
        storageReconciling = false;
      });
  };
  const storageReconcileInterval = setInterval(runStorageReconcile, STORAGE_RECONCILE_INTERVAL_MS);
  const initialStorageReconcile = setTimeout(runStorageReconcile, 30_000);

  logger.info('Worker connected to BullMQ queue (single consumer: apps/worker)');
  return { worker, queue, close };
}

if (require.main === module) {
  main()
    .then((handle) => {
      const shutdown = () => {
        void handle.close().then(() => process.exit(0));
      };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    })
    .catch((error) => {
      logger.error('Worker failed to start', error);
      process.exit(1);
    });
}

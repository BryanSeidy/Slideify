import { randomUUID } from 'node:crypto';
import { GenerationStatus } from '@slideify/shared';

/**
 * Single-consumer claim + retry policy for the generation queue (M004.2 P0#2,
 * hardened in M007.1).
 *
 * Invariant kept: at most one worker owns a generation at a time.
 * - First delivery claims QUEUED -> PROCESSING_LLM atomically (updateMany, count === 1).
 * - A stale PROCESSING_* state (worker died without resetting) is reclaimed by
 *   a compare-and-swap on the exact previous status AND startedAt. BullMQ only
 *   redelivers after the lock is lost, so the previous owner is gone.
 * - Every successful claim writes a fresh, unique `claimToken`. The token is
 *   generated *before* the CAS and only returned when the CAS matches; a
 *   claimant never re-reads a token from the row and assumes ownership.
 * - Every later state transition (QUEUED retry reset, FAILED, COMPLETED) is
 *   conditional on that exact token, so an expired/stale worker cannot alter a
 *   newer attempt.
 */

export const MAX_ATTEMPTS = 3;

/** A PROCESSING_* state older than this is considered orphaned and reclaimable. */
export const STALE_PROCESSING_MS = 180_000;

/** Per-attempt processing budget, measured from each attempt start (never global). */
export const GENERATION_TIMEOUT_MS = 90_000;

export interface ClaimRecord {
  status: string;
  startedAt: Date | null;
  claimToken: string | null;
}

export interface ClaimDb {
  generation: {
    updateMany(args: {
      where: {
        id: string;
        status?: string | { in: string[] };
        startedAt?: Date | null;
        claimToken?: string | null;
      };
      data: {
        status?: string;
        startedAt?: Date | null;
        claimToken?: string | null;
        error?: string | null;
        completedAt?: Date | null;
      };
    }): Promise<{ count: number }>;
    findUnique(args: { where: { id: string } }): Promise<ClaimRecord | null>;
  };
}

export type ClaimSkipReason = 'skip-missing' | 'skip-terminal' | 'skip-busy';

export type AcquireResult =
  | { outcome: 'claimed'; claimToken: string }
  | { outcome: ClaimSkipReason };

const TERMINAL = new Set<string>([GenerationStatus.COMPLETED, GenerationStatus.FAILED]);

const PROCESSING = new Set<string>([
  GenerationStatus.PROCESSING_LLM,
  GenerationStatus.PROCESSING_RENDER,
]);

/** Fencing token for one processing attempt. Generated before the CAS. */
export function makeClaimToken(): string {
  return randomUUID();
}

export async function acquireForProcessing(
  db: ClaimDb,
  generationId: string,
  staleMs: number = STALE_PROCESSING_MS,
  now: number = Date.now(),
): Promise<AcquireResult> {
  // First delivery: QUEUED -> PROCESSING_LLM. The token is created locally
  // before the CAS, so only the winner of the atomic update ever owns it.
  const initialToken = makeClaimToken();
  const claimed = await db.generation.updateMany({
    where: { id: generationId, status: GenerationStatus.QUEUED },
    data: {
      status: GenerationStatus.PROCESSING_LLM,
      startedAt: new Date(now),
      claimToken: initialToken,
    },
  });
  if (claimed.count === 1) return { outcome: 'claimed', claimToken: initialToken };

  const current = await db.generation.findUnique({ where: { id: generationId } });
  if (!current) return { outcome: 'skip-missing' };
  if (TERMINAL.has(current.status)) return { outcome: 'skip-terminal' };

  if (PROCESSING.has(current.status)) {
    const startedAtMs = current.startedAt ? new Date(current.startedAt).getTime() : null;
    const stale = startedAtMs === null || now - startedAtMs > staleMs;
    if (stale) {
      // CAS on the exact previous status and startedAt snapshot. Two stale
      // reclaimers that read the same snapshot: only one CAS can match, the
      // other observes count 0 and backs off.
      const staleToken = makeClaimToken();
      const reclaimed = await db.generation.updateMany({
        where: {
          id: generationId,
          status: current.status,
          startedAt: current.startedAt,
        },
        data: {
          // M008 : une génération reprise en PROCESSING_RENDER reste en rendu
          // (les slides sont déjà persistées, le LLM ne doit pas être rappelé).
          status: current.status,
          startedAt: new Date(now),
          claimToken: staleToken,
        },
      });
      return reclaimed.count === 1
        ? { outcome: 'claimed', claimToken: staleToken }
        : { outcome: 'skip-busy' };
    }
  }

  return { outcome: 'skip-busy' };
}

/**
 * Release a PROCESSING_LLM claim back to QUEUED so a BullMQ retry can re-claim
 * it. Strictly conditional on the exact claim token: if the row was reclaimed
 * by a newer attempt (or completed concurrently), it is left untouched and
 * false is returned.
 */
export async function resetForRetry(
  db: ClaimDb,
  generationId: string,
  claimToken: string,
): Promise<boolean> {
  // M008 : un échec de rendu/stockage remet la génération en QUEUED tout
  // comme un échec LLM. Au redelivery, le worker retrouve les slides déjà
  // persistées et reprend au rendu sans rappeler le LLM.
  const reset = await db.generation.updateMany({
    where: {
      id: generationId,
      status: { in: [GenerationStatus.PROCESSING_LLM, GenerationStatus.PROCESSING_RENDER] },
      claimToken,
    },
    data: { status: GenerationStatus.QUEUED, startedAt: null, claimToken: null },
  });
  return reset.count === 1;
}

/** True while BullMQ still has attempts left for this job (attemptsMade is 0-based). */
export function shouldRetry(attemptsMade: number, maxAttempts: number = MAX_ATTEMPTS): boolean {
  return attemptsMade + 1 < maxAttempts;
}

export function isTransientError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('Simulated timeout') ||
    message.includes('TIMEOUT') ||
    message.includes('ECONNRESET') ||
    message.includes('ETIMEDOUT') ||
    message.includes('429') ||
    message.includes('500') ||
    message.includes('502') ||
    message.includes('503')
  );
}

import type { StorageAdapter } from '@slideify/renderer';
import { generationIdFromStorageKey } from '@slideify/renderer';
import { Logger } from './utils/logger';

const logger = new Logger('worker');

/** Délai de grâce M006 invariant 5 : jamais supprimer un objet récent. */
export const STORAGE_GRACE_MS = 60 * 60 * 1000;

const TERMINAL = new Set(['COMPLETED', 'FAILED']);

export interface ReconcilerGenerationRow {
  id: string;
  status: string;
}

export interface ReconcilerOutputRow {
  id: string;
  generationId: string;
  storageKey: string | null;
  expiresAt: Date | null;
  available: boolean;
}

export interface StorageReconcilerDb {
  generation: {
    findUnique(args: { where: { id: string } }): Promise<ReconcilerGenerationRow | null>;
    findMany(args: {
      where: { id: { in: string[] } };
      select: { id: true; status: true };
    }): Promise<ReconcilerGenerationRow[]>;
  };
  output: {
    findMany(args: {
      where: { available: boolean };
      select: { id: true; generationId: true; storageKey: true; expiresAt: true; available: true };
    }): Promise<ReconcilerOutputRow[]>;
    updateMany(args: {
      where: { id?: string; storageKey?: string };
      data: { available: boolean };
    }): Promise<{ count: number }>;
  };
}

export interface StorageReconcileSummary {
  expiredOutputs: number;
  missingOutputsMarked: number;
  orphanObjectsDeleted: number;
  skippedActiveOrRecent: number;
}

export interface StorageReconcileOptions {
  now?: Date;
  graceMs?: number;
}

/**
 * Réconciliation horaire du stockage (M006 §6, invariant 5) :
 * 1. Output expiré (rétention dépassée) ou pointant vers un objet absent →
 *    objet supprimé le cas échéant, Output marqué indisponible.
 * 2. Objet sans Output correspondant, génération inexistante ou FAILED →
 *    supprimé après le délai de grâce (1 h).
 * 3. Une génération non terminale (ou un objet plus récent que la grâce)
 *    n'est JAMAIS touchée.
 * Idempotent : un second passage ne fait rien de plus.
 * Les logs ne contiennent ni contenu utilisateur ni secrets — seulement des
 * identifiants de génération et des clés de stockage internes.
 */
export async function reconcileStorage(
  db: StorageReconcilerDb,
  storage: StorageAdapter,
  options: StorageReconcileOptions = {},
): Promise<StorageReconcileSummary> {
  const now = options.now ?? new Date();
  const graceMs = options.graceMs ?? STORAGE_GRACE_MS;
  const summary: StorageReconcileSummary = {
    expiredOutputs: 0,
    missingOutputsMarked: 0,
    orphanObjectsDeleted: 0,
    skippedActiveOrRecent: 0,
  };

  const outputs = await db.output.findMany({
    where: { available: true },
    select: { id: true, generationId: true, storageKey: true, expiresAt: true, available: true },
  });

  const generationIds = [...new Set(outputs.map((o) => o.generationId))];
  const generations = new Map<string, ReconcilerGenerationRow>();
  if (generationIds.length > 0) {
    const rows = await db.generation.findMany({
      where: { id: { in: generationIds } },
      select: { id: true, status: true },
    });
    for (const row of rows) generations.set(row.id, row);
  }

  const liveByKey = new Map<string, ReconcilerOutputRow>();
  for (const output of outputs) {
    if (!output.storageKey) continue;
    const generation = generations.get(output.generationId);
    // Règle absolue : ne jamais toucher une génération non terminale.
    if (generation && !TERMINAL.has(generation.status)) {
      summary.skippedActiveOrRecent += 1;
      liveByKey.set(output.storageKey, output);
      continue;
    }
    if (output.expiresAt && output.expiresAt.getTime() <= now.getTime()) {
      await storage.delete(output.storageKey).catch(() => undefined);
      await db.output.updateMany({ where: { id: output.id }, data: { available: false } });
      summary.expiredOutputs += 1;
      logger.info(`storage-reconciler: expired output ${output.id} (generation ${output.generationId}) marked unavailable`);
      continue;
    }
    const exists = await storage.exists(output.storageKey).catch(() => true);
    if (!exists) {
      await db.output.updateMany({ where: { id: output.id }, data: { available: false } });
      summary.missingOutputsMarked += 1;
      logger.warn(`storage-reconciler: output ${output.id} (generation ${output.generationId}) points to a missing object`);
      continue;
    }
    liveByKey.set(output.storageKey, output);
  }

  const objects = await storage.list('generations/');
  for (const object of objects) {
    const generationId = generationIdFromStorageKey(object.key);
    if (!generationId) {
      // Objet hors arborescence generations/ : le réconciliateur ne le touche pas.
      continue;
    }
    const recent = object.updatedAt !== null && now.getTime() - object.updatedAt.getTime() < graceMs;
    if (recent) {
      summary.skippedActiveOrRecent += 1;
      continue;
    }
    const generation = generations.get(generationId) ?? (await db.generation.findUnique({ where: { id: generationId } }));
    if (generation && !TERMINAL.has(generation.status)) {
      summary.skippedActiveOrRecent += 1;
      continue;
    }
    const output = liveByKey.get(object.key);
    if (generation?.status === 'COMPLETED' && output) {
      continue; // artefact légitime d'une génération terminée
    }
    await storage.delete(object.key).catch((error: unknown) => {
      logger.error(`storage-reconciler: failed to delete orphan ${object.key}: ${String(error)}`);
    });
    if (output) {
      await db.output.updateMany({ where: { id: output.id }, data: { available: false } }).catch(() => undefined);
    }
    summary.orphanObjectsDeleted += 1;
    logger.info(
      `storage-reconciler: deleted orphan object for generation ${generationId} (${generation ? generation.status : 'missing'})`,
    );
  }

  return summary;
}

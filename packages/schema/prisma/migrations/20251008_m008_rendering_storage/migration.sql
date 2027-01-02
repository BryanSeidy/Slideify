-- M008 — Rendu et livraison des fichiers.
--
-- Migration additive : aucune migration historique n'est modifiée.
-- `Output` n'avait aucun producteur avant M008, donc aucune donnée métier
-- n'est migrée ; les éventuelles lignes historiques conservent leur `url`.
--
-- Transaction explicite : Prisma `migrate deploy` envoie le fichier comme un
-- seul batch ; le BEGIN/COMMIT garantit l'atomicité quel que soit le driver.

BEGIN;

-- 1. Clé de stockage stable + ordre de slide (PNG uniquement) + disponibilité.
ALTER TABLE "Output" ADD COLUMN "storageKey" TEXT;
ALTER TABLE "Output" ADD COLUMN "slideOrder" INTEGER;
ALTER TABLE "Output" ADD COLUMN "available" BOOLEAN NOT NULL DEFAULT true;

CREATE UNIQUE INDEX IF NOT EXISTS "Output_storageKey_key"
  ON "Output" ("storageKey")
  WHERE "storageKey" IS NOT NULL;

-- 2. L'URL signée n'est plus la source de vérité : elle devient facultative,
--    tout comme la date de rétention pour les lignes pré-M008.
ALTER TABLE "Output" ALTER COLUMN "url" DROP NOT NULL;
ALTER TABLE "Output" ALTER COLUMN "expiresAt" DROP NOT NULL;

-- 3. Unicités par format (index uniques partiels PostgreSQL).
CREATE UNIQUE INDEX IF NOT EXISTS "Output_generation_slideOrder_png_unique"
  ON "Output" ("generationId", "slideOrder")
  WHERE "format" = 'PNG' AND "slideOrder" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "Output_generation_zip_unique"
  ON "Output" ("generationId")
  WHERE "format" = 'ZIP';

CREATE UNIQUE INDEX IF NOT EXISTS "Output_generation_pdf_unique"
  ON "Output" ("generationId")
  WHERE "format" = 'PDF';

CREATE INDEX IF NOT EXISTS "Output_available_expiresAt_idx"
  ON "Output" ("available", "expiresAt");

COMMIT;

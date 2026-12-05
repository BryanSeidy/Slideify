-- M007.1 — Migration safety and idempotency repair.
--
-- Prisma 5 `migrate deploy` sends this file as a single PostgreSQL simple-query
-- batch. PostgreSQL wraps a multi-statement simple query in an implicit
-- transaction, but we make the mutation boundary explicit so atomicity does not
-- depend on driver semantics: any failure in the mutation section aborts every
-- reconciliation, delete, backfill, constraint and index in this file.
--
-- The two read-only guards below deliberately run BEFORE `BEGIN;`. They abort
-- before any mutation, so no partial state can exist; this also lets Prisma
-- surface the real SQL error instead of a follow-up "transaction is aborted"
-- when it records the failure. All mutating statements remain inside the
-- explicit transaction.
--
-- History note: this migration has only ever been applied to ephemeral CI
-- databases (recreated on every workflow run). No persistent/shared database
-- is configured in this repository and local DATABASE_URL is unset, so editing
-- the file in place is safe. If a persistent environment were found to have
-- applied the previous version, this file MUST be left untouched and a forward
-- corrective migration added instead (see docs/m007-migration-safety.md).

-- 1. Detect adversarial reference collisions before any backfill.
--    A NULL/empty reference proposes a deterministic legacy value; if an
--    existing non-empty reference already uses that value for the same
--    (userId, type), abort instead of creating a duplicate ledger key.
DO $$
DECLARE collision_count integer;
BEGIN
  SELECT count(*) INTO collision_count
  FROM (
    SELECT
      "userId",
      "type",
      COALESCE(
        NULLIF("reference", ''),
        CASE
          WHEN "type" = 'GENERATION_DEBIT' THEN 'legacy-debit:' || "id"
          ELSE 'legacy-' || lower("type"::text) || ':' || "id"
        END
      ) AS proposed_reference
    FROM "CreditTransaction"
    GROUP BY "userId", "type", proposed_reference
    HAVING count(*) > 1
  ) collisions;

  IF collision_count > 0 THEN
    RAISE EXCEPTION 'M007_REFERENCE_COLLISION: % proposed reference collision(s)', collision_count;
  END IF;
END $$;

-- 2. Never silently rewrite financial amounts. Abort before schema changes.
DO $$
DECLARE invalid_debit_count integer;
BEGIN
  SELECT count(*) INTO invalid_debit_count
  FROM "CreditTransaction"
  WHERE "type" = 'GENERATION_DEBIT'
    AND "amount" <> -1;

  IF invalid_debit_count > 0 THEN
    RAISE EXCEPTION 'M007_INVALID_HISTORICAL_DEBIT_AMOUNT: % GENERATION_DEBIT row(s) with amount <> -1', invalid_debit_count;
  END IF;
END $$;

-- From here on, every statement is a mutation and is covered by the explicit
-- transaction: a failure rolls back the whole section.
BEGIN;

-- 3. Reconcile historical duplicate ACTIVE generations before creating the
--    partial unique index. Deterministic winner:
--      1. most advanced status (PROCESSING_RENDER > PROCESSING_LLM > QUEUED)
--      2. earliest createdAt
--      3. lowest id
--    Losers become FAILED/M007_DUPLICATE_ACTIVE_GENERATION. No credits are
--    debited for those rows and late BullMQ jobs skip terminal rows.
WITH ranked AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "userId"
      ORDER BY
        CASE "status"
          WHEN 'PROCESSING_RENDER' THEN 3
          WHEN 'PROCESSING_LLM' THEN 2
          WHEN 'QUEUED' THEN 1
          ELSE 0
        END DESC,
        "createdAt" ASC,
        "id" ASC
    ) AS rn
  FROM "Generation"
  WHERE "status" IN ('QUEUED', 'PROCESSING_LLM', 'PROCESSING_RENDER')
)
UPDATE "Generation"
SET "status" = 'FAILED',
    "error" = 'M007_DUPLICATE_ACTIVE_GENERATION',
    "updatedAt" = NOW()
WHERE "id" IN (SELECT "id" FROM ranked WHERE rn > 1);

-- Reconcile duplicate user_activated events before enforcing one per actor.
-- The earliest event (createdAt, then id) is the canonical one.
WITH ranked AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "actorId"
      ORDER BY "createdAt" ASC, "id" ASC
    ) AS rn
  FROM "GenerationEvent"
  WHERE "name" = 'user_activated'
    AND "actorId" IS NOT NULL
)
DELETE FROM "GenerationEvent"
WHERE "id" IN (SELECT "id" FROM ranked WHERE rn > 1);

-- 4. Deterministic backfill for missing references.
UPDATE "CreditTransaction"
SET "reference" = CASE
  WHEN "type" = 'GENERATION_DEBIT' THEN 'legacy-debit:' || "id"
  ELSE 'legacy-' || lower("type"::text) || ':' || "id"
END
WHERE "reference" IS NULL OR "reference" = '';

ALTER TABLE "CreditTransaction" ALTER COLUMN "reference" SET NOT NULL;

-- 5. Ledger CHECK constraints. Parentheses are mandatory.
ALTER TABLE "CreditTransaction" DROP CONSTRAINT IF EXISTS "Credit_debit_amount_check";
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "Credit_debit_amount_check"
  CHECK (NOT ("type" = 'GENERATION_DEBIT' AND "amount" <> -1));

ALTER TABLE "CreditTransaction" DROP CONSTRAINT IF EXISTS "Credit_debit_reference_check";
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "Credit_debit_reference_check"
  CHECK (NOT ("type" = 'GENERATION_DEBIT' AND ("reference" IS NULL OR "reference" = '')));

-- 6. Dedicated fencing token for worker ownership (M007.1). The column is
--    nullable for historical terminal rows; every live claim writes a new
--    unique token and all state transitions are conditional on it.
ALTER TABLE "Generation" ADD COLUMN "claimToken" TEXT;

-- 7. One active generation per user.
CREATE UNIQUE INDEX IF NOT EXISTS "Generation_userId_active_unique"
  ON "Generation"("userId")
  WHERE "status" IN ('QUEUED', 'PROCESSING_LLM', 'PROCESSING_RENDER');

-- 8. One user_activated event per actor.
CREATE UNIQUE INDEX IF NOT EXISTS "GenerationEvent_actorId_user_activated_unique"
  ON "GenerationEvent"("actorId")
  WHERE "name" = 'user_activated';

-- 9. Reaper support.
CREATE INDEX IF NOT EXISTS "Generation_status_createdAt_idx"
  ON "Generation"("status", "createdAt");

COMMIT;

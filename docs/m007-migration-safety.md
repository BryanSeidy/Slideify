# M007 migration safety record

## Decision

`packages/schema/prisma/migrations/20251007_m007_p1_unique_active_generation/migration.sql`
is edited in place for M007.1. The file keeps its original migration name so no
new migration-history entry is introduced.

The file now has explicit `BEGIN;` / `COMMIT;` boundaries around every mutating
statement. Prisma 5 executes a migration file with a single PostgreSQL
simple-query batch; the explicit boundaries make the mutating section atomic
regardless of how the driver groups statements. If any reconciliation, delete,
backfill, constraint or index creation fails, PostgreSQL rolls back every
preceding mutation in the file. The two read-only guards (reference collision,
invalid debit amount) run *before* `BEGIN;` so they abort before any mutation
and let Prisma surface the real error instead of a follow-up "transaction is
aborted".

## Environments inspected

Inspection was read-only. No database was modified while establishing this
record.

| Environment | Status | Evidence |
| --- | --- | --- |
| CI (`postgres:16` service container) | Ephemeral. The database is recreated on every workflow run and the migration is applied from scratch. | `.github/workflows/ci.yml` starts a fresh service container and runs `prisma migrate deploy`. |
| Local Windows developer database | Not configured / not inspected. `DATABASE_URL` is unset and no `.env` file is present, so this repository has no local persistent database target. | Environment inspection; no connection attempted without credentials. |
| Shared/staging/production | None configured in this repository. | No environment configuration or secret is stored in the repository. |

Conclusion: the only known applications of the previous version of this
migration are ephemeral CI databases. Editing the file in place does not leave
any persistent environment with a modified-checksum migration.

## If this changes

If any persistent environment is later found to have applied the previous
version of this migration:

1. Do **not** edit the applied file again.
2. Restore the original checksum for that environment (or baseline it with
   `prisma migrate resolve` according to the migration policy).
3. Add a new forward migration containing the missing reconciliation,
   backfill, constraints and indexes.

## Upgrade and rollback proof

`tests/migration.integration.test.ts` exercises the real `prisma migrate deploy`
command against PostgreSQL:

- fresh database: all three migrations apply from scratch;
- upgrade database: only the first two migrations are applied, historical
  duplicate active generations / duplicate `user_activated` events / missing
  references are inserted, then M007 is applied and the resulting data and DB
  objects are verified;
- failure fixtures: invalid historical debit amounts and adversarial reference
  collisions are rejected by read-only guards that run before any mutation, and
  the test verifies that `migrate deploy` fails, data is untouched, and no M007
  index, constraint or column was left behind. All mutating statements remain
  inside the explicit `BEGIN;`/`COMMIT;` block, so an unexpected failure still
  rolls the whole section back.

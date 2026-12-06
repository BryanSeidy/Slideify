/**
 * M007.1 — REAL `prisma migrate deploy` proof (PostgreSQL 16).
 *
 * This file does not reimplement the migration logic: it runs the same CLI
 * command that CI/production runs, against throwaway schemas created inside the
 * configured PostgreSQL database.
 *
 * Scenarios:
 *  1. fresh database  → the three migrations apply from scratch;
 *  2. upgrade         → only the two previous migrations are applied, then
 *                       historical duplicates / missing references are inserted
 *                       before M007 runs; data + DB objects are verified;
 *  3. invalid debit   → M007 aborts before any mutation, leaving data and
 *                       schema untouched;
 *  4. reference clash → M007 aborts before any mutation, leaving data and
 *                       schema untouched;
 *  5. mid-transaction → an injected SQL failure after the first mutating
 *                       statements proves BEGIN/COMMIT rolls back reconciliation,
 *                       event deletion, reference backfill and every schema change.
 *
 * Requires DATABASE_URL to point at a reachable PostgreSQL server whose user
 * may CREATE SCHEMA (true for the CI `postgres:16` service, where the service
 * user is a superuser). No credential is ever printed.
 */
import {
  cpSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';

const ROOT = path.resolve(__dirname, '..');
const PRISMA_DIR = path.join(ROOT, 'packages', 'schema', 'prisma');
const REAL_SCHEMA = path.join(PRISMA_DIR, 'schema.prisma');
const REAL_MIGRATIONS = path.join(PRISMA_DIR, 'migrations');
const MIGRATION_LOCK = path.join(REAL_MIGRATIONS, 'migration_lock.toml');

const MIGRATION_M004 = '20251002_m004_recovery_init';
const MIGRATION_M004_3 = '20251006_m004_3_password_hash';
const MIGRATION_M007 = '20251007_m007_p1_unique_active_generation';
const PREVIOUS_TWO = [MIGRATION_M004, MIGRATION_M004_3];

const BASE_URL = process.env.DATABASE_URL as string;
if (!BASE_URL) {
  throw new Error('DATABASE_URL is required for migration integration tests');
}

const PRISMA_BIN = require.resolve('prisma/build/index.js', {
  paths: [path.join(ROOT, 'packages', 'schema')],
});

interface MigrationFixture {
  root: string;
  schemaPath: string;
  migrationsDir: string;
}

interface DbContext {
  schema: string;
  client: PrismaClient;
}

function withSchema(databaseUrl: string, schema: string): string {
  const url = new URL(databaseUrl);
  url.searchParams.set('schema', schema);
  return url.toString();
}

function redact(text: string | null | undefined): string {
  if (!text) return '';
  return text.split(BASE_URL as string).join('<DATABASE_URL>');
}

function runDeploy(schemaPath: string, databaseUrl: string) {
  return spawnSync(
    process.execPath,
    [PRISMA_BIN, 'migrate', 'deploy', '--schema', schemaPath],
    {
      cwd: path.join(ROOT, 'packages', 'schema'),
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        PRISMA_HIDE_UPDATE_MESSAGE: '1',
      },
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
}

function expectDeployOk(result: ReturnType<typeof runDeploy>): void {
  if (result.status !== 0) {
    throw new Error(
      [
        `prisma migrate deploy failed (exit ${String(result.status)})`,
        redact(result.stdout),
        redact(result.stderr),
      ].join('\n'),
    );
  }
}

function preparePreviousMigrations(): MigrationFixture {
  const root = mkdtempSync(path.join(tmpdir(), 'slideify-m007-'));
  const prismaDir = path.join(root, 'prisma');
  const migrationsDir = path.join(prismaDir, 'migrations');
  mkdirSync(migrationsDir, { recursive: true });
  copyFileSync(REAL_SCHEMA, path.join(prismaDir, 'schema.prisma'));
  copyFileSync(MIGRATION_LOCK, path.join(migrationsDir, 'migration_lock.toml'));

  for (const name of PREVIOUS_TWO) {
    cpSync(path.join(REAL_MIGRATIONS, name), path.join(migrationsDir, name), {
      recursive: true,
    });
  }

  return { root, schemaPath: path.join(prismaDir, 'schema.prisma'), migrationsDir };
}

function addM007(fixture: MigrationFixture): void {
  cpSync(
    path.join(REAL_MIGRATIONS, MIGRATION_M007),
    path.join(fixture.migrationsDir, MIGRATION_M007),
    { recursive: true },
  );
}

function injectMidTransactionFailure(fixture: MigrationFixture): void {
  const migrationPath = path.join(
    fixture.migrationsDir,
    MIGRATION_M007,
    'migration.sql',
  );
  const original = readFileSync(migrationPath, 'utf8');
  const anchor = `WHERE "reference" IS NULL OR "reference" = '';`;
  expect(original).toContain('BEGIN;');
  expect(original.indexOf('BEGIN;')).toBeLessThan(original.indexOf(anchor));
  expect(original).toContain(anchor);

  const injected = original.replace(
    anchor,
    `${anchor}\n\n-- Test-only injected failure: proves the explicit transaction rolls back all\n-- mutations that already happened inside BEGIN/COMMIT.\nDO $$ BEGIN RAISE EXCEPTION 'M007_INJECTED_MID_TX_FAILURE'; END $$;`,
  );
  expect(injected).not.toBe(original);
  // Guard: the injected failure must remain inside the transaction section.
  expect(injected.indexOf(anchor)).toBeLessThan(
    injected.indexOf('M007_INJECTED_MID_TX_FAILURE'),
  );
  expect(injected.indexOf('M007_INJECTED_MID_TX_FAILURE')).toBeLessThan(
    injected.indexOf('COMMIT;'),
  );
  writeFileSync(migrationPath, injected, 'utf8');
}

function table(schema: string, name: string): string {
  return `"${schema}"."${name}"`;
}

function enumType(schema: string, name: string): string {
  return `"${schema}"."${name}"`;
}

async function hasColumn(
  ctx: DbContext,
  tableName: string,
  columnName: string,
): Promise<boolean> {
  const rows = await ctx.client.$queryRawUnsafe<Array<{ one: number }>>(
    `SELECT 1 AS one FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
    ctx.schema,
    tableName,
    columnName,
  );
  return rows.length > 0;
}

async function referenceNullability(ctx: DbContext): Promise<string | null> {
  const rows = await ctx.client.$queryRawUnsafe<Array<{ is_nullable: string }>>(
    `SELECT is_nullable FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'CreditTransaction' AND column_name = 'reference'`,
    ctx.schema,
  );
  return rows[0]?.is_nullable ?? null;
}

async function hasIndex(ctx: DbContext, indexName: string): Promise<boolean> {
  const rows = await ctx.client.$queryRawUnsafe<Array<{ one: number }>>(
    `SELECT 1 AS one FROM pg_indexes WHERE schemaname = $1 AND indexname = $2`,
    ctx.schema,
    indexName,
  );
  return rows.length > 0;
}

async function hasCheckConstraint(
  ctx: DbContext,
  tableName: string,
  constraintName: string,
): Promise<boolean> {
  const rows = await ctx.client.$queryRawUnsafe<Array<{ one: number }>>(
    `SELECT 1 AS one FROM information_schema.table_constraints
     WHERE table_schema = $1 AND table_name = $2
       AND constraint_type = 'CHECK' AND constraint_name = $3`,
    ctx.schema,
    tableName,
    constraintName,
  );
  return rows.length > 0;
}

async function expectPgFailure(
  promise: Promise<unknown>,
  sqlState: string,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  expect((caught as { code?: string }).code).toBe('P2010');
  expect(JSON.stringify(caught)).toContain(`"code":"${sqlState}"`);
}

describe('M007.1 — real prisma migrate deploy (PostgreSQL)', () => {
  let admin: PrismaClient;
  let schemaCounter = 0;
  const createdSchemas = new Set<string>();
  const tempDirs = new Set<string>();

  const makeClient = (schema: string): PrismaClient =>
    new PrismaClient({ datasourceUrl: withSchema(BASE_URL, schema) });

  async function createSchema(): Promise<DbContext> {
    schemaCounter += 1;
    const schema = `m007_mig_${Date.now()}_${process.pid}_${schemaCounter}`.toLowerCase();
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
      throw new Error(`Unsafe schema name generated: ${schema}`);
    }
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    createdSchemas.add(schema);
    return { schema, client: makeClient(schema) };
  }

  async function dropSchema(schema: string): Promise<void> {
    await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    createdSchemas.delete(schema);
  }

  beforeAll(async () => {
    admin = new PrismaClient({ datasourceUrl: BASE_URL });
    await admin.$connect();
  });

  afterAll(async () => {
    for (const schema of createdSchemas) {
      await dropSchema(schema).catch(() => undefined);
    }
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    await admin.$disconnect();
  });

  async function seedUser(ctx: DbContext, id: string): Promise<void> {
    await ctx.client.$executeRawUnsafe(
      `INSERT INTO ${table(ctx.schema, 'User')}
        ("id","email","passwordHash","createdAt","updatedAt")
       VALUES ($1,$2,$3,NOW(),NOW())`,
      id,
      `${id}@example.com`,
      'not-a-real-hash',
    );
  }

  async function seedGeneration(
    ctx: DbContext,
    input: {
      id: string;
      userId: string;
      status: 'QUEUED' | 'PROCESSING_LLM' | 'COMPLETED';
      createdAt: Date;
      startedAt?: Date | null;
    },
  ): Promise<void> {
    await ctx.client.$executeRawUnsafe(
      `INSERT INTO ${table(ctx.schema, 'Generation')}
        ("id","userId","sourceText","status","startedAt","createdAt","updatedAt")
       VALUES ($1,$2,$3,$4::${enumType(ctx.schema, 'GenerationStatus')},$5,$6,$6)`,
      input.id,
      input.userId,
      'texte historique',
      input.status,
      input.startedAt ?? null,
      input.createdAt,
    );
  }

  async function seedCredit(
    ctx: DbContext,
    input: {
      id: string;
      userId: string;
      amount: number;
      type: 'GENERATION_DEBIT' | 'MANUAL_GRANT' | 'REFUND';
      reference: string | null;
    },
  ): Promise<void> {
    await ctx.client.$executeRawUnsafe(
      `INSERT INTO ${table(ctx.schema, 'CreditTransaction')}
        ("id","userId","amount","type","reference","createdAt")
       VALUES ($1,$2,$3,$4::${enumType(ctx.schema, 'CreditTransactionType')},$5,NOW())`,
      input.id,
      input.userId,
      input.amount,
      input.type,
      input.reference,
    );
  }

  async function seedEvent(
    ctx: DbContext,
    input: { id: string; actorId: string; createdAt: Date },
  ): Promise<void> {
    await ctx.client.$executeRawUnsafe(
      `INSERT INTO ${table(ctx.schema, 'GenerationEvent')}
        ("id","name","actorId","createdAt")
       VALUES ($1,'user_activated',$2,$3)`,
      input.id,
      input.actorId,
      input.createdAt,
    );
  }

  it('fresh database: all three migrations apply and enforce the new invariants', async () => {
    const ctx = await createSchema();
    const fixture = preparePreviousMigrations();
    addM007(fixture);
    tempDirs.add(fixture.root);

    try {
      const result = runDeploy(fixture.schemaPath, withSchema(BASE_URL, ctx.schema));
      expectDeployOk(result);

      expect(await hasColumn(ctx, 'Generation', 'claimToken')).toBe(true);
      expect(await referenceNullability(ctx)).toBe('NO');
      expect(await hasIndex(ctx, 'Generation_userId_active_unique')).toBe(true);
      expect(
        await hasIndex(ctx, 'GenerationEvent_actorId_user_activated_unique'),
      ).toBe(true);
      expect(await hasIndex(ctx, 'Generation_status_createdAt_idx')).toBe(true);
      expect(
        await hasCheckConstraint(ctx, 'CreditTransaction', 'Credit_debit_amount_check'),
      ).toBe(true);
      expect(
        await hasCheckConstraint(
          ctx,
          'CreditTransaction',
          'Credit_debit_reference_check',
        ),
      ).toBe(true);
    } finally {
      await ctx.client.$disconnect();
      await dropSchema(ctx.schema);
    }
  });

  it('upgrade: reconciles duplicate active generations + activation events before indexing', async () => {
    const ctx = await createSchema();
    const fixture = preparePreviousMigrations();
    tempDirs.add(fixture.root);
    const url = withSchema(BASE_URL, ctx.schema);

    try {
      expectDeployOk(runDeploy(fixture.schemaPath, url));

      await seedUser(ctx, 'user_upgrade');
      await seedUser(ctx, 'user_other');

      const t = (minutes: number) => new Date(Date.UTC(2025, 0, 1, 0, minutes, 0));

      // Four active generations for the same user. Winner: most advanced
      // status (PROCESSING_LLM), then earliest createdAt.
      await seedGeneration(ctx, {
        id: 'g_queued_old',
        userId: 'user_upgrade',
        status: 'QUEUED',
        createdAt: t(2),
      });
      await seedGeneration(ctx, {
        id: 'g_queued_new',
        userId: 'user_upgrade',
        status: 'QUEUED',
        createdAt: t(3),
      });
      await seedGeneration(ctx, {
        id: 'g_processing',
        userId: 'user_upgrade',
        status: 'PROCESSING_LLM',
        createdAt: t(4),
        startedAt: t(4),
      });
      await seedGeneration(ctx, {
        id: 'g_processing_later',
        userId: 'user_upgrade',
        status: 'PROCESSING_LLM',
        createdAt: t(5),
        startedAt: t(5),
      });
      // Terminal rows are not part of the active constraint and must not move.
      await seedGeneration(ctx, {
        id: 'g_completed',
        userId: 'user_upgrade',
        status: 'COMPLETED',
        createdAt: t(1),
      });

      // Duplicate user_activated events; earliest (createdAt, id) wins.
      await seedEvent(ctx, { id: 'ev_keep', actorId: 'user_upgrade', createdAt: t(1) });
      await seedEvent(ctx, { id: 'ev_delete', actorId: 'user_upgrade', createdAt: t(2) });
      await seedEvent(ctx, { id: 'ev_other', actorId: 'user_other', createdAt: t(1) });

      // Missing references to backfill deterministically.
      await seedCredit(ctx, {
        id: 'ct_debit_null',
        userId: 'user_upgrade',
        amount: -1,
        type: 'GENERATION_DEBIT',
        reference: null,
      });
      await seedCredit(ctx, {
        id: 'ct_grant_empty',
        userId: 'user_upgrade',
        amount: 3,
        type: 'MANUAL_GRANT',
        reference: '',
      });
      await seedCredit(ctx, {
        id: 'ct_existing',
        userId: 'user_upgrade',
        amount: 1,
        type: 'REFUND',
        reference: 'refund:keep',
      });

      addM007(fixture);
      expectDeployOk(runDeploy(fixture.schemaPath, url));

      // Deterministic active winner + losers.
      const generations = await ctx.client.$queryRawUnsafe<
        Array<{ id: string; status: string; error: string | null }>
      >(
        `SELECT "id","status","error" FROM ${table(ctx.schema, 'Generation')}
         WHERE "userId" = $1 ORDER BY "id"`,
        'user_upgrade',
      );
      const byId = new Map(generations.map((g) => [g.id, g]));
      expect(byId.get('g_processing')?.status).toBe('PROCESSING_LLM');
      expect(byId.get('g_processing')?.error).toBeNull();
      for (const loser of ['g_queued_old', 'g_queued_new', 'g_processing_later']) {
        expect(byId.get(loser)?.status).toBe('FAILED');
        expect(byId.get(loser)?.error).toBe('M007_DUPLICATE_ACTIVE_GENERATION');
      }
      expect(byId.get('g_completed')?.status).toBe('COMPLETED');

      // Duplicate activation events: one per actor, earliest kept.
      const events = await ctx.client.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT "id" FROM ${table(ctx.schema, 'GenerationEvent')}
         WHERE "name" = 'user_activated' ORDER BY "id"`,
      );
      expect(events.map((e) => e.id)).toEqual(['ev_keep', 'ev_other']);

      // Deterministic backfill, existing reference untouched.
      const credits = await ctx.client.$queryRawUnsafe<
        Array<{ id: string; reference: string | null }>
      >(
        `SELECT "id","reference" FROM ${table(ctx.schema, 'CreditTransaction')}
         ORDER BY "id"`,
      );
      const refById = new Map(credits.map((c) => [c.id, c.reference]));
      expect(refById.get('ct_debit_null')).toBe('legacy-debit:ct_debit_null');
      expect(refById.get('ct_grant_empty')).toBe('legacy-manual_grant:ct_grant_empty');
      expect(refById.get('ct_existing')).toBe('refund:keep');
      expect(await referenceNullability(ctx)).toBe('NO');

      // New objects exist...
      expect(await hasColumn(ctx, 'Generation', 'claimToken')).toBe(true);
      expect(await hasIndex(ctx, 'Generation_userId_active_unique')).toBe(true);
      expect(
        await hasIndex(ctx, 'GenerationEvent_actorId_user_activated_unique'),
      ).toBe(true);
      expect(
        await hasCheckConstraint(ctx, 'CreditTransaction', 'Credit_debit_amount_check'),
      ).toBe(true);
      expect(
        await hasCheckConstraint(
          ctx,
          'CreditTransaction',
          'Credit_debit_reference_check',
        ),
      ).toBe(true);

      // ...and are enforced by the real database.
      await expectPgFailure(
        ctx.client.$executeRawUnsafe(
          `INSERT INTO ${table(ctx.schema, 'Generation')}
            ("id","userId","sourceText","status","createdAt","updatedAt")
           VALUES ('dup_active','user_upgrade','x','QUEUED',NOW(),NOW())`,
        ),
        '23505',
      );
      await expectPgFailure(
        ctx.client.$executeRawUnsafe(
          `INSERT INTO ${table(ctx.schema, 'GenerationEvent')}
            ("id","name","actorId","createdAt")
           VALUES ('dup_event','user_activated','user_upgrade',NOW())`,
        ),
        '23505',
      );
      await expectPgFailure(
        ctx.client.$executeRawUnsafe(
          `INSERT INTO ${table(ctx.schema, 'CreditTransaction')}
            ("id","userId","amount","type","reference","createdAt")
           VALUES ('bad_amount','user_upgrade',-2,'GENERATION_DEBIT','generation:bad_amount',NOW())`,
        ),
        '23514',
      );
      await expectPgFailure(
        ctx.client.$executeRawUnsafe(
          `INSERT INTO ${table(ctx.schema, 'CreditTransaction')}
            ("id","userId","amount","type","reference","createdAt")
           VALUES ('bad_reference','user_upgrade',-1,'GENERATION_DEBIT','',NOW())`,
        ),
        '23514',
      );
    } finally {
      await ctx.client.$disconnect();
      await dropSchema(ctx.schema);
    }
  });

  it('rollback: invalid historical debit amount aborts the whole migration', async () => {
    const ctx = await createSchema();
    const fixture = preparePreviousMigrations();
    tempDirs.add(fixture.root);
    const url = withSchema(BASE_URL, ctx.schema);

    try {
      expectDeployOk(runDeploy(fixture.schemaPath, url));
      await seedUser(ctx, 'user_rollback');
      const t = new Date(Date.UTC(2025, 0, 1, 0, 0, 0));

      // Historical duplicates that the first section WOULD have reconciled.
      await seedGeneration(ctx, {
        id: 'dup_active_a',
        userId: 'user_rollback',
        status: 'QUEUED',
        createdAt: t,
      });
      await seedGeneration(ctx, {
        id: 'dup_active_b',
        userId: 'user_rollback',
        status: 'QUEUED',
        createdAt: new Date(t.getTime() + 60_000),
      });
      await seedEvent(ctx, { id: 'dup_ev_a', actorId: 'user_rollback', createdAt: t });
      await seedEvent(ctx, {
        id: 'dup_ev_b',
        actorId: 'user_rollback',
        createdAt: new Date(t.getTime() + 60_000),
      });
      // Missing reference that the backfill WOULD have filled.
      await seedCredit(ctx, {
        id: 'ct_null',
        userId: 'user_rollback',
        amount: -1,
        type: 'GENERATION_DEBIT',
        reference: null,
      });
      // Invalid historical debit amount: the abort trigger.
      await seedCredit(ctx, {
        id: 'ct_invalid_amount',
        userId: 'user_rollback',
        amount: -2,
        type: 'GENERATION_DEBIT',
        reference: 'invalid:amount',
      });

      addM007(fixture);
      const result = runDeploy(fixture.schemaPath, url);
      expect(result.status).not.toBe(0);
      const output = `${redact(result.stdout)}\n${redact(result.stderr)}`;
      expect(output).toContain('M007_INVALID_HISTORICAL_DEBIT_AMOUNT');

      // No schema object from the migration survived.
      expect(await hasColumn(ctx, 'Generation', 'claimToken')).toBe(false);
      expect(await hasIndex(ctx, 'Generation_userId_active_unique')).toBe(false);
      expect(
        await hasIndex(ctx, 'GenerationEvent_actorId_user_activated_unique'),
      ).toBe(false);
      expect(await hasIndex(ctx, 'Generation_status_createdAt_idx')).toBe(false);
      expect(
        await hasCheckConstraint(ctx, 'CreditTransaction', 'Credit_debit_amount_check'),
      ).toBe(false);
      expect(
        await hasCheckConstraint(
          ctx,
          'CreditTransaction',
          'Credit_debit_reference_check',
        ),
      ).toBe(false);
      expect(await referenceNullability(ctx)).toBe('YES');

      // The guard aborts before any mutation: duplicates and NULL references
      // are untouched, and no M007 object was created.
      const active = await ctx.client.$queryRawUnsafe<Array<{ id: string; status: string }>>(
        `SELECT "id","status" FROM ${table(ctx.schema, 'Generation')}
         WHERE "userId" = 'user_rollback' ORDER BY "id"`,
      );
      expect(active).toEqual([
        { id: 'dup_active_a', status: 'QUEUED' },
        { id: 'dup_active_b', status: 'QUEUED' },
      ]);
      const events = await ctx.client.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT "id" FROM ${table(ctx.schema, 'GenerationEvent')}
         WHERE "actorId" = 'user_rollback' ORDER BY "id"`,
      );
      expect(events.map((e) => e.id)).toEqual(['dup_ev_a', 'dup_ev_b']);
      const nullRef = await ctx.client.$queryRawUnsafe<Array<{ reference: string | null }>>(
        `SELECT "reference" FROM ${table(ctx.schema, 'CreditTransaction')}
         WHERE "id" = 'ct_null'`,
      );
      expect(nullRef[0].reference).toBeNull();
      const invalidAmount = await ctx.client.$queryRawUnsafe<Array<{ amount: number }>>(
        `SELECT "amount" FROM ${table(ctx.schema, 'CreditTransaction')}
         WHERE "id" = 'ct_invalid_amount'`,
      );
      expect(invalidAmount[0].amount).toBe(-2);
    } finally {
      await ctx.client.$disconnect();
      await dropSchema(ctx.schema);
    }
  });

  it('rollback: injected mid-transaction failure rolls back every mutation inside BEGIN/COMMIT', async () => {
    const ctx = await createSchema();
    const fixture = preparePreviousMigrations();
    tempDirs.add(fixture.root);
    const url = withSchema(BASE_URL, ctx.schema);

    try {
      expectDeployOk(runDeploy(fixture.schemaPath, url));
      await seedUser(ctx, 'user_midtx');
      const t = new Date(Date.UTC(2025, 0, 1, 0, 0, 0));

      // Would be reconciled by the first mutating statement (duplicate ACTIVE).
      await seedGeneration(ctx, {
        id: 'dup_active_a',
        userId: 'user_midtx',
        status: 'QUEUED',
        createdAt: t,
      });
      await seedGeneration(ctx, {
        id: 'dup_active_b',
        userId: 'user_midtx',
        status: 'PROCESSING_LLM',
        createdAt: new Date(t.getTime() + 60_000),
        startedAt: new Date(t.getTime() + 60_000),
      });
      // Terminal row must remain untouched either way.
      await seedGeneration(ctx, {
        id: 'g_completed',
        userId: 'user_midtx',
        status: 'COMPLETED',
        createdAt: new Date(t.getTime() - 60_000),
      });

      // Would be deleted by the second mutating statement (duplicate activation).
      await seedEvent(ctx, { id: 'dup_ev_a', actorId: 'user_midtx', createdAt: t });
      await seedEvent(ctx, {
        id: 'dup_ev_b',
        actorId: 'user_midtx',
        createdAt: new Date(t.getTime() + 60_000),
      });

      // Would be backfilled by the third mutating statement.
      await seedCredit(ctx, {
        id: 'ct_null_ref',
        userId: 'user_midtx',
        amount: -1,
        type: 'GENERATION_DEBIT',
        reference: null,
      });
      // Existing non-empty reference must remain unchanged.
      await seedCredit(ctx, {
        id: 'ct_keep',
        userId: 'user_midtx',
        amount: 1,
        type: 'REFUND',
        reference: 'refund:keep',
      });

      addM007(fixture);
      injectMidTransactionFailure(fixture);

      const result = runDeploy(fixture.schemaPath, url);
      expect(result.status).not.toBe(0);
      const output = `${redact(result.stdout)}\n${redact(result.stderr)}`;
      expect(output).toContain('M007_INJECTED_MID_TX_FAILURE');

      // No schema object from the migration survived.
      expect(await hasColumn(ctx, 'Generation', 'claimToken')).toBe(false);
      expect(await hasIndex(ctx, 'Generation_userId_active_unique')).toBe(false);
      expect(
        await hasIndex(ctx, 'GenerationEvent_actorId_user_activated_unique'),
      ).toBe(false);
      expect(await hasIndex(ctx, 'Generation_status_createdAt_idx')).toBe(false);
      expect(
        await hasCheckConstraint(ctx, 'CreditTransaction', 'Credit_debit_amount_check'),
      ).toBe(false);
      expect(
        await hasCheckConstraint(
          ctx,
          'CreditTransaction',
          'Credit_debit_reference_check',
        ),
      ).toBe(false);
      expect(await referenceNullability(ctx)).toBe('YES');

      // Reconciliation rolled back: both active rows remain active, no loser.
      const generations = await ctx.client.$queryRawUnsafe<
        Array<{ id: string; status: string; error: string | null }>
      >(
        `SELECT "id","status","error" FROM ${table(ctx.schema, 'Generation')}
         WHERE "userId" = 'user_midtx' ORDER BY "id"`,
      );
      expect(generations).toEqual([
        { id: 'dup_active_a', status: 'QUEUED', error: null },
        { id: 'dup_active_b', status: 'PROCESSING_LLM', error: null },
        { id: 'g_completed', status: 'COMPLETED', error: null },
      ]);

      // Event deletion rolled back: both activation events remain.
      const events = await ctx.client.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT "id" FROM ${table(ctx.schema, 'GenerationEvent')}
         WHERE "actorId" = 'user_midtx' ORDER BY "id"`,
      );
      expect(events.map((e) => e.id)).toEqual(['dup_ev_a', 'dup_ev_b']);

      // Reference backfill rolled back: NULL stays NULL, existing stays.
      const credits = await ctx.client.$queryRawUnsafe<
        Array<{ id: string; reference: string | null }>
      >(
        `SELECT "id","reference" FROM ${table(ctx.schema, 'CreditTransaction')}
         WHERE "userId" = 'user_midtx' ORDER BY "id"`,
      );
      expect(credits).toEqual([
        { id: 'ct_keep', reference: 'refund:keep' },
        { id: 'ct_null_ref', reference: null },
      ]);
    } finally {
      await ctx.client.$disconnect();
      await dropSchema(ctx.schema);
    }
  });

  it('rollback: reference collision aborts before any schema change or reconciliation', async () => {
    const ctx = await createSchema();
    const fixture = preparePreviousMigrations();
    tempDirs.add(fixture.root);
    const url = withSchema(BASE_URL, ctx.schema);

    try {
      expectDeployOk(runDeploy(fixture.schemaPath, url));
      await seedUser(ctx, 'user_collision');
      const t = new Date(Date.UTC(2025, 0, 1, 0, 0, 0));

      await seedGeneration(ctx, {
        id: 'dup_active_a',
        userId: 'user_collision',
        status: 'QUEUED',
        createdAt: t,
      });
      await seedGeneration(ctx, {
        id: 'dup_active_b',
        userId: 'user_collision',
        status: 'QUEUED',
        createdAt: new Date(t.getTime() + 60_000),
      });
      await seedEvent(ctx, { id: 'dup_ev_a', actorId: 'user_collision', createdAt: t });
      await seedEvent(ctx, {
        id: 'dup_ev_b',
        actorId: 'user_collision',
        createdAt: new Date(t.getTime() + 60_000),
      });

      // NULL reference on col_a would be backfilled to legacy-debit:col_a,
      // which collides with col_b's existing reference.
      await seedCredit(ctx, {
        id: 'col_a',
        userId: 'user_collision',
        amount: -1,
        type: 'GENERATION_DEBIT',
        reference: null,
      });
      await seedCredit(ctx, {
        id: 'col_b',
        userId: 'user_collision',
        amount: -1,
        type: 'GENERATION_DEBIT',
        reference: 'legacy-debit:col_a',
      });

      addM007(fixture);
      const result = runDeploy(fixture.schemaPath, url);
      expect(result.status).not.toBe(0);
      const output = `${redact(result.stdout)}\n${redact(result.stderr)}`;
      expect(output).toContain('M007_REFERENCE_COLLISION');

      expect(await hasColumn(ctx, 'Generation', 'claimToken')).toBe(false);
      expect(await hasIndex(ctx, 'Generation_userId_active_unique')).toBe(false);
      expect(
        await hasIndex(ctx, 'GenerationEvent_actorId_user_activated_unique'),
      ).toBe(false);
      expect(await hasIndex(ctx, 'Generation_status_createdAt_idx')).toBe(false);
      expect(
        await hasCheckConstraint(ctx, 'CreditTransaction', 'Credit_debit_amount_check'),
      ).toBe(false);
      expect(
        await hasCheckConstraint(
          ctx,
          'CreditTransaction',
          'Credit_debit_reference_check',
        ),
      ).toBe(false);
      expect(await referenceNullability(ctx)).toBe('YES');

      const active = await ctx.client.$queryRawUnsafe<Array<{ id: string; status: string }>>(
        `SELECT "id","status" FROM ${table(ctx.schema, 'Generation')}
         WHERE "userId" = 'user_collision' ORDER BY "id"`,
      );
      expect(active).toEqual([
        { id: 'dup_active_a', status: 'QUEUED' },
        { id: 'dup_active_b', status: 'QUEUED' },
      ]);
      const events = await ctx.client.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT "id" FROM ${table(ctx.schema, 'GenerationEvent')}
         WHERE "actorId" = 'user_collision' ORDER BY "id"`,
      );
      expect(events.map((e) => e.id)).toEqual(['dup_ev_a', 'dup_ev_b']);
      const colA = await ctx.client.$queryRawUnsafe<Array<{ reference: string | null }>>(
        `SELECT "reference" FROM ${table(ctx.schema, 'CreditTransaction')}
         WHERE "id" = 'col_a'`,
      );
      expect(colA[0].reference).toBeNull();
    } finally {
      await ctx.client.$disconnect();
      await dropSchema(ctx.schema);
    }
  });
});

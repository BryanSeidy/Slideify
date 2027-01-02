import type { PrismaClient } from '@prisma/client';

// Env avant tout import de @slideify/llm (le factory lit la config au chargement).
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/slideify_test';
process.env.AUTH_SECRET = process.env.AUTH_SECRET || 'unit-test-secret-0123456789abcdef';
process.env.AI_PROVIDER = 'mock';

// Production units under test (real code paths, fake infrastructure).
// NOTE: jest sets NODE_ENV=test when unset; mock markers stay active here.

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { processGeneration: processGenerationRaw } = require('../apps/worker/src/processor');

// M008 : les tests historiques du pipeline injectent un rendu/stockage factices
// (le vrai Puppeteer est couvert par tests/m008-rendering.test.ts).
const fakeProcessDeps = {
  retentionDays: 90,
  async renderCarousel(slides: Array<{ order: number }>) {
    return {
      pngs: slides.map((s) => Buffer.from(`fake-png-${s.order}`)),
      pdf: Buffer.from('fake-pdf'),
    };
  },
  storage: {
    objects: new Map<string, Buffer>(),
    async upload(key: string, buffer: Buffer) {
      this.objects.set(key, buffer);
    },
  },
};
function processGeneration(db: unknown, llm: unknown, input: unknown, deps?: unknown) {
  return processGenerationRaw(db, llm, input, deps ?? fakeProcessDeps);
}
// eslint-disable-next-line @typescript-eslint/no-var-requires
const claim = require('../apps/worker/src/claim');

type GenRow = {
  id: string;
  userId: string;
  sourceText: string;
  status: string;
  startedAt: Date | null;
  claimToken: string | null;
  slideCount: number | null;
  error: string | null;
  completedAt: Date | null;
};

type SlideRow = { order: number; title: string; body: string };

function validSlides(n = 5) {
  return Array.from({ length: n }, (_, i) => ({
    order: i + 1,
    title: `Title ${i + 1}`,
    body: `Body of slide ${i + 1} with enough content.`,
  }));
}

/** In-memory Prisma stand-in with real uniqueness semantics (P2002-style errors). */
function makeFakeDb() {
  const generations = new Map<string, GenRow>();
  const slides = new Map<string, SlideRow[]>();
  const debits: Array<{ userId: string; amount: number; type: string; reference: string }> = [];
  const events: Array<{ name: string; actorId: string; metadata: unknown }> = [];
  const outputs = new Map<string, Array<Record<string, unknown>>>();

  const generation = {
    updateMany: async ({
      where,
      data,
    }: {
      where: {
        id: string;
        status?: string | { in: string[] };
        startedAt?: Date | null;
        claimToken?: string | null;
      };
      data: Partial<GenRow>;
    }) => {
      const g = generations.get(where.id);
      if (!g) return { count: 0 };
      if (typeof where.status === 'string' && g.status !== where.status) return { count: 0 };
      if (
        where.status &&
        typeof where.status === 'object' &&
        !where.status.in.includes(g.status)
      ) {
        return { count: 0 };
      }
      if (Object.prototype.hasOwnProperty.call(where, 'startedAt')) {
        const current = g.startedAt ? g.startedAt.getTime() : null;
        const expected = where.startedAt ? where.startedAt.getTime() : null;
        if (current !== expected) return { count: 0 };
      }
      if (Object.prototype.hasOwnProperty.call(where, 'claimToken')) {
        if ((g.claimToken ?? null) !== (where.claimToken ?? null)) return { count: 0 };
      }
      Object.assign(g, data);
      return { count: 1 };
    },
    findUnique: async ({ where }: { where: { id: string } }) => generations.get(where.id) ?? null,
    findFirst: async ({ where }: { where: { id?: string; userId?: string; status?: unknown } }) => {
      for (const g of generations.values()) {
        if (where.id && g.id !== where.id) continue;
        if (where.userId && g.userId !== where.userId) continue;
        return g;
      }
      return null;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<GenRow> }) => {
      const g = generations.get(where.id);
      if (!g) throw new Error('Record not found');
      Object.assign(g, data);
      return g;
    },
    count: async ({ where }: { where: { userId: string; status: string } }) =>
      [...generations.values()].filter((g) => g.userId === where.userId && g.status === where.status).length,
  };

  const slide = {
    count: async ({ where }: { where: { generationId: string } }) =>
      (slides.get(where.generationId) ?? []).length,
    findMany: async ({ where }: { where: { generationId: string } }) =>
      [...(slides.get(where.generationId) ?? [])].sort((a, b) => a.order - b.order),
    deleteMany: async ({ where }: { where: { generationId: string } }) => {
      slides.delete(where.generationId);
      return { count: 0 };
    },
    createMany: async ({ data }: { data: Array<SlideRow & { generationId: string }> }) => {
      const byGen = new Map<string, Set<number>>();
      for (const s of data) {
        let set = byGen.get(s.generationId);
        if (!set) {
          set = new Set((slides.get(s.generationId) ?? []).map((x) => x.order));
          byGen.set(s.generationId, set);
        }
        if (set.has(s.order)) throw new Error('Unique constraint failed on Slide(generationId, order)');
        set.add(s.order);
      }
      for (const s of data) {
        const list = slides.get(s.generationId) ?? [];
        list.push({ order: s.order, title: s.title, body: s.body });
        slides.set(s.generationId, list);
      }
      return { count: data.length };
    },
  };

  const creditTransaction = {
    findFirst: async ({ where }: { where: { userId?: string; type?: string; reference?: string } }) =>
      debits.find(
        (d) =>
          (where.userId === undefined || d.userId === where.userId) &&
          (where.type === undefined || d.type === where.type) &&
          (where.reference === undefined || d.reference === where.reference),
      ) ?? null,
    aggregate: async () => ({ _sum: { amount: debits.reduce((s, d) => s + d.amount, 0) } }),
    create: async (args: { data: { userId: string; amount: number; type: string; reference: string } }) => {
      const d = args.data;
      if (debits.some((x) => x.userId === d.userId && x.type === d.type && x.reference === d.reference)) {
        const err = new Error(
          'Unique constraint failed on the fields: (`userId`,`type`,`reference`)',
        ) as Error & { code?: string; meta?: { target?: string[] } };
        err.code = 'P2002';
        err.meta = { target: ['userId', 'type', 'reference'] };
        throw err;
      }
      debits.push(d);
      return d;
    },
  };

  const output = {
    count: async ({ where }: { where: { generationId: string } }) =>
      (outputs.get(where.generationId) ?? []).length,
    createMany: async ({
      data,
      skipDuplicates,
    }: {
      data: Array<Record<string, unknown> & { generationId: string; format: string; slideOrder?: number | null }>;
      skipDuplicates?: boolean;
    }) => {
      for (const row of data) {
        const list = outputs.get(row.generationId) ?? [];
        const clash = list.some(
          (o) =>
            o.format === row.format &&
            (row.format === 'PNG' ? o.slideOrder === row.slideOrder : true),
        );
        if (clash) {
          if (skipDuplicates) continue;
          throw new Error('Unique constraint failed on Output partial index');
        }
        list.push({ ...row, id: `out_${list.length}` });
        outputs.set(row.generationId, list);
      }
      return { count: data.length };
    },
  };

  const generationEvent = {
    findFirst: async ({ where }: { where: { actorId: string; name: string } }) =>
      events.find((e) => e.actorId === where.actorId && e.name === where.name) ?? null,
    create: async ({ data }: { data: { name: string; actorId: string; metadata: unknown } }) => {
      if (events.some((e) => e.actorId === data.actorId && e.name === data.name)) {
        const err = new Error('Unique constraint failed on GenerationEvent(actorId, name)');
        (err as { code?: string }).code = 'P2002';
        (err as { meta?: unknown }).meta = { target: ['actorId', 'name'] };
        throw err;
      }
      events.push(data);
      return data;
    },
    createMany: async ({
      data,
      skipDuplicates,
    }: {
      data: Array<{ name: string; actorId: string; metadata: unknown }>;
      skipDuplicates?: boolean;
    }) => {
      for (const row of data) {
        if (
          skipDuplicates &&
          events.some((e) => e.actorId === row.actorId && e.name === row.name)
        ) {
          continue;
        }
        if (
          !skipDuplicates &&
          events.some((e) => e.actorId === row.actorId && e.name === row.name)
        ) {
          const err = new Error('Unique constraint failed on GenerationEvent(actorId, name)');
          (err as { code?: string }).code = 'P2002';
          (err as { meta?: unknown }).meta = { target: ['actorId', 'name'] };
          throw err;
        }
        events.push(row);
      }
      return { count: data.length };
    },
  };

  const db = {
    generation,
    slide,
    output,
    creditTransaction: {
      ...creditTransaction,
      aggregate: async ({ where }: { where: { userId: string } }) => ({
        _sum: {
          amount: debits
            .filter((d) => d.userId === where.userId)
            .reduce((sum, d) => sum + d.amount, 3), // 3 crédits de bienvenue
        },
      }),
    },
    generationEvent,
    $queryRawUnsafe: async () => [],
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      // Snapshot for rollback semantics (mirrors real transaction atomicity).
      const snapGen = new Map(generations);
      const snapSlides = new Map([...slides.entries()].map(([k, v]) => [k, [...v]] as const));
      const snapDebits = [...debits];
      const snapEvents = [...events];
      const snapOutputs = new Map([...outputs.entries()].map(([k, v]) => [k, [...v]] as const));
      // Snapshots must be deep for generation rows: updateMany mutates in place.
      const snapGenRows = new Map([...generations.entries()].map(([k, v]) => [k, { ...v }] as const));
      try {
        return await fn({
          generation,
          slide,
          output,
          creditTransaction: db.creditTransaction,
          generationEvent,
          $queryRawUnsafe: db.$queryRawUnsafe,
        });
      } catch (e) {
        generations.clear();
        for (const [k, v] of snapGenRows) generations.set(k, v);
        slides.clear();
        for (const [k, v] of snapSlides) slides.set(k, [...v]);
        outputs.clear();
        for (const [k, v] of snapOutputs) outputs.set(k, [...v]);
        debits.length = 0;
        debits.push(...snapDebits);
        events.length = 0;
        events.push(...snapEvents);
        throw e;
      }
    },
  };

  return { db: db as unknown as PrismaClient, generations, slides, debits, events, outputs };
}

function seedGeneration(ctx: ReturnType<typeof makeFakeDb>, status = 'QUEUED', startedAt: Date | null = null) {
  const id = `gen_${Math.random().toString(36).slice(2)}`;
  ctx.generations.set(id, {
    id,
    userId: 'user_1',
    sourceText: 'word '.repeat(120).trim(),
    status,
    startedAt,
    claimToken: null,
    slideCount: null,
    error: null,
    completedAt: null,
  });
  return id;
}

function stubLlm(behaviors: Array<'ok' | { throw: Error } | { invalidSchema: true }>, validN = 5) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async generate() {
      calls += 1;
      const b = behaviors[calls - 1] ?? 'ok';
      if (typeof b === 'object' && 'throw' in b) throw b.throw;
      if (typeof b === 'object' && 'invalidSchema' in b) {
        return { slides: validSlides(4), meta: { slide_count: 4, source_language: 'en' } };
      }
      return { slides: validSlides(validN), meta: { slide_count: validN, source_language: 'en' } };
    },
  };
}

describe('P0#2 — first treatment executes and completes', () => {
  it('QUEUED -> COMPLETED with 5 ordered slides, exactly 1 debit, 1 activation', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx);
    const llm = stubLlm(['ok']);

    const outcome = await processGeneration(ctx.db, llm as never, {
      generationId: id,
      attemptsMade: 0,
      maxAttempts: 3,
    });

    expect(outcome).toBe('completed');
    expect(llm.calls).toBe(1);
    expect(ctx.generations.get(id)?.status).toBe('COMPLETED');
    expect(ctx.slides.get(id)?.map((s) => s.order)).toEqual([1, 2, 3, 4, 5]);
    expect(ctx.debits.filter((d) => d.reference === `generation:${id}`)).toHaveLength(1);
    expect(ctx.events.filter((e) => e.name === 'user_activated')).toHaveLength(1);
  });
});

describe('P0#2 — transient error triggers a REAL retry that re-executes', () => {
  it('timeout -> reset to QUEUED + throw; retry re-runs LLM and completes with still exactly 1 debit', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx);
    const llm = stubLlm([{ throw: new Error('Simulated timeout') }, 'ok']);

    await expect(
      processGeneration(ctx.db, llm as never, { generationId: id, attemptsMade: 0, maxAttempts: 3 }),
    ).rejects.toThrow('Simulated timeout');

    // The retry must find QUEUED again (the P0#2 regression left PROCESSING_LLM here).
    expect(ctx.generations.get(id)?.status).toBe('QUEUED');
    expect(ctx.debits).toHaveLength(0);
    expect(ctx.slides.get(id)).toBeUndefined();

    const outcome = await processGeneration(ctx.db, llm as never, {
      generationId: id,
      attemptsMade: 1,
      maxAttempts: 3,
    });

    expect(outcome).toBe('completed');
    expect(llm.calls).toBe(2); // second treatment REALLY executed
    expect(ctx.slides.get(id)).toHaveLength(5); // no duplicates
    expect(ctx.debits.filter((d) => d.reference === `generation:${id}`)).toHaveLength(1);
    expect(ctx.events.filter((e) => e.name === 'user_activated')).toHaveLength(1);
  });

  it('persistent transient -> FAILED after attempts exhausted, 0 debit, 0 slides', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx);
    const mkLlm = () => stubLlm([{ throw: new Error('Simulated timeout') }]);

    await expect(
      processGeneration(ctx.db, mkLlm() as never, { generationId: id, attemptsMade: 0, maxAttempts: 3 }),
    ).rejects.toThrow();
    await expect(
      processGeneration(ctx.db, mkLlm() as never, { generationId: id, attemptsMade: 1, maxAttempts: 3 }),
    ).rejects.toThrow();
    const outcome = await processGeneration(ctx.db, mkLlm() as never, {
      generationId: id,
      attemptsMade: 2,
      maxAttempts: 3,
    });

    expect(outcome).toBe('failed');
    expect(ctx.generations.get(id)?.status).toBe('FAILED');
    expect(ctx.debits).toHaveLength(0);
    expect(ctx.slides.get(id)).toBeUndefined();
  });
});

describe('P0#2 — semantic errors never retry and never debit', () => {
  it('schema-invalid output -> FAILED/MALFORMED_OUTPUT immediately, LLM called once', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx);
    const llm = stubLlm([{ invalidSchema: true }]);

    const outcome = await processGeneration(ctx.db, llm as never, {
      generationId: id,
      attemptsMade: 0,
      maxAttempts: 3,
    });

    expect(outcome).toBe('failed');
    expect(llm.calls).toBe(1);
    expect(ctx.generations.get(id)?.status).toBe('FAILED');
    expect(ctx.generations.get(id)?.error).toBe('MALFORMED_OUTPUT');
    expect(ctx.debits).toHaveLength(0);
  });
});

describe('P0#2 — duplicate delivery and terminal states are skipped', () => {
  it('delivery while PROCESSING fresh -> skipped, LLM never called', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx, 'PROCESSING_LLM', new Date());
    const llm = stubLlm(['ok']);

    const outcome = await processGeneration(ctx.db, llm as never, {
      generationId: id,
      attemptsMade: 1,
      maxAttempts: 3,
    });

    expect(outcome).toBe('skipped');
    expect(llm.calls).toBe(0);
    expect(ctx.debits).toHaveLength(0);
  });

  it('stale PROCESSING (crashed worker) is reclaimed and processed', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx, 'PROCESSING_LLM', new Date(Date.now() - 3600_000));
    const llm = stubLlm(['ok']);

    const outcome = await processGeneration(ctx.db, llm as never, {
      generationId: id,
      attemptsMade: 1,
      maxAttempts: 3,
    });

    expect(outcome).toBe('completed');
    expect(llm.calls).toBe(1);
    expect(ctx.debits.filter((d) => d.reference === `generation:${id}`)).toHaveLength(1);
  });

  it('COMPLETED redelivery (lost ack) -> skipped, no second debit/slides/event', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx);
    const llm = stubLlm(['ok', 'ok']);

    expect(
      await processGeneration(ctx.db, llm as never, { generationId: id, attemptsMade: 0, maxAttempts: 3 }),
    ).toBe('completed');
    const outcome = await processGeneration(ctx.db, llm as never, {
      generationId: id,
      attemptsMade: 0,
      maxAttempts: 3,
    });

    expect(outcome).toBe('skipped');
    expect(llm.calls).toBe(1);
    expect(ctx.debits.filter((d) => d.reference === `generation:${id}`)).toHaveLength(1);
    expect(ctx.events.filter((e) => e.name === 'user_activated')).toHaveLength(1);
  });

  it('missing generation -> skipped without retry', async () => {
    const ctx = makeFakeDb();
    const llm = stubLlm(['ok']);
    const outcome = await processGeneration(ctx.db, llm as never, {
      generationId: 'does-not-exist',
      attemptsMade: 2,
      maxAttempts: 3,
    });
    expect(outcome).toBe('skipped');
    expect(llm.calls).toBe(0);
  });
});

describe('P0#2 — concurrency: two claimants, one owner', () => {
  it('exactly one of two concurrent atomic claims wins', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx);
    const fakeClaimDb = {
      generation: {
        updateMany: ctx.db.generation.updateMany,
        findUnique: ctx.db.generation.findUnique,
      },
    };
    const [a, b] = await Promise.all([
      claim.acquireForProcessing(fakeClaimDb as never, id),
      claim.acquireForProcessing(fakeClaimDb as never, id),
    ]);
    expect([a, b].filter((x) => x.outcome === 'claimed')).toHaveLength(1);
    expect([a, b].filter((x) => x.outcome === 'skip-busy')).toHaveLength(1);
  });

  it('two concurrent stale reclaimers: exactly one CAS wins, each gets its own exact token', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx, 'PROCESSING_LLM', new Date(1_000));
    const fakeClaimDb = {
      generation: {
        updateMany: ctx.db.generation.updateMany,
        findUnique: ctx.db.generation.findUnique,
      },
    };
    const now = 1_000 + claim.STALE_PROCESSING_MS + 1;

    const [a, b] = await Promise.all([
      claim.acquireForProcessing(fakeClaimDb as never, id, claim.STALE_PROCESSING_MS, now),
      claim.acquireForProcessing(fakeClaimDb as never, id, claim.STALE_PROCESSING_MS, now),
    ]);
    const winners = [a, b].filter((x) => x.outcome === 'claimed') as Array<{
      outcome: 'claimed';
      claimToken: string;
    }>;
    expect(winners).toHaveLength(1);
    expect([a, b].filter((x) => x.outcome === 'skip-busy')).toHaveLength(1);

    // The winner's token is the exact token persisted in the row.
    const row = ctx.generations.get(id)!;
    expect(row.status).toBe('PROCESSING_LLM');
    expect(row.claimToken).toBe(winners[0].claimToken);
  });

  it('second completion attempt is idempotent (unique violation -> no double debit)', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx);
    const llm = stubLlm(['ok', 'ok']);

    expect(
      await processGeneration(ctx.db, llm as never, { generationId: id, attemptsMade: 0, maxAttempts: 3 }),
    ).toBe('completed');
    // Accusé de réception perdu + réclamation d'une ligne obsolète : le second
    // claim réussit (PROCESSING_* vieux de 1 h), le LLM tourne à nouveau, mais
    // l'unicité du ledger (userId, type, reference) rejette le 2e débit.
    // Le test "COMPLETED redelivery" ci-dessus couvre le chemin skip-terminal.
    ctx.generations.get(id)!.status = 'PROCESSING_LLM';
    ctx.generations.get(id)!.startedAt = new Date(Date.now() - 3600_000);
    expect(
      await processGeneration(ctx.db, llm as never, { generationId: id, attemptsMade: 0, maxAttempts: 3 }),
    ).toBe('completed');
    expect(ctx.debits.filter((d) => d.reference === `generation:${id}`)).toHaveLength(1);
  });
});

describe('M007.1 — claimToken fencing', () => {
  function claimDb(ctx: ReturnType<typeof makeFakeDb>) {
    return {
      generation: {
        updateMany: ctx.db.generation.updateMany,
        findUnique: ctx.db.generation.findUnique,
      },
    };
  }

  it('old worker cannot reset a newer claim (reset is token-conditional)', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx);
    const db = claimDb(ctx);

    const first = await claim.acquireForProcessing(
      db as never,
      id,
      claim.STALE_PROCESSING_MS,
      10_000,
    );
    expect(first.outcome).toBe('claimed');
    if (first.outcome !== 'claimed') throw new Error('unreachable');

    // Make the first attempt stale, then let a second worker reclaim it.
    ctx.generations.get(id)!.startedAt = new Date(
      10_000 - claim.STALE_PROCESSING_MS - 1,
    );
    const second = await claim.acquireForProcessing(
      db as never,
      id,
      claim.STALE_PROCESSING_MS,
      20_000,
    );
    expect(second.outcome).toBe('claimed');
    if (second.outcome !== 'claimed') throw new Error('unreachable');
    expect(second.claimToken).not.toBe(first.claimToken);

    // The stale worker's reset must NOT touch the newer attempt.
    await expect(
      claim.resetForRetry(db as never, id, first.claimToken),
    ).resolves.toBe(false);
    const row = ctx.generations.get(id)!;
    expect(row.status).toBe('PROCESSING_LLM');
    expect(row.claimToken).toBe(second.claimToken);

    // The newer claim can reset itself.
    await expect(
      claim.resetForRetry(db as never, id, second.claimToken),
    ).resolves.toBe(true);
    expect(ctx.generations.get(id)!.status).toBe('QUEUED');
    expect(ctx.generations.get(id)!.claimToken).toBeNull();
  });

  it('expired worker cannot complete/debit a newer attempt whose claim replaced it', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx);

    let release!: (value: unknown) => void;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    const llm = {
      async generate() {
        return blocked;
      },
    };

    const expiredWorker = processGeneration(ctx.db, llm as never, {
      generationId: id,
      attemptsMade: 0,
      maxAttempts: 3,
    });

    // Wait until the first worker owns the row.
    const deadline = Date.now() + 2_000;
    while (!ctx.generations.get(id)?.claimToken && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const firstToken = ctx.generations.get(id)!.claimToken!;
    expect(firstToken).toBeTruthy();

    // A newer claimant reclaims the stale attempt while the first worker is
    // still waiting for its LLM response.
    ctx.generations.get(id)!.startedAt = new Date(
      Date.now() - claim.STALE_PROCESSING_MS - 1,
    );
    const newer = await claim.acquireForProcessing(claimDb(ctx) as never, id);
    expect(newer.outcome).toBe('claimed');
    if (newer.outcome !== 'claimed') throw new Error('unreachable');
    expect(newer.claimToken).not.toBe(firstToken);

    // The old worker's LLM finally resolves, but its completion CAS uses the
    // old token and must lose: no slides, no debit, no event, no state change.
    release({
      slides: validSlides(5),
      meta: { slide_count: 5, source_language: 'en' },
    });
    await expect(expiredWorker).resolves.toBe('skipped');

    const row = ctx.generations.get(id)!;
    expect(row.status).toBe('PROCESSING_LLM');
    expect(row.claimToken).toBe(newer.claimToken);
    expect(ctx.debits).toHaveLength(0);
    expect(ctx.slides.get(id)).toBeUndefined();
    expect(ctx.events).toHaveLength(0);
  });
});

describe('M007.1 — global attempt budget', () => {
  it('invalid-JSON retry gets only the remaining budget, not a fresh one', async () => {
    const ctx = makeFakeDb();
    const id = seedGeneration(ctx);
    const budgetMs = 500;
    const startedAt = Date.now();
    const starts: number[] = [];
    let abortedAt = 0;

    const llm = {
      async generate(_text: string, options?: { signal?: AbortSignal }) {
        const callIndex = starts.length;
        starts.push(Date.now() - startedAt);
        if (callIndex === 0) {
          // First call consumes most of the global budget then fails as
          // invalid JSON, forcing the single silent retry.
          await new Promise((resolve) => setTimeout(resolve, 300));
          throw new Error('Invalid JSON simulated');
        }
        return new Promise((_resolve, reject) => {
          const signal = options?.signal;
          const abort = () => {
            abortedAt = Date.now() - startedAt;
            reject(new Error('TIMEOUT'));
          };
          if (signal?.aborted) {
            abort();
            return;
          }
          signal?.addEventListener('abort', abort, { once: true });
        });
      },
    };

    const outcome = await processGeneration(ctx.db, llm as never, {
      generationId: id,
      attemptsMade: 0,
      maxAttempts: 1,
      budgetMs,
    });
    const elapsed = Date.now() - startedAt;

    expect(outcome).toBe('failed');
    expect(starts).toHaveLength(2);
    // The second call started only after the first consumed ~300ms.
    expect(starts[1]).toBeGreaterThanOrEqual(250);
    // Aborted at the global deadline (~500ms), not after another full budget
    // (~800ms = 300 + 500).
    expect(abortedAt).toBeGreaterThanOrEqual(400);
    expect(elapsed).toBeLessThan(750);
    expect(ctx.generations.get(id)?.status).toBe('FAILED');
    expect(ctx.generations.get(id)?.error).toBe('TIMEOUT');
  });
});

describe('P0#2 — retry policy units', () => {
  it('shouldRetry respects remaining attempts', () => {
    expect(claim.shouldRetry(0, 3)).toBe(true);
    expect(claim.shouldRetry(1, 3)).toBe(true);
    expect(claim.shouldRetry(2, 3)).toBe(false);
    expect(claim.shouldRetry(0, 1)).toBe(false);
  });

  it('isTransientError classifies network/timeout vs semantic', () => {
    expect(claim.isTransientError(new Error('Simulated timeout'))).toBe(true);
    expect(claim.isTransientError(new Error('TIMEOUT'))).toBe(true);
    expect(claim.isTransientError(new Error('request failed with 503'))).toBe(true);
    expect(claim.isTransientError(new Error('Invalid JSON simulated'))).toBe(false);
    expect(claim.isTransientError(new Error('schema invalid: slides'))).toBe(false);
  });
});

describe('Concurrency residual R1 — check-then-act documentation', () => {
  it('two parallel hasInProgress-style checks can both pass (known race, DB guard pending)', async () => {
    // Mirrors GenerationService.hasInProgress/hasCredits read path: a bare count
    // with no lock. Both readers observe the pre-create state.
    let rows = 0;
    const checkThenCreate = async () => {
      const seen = rows; // read
      await new Promise((r) => setTimeout(r, 5)); // interleave window
      if (seen === 0) {
        rows += 1; // create
        return 'accepted';
      }
      return 'rejected';
    };
    const [a, b] = await Promise.all([checkThenCreate(), checkThenCreate()]);
    // Documents the residual race (R1): application-level checks alone cannot
    // serialize concurrent creates. A DB-level guard is still required.
    expect([a, b]).toEqual(['accepted', 'accepted']);
  });
});

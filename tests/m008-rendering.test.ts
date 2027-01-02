// M008 — rendu PNG/PDF/ZIP, pipeline PROCESSING_RENDER, reprises, sécurité
// du stockage et de l'API, réconciliation. Aucun appel IA payant : MockProvider
// / stubs déterministes uniquement. Le vrai Puppeteer/Chromium est exercé
// quand un binaire Chrome est disponible (CI : installé explicitement).
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/slideify_test';
process.env.AUTH_SECRET = process.env.AUTH_SECRET || 'unit-test-secret-0123456789abcdef';
process.env.AI_PROVIDER = 'mock';
process.env.STORAGE_PROVIDER = 'local';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { processGeneration } = require('../apps/worker/src/processor');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const claim = require('../apps/worker/src/claim');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const renderer = require('@slideify/renderer');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { reconcileStorage } = require('../apps/worker/src/storage-reconciler');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { GenerationService } = require('../apps/api/src/generation/generation.service');

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

type GenRow = {
  id: string; userId: string; sourceText: string; status: string;
  startedAt: Date | null; claimToken: string | null;
  slideCount: number | null; error: string | null; completedAt: Date | null;
};

function validSlides(n = 5) {
  return Array.from({ length: n }, (_, i) => ({
    order: i + 1,
    title: `Titre ${i + 1} accentué`,
    body: `Corps de la slide ${i + 1} avec assez de contenu pour le rendu.`,
  }));
}

function makeFakeDb() {
  const generations = new Map<string, GenRow>();
  const slides = new Map<string, Array<{ order: number; title: string; body: string }>>();
  const outputs = new Map<string, Array<Record<string, unknown>>>();
  const debits: Array<{ userId: string; amount: number; type: string; reference: string }> = [];
  const events: Array<{ name: string; actorId: string; metadata: unknown }> = [];
  const transitions: string[][] = [];

  const recordTransition = (id: string, status?: string) => {
    if (!status) return;
    const list = transitions.find((t) => t[0] === `__${id}`) ?? [`__${id}`];
    list.push(status);
    if (!transitions.includes(list)) transitions.push(list);
  };

  const generation = {
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const g = generations.get(where.id as string);
      if (!g) return { count: 0 };
      const status = where.status as string | { in: string[] } | undefined;
      if (typeof status === 'string' && g.status !== status) return { count: 0 };
      if (status && typeof status === 'object' && !status.in.includes(g.status)) return { count: 0 };
      if (Object.prototype.hasOwnProperty.call(where, 'startedAt')) {
        const cur = g.startedAt ? g.startedAt.getTime() : null;
        const exp = where.startedAt ? (where.startedAt as Date).getTime() : null;
        if (cur !== exp) return { count: 0 };
      }
      if (Object.prototype.hasOwnProperty.call(where, 'claimToken')) {
        if ((g.claimToken ?? null) !== (where.claimToken ?? null)) return { count: 0 };
      }
      Object.assign(g, data);
      recordTransition(g.id, data.status as string | undefined);
      return { count: 1 };
    },
    findUnique: async ({ where }: { where: { id: string } }) => generations.get(where.id) ?? null,
    findFirst: async ({ where }: { where: { id?: string; userId?: string } }) => {
      for (const g of generations.values()) {
        if (where.id && g.id !== where.id) continue;
        if (where.userId && g.userId !== where.userId) continue;
        return g;
      }
      return null;
    },
    findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
      [...generations.values()].filter((g) => where.id.in.includes(g.id)),
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const g = generations.get(where.id);
      if (!g) throw new Error('Record not found');
      Object.assign(g, data);
      return g;
    },
  };

  const slide = {
    count: async ({ where }: { where: { generationId: string } }) => (slides.get(where.generationId) ?? []).length,
    findMany: async ({ where }: { where: { generationId: string } }) =>
      [...(slides.get(where.generationId) ?? [])].sort((a, b) => a.order - b.order),
    deleteMany: async ({ where }: { where: { generationId: string } }) => {
      slides.delete(where.generationId);
      return { count: 0 };
    },
    createMany: async ({ data }: { data: Array<{ generationId: string; order: number; title: string; body: string }> }) => {
      for (const s of data) {
        const list = slides.get(s.generationId) ?? [];
        if (list.some((x) => x.order === s.order)) throw new Error('Unique constraint Slide');
        list.push({ order: s.order, title: s.title, body: s.body });
        slides.set(s.generationId, list);
      }
      return { count: data.length };
    },
  };

  const output = {
    count: async ({ where }: { where: { generationId: string } }) => (outputs.get(where.generationId) ?? []).length,
    createMany: async ({ data, skipDuplicates }: { data: Array<Record<string, unknown> & { generationId: string; format: string; slideOrder?: number | null }>; skipDuplicates?: boolean }) => {
      for (const row of data) {
        const list = outputs.get(row.generationId) ?? [];
        const clash = list.some((o) => o.format === row.format && (row.format === 'PNG' ? o.slideOrder === row.slideOrder : true));
        if (clash) {
          if (skipDuplicates) continue;
          throw new Error('Unique constraint Output');
        }
        list.push({ ...row, id: `out_${row.generationId}_${row.format}_${row.slideOrder ?? ''}` });
        outputs.set(row.generationId, list);
      }
      return { count: data.length };
    },
    findMany: async () => [...outputs.values()].flat(),
    updateMany: async ({ where, data }: { where: { id?: string }; data: Record<string, unknown> }) => {
      let count = 0;
      for (const list of outputs.values()) {
        for (const o of list) {
          if (o.id === where.id) { Object.assign(o, data); count += 1; }
        }
      }
      return { count };
    },
  };

  const creditTransaction = {
    findFirst: async ({ where }: { where: { userId?: string; type?: string; reference?: string } }) =>
      debits.find((d) => (where.userId === undefined || d.userId === where.userId) && (where.type === undefined || d.type === where.type) && (where.reference === undefined || d.reference === where.reference)) ?? null,
    aggregate: async ({ where }: { where: { userId: string } }) => ({
      _sum: { amount: debits.filter((d) => d.userId === where.userId).reduce((s, d) => s + d.amount, 3) },
    }),
    create: async ({ data }: { data: { userId: string; amount: number; type: string; reference: string } }) => {
      if (debits.some((x) => x.userId === data.userId && x.type === data.type && x.reference === data.reference)) {
        const err = new Error('Unique constraint failed on the fields: (`userId`,`type`,`reference`)') as Error & { code?: string; meta?: { target?: string[] } };
        err.code = 'P2002';
        err.meta = { target: ['userId', 'type', 'reference'] };
        throw err;
      }
      debits.push(data);
      return data;
    },
  };

  const generationEvent = {
    findFirst: async ({ where }: { where: { actorId: string; name: string } }) =>
      events.find((e) => e.actorId === where.actorId && e.name === where.name) ?? null,
    createMany: async ({ data, skipDuplicates }: { data: Array<{ name: string; actorId: string; metadata: unknown }>; skipDuplicates?: boolean }) => {
      for (const row of data) {
        if (skipDuplicates && events.some((e) => e.actorId === row.actorId && e.name === row.name)) continue;
        events.push(row);
      }
      return { count: data.length };
    },
  };

  const takeSnapshot = () => ({
    gens: new Map([...generations.entries()].map(([k, v]) => [k, { ...v }] as const)),
    slides: new Map([...slides.entries()].map(([k, v]) => [k, v.map((s) => ({ ...s }))] as const)),
    outputs: new Map([...outputs.entries()].map(([k, v]) => [k, v.map((o) => ({ ...o }))] as const)),
    debits: [...debits],
    events: [...events],
  });
  const restore = (snap: ReturnType<typeof takeSnapshot>) => {
    generations.clear(); for (const [k, v] of snap.gens) generations.set(k, v);
    slides.clear(); for (const [k, v] of snap.slides) slides.set(k, v);
    outputs.clear(); for (const [k, v] of snap.outputs) outputs.set(k, v);
    debits.length = 0; debits.push(...snap.debits);
    events.length = 0; events.push(...snap.events);
  };

  const db = {
    generation, slide, output, creditTransaction, generationEvent,
    $queryRawUnsafe: async () => [],
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const snap = takeSnapshot();
      try {
        return await fn({ generation, slide, output, creditTransaction, generationEvent, $queryRawUnsafe: db.$queryRawUnsafe });
      } catch (e) {
        restore(snap);
        throw e;
      }
    },
  };

  return { db: db as never, generations, slides, outputs, debits, events, transitions, generation, slide, output };
}

function seed(ctx: ReturnType<typeof makeFakeDb>, id = 'gen_m008_1') {
  ctx.generations.set(id, {
    id, userId: 'user_1', sourceText: 'word '.repeat(120).trim(), status: 'QUEUED',
    startedAt: null, claimToken: null, slideCount: null, error: null, completedAt: null,
  });
  return id;
}

function stubLlm(n = 5) {
  const state = { calls: 0 };
  return {
    get calls() { return state.calls; },
    async generate() {
      state.calls += 1;
      return { slides: validSlides(n), meta: { slide_count: n, source_language: 'fr' } };
    },
  };
}

function fakeStorage() {
  const objects = new Map<string, { data: Buffer; updatedAt: Date }>();
  const state = { failOn: null as ((key: string) => boolean) | null };
  return {
    objects,
    state,
    async upload(key: string, buffer: Buffer) {
      if (state.failOn && state.failOn(key)) throw new Error('STORAGE_ERROR upload failed');
      objects.set(key, { data: buffer, updatedAt: new Date() });
    },
    async getSignedUrl() { return 'unused'; },
    async getObject(key: string) { return objects.get(key)?.data ?? null; },
    async exists(key: string) { return objects.has(key); },
    async delete(key: string) { objects.delete(key); },
    async list(prefix: string) {
      return [...objects.entries()]
        .filter(([k]) => !prefix || k.startsWith(prefix))
        .map(([key, v]) => ({ key, updatedAt: v.updatedAt, size: v.data.length }));
    },
  };
}

function fakeRenderer(opts: { failTimes?: number } = {}) {
  const state = { calls: 0 };
  return {
    state,
    async renderCarousel(slides: Array<{ order: number }>) {
      state.calls += 1;
      if (opts.failTimes !== undefined && state.calls <= opts.failTimes) {
        throw new Error('RENDER_ERROR simulated puppeteer failure');
      }
      return {
        pngs: slides.map((s) => Buffer.from(`PNGDATA-slide-${s.order}-${'x'.repeat(s.order * 7)}`)),
        pdf: Buffer.from('PDFDATA-carousel'),
      };
    },
  };
}

function expectedKeys(id: string, n: number): string[] {
  return [
    ...Array.from({ length: n }, (_, i) => `generations/${id}/slide-${String(i + 1).padStart(2, '0')}.png`),
    `generations/${id}/carousel.pdf`,
    `generations/${id}/carousel.zip`,
  ];
}

// ---------------------------------------------------------------------------
// B. Pipeline
// ---------------------------------------------------------------------------

describe('M008 pipeline — PROCESSING_LLM → PROCESSING_RENDER → COMPLETED', () => {
  it('happy path: artefacts, exact -1 debit, single activation, retention', async () => {
    const ctx = makeFakeDb();
    const id = seed(ctx);
    const llm = stubLlm(5);
    const rend = fakeRenderer();
    const storage = fakeStorage();

    const outcome = await processGeneration(ctx.db, llm, { generationId: id, attemptsMade: 0, maxAttempts: 3 }, { renderCarousel: rend.renderCarousel, storage });

    expect(outcome).toBe('completed');
    const row = ctx.generations.get(id)!;
    expect(row.status).toBe('COMPLETED');
    expect(row.slideCount).toBe(5);
    expect(row.completedAt).toBeTruthy();

    const transitionList = ctx.transitions.find((t) => t[0] === `__${id}`)!;
    expect(transitionList).toContain('PROCESSING_LLM');
    expect(transitionList).toContain('PROCESSING_RENDER');
    expect(transitionList.indexOf('PROCESSING_RENDER')).toBeLessThan(transitionList.indexOf('COMPLETED'));

    const rows = ctx.outputs.get(id)!;
    expect(rows).toHaveLength(7);
    const pngRows = rows.filter((r) => r.format === 'PNG');
    expect(pngRows.map((r) => r.slideOrder).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(rows.filter((r) => r.format === 'ZIP')).toHaveLength(1);
    expect(rows.filter((r) => r.format === 'PDF')).toHaveLength(1);
    for (const r of rows) {
      expect(r.available).toBe(true);
      expect(r.url ?? null).toBeNull();
      expect(typeof r.storageKey).toBe('string');
      expect(new Date(r.expiresAt as Date).getTime()).toBeGreaterThan(Date.now() + 89 * 86400_000);
      expect(storage.objects.get(r.storageKey as string)?.data.length).toBe(r.size);
    }
    expect([...storage.objects.keys()].sort()).toEqual(expectedKeys(id, 5).sort());

    expect(ctx.debits).toHaveLength(1);
    expect(ctx.debits[0]).toMatchObject({ amount: -1, type: 'GENERATION_DEBIT', reference: `generation:${id}` });
    expect(ctx.events.filter((e) => e.name === 'user_activated')).toHaveLength(1);
    // ZIP contains exactly the 5 PNG buffers.
    const zipRow = rows.find((r) => r.format === 'ZIP')!;
    const zip = storage.objects.get(zipRow.storageKey as string)!.data;
    expect(zip.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  });

  it('render failure exhausted → FAILED/RENDER_ERROR, no debit, slides kept for inspection', async () => {
    const ctx = makeFakeDb();
    const id = seed(ctx);
    const storage = fakeStorage();
    const rend = fakeRenderer({ failTimes: 99 });

    const outcome = await processGeneration(ctx.db, stubLlm(), { generationId: id, attemptsMade: 2, maxAttempts: 3 }, { renderCarousel: rend.renderCarousel, storage });

    expect(outcome).toBe('failed');
    expect(ctx.generations.get(id)?.status).toBe('FAILED');
    expect(ctx.generations.get(id)?.error).toBe('RENDER_ERROR');
    expect(ctx.debits).toHaveLength(0);
    expect(ctx.outputs.get(id) ?? []).toHaveLength(0);
    expect(storage.objects.size).toBe(0);
  });

  it('storage failure exhausted → FAILED/STORAGE_ERROR, no debit, no COMPLETED', async () => {
    const ctx = makeFakeDb();
    const id = seed(ctx);
    const storage = fakeStorage();
    storage.state.failOn = () => true;

    const outcome = await processGeneration(ctx.db, stubLlm(), { generationId: id, attemptsMade: 2, maxAttempts: 3 }, { renderCarousel: fakeRenderer().renderCarousel, storage });

    expect(outcome).toBe('failed');
    expect(ctx.generations.get(id)?.error).toBe('STORAGE_ERROR');
    expect(ctx.debits).toHaveLength(0);
    expect(ctx.generations.get(id)?.status).not.toBe('COMPLETED');
  });
});

describe('M008 reprises — jamais de second appel LLM, jamais de doublon', () => {
  it('render error → BullMQ retry resumes from persisted slides, LLM called once', async () => {
    const ctx = makeFakeDb();
    const id = seed(ctx);
    const llm = stubLlm(5);
    const storage = fakeStorage();
    const failing = fakeRenderer({ failTimes: 1 });

    await expect(
      processGeneration(ctx.db, llm, { generationId: id, attemptsMade: 0, maxAttempts: 3 }, { renderCarousel: failing.renderCarousel, storage }),
    ).rejects.toThrow(/RENDER_ERROR/);
    expect(ctx.generations.get(id)?.status).toBe('QUEUED');
    expect(ctx.slides.get(id)).toHaveLength(5); // Transaction A persisted
    expect(ctx.debits).toHaveLength(0);
    expect(ctx.outputs.get(id) ?? []).toHaveLength(0);

    const good = fakeRenderer();
    const outcome = await processGeneration(ctx.db, llm, { generationId: id, attemptsMade: 1, maxAttempts: 3 }, { renderCarousel: good.renderCarousel, storage });

    expect(outcome).toBe('completed');
    expect(llm.calls).toBe(1); // le LLM n'a jamais été rappelé
    expect(ctx.slides.get(id)).toHaveLength(5); // pas de doublon
    expect(ctx.debits).toHaveLength(1);
    expect(ctx.events.filter((e) => e.name === 'user_activated')).toHaveLength(1);
    expect([...storage.objects.keys()].sort()).toEqual(expectedKeys(id, 5).sort());
  });

  it('partial upload (PDF fails) → resume overwrites same deterministic keys', async () => {
    const ctx = makeFakeDb();
    const id = seed(ctx);
    const llm = stubLlm(5);
    const storage = fakeStorage();
    storage.state.failOn = (key) => key.endsWith('carousel.pdf');

    await expect(
      processGeneration(ctx.db, llm, { generationId: id, attemptsMade: 0, maxAttempts: 3 }, { renderCarousel: fakeRenderer().renderCarousel, storage }),
    ).rejects.toThrow(/STORAGE_ERROR/);
    expect(storage.objects.size).toBe(5); // PNG uploaded, PDF/ZIP missing
    expect(ctx.debits).toHaveLength(0);

    storage.state.failOn = null;
    const outcome = await processGeneration(ctx.db, llm, { generationId: id, attemptsMade: 1, maxAttempts: 3 }, { renderCarousel: fakeRenderer().renderCarousel, storage });

    expect(outcome).toBe('completed');
    expect(llm.calls).toBe(1);
    expect([...storage.objects.keys()].sort()).toEqual(expectedKeys(id, 5).sort());
    expect(ctx.outputs.get(id)).toHaveLength(7);
    expect(ctx.debits).toHaveLength(1);
  });

  it('stale worker cannot complete a generation resumed by a newer worker', async () => {
    const ctx = makeFakeDb();
    const id = seed(ctx);
    const llmA = stubLlm(5);
    const llmB = stubLlm(5);
    const storage = fakeStorage();

    let release!: (v: { pngs: Buffer[]; pdf: Buffer }) => void;
    const blocked = new Promise<{ pngs: Buffer[]; pdf: Buffer }>((r) => { release = r; });
    const blockingRenderer = { async renderCarousel() { return blocked; } };

    const workerA = processGeneration(ctx.db, llmA, { generationId: id, attemptsMade: 0, maxAttempts: 3 }, { renderCarousel: blockingRenderer.renderCarousel, storage });

    // Wait until A is in PROCESSING_RENDER (slides persisted, blocked in render).
    const deadline = Date.now() + 5000;
    while (ctx.generations.get(id)?.status !== 'PROCESSING_RENDER' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(ctx.generations.get(id)?.status).toBe('PROCESSING_RENDER');
    expect(ctx.slides.get(id)).toHaveLength(5);

    // Make A stale; worker B reclaims with a fresh fencing token and resumes.
    ctx.generations.get(id)!.startedAt = new Date(Date.now() - claim.STALE_PROCESSING_MS - 1);
    const outcomeB = await processGeneration(ctx.db, llmB, { generationId: id, attemptsMade: 1, maxAttempts: 3 }, { renderCarousel: fakeRenderer().renderCarousel, storage });
    expect(outcomeB).toBe('completed');
    expect(llmB.calls).toBe(0); // B resumed at render, no LLM call

    const tokenAfterB = ctx.generations.get(id)!.claimToken;
    release({ pngs: validSlides(5).map((s) => Buffer.from(`A-${s.order}`)), pdf: Buffer.from('A-pdf') });
    await workerA; // stale worker finishes its render but must lose the CAS

    expect(llmA.calls).toBe(1);
    expect(ctx.generations.get(id)?.status).toBe('COMPLETED');
    expect(ctx.generations.get(id)?.claimToken).toBe(tokenAfterB);
    expect(ctx.debits).toHaveLength(1);
    expect(ctx.events.filter((e) => e.name === 'user_activated')).toHaveLength(1);
    expect(ctx.outputs.get(id)).toHaveLength(7);
    expect([...storage.objects.keys()].sort()).toEqual(expectedKeys(id, 5).sort());
  });
});

// ---------------------------------------------------------------------------
// D. Sécurité HTML + stockage local
// ---------------------------------------------------------------------------

describe('M008 HTML escaping', () => {
  it('title and body are escaped everywhere, including <title>', () => {
    const html = renderer.buildSlidesHtml([
      { order: 1, title: '</title><script>alert(1)</script>', body: '<img src=x onerror=alert(2)> & "quotes"' },
      { order: 2, title: 'Normal', body: 'Corps' },
    ]);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x onerror=');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;img');
    expect(html).toContain('&amp;');
  });
});

describe('M008 PNG/PDF presentation context — real total, concluding style only on last slide', () => {
  const sectionsOf = (html: string): string[] => html.match(/<section[\s\S]*?<\/section>/g) ?? [];
  const countersOf = (html: string): string[] =>
    [...html.matchAll(/<span class="counter">([^<]+)<\/span>/g)].map((m) => m[1].trim());

  it.each([6, 10])('carousel of %i slides: full document counters 1/%i … %i/%i, conclusion style only on last', (n) => {
    const slides = Array.from({ length: n }, (_, i) => ({
      order: i + 1,
      title: `Slide ${i + 1}`,
      body: `Body ${i + 1}`,
    }));
    const html = renderer.buildSlidesHtml(slides);
    const sections = sectionsOf(html);

    expect(sections).toHaveLength(n);
    expect(countersOf(html)).toEqual(Array.from({ length: n }, (_, i) => `${i + 1} / ${n}`));
    sections.forEach((section, i) => {
      if (i === n - 1) {
        expect(section).toContain('slide--last');
      } else {
        expect(section).not.toContain('slide--last');
      }
    });
    expect(html.match(/slide--last/g)).toHaveLength(1 + 2); // class attr + 2 CSS rules (.slide--last .accent / .kicker)
  });

  it('individual PNG documents (single section) carry the REAL carousel total, identical to the PDF sections', () => {
    for (const n of [6, 10]) {
      const slides = Array.from({ length: n }, (_, i) => ({
        order: i + 1,
        title: `Titre ${i + 1}`,
        body: `Corps ${i + 1} avec accents éèê.`,
      }));
      const fullSections = sectionsOf(renderer.buildSlidesHtml(slides));

      slides.forEach((slide, i) => {
        // Exactly what renderCarousel() does for each PNG.
        const single = renderer.buildSlidesHtml([slide], n);
        const singleSections = sectionsOf(single);
        expect(singleSections).toHaveLength(1);
        // Same presentation context as the corresponding PDF page section.
        expect(singleSections[0]).toBe(fullSections[i]);
        expect(countersOf(single)).toEqual([`${i + 1} / ${n}`]);
        if (i === n - 1) {
          expect(singleSections[0]).toContain('slide--last');
        } else {
          expect(singleSections[0]).not.toContain('slide--last');
        }
      });
      // Regression guard for the P1 finding: without the real total, slide 1
      // of a single-section document was wrongly styled as the last slide.
      expect(sectionsOf(renderer.buildSlidesHtml([slides[0]], n))[0]).not.toContain('slide--last');
      expect(countersOf(renderer.buildSlidesHtml([slides[0]], n))).toEqual([`1 / ${n}`]);
    }
  });
});

describe('M008 local storage — traversal-proof', () => {
  it('roundtrip works and malicious keys are rejected without escaping', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slideify-storage-'));
    try {
      const storage = new renderer.LocalStorageAdapter(dir);
      await storage.upload('generations/g1/slide-01.png', Buffer.from('hello'), 'image/png');
      expect((await storage.getObject('generations/g1/slide-01.png'))?.toString()).toBe('hello');
      expect(await storage.exists('generations/g1/slide-01.png')).toBe(true);
      expect(await storage.getObject('generations/g1/missing.png')).toBeNull();
      const listed = await storage.list('generations/');
      expect(listed.map((o: { key: string }) => o.key)).toEqual(['generations/g1/slide-01.png']);

      const signed = await storage.getSignedUrl('generations/g1/slide-01.png');
      expect(signed).not.toContain(dir);
      expect(signed).not.toContain('..');

      for (const bad of ['../evil.png', 'generations/../../evil.png', '/etc/passwd', 'a\\b.png', '', 'generations//slide-01.png']) {
        await expect(storage.upload(bad, Buffer.from('x'), 'image/png')).rejects.toThrow(/Invalid storage key/);
        await expect(storage.getObject(bad)).rejects.toThrow(/Invalid storage key/);
      }
      expect(fs.existsSync(path.join(path.dirname(dir), 'evil.png'))).toBe(false);
      expect(fs.existsSync(path.resolve(dir, '..', 'evil.png'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deterministic keys', () => {
    expect(renderer.generationStorageKeys('gen1', 3)).toEqual({
      pngs: [
        { order: 1, key: 'generations/gen1/slide-01.png' },
        { order: 2, key: 'generations/gen1/slide-02.png' },
        { order: 3, key: 'generations/gen1/slide-03.png' },
      ],
      pdfKey: 'generations/gen1/carousel.pdf',
      zipKey: 'generations/gen1/carousel.zip',
    });
    expect(() => renderer.generationStorageKeys('../evil', 1)).toThrow(/Invalid generationId/);
  });
});

// ---------------------------------------------------------------------------
// Supabase adapter (HTTP simulé)
// ---------------------------------------------------------------------------

describe('M008 Supabase storage adapter — simulated HTTP, no real key', () => {
  function fakeFetch(responses: Array<{ status: number; json?: unknown; body?: ArrayBuffer }>) {
    const calls: Array<{ url: string; init: { method?: string; headers?: Record<string, string>; body?: unknown } }> = [];
    let i = 0;
    const fetchFn = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
      calls.push({ url, init: init ?? {} });
      const r = responses[Math.min(i, responses.length - 1)];
      i += 1;
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        json: async () => r.json ?? {},
        arrayBuffer: async () => r.body ?? new ArrayBuffer(0),
      };
    };
    return { fetchFn, calls };
  }

  it('upload upserts, sign mints, getObject 404 → null, delete/list work', async () => {
    const { fetchFn, calls } = fakeFetch([
      { status: 200 }, // upload
      { status: 200, json: { signedURL: '/object/sign/bucket/generations/g1/carousel.pdf?token=abc' } }, // sign
      { status: 404 }, // getObject 404
      { status: 200 }, // delete
      { status: 200, json: [{ name: 'carousel.pdf', updated_at: '2026-01-01T00:00:00Z', metadata: { size: 42 } }] }, // list
    ]);
    const adapter = new renderer.SupabaseStorageAdapter({
      url: 'https://proj.supabase.co/', serviceRoleKey: 'service-role-secret', bucket: 'slideify-outputs', fetchFn,
    });

    await adapter.upload('generations/g1/carousel.pdf', Buffer.from('pdf'), 'application/pdf');
    expect(calls[0].url).toBe('https://proj.supabase.co/storage/v1/object/slideify-outputs/generations/g1/carousel.pdf');
    expect(calls[0].init.method).toBe('PUT');
    expect(calls[0].init.headers?.['x-upsert']).toBe('true');
    expect(calls[0].init.headers?.Authorization).toBe('Bearer service-role-secret');

    const signed = await adapter.getSignedUrl('generations/g1/carousel.pdf', 3600);
    expect(signed).toContain('token=abc');
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ expiresIn: 3600 });

    expect(await adapter.getObject('generations/g1/missing.pdf')).toBeNull();

    await adapter.delete('generations/g1/carousel.pdf');
    expect(calls[3].init.method).toBe('DELETE');

    const listed = await adapter.list('generations/g1');
    expect(listed).toEqual([{ key: 'generations/g1/carousel.pdf', updatedAt: new Date('2026-01-01T00:00:00Z'), size: 42 }]);
  });

  it('explicitly configured but incomplete Supabase → startup failure, no local fallback', () => {
    expect(() => renderer.createStorageAdapter({ provider: 'supabase' })).toThrow(/refusing to fall back/);
    expect(() => new renderer.SupabaseStorageAdapter({ url: '', serviceRoleKey: '', bucket: '' })).toThrow(/requires/);
  });
});

// ---------------------------------------------------------------------------
// E. Réconciliateur
// ---------------------------------------------------------------------------

describe('M008 storage reconciler', () => {
  function setup() {
    const now = new Date('2026-06-01T12:00:00Z');
    const old = new Date(now.getTime() - 3 * 3600_000);
    const recent = new Date(now.getTime() - 5 * 60_000);
    const generations = new Map<string, { id: string; status: string }>([
      ['gen_failed', { id: 'gen_failed', status: 'FAILED' }],
      ['gen_active', { id: 'gen_active', status: 'PROCESSING_RENDER' }],
      ['gen_done', { id: 'gen_done', status: 'COMPLETED' }],
    ]);
    type Out = { id: string; generationId: string; storageKey: string | null; expiresAt: Date | null; available: boolean };
    const outputs: Out[] = [
      { id: 'o_live', generationId: 'gen_done', storageKey: 'generations/gen_done/slide-01.png', expiresAt: new Date(now.getTime() + 86400_000), available: true },
      { id: 'o_expired', generationId: 'gen_done', storageKey: 'generations/gen_done/carousel.pdf', expiresAt: new Date(now.getTime() - 1000), available: true },
      { id: 'o_missing', generationId: 'gen_done', storageKey: 'generations/gen_done/carousel.zip', expiresAt: new Date(now.getTime() + 86400_000), available: true },
    ];
    const objects = new Map<string, { data: Buffer; updatedAt: Date }>([
      ['generations/gen_failed/slide-01.png', { data: Buffer.from('x'), updatedAt: old }],
      ['generations/ghost/slide-01.png', { data: Buffer.from('x'), updatedAt: old }],
      ['generations/gen_active/slide-01.png', { data: Buffer.from('x'), updatedAt: old }],
      ['generations/gen_failed/recent.png', { data: Buffer.from('x'), updatedAt: recent }],
      ['generations/gen_done/slide-01.png', { data: Buffer.from('x'), updatedAt: old }],
      ['generations/gen_done/carousel.pdf', { data: Buffer.from('x'), updatedAt: old }],
      ['generations/gen_done/no-output-row.png', { data: Buffer.from('x'), updatedAt: old }],
    ]);
    const storage = {
      kind: 'local',
      async upload() { /* noop */ },
      async getSignedUrl() { return 'unused'; },
      async getObject(k: string) { return objects.get(k)?.data ?? null; },
      async exists(k: string) { return objects.has(k); },
      async delete(k: string) { objects.delete(k); },
      async list(prefix: string) {
        return [...objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, updatedAt: v.updatedAt, size: v.data.length }));
      },
    };
    const db = {
      generation: {
        findUnique: async ({ where }: { where: { id: string } }) => generations.get(where.id) ?? null,
        findMany: async ({ where }: { where: { id: { in: string[] } } }) => [...generations.values()].filter((g) => where.id.in.includes(g.id)),
      },
      output: {
        findMany: async () => outputs.filter((o) => o.available),
        updateMany: async ({ where, data }: { where: { id?: string }; data: { available: boolean } }) => {
          let count = 0;
          for (const o of outputs) if (o.id === where.id) { o.available = data.available; count += 1; }
          return { count };
        },
      },
    };
    return { now, generations, outputs, objects, storage, db };
  }

  it('deletes orphans after grace, expires, marks missing, never touches active/recent, idempotent', async () => {
    const s = setup();
    const summary = await reconcileStorage(s.db, s.storage, { now: s.now });

    expect(objectsHas(s.objects, 'generations/gen_failed/slide-01.png')).toBe(false); // FAILED gen orphan
    expect(objectsHas(s.objects, 'generations/ghost/slide-01.png')).toBe(false); // missing generation
    expect(objectsHas(s.objects, 'generations/gen_done/no-output-row.png')).toBe(false); // no Output row
    expect(objectsHas(s.objects, 'generations/gen_done/carousel.pdf')).toBe(false); // expired retention
    expect(objectsHas(s.objects, 'generations/gen_active/slide-01.png')).toBe(true); // non-terminal: never
    expect(objectsHas(s.objects, 'generations/gen_failed/recent.png')).toBe(true); // within grace
    expect(objectsHas(s.objects, 'generations/gen_done/slide-01.png')).toBe(true); // live artefact

    const byId = (id: string) => s.outputs.find((o) => o.id === id)!;
    expect(byId('o_live').available).toBe(true);
    expect(byId('o_expired').available).toBe(false);
    expect(byId('o_missing').available).toBe(false); // object absent
    expect(summary.expiredOutputs).toBe(1);
    expect(summary.missingOutputsMarked).toBe(1);
    expect(summary.orphanObjectsDeleted).toBeGreaterThanOrEqual(3);

    const second = await reconcileStorage(s.db, s.storage, { now: s.now });
    expect(second.orphanObjectsDeleted).toBe(0);
    expect(second.expiredOutputs).toBe(0);
    expect(second.missingOutputsMarked).toBe(0);
    expect(objectsHas(s.objects, 'generations/gen_done/slide-01.png')).toBe(true);
  });

  function objectsHas(map: Map<string, unknown>, key: string) { return map.has(key); }
});

// ---------------------------------------------------------------------------
// D (API). Propriété, expiration, aucun secret exposé
// ---------------------------------------------------------------------------

describe('M008 API outputs — ownership & secrecy', () => {
  function setupApi() {
    const future = new Date(Date.now() + 86400_000);
    const past = new Date(Date.now() - 1000);
    const objects = new Map<string, Buffer>([
      ['generations/gen_1/slide-01.png', Buffer.from('PNGONE')],
    ]);
    const storage = {
      kind: 'local',
      async upload() { /* noop */ },
      async getSignedUrl() { return 'should-not-be-used-locally'; },
      async getObject(k: string) { return objects.get(k) ?? null; },
      async exists(k: string) { return objects.has(k); },
      async delete() { /* noop */ },
      async list() { return []; },
    };
    const outRows = [
      { id: 'out_png', generationId: 'gen_1', format: 'PNG', storageKey: 'generations/gen_1/slide-01.png', slideOrder: 1, expiresAt: future, size: 6, available: true, createdAt: new Date() },
      { id: 'out_pdf', generationId: 'gen_1', format: 'PDF', storageKey: 'generations/gen_1/carousel.pdf', slideOrder: null, expiresAt: past, size: 10, available: true, createdAt: new Date() },
      { id: 'out_zip', generationId: 'gen_1', format: 'ZIP', storageKey: 'generations/gen_1/carousel.zip', slideOrder: null, expiresAt: future, size: 10, available: false, createdAt: new Date() },
    ];
    const generations = new Map([
      ['gen_1', { id: 'gen_1', userId: 'user_1', status: 'COMPLETED', slideCount: 1, error: null, createdAt: new Date(), completedAt: new Date(), sourceText: 'secret-source' }],
    ]);
    const prisma = {
      generation: {
        findFirst: async ({ where }: { where: { id: string; userId: string } }) => {
          const g = generations.get(where.id);
          if (!g || g.userId !== where.userId) return null;
          return { ...g, outputs: outRows };
        },
        findMany: async () => [...generations.values()].map((g) => ({
          ...g,
          outputs: outRows,
          slides: [{ title: 'Titre' }],
        })),
      },
      output: {
        findFirst: async ({ where }: { where: { id: string; generationId: string } }) =>
          outRows.find((o) => o.id === where.id && o.generationId === where.generationId) ?? null,
        updateMany: async ({ where, data }: { where: { id: string }; data: { available: boolean } }) => {
          const o = outRows.find((x) => x.id === where.id);
          if (o) o.available = data.available;
          return { count: o ? 1 : 0 };
        },
      },
    };
    const service = new GenerationService(prisma, {}, storage);
    return { service, outRows };
  }

  const errorCode = (e: unknown) => (e as { getResponse?: () => { code?: string } }).getResponse?.().code;

  it('owner lists outputs without storageKey/secret; download streams', async () => {
    const { service } = setupApi();
    const listed = await service.listOutputs('gen_1', 'user_1');
    const json = JSON.stringify(listed);
    expect(json).not.toContain('generations/gen_1/slide-01.png');
    expect(json).not.toContain('generations/gen_1/carousel');
    expect(json).not.toContain('storageKey');
    expect(json).not.toContain('secret-source');
    const png = listed.outputs.find((o: { id: string }) => o.id === 'out_png');
    expect(png.available).toBe(true);
    expect(png.downloadUrl).toBe('/api/generations/gen_1/outputs/out_png/download');
    expect(listed.outputs.find((o: { id: string }) => o.id === 'out_pdf').available).toBe(false);
    expect(listed.outputs.find((o: { id: string }) => o.id === 'out_pdf').expired).toBe(true);

    const dl = await service.getOutputForDownload('gen_1', 'out_png', 'user_1');
    expect(dl.kind).toBe('stream');
    expect(dl.buffer.toString()).toBe('PNGONE');
    expect(dl.fileName).toBe('slide-01.png');
    expect(dl.contentType).toBe('image/png');
  });

  it("another user (or unknown id) gets the same NOT_FOUND; expired/unavailable are explicit", async () => {
    const { service } = setupApi();

    let crossErr: unknown; let missingErr: unknown;
    try { await service.listOutputs('gen_1', 'user_2'); } catch (e) { crossErr = e; }
    try { await service.listOutputs('nope', 'user_1'); } catch (e) { missingErr = e; }
    expect(errorCode(crossErr)).toBe('NOT_FOUND');
    expect(errorCode(missingErr)).toBe('NOT_FOUND');

    let dlErr: unknown;
    try { await service.getOutputForDownload('gen_1', 'out_png', 'user_2'); } catch (e) { dlErr = e; }
    expect(errorCode(dlErr)).toBe('NOT_FOUND');

    let expiredErr: unknown;
    try { await service.getOutputForDownload('gen_1', 'out_pdf', 'user_1'); } catch (e) { expiredErr = e; }
    expect(errorCode(expiredErr)).toBe('FILE_EXPIRED');

    let unavailableErr: unknown;
    try { await service.getOutputForDownload('gen_1', 'out_zip', 'user_1'); } catch (e) { unavailableErr = e; }
    expect(errorCode(unavailableErr)).toBe('FILE_UNAVAILABLE');
  });

  it('history reflects real output state (expired/missing ≠ available)', async () => {
    const { service } = setupApi();
    const history = await service.history('user_1');
    // PNG exists → available; the expired PDF does not poison the flag.
    expect(history[0].filesAvailable).toBe(true);
    expect(history[0]).not.toHaveProperty('sourceText');
  });
});

// ---------------------------------------------------------------------------
// A. Rendu réel Puppeteer/Chromium
// ---------------------------------------------------------------------------

function chromeAvailable(): boolean {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
  ].filter(Boolean) as string[];
  if (candidates.some((c) => fs.existsSync(c))) return true;
  try {
    const { createRequire } = require('node:module');
    const req = createRequire(path.join(__dirname, '..', 'packages/renderer/package.json'));
    const puppeteer = req('puppeteer');
    return fs.existsSync(puppeteer.executablePath());
  } catch {
    return false;
  }
}

/** Independent ZIP reader (central directory) — not the writer under test. */
function readZipEntries(buf: Buffer): Array<{ name: string; data: Buffer }> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('EOCD not found');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries: Array<{ name: string; data: Buffer }> = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error('bad central header');
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('bad local header');
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    entries.push({ name, data: buf.subarray(dataStart, dataStart + compressedSize) });
    expect(method).toBe(0);
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

const realDescribe = chromeAvailable() ? describe : describe.skip;
if (!chromeAvailable()) {
  // Visible in CI logs: the integration job installs Chromium explicitly.
  console.warn('[m008] Chrome/Chromium not found — real rendering tests SKIPPED (local only)');
}

realDescribe('M008 real rendering — Puppeteer/Chromium 1080x1350, PDF 4:5, ZIP', () => {
  const slides = [
    { order: 1, title: 'Bienvenue dans Slideify', body: 'Transformez un long texte en carrousel prêt à publier, en quelques secondes.' },
    { order: 2, title: 'Un titre <b>accentué</b> & dangereux', body: 'Contenu FR avec des accents : café, résumé, déjà vu. <script>alert(1)</script>' },
    { order: 3, title: 'English slide works too', body: 'The same template renders French and English content without any external asset.' },
    { order: 4, title: 'Lisibilité mobile', body: 'Une hiérarchie typographique nette, pensée pour être lue sur un téléphone.' },
    { order: 5, title: 'Des marges équilibrées', body: 'Aucun débordement, aucun chevauchement : le texte reste dans le canevas 1080×1350.' },
    { order: 6, title: 'Merci de votre lecture', body: 'Enregistrez ce carrousel et partagez-le dès maintenant.' },
  ];

  it('PNG exact 1080x1350, PDF N pages 4:5, ZIP exactly N PNG', async () => {
    const rendered = await renderer.renderCarousel(slides);

    expect(rendered.pngs).toHaveLength(6);
    for (const png of rendered.pngs) {
      const dims = renderer.getPngDimensions(png);
      expect(dims).toEqual({ width: 1080, height: 1350 });
    }

    const info = renderer.getPdfInfo(rendered.pdf);
    expect(info.pages).toBe(6);
    expect(renderer.pdfHasRatio(info, 1080 / 1350)).toBe(true);

    // PNG individual documents carry the same presentation context (real
    // total X/6, conclusion style only on slide 6) as the PDF pages.
    const fullSections = renderer.buildSlidesHtml(slides).match(/<section[\s\S]*?<\/section>/g) ?? [];
    expect(fullSections).toHaveLength(6);
    slides.forEach((slide, i) => {
      const singleSections = renderer.buildSlidesHtml([slide], slides.length).match(/<section[\s\S]*?<\/section>/g) ?? [];
      expect(singleSections).toEqual([fullSections[i]]);
      expect(singleSections[0]).toContain(`<span class="counter">${i + 1} / 6</span>`);
      expect(singleSections[0].includes('slide--last')).toBe(i === 5);
    });

    const zip = renderer.createZip(rendered.pngs.map((png: Buffer, i: number) => ({ name: renderer.slideFileName(i + 1), data: png })));
    const entries = readZipEntries(zip);
    expect(entries.map((e) => e.name)).toEqual(['slide-01.png', 'slide-02.png', 'slide-03.png', 'slide-04.png', 'slide-05.png', 'slide-06.png']);
    entries.forEach((entry, i) => {
      expect(entry.data.equals(rendered.pngs[i])).toBe(true);
      expect(renderer.getPngDimensions(entry.data)).toEqual({ width: 1080, height: 1350 });
    });
  }, 120_000);

  it('10 slides render (spec bounds 5–10)', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({
      order: i + 1,
      title: `Slide numéro ${i + 1}`,
      body: `Corps de la slide ${i + 1} avec un contenu suffisant pour remplir proprement l'espace disponible.`,
    }));
    const rendered = await renderer.renderCarousel(ten);
    expect(rendered.pngs).toHaveLength(10);
    for (const png of rendered.pngs) {
      expect(renderer.getPngDimensions(png)).toEqual({ width: 1080, height: 1350 });
    }
    expect(renderer.getPdfInfo(rendered.pdf).pages).toBe(10);
  }, 180_000);
});

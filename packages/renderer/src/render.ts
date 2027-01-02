import puppeteer, { Browser } from 'puppeteer';
import type { Slide } from '@slideify/shared';
import { hasPngDimensions } from './png';
import { getPdfInfo, pdfHasRatio } from './pdf';

export const SLIDE_WIDTH = 1080;
export const SLIDE_HEIGHT = 1350;
const PAGE_RATIO = SLIDE_WIDTH / SLIDE_HEIGHT; // 4:5
const LAUNCH_TIMEOUT_MS = 30000;
const PAGE_TIMEOUT_MS = 20000;

export function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

const CSS = `
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: ${SLIDE_WIDTH}px; height: ${SLIDE_HEIGHT}px; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto,
      'Helvetica Neue', Arial, sans-serif;
    background: #101623;
    background-image: linear-gradient(160deg, #16213e 0%, #101623 55%, #0b0f1a 100%);
    color: #ffffff;
    overflow: hidden;
  }
  .slide {
    position: relative;
    width: ${SLIDE_WIDTH}px;
    height: ${SLIDE_HEIGHT}px;
    padding: 84px 88px 96px;
    display: flex;
    flex-direction: column;
    page-break-after: always;
    break-after: page;
  }
  .slide:last-child { page-break-after: auto; break-after: auto; }
  .accent { width: 96px; height: 10px; border-radius: 5px; background: #f5b84c; margin-bottom: 56px; }
  .kicker {
    font-size: 26px; font-weight: 700; letter-spacing: 4px;
    text-transform: uppercase; color: #f5b84c; margin-bottom: 40px;
  }
  .title {
    font-size: 66px; font-weight: 800; line-height: 1.16;
    letter-spacing: -0.5px; max-width: 904px; margin-bottom: 44px;
    overflow-wrap: break-word;
  }
  .body {
    font-size: 35px; line-height: 1.52; color: #d7deeb;
    max-width: 880px; overflow-wrap: break-word; white-space: pre-wrap;
  }
  .footer {
    position: absolute; left: 88px; right: 88px; bottom: 52px;
    display: flex; justify-content: space-between; align-items: center;
    font-size: 24px; color: #8b96ab;
  }
  .counter { font-weight: 700; color: #ffffff; background: rgba(255,255,255,0.12);
    border-radius: 999px; padding: 8px 22px; font-variant-numeric: tabular-nums; }
  .slide--last .accent { background: #3ecf8e; }
  .slide--last .kicker { color: #3ecf8e; }
  @page { size: ${SLIDE_WIDTH}px ${SLIDE_HEIGHT}px; margin: 0; }
`;

function slideSection(slide: Slide, total: number): string {
  const isLast = slide.order === total;
  return `
  <section class="slide${isLast ? ' slide--last' : ''}">
    <div class="accent"></div>
    <div class="kicker">Slideify</div>
    <h1 class="title">${escapeHtml(slide.title)}</h1>
    <p class="body">${escapeHtml(slide.body)}</p>
    <div class="footer">
      <span>${isLast ? 'Merci de votre lecture' : 'Slideify'}</span>
      <span class="counter">${escapeHtml(String(slide.order))} / ${escapeHtml(String(total))}</span>
    </div>
  </section>`;
}

/**
 * One self-contained HTML document holding every slide (one `.slide` section
 * per page). All user/LLM content — including the `<title>` — is escaped.
 * No external network resource is referenced.
 *
 * `total` is the REAL carousel size, independent of how many sections this
 * document contains: individual PNG rendering passes the full carousel total
 * so counters (X/N) and the concluding-slide style match the PDF exactly.
 * Defaults to `slides.length` (the PDF case, where every slide is present).
 */
export function buildSlidesHtml(slides: Slide[], total?: number): string {
  const effectiveTotal = total ?? slides.length;
  const title = slides[0] ? escapeHtml(slides[0].title) : 'Slideify';
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=${SLIDE_WIDTH}, initial-scale=1.0">
  <title>${title}</title>
  <style>${CSS}</style>
</head>
<body>
${slides.map((s) => slideSection(s, effectiveTotal)).join('\n')}
</body>
</html>`;
}

async function launchBrowser(): Promise<Browser> {
  const executablePath =
    process.env.PUPPETEER_EXECUTABLE_PATH || process.env.CHROME_PATH || undefined;
  return puppeteer.launch({
    executablePath,
    headless: true,
    timeout: LAUNCH_TIMEOUT_MS,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--font-render-hinting=none',
    ],
  });
}

export interface RenderedCarousel {
  pngs: Buffer[];
  pdf: Buffer;
}

/**
 * Renders the whole carousel in ONE browser session: one exact
 * 1080x1350 PNG per slide plus a PDF with exactly one 4:5 page per slide.
 * Every artefact is verified before being returned; any mismatch throws so
 * the caller never persists or uploads a wrong-sized file. The browser is
 * always closed, JS is disabled and no network is needed.
 */
export async function renderCarousel(slides: Slide[]): Promise<RenderedCarousel> {
  if (!Array.isArray(slides) || slides.length === 0) {
    throw new Error('renderCarousel: at least one slide is required');
  }
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(PAGE_TIMEOUT_MS);
    await page.setJavaScriptEnabled(false);
    await page.setViewport({ width: SLIDE_WIDTH, height: SLIDE_HEIGHT, deviceScaleFactor: 1 });

    const pngs: Buffer[] = [];
    for (const slide of slides) {
      // Real carousel total: counters X/N and conclusion style must match the PDF pages.
      await page.setContent(buildSlidesHtml([slide], slides.length), { waitUntil: 'load', timeout: PAGE_TIMEOUT_MS });
      const buffer = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: SLIDE_WIDTH, height: SLIDE_HEIGHT } });
      const png = Buffer.from(buffer);
      if (!hasPngDimensions(png, SLIDE_WIDTH, SLIDE_HEIGHT)) {
        throw new Error(`Rendered PNG for slide ${slide.order} is not ${SLIDE_WIDTH}x${SLIDE_HEIGHT}`);
      }
      pngs.push(png);
    }

    await page.setContent(buildSlidesHtml(slides), { waitUntil: 'load', timeout: PAGE_TIMEOUT_MS });
    const pdf = Buffer.from(
      await page.pdf({
        width: `${SLIDE_WIDTH}px`,
        height: `${SLIDE_HEIGHT}px`,
        printBackground: true,
        preferCSSPageSize: true,
        margin: { top: '0', bottom: '0', left: '0', right: '0' },
      }),
    );
    const info = getPdfInfo(pdf);
    if (info.pages !== slides.length) {
      throw new Error(`Rendered PDF has ${info.pages} page(s), expected ${slides.length}`);
    }
    if (!pdfHasRatio(info, PAGE_RATIO)) {
      throw new Error(`Rendered PDF ratio is not 4:5 (media box ${info.width}x${info.height})`);
    }

    return { pngs, pdf };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

const byOrder = (slides: Slide[]): Slide[] => [...slides].sort((a, b) => a.order - b.order);

/** Legacy entry points, kept on top of the single-browser renderer. */
export async function renderSlides(slides: Slide[]): Promise<Buffer[]> {
  return (await renderCarousel(byOrder(slides))).pngs;
}

export async function renderPDF(slides: Slide[]): Promise<Buffer> {
  return (await renderCarousel(byOrder(slides))).pdf;
}

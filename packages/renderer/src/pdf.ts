/**
 * Minimal PDF introspection: page count and first MediaBox.
 * Chromium/Puppeteer emits uncompressed page dictionaries, so counting
 * `/Type /Page` (excluding `/Pages`) is reliable for our own generated files.
 * Used as a render-time verification, never on untrusted user PDFs.
 */

export interface PdfInfo {
  pages: number;
  width: number | null;
  height: number | null;
}

export function getPdfInfo(buffer: Buffer): PdfInfo {
  const text = buffer.toString('latin1');
  const pageMatches = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? [];
  const mediaBox = text.match(/\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/);
  let width: number | null = null;
  let height: number | null = null;
  if (mediaBox) {
    width = Math.abs(parseFloat(mediaBox[3]) - parseFloat(mediaBox[1]));
    height = Math.abs(parseFloat(mediaBox[4]) - parseFloat(mediaBox[2]));
  }
  return { pages: pageMatches.length, width, height };
}

/** True when the PDF page ratio matches `expectedRatio` (width/height) within tolerance. */
export function pdfHasRatio(info: PdfInfo, expectedRatio: number, tolerance = 0.02): boolean {
  if (info.width === null || info.height === null || info.height === 0) return false;
  const ratio = info.width / info.height;
  return Math.abs(ratio - expectedRatio) <= expectedRatio * tolerance;
}

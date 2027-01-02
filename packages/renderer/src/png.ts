/** Minimal PNG header parsing (signature + IHDR), no external dependency. */

export interface PngDimensions {
  width: number;
  height: number;
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

export function getPngDimensions(buffer: Buffer): PngDimensions | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buffer[i] !== PNG_SIGNATURE[i]) return null;
  }
  const chunkType = buffer.toString('ascii', 12, 16);
  if (chunkType !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export function hasPngDimensions(buffer: Buffer, width: number, height: number): boolean {
  const dims = getPngDimensions(buffer);
  return dims !== null && dims.width === width && dims.height === height;
}

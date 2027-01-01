import { promises as fs } from 'node:fs';
import path from 'node:path';
import { config } from '@slideify/config';
import { slideFileName } from './zip';

export interface StoredObjectInfo {
  key: string;
  updatedAt: Date | null;
  size: number | null;
}

/**
 * Provider-independent private storage (M008).
 * `storageKey`s are stable, deterministic identifiers — never signed URLs.
 * `kind` lets the API decide between streaming (local) and redirecting to a
 * freshly signed URL (Supabase) without ever exposing a storageKey.
 */
export interface StorageAdapter {
  readonly kind: 'local' | 'supabase';
  upload(key: string, buffer: Buffer, contentType: string): Promise<void>;
  getSignedUrl(key: string, expiresInSeconds?: number): Promise<string>;
  getObject(key: string): Promise<Buffer | null>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<StoredObjectInfo[]>;
}

const DEFAULT_SIGNED_TTL_SECONDS = 86400; // 24 h (M008 §7)

function assertSafeKeySegment(segment: string, label: string): void {
  if (!segment || segment.includes('/') || segment.includes('\\') || segment.includes('\0') || segment === '.' || segment === '..') {
    throw new Error(`Invalid ${label}: ${JSON.stringify(segment)}`);
  }
}

/**
 * Validates a storage key and returns its normalized POSIX form.
 * Rejects absolute paths, `..` traversal, backslashes and empty keys so a
 * malicious key can never escape the local storage root (or a bucket prefix).
 */
export function validateStorageKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0) throw new Error('Invalid storage key: empty');
  if (key.includes('\0') || key.includes('\\')) throw new Error(`Invalid storage key: ${JSON.stringify(key)}`);
  if (path.posix.isAbsolute(key) || path.win32.isAbsolute(key)) {
    throw new Error(`Invalid storage key (absolute path): ${JSON.stringify(key)}`);
  }
  const segments = key.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`Invalid storage key: ${JSON.stringify(key)}`);
    }
  }
  return segments.join('/');
}

/** Deterministic keys (M008 §7): a retry overwrites, never duplicates. */
export function generationStorageKeys(generationId: string, slideCount: number) {
  assertSafeKeySegment(generationId, 'generationId');
  const pngs = Array.from({ length: slideCount }, (_, i) => ({
    order: i + 1,
    key: `generations/${generationId}/${slideFileName(i + 1)}`,
  }));
  return {
    pngs,
    pdfKey: `generations/${generationId}/carousel.pdf`,
    zipKey: `generations/${generationId}/carousel.zip`,
  };
}

/** Extracts the generationId from a `generations/<id>/...` key, or null. */
export function generationIdFromStorageKey(key: string): string | null {
  const match = /^generations\/([^/]+)\//.exec(key);
  return match ? match[1] : null;
}

export class LocalStorageAdapter implements StorageAdapter {
  readonly kind = 'local' as const;
  private readonly basePath: string;

  constructor(basePath: string = config.storage.localDir) {
    this.basePath = path.resolve(basePath);
  }

  private resolveKey(key: string): string {
    const safe = validateStorageKey(key);
    const resolved = path.resolve(this.basePath, ...safe.split('/'));
    if (resolved !== this.basePath && !resolved.startsWith(this.basePath + path.sep)) {
      throw new Error(`Invalid storage key (escapes storage root): ${JSON.stringify(key)}`);
    }
    return resolved;
  }

  async upload(key: string, buffer: Buffer, _contentType: string): Promise<void> {
    const filePath = this.resolveKey(key);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    // Same deterministic key -> overwrite in place (atomic-enough via tmp+rename).
    const tmp = `${filePath}.tmp-${process.pid}`;
    await fs.writeFile(tmp, buffer);
    await fs.rename(tmp, filePath);
  }

  async getSignedUrl(key: string, _expiresInSeconds?: number): Promise<string> {
    // Local storage is private: files are only served by the authenticated
    // API after an ownership check. Never hand out a filesystem path or a
    // public /storage/<key> URL.
    validateStorageKey(key);
    return 'local://private-object';
  }

  async getObject(key: string): Promise<Buffer | null> {
    try {
      return await fs.readFile(this.resolveKey(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await fs.stat(this.resolveKey(key));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await fs.unlink(this.resolveKey(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async list(prefix: string): Promise<StoredObjectInfo[]> {
    const safePrefix = prefix ? validateStorageKey(prefix.replace(/\/$/, '')) : '';
    const root = safePrefix ? this.resolveKey(safePrefix) : this.basePath;
    const results: StoredObjectInfo[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const stat = await fs.stat(full);
          const relative = path.relative(this.basePath, full).split(path.sep).join('/');
          results.push({ key: relative, updatedAt: stat.mtime, size: stat.size });
        }
      }
    };
    await walk(root);
    return results;
  }
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: unknown },
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface SupabaseStorageOptions {
  url: string;
  serviceRoleKey: string;
  bucket: string;
  fetchFn?: FetchLike;
}

/**
 * Private Supabase Storage bucket via the Storage REST API (no SDK, no cost).
 * Authenticated server-side with the service role key; users only ever receive
 * short-lived signed URLs minted on demand.
 */
export class SupabaseStorageAdapter implements StorageAdapter {
  readonly kind = 'supabase' as const;
  private readonly baseUrl: string;
  private readonly serviceRoleKey: string;
  private readonly bucket: string;
  private readonly fetchFn: FetchLike;

  constructor(options: SupabaseStorageOptions) {
    if (!options.url || !options.serviceRoleKey || !options.bucket) {
      throw new Error('Supabase storage requires SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_STORAGE_BUCKET');
    }
    this.baseUrl = options.url.replace(/\/$/, '');
    this.serviceRoleKey = options.serviceRoleKey;
    this.bucket = options.bucket;
    this.fetchFn = options.fetchFn ?? (fetch as unknown as FetchLike);
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      apikey: this.serviceRoleKey,
      Authorization: `Bearer ${this.serviceRoleKey}`,
      ...extra,
    };
  }

  private objectPath(key: string): string {
    return validateStorageKey(key)
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
  }

  private async ensureOk(response: Awaited<ReturnType<FetchLike>>, action: string): Promise<void> {
    if (!response.ok) {
      throw new Error(`Supabase storage ${action} failed: HTTP ${response.status}`);
    }
  }

  async upload(key: string, buffer: Buffer, contentType: string): Promise<void> {
    const res = await this.fetchFn(
      `${this.baseUrl}/storage/v1/object/${this.bucket}/${this.objectPath(key)}`,
      {
        method: 'PUT',
        headers: this.headers({ 'Content-Type': contentType, 'x-upsert': 'true', 'cache-control': 'no-store' }),
        body: buffer,
      },
    );
    await this.ensureOk(res, 'upload');
  }

  async getSignedUrl(key: string, expiresInSeconds: number = DEFAULT_SIGNED_TTL_SECONDS): Promise<string> {
    const res = await this.fetchFn(
      `${this.baseUrl}/storage/v1/object/sign/${this.bucket}/${this.objectPath(key)}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ expiresIn: expiresInSeconds }),
      },
    );
    await this.ensureOk(res, 'sign');
    const payload = (await res.json()) as { signedURL?: string };
    if (!payload.signedURL) throw new Error('Supabase storage sign: missing signedURL in response');
    return payload.signedURL.startsWith('http')
      ? payload.signedURL
      : `${this.baseUrl}${payload.signedURL.startsWith('/') ? '' : '/'}${payload.signedURL}`;
  }

  async getObject(key: string): Promise<Buffer | null> {
    const res = await this.fetchFn(
      `${this.baseUrl}/storage/v1/object/${this.bucket}/${this.objectPath(key)}`,
      { method: 'GET', headers: this.headers() },
    );
    if (res.status === 404) return null;
    await this.ensureOk(res, 'download');
    return Buffer.from(await res.arrayBuffer());
  }

  async exists(key: string): Promise<boolean> {
    const res = await this.fetchFn(
      `${this.baseUrl}/storage/v1/object/${this.bucket}/${this.objectPath(key)}`,
      { method: 'GET', headers: this.headers({ Range: 'bytes=0-0' }) },
    );
    if (res.status === 404) return false;
    if (res.ok || res.status === 206) return true;
    throw new Error(`Supabase storage exists failed: HTTP ${res.status}`);
  }

  async delete(key: string): Promise<void> {
    const safe = validateStorageKey(key);
    const res = await this.fetchFn(`${this.baseUrl}/storage/v1/object/${this.bucket}`, {
      method: 'DELETE',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prefixes: [safe] }),
    });
    await this.ensureOk(res, 'delete');
  }

  async list(prefix: string): Promise<StoredObjectInfo[]> {
    const safePrefix = prefix ? validateStorageKey(prefix.replace(/\/$/, '')) : '';
    const limit = 1000;
    const results: StoredObjectInfo[] = [];
    for (let offset = 0; ; offset += limit) {
      const res = await this.fetchFn(`${this.baseUrl}/storage/v1/object/list/${this.bucket}`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ prefix: safePrefix, limit, offset, sortBy: { column: 'name', order: 'asc' } }),
      });
      await this.ensureOk(res, 'list');
      const rows = (await res.json()) as Array<{
        name: string;
        updated_at?: string | null;
        metadata?: { size?: number } | null;
      }>;
      for (const row of rows) {
        const key = safePrefix ? `${safePrefix}/${row.name}` : row.name;
        results.push({
          key,
          updatedAt: row.updated_at ? new Date(row.updated_at) : null,
          size: row.metadata?.size ?? null,
        });
      }
      if (rows.length < limit) break;
    }
    return results;
  }
}

export interface CreateStorageAdapterOptions {
  provider?: 'local' | 'supabase';
  localDir?: string;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  bucket?: string;
  fetchFn?: FetchLike;
}

/**
 * Builds the configured adapter. An explicitly selected Supabase provider
 * with incomplete configuration THROWS — there is never a silent fallback to
 * local disk (M008 §7).
 */
export function createStorageAdapter(options: CreateStorageAdapterOptions = {}): StorageAdapter {
  const provider = options.provider ?? config.storage.provider;
  if (provider === 'supabase') {
    const url = options.supabaseUrl ?? config.storage.supabaseUrl;
    const serviceRoleKey = options.supabaseServiceRoleKey ?? config.storage.supabaseServiceRoleKey;
    const bucket = options.bucket ?? config.storage.bucket;
    if (!url || !serviceRoleKey || !bucket) {
      throw new Error(
        'STORAGE_PROVIDER=supabase is configured but SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY / SUPABASE_STORAGE_BUCKET is missing; refusing to fall back to local storage',
      );
    }
    return new SupabaseStorageAdapter({ url, serviceRoleKey, bucket, fetchFn: options.fetchFn });
  }
  return new LocalStorageAdapter(options.localDir ?? config.storage.localDir);
}

export class StorageAdapterFactory {
  static create(): StorageAdapter {
    return createStorageAdapter();
  }
}

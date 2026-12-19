/**
 * Incremental content-hash lint cache.
 *
 * ESLint-style cache that skips re-linting files whose content, effective
 * config/policy, and linter version are unchanged. Persisted in
 * `.stellartomllintcache` (JSON) using atomic temp-file + rename writes so
 * concurrent runs never corrupt the cache file.
 *
 * Cache is bypassed for live network checks (--domain, --check-network) and
 * when --no-cache is active, since remote state can change even if local
 * files did not.
 */

import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { LintResult } from '../types.js';

/** Default cache file name. */
export const DEFAULT_CACHE_LOCATION = '.stellartomllintcache';

/** Default cache strategy. */
export const DEFAULT_CACHE_STRATEGY = 'content' as const;

/** Cache strategy type. */
export type CacheStrategy = 'content' | 'metadata';

/** A single cached lint result. */
export interface LintCacheEntry {
  /** Composite cache key. */
  key: string;
  /** Target file path (for diagnostics/display). */
  filePath: string;
  /** SHA-256 of the file content. */
  contentHash: string;
  /** SHA-256 of the normalized effective config/policy. */
  configHash: string;
  /** stellar-toml-lint package version. */
  linterVersion: string;
  /** The cached lint result. */
  result: LintResult;
  /** Unix timestamp (ms) when cached. */
  timestamp: number;
}

/** The persisted cache store. */
export interface LintCacheStore {
  /** Store format version. */
  version: number;
  /** Map of composite key -> cached entry. */
  entries: Record<string, LintCacheEntry>;
}

/** Options for IncrementalLintCache. */
export interface IncrementalLintCacheOptions {
  /** Path to the cache file. Defaults to .stellartomllintcache in cwd. */
  location?: string;
  /** Cache strategy: 'content' (hash-based) or 'metadata' (mtime-based). */
  strategy?: CacheStrategy;
  /** stellar-toml-lint package version. */
  version?: string;
  /** Whether caching is disabled. */
  noCache?: boolean;
}

/** Current store format version. */
const STORE_VERSION = 1;

/**
 * Compute SHA-256 hash of file content.
 */
export function computeContentHash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Compute SHA-256 hash of a normalized config/policy object.
 */
export function computeConfigHash(config: unknown): string {
  let normalized: string;
  try {
    normalized = JSON.stringify(config, Object.keys(config as Record<string, unknown> ?? {}).sort());
  } catch {
    normalized = String(config);
  }
  // Normalize key order by re-stringifying sorted
  try {
    const obj = (typeof config === 'object' && config !== null) ? config : { value: config };
    const sorted = sortKeys(obj);
    normalized = JSON.stringify(sorted);
  } catch {
    normalized = String(config);
  }
  return createHash('sha256').update(normalized).digest('hex');
}

/**
 * Recursively sort object keys for stable hashing.
 */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Compute the composite cache key.
 */
export function computeCacheKey(
  contentHash: string,
  configHash: string,
  version: string,
): string {
  return createHash('sha256')
    .update(`${contentHash}:${configHash}:${version}`)
    .digest('hex');
}

/**
 * Determine whether caching should be bypassed.
 */
export function isCacheBypassed(options: {
  domain?: string;
  checkNetwork?: boolean;
  noCache?: boolean;
  cache?: boolean;
}): boolean {
  if (options.noCache === true) return true;
  if (options.cache === false) return true;
  if (options.domain !== undefined && options.domain !== '') return true;
  if (options.checkNetwork === true) return true;
  return false;
}

/**
 * Incremental content-hash lint cache.
 */
export class IncrementalLintCache {
  private location: string;
  private strategy: CacheStrategy;
  public version: string;
  private noCache: boolean;
  public store: LintCacheStore;
  public loaded: boolean;
  private dirty: boolean;
  private hits: number;
  private misses: number;

  constructor(options?: IncrementalLintCacheOptions | string) {
    let opts: IncrementalLintCacheOptions = {};
    if (typeof options === 'string') {
      opts = { location: options };
    } else if (options) {
      opts = options;
    }

    this.location = resolve(opts.location || DEFAULT_CACHE_LOCATION);
    this.strategy = opts.strategy || DEFAULT_CACHE_STRATEGY;
    this.version = opts.version || '0.1.0';
    this.noCache = opts.noCache === true;
    this.store = { version: STORE_VERSION, entries: {} };
    this.loaded = false;
    this.dirty = false;
    this.hits = 0;
    this.misses = 0;
  }

  /**
   * Load the cache from disk. Never throws on corrupted/unreadable files.
   */
  async load(): Promise<void> {
    if (this.noCache) {
      this.loaded = true;
      return;
    }
    try {
      const content = await readFile(this.location, 'utf8');
      const parsed = JSON.parse(content);
      if (
        parsed &&
        typeof parsed === 'object' &&
        parsed.version === STORE_VERSION &&
        parsed.entries &&
        typeof parsed.entries === 'object'
      ) {
        this.store = parsed as LintCacheStore;
      } else {
        // Incompatible format, start fresh
        this.store = { version: STORE_VERSION, entries: {} };
      }
    } catch {
      // Corrupted or unreadable: warn and rebuild cleanly
      process.stderr.write(
        `Warning: could not read cache file ${this.location}; rebuilding cache.\\n`,
      );
      this.store = { version: STORE_VERSION, entries: {} };
    }
    this.loaded = true;
  }

  /**
   * Ensure the cache is loaded.
   */
  public async ensureLoaded(): Promise<void> {
    if (!this.loaded) {
      await this.load();
    }
  }

  /**
   * Get a cached result by composite key.
   */
  get(key: string): LintResult | undefined;
  get(filePath: string, contentHash: string, configHash: string): LintResult | undefined;
  get(
    keyOrPath: string,
    contentHash?: string,
    configHash?: string,
  ): LintResult | undefined {
    if (this.noCache) {
      this.misses++;
      return undefined;
    }

    let key = keyOrPath;
    if (contentHash !== undefined && configHash !== undefined) {
      key = computeCacheKey(contentHash, configHash, this.version);
    }

    const entry = this.store.entries[key];
    if (entry) {
      this.hits++;
      return entry.result;
    }
    this.misses++;
    return undefined;
  }

  /**
   * Store a result in the cache.
   */
  set(key: string, result: LintResult): void;
  set(filePath: string, contentHash: string, configHash: string, result: LintResult): void;
  set(
    keyOrPath: string,
    contentHashOrResult: string | LintResult,
    configHash?: string,
    result?: LintResult,
  ): void {
    if (this.noCache) return;

    let key: string;
    let entry: LintCacheEntry;

    if (typeof contentHashOrResult === 'string' && configHash !== undefined && result !== undefined) {
      const contentHash = contentHashOrResult;
      const filePath = keyOrPath;
      key = computeCacheKey(contentHash, configHash, this.version);
      entry = {
        key,
        filePath,
        contentHash,
        configHash,
        linterVersion: this.version,
        result,
        timestamp: Date.now(),
      };
    } else {
      const cachedResult = contentHashOrResult as LintResult;
      key = keyOrPath;
      entry = {
        key,
        filePath: '',
        contentHash: '',
        configHash: '',
        linterVersion: this.version,
        result: cachedResult,
        timestamp: Date.now(),
      };
    }

    this.store.entries[key] = entry;
    this.dirty = true;
  }

  /**
   * Persist the cache to disk using atomic temp-file + rename.
   */
  async save(): Promise<void> {
    if (this.noCache) return;
    if (!this.dirty && Object.keys(this.store.entries).length === 0) return;

    // Don't overwrite in-memory entries with disk state if already populated
    if (!this.loaded) {
      this.loaded = true;
    }

    const tmpPath = this.location + '.tmp.' + randomBytes(6).toString('hex');
    try {
      const content = JSON.stringify(this.store, null, 2);
      await writeFile(tmpPath, content, 'utf8');
      await rename(tmpPath, this.location);
      this.dirty = false;
    } catch (error) {
      // Clean up temp file on failure
      try {
        await unlink(tmpPath);
      } catch {
        // Ignore
      }
      process.stderr.write(
        `Warning: could not write cache file ${this.location}: ${errorMessage(error)}\\n`,
      );
    }
  }

  /**
   * Clear all cache entries.
   */
  async clear(): Promise<void> {
    this.store = { version: STORE_VERSION, entries: {} };
    this.dirty = true;
    await this.save();
  }

  /**
   * Get cache hit count.
   */
  getHits(): number {
    return this.hits;
  }

  /**
   * Get cache miss count.
   */
  getMisses(): number {
    return this.misses;
  }

  /**
   * Reset hit/miss counters.
   */
  resetStats(): void {
    this.hits = 0;
    this.misses = 0;
  }

  /**
   * Get the cache location.
   */
  getLocation(): string {
    return this.location;
  }

  /**
   * Get the cache strategy.
   */
  getStrategy(): CacheStrategy {
    return this.strategy;
  }

  /**
   * Compute a cache key for a file (instance method using configured version).
   */
  computeKey(filePath: string, content: string, config: unknown): string {
    const contentHash = computeContentHash(content);
    const configHash = computeConfigHash(config);
    return computeCacheKey(contentHash, configHash, this.version);
  }

  /**
   * Check if a file is cached and return the result.
   * Convenience method that computes hashes internally.
   */
  async getCached(
    filePath: string,
    content: string,
    config: unknown,
  ): Promise<LintResult | undefined> {
    await this.ensureLoaded();
    const key = this.computeKey(filePath, content, config);
    return this.get(key);
  }

  /**
   * Cache a result for a file.
   * Convenience method that computes hashes internally.
   */
  async setCached(
    filePath: string,
    content: string,
    config: unknown,
    result: LintResult,
  ): Promise<void> {
    await this.ensureLoaded();
    const contentHash = computeContentHash(content);
    const configHash = computeConfigHash(config);
    this.set(filePath, contentHash, configHash, result);
  }

  /**
   * Report cache stats (for verbose mode).
   */
  reportStats(): string {
    return `Cache: ${this.hits} hit(s), ${this.misses} miss(es)`;
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// Re-export types
export type { LintResult };

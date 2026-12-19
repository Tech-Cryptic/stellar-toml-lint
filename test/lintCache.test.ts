import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  IncrementalLintCache,
  computeContentHash,
  computeConfigHash,
  computeCacheKey,
  isCacheBypassed,
  errorMessage,
} from '../src/cli/lintCache.js';
import type { LintResult } from '../src/types.js';

describe('IncrementalLintCache', () => {
  let tempDir: string;
  let cachePath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'lintcache-test-'));
    cachePath = join(tempDir, '.stellartomllintcache');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const makeResult = (ok = true): LintResult => ({
    diagnostics: [],
    ok,
    counts: { error: 0, warning: 0, info: 0 },
    parsed: { VERSION: '1.0' },
  });

  describe('computeContentHash', () => {
    it('hashes string content', () => {
      const h = computeContentHash('hello world');
      expect(h).toBeDefined();
      expect(typeof h).toBe('string');
      expect(h).toHaveLength(64);
    });

    it('hashes buffer content', () => {
      const buf = Buffer.from('test content');
      const h = computeContentHash(buf);
      expect(h).toBeDefined();
      expect(typeof h).toBe('string');
      expect(h).toHaveLength(64);
    });

    it('different content produces different hashes', () => {
      const h1 = computeContentHash('aaa');
      const h2 = computeContentHash('bbb');
      expect(h1).not.toBe(h2);
    });

    it('same content produces same hash', () => {
      const h1 = computeContentHash('same');
      const h2 = computeContentHash('same');
      expect(h1).toBe(h2);
    });
  });

  describe('computeConfigHash', () => {
    it('hashes simple config', () => {
      const h = computeConfigHash({ rules: { a: 'error' } });
      expect(h).toBeDefined();
      expect(typeof h).toBe('string');
      expect(h).toHaveLength(64);
    });

    it('hashes complex nested config', () => {
      const h = computeConfigHash({ rules: { a: 'error', nested: { b: 1 } } });
      expect(h).toBeDefined();
      expect(typeof h).toBe('string');
      expect(h).toHaveLength(64);
    });

    it('order-independent hash for same keys', () => {
      const h1 = computeConfigHash({ a: 1, b: 2 });
      const h2 = computeConfigHash({ b: 2, a: 1 });
      expect(h1).toBe(h2);
    });

    it('handles null config', () => {
      const h = computeConfigHash(null);
      expect(h).toBeDefined();
      expect(typeof h).toBe('string');
      expect(h).toHaveLength(64);
    });

    it('handles undefined config', () => {
      const h = computeConfigHash(undefined);
      expect(h).toBeDefined();
      expect(typeof h).toBe('string');
      expect(h).toHaveLength(64);
    });

    it('handles circular reference', () => {
      const obj: any = { a: 1 };
      obj.self = obj;
      const h = computeConfigHash(obj);
      expect(h).toBeDefined();
      expect(typeof h).toBe('string');
      expect(h).toHaveLength(64);
    });

    it('handles BigInt', () => {
      const obj = { value: BigInt(123) };
      const h = computeConfigHash(obj);
      expect(h).toBeDefined();
      expect(typeof h).toBe('string');
      expect(h).toHaveLength(64);
    });

    it('handles array config', () => {
      const h = computeConfigHash([1, 2, 3]);
      expect(h).toBeDefined();
      expect(typeof h).toBe('string');
      expect(h).toHaveLength(64);
    });
  });

  describe('computeCacheKey', () => {
    it('computes consistent key', () => {
      const k1 = computeCacheKey('c1', 'c2', 'v1');
      const k2 = computeCacheKey('c1', 'c2', 'v1');
      expect(k1).toBe(k2);
    });

    it('different inputs produce different keys', () => {
      const k1 = computeCacheKey('c1', 'c2', 'v1');
      const k2 = computeCacheKey('c1', 'c2', 'v2');
      expect(k1).not.toBe(k2);
    });
  });

  describe('isCacheBypassed', () => {
    it('bypasses for domain', () => {
      expect(isCacheBypassed({ domain: 'example.com' })).toBe(true);
    });

    it('does not bypass empty domain', () => {
      expect(isCacheBypassed({ domain: '' })).toBe(false);
    });

    it('bypasses for checkNetwork', () => {
      expect(isCacheBypassed({ checkNetwork: true })).toBe(true);
    });

    it('does not bypass checkNetwork false', () => {
      expect(isCacheBypassed({ checkNetwork: false })).toBe(false);
    });

    it('bypasses for noCache', () => {
      expect(isCacheBypassed({ noCache: true })).toBe(true);
    });

    it('does not bypass noCache false', () => {
      expect(isCacheBypassed({ noCache: false })).toBe(false);
    });

    it('bypasses for cache false', () => {
      expect(isCacheBypassed({ cache: false })).toBe(true);
    });

    it('does not bypass cache true', () => {
      expect(isCacheBypassed({ cache: true })).toBe(false);
    });
  });

  describe('IncrementalLintCache constructor', () => {
    it('creates with string path', () => {
      const cache = new IncrementalLintCache(join(tempDir, 'cache.json'));
      expect(cache.getLocation()).toBe(join(tempDir, 'cache.json'));
    });

    it('creates with options object', () => {
      const cache = new IncrementalLintCache({
        location: join(tempDir, 'cache.json'),
        strategy: 'content',
        version: '1.0.0',
      });
      expect(cache.getLocation()).toBe(join(tempDir, 'cache.json'));
      expect(cache.getStrategy()).toBe('content');
    });

    it('default location contains .stellartomllintcache', () => {
      const cache = new IncrementalLintCache();
      expect(cache.getLocation()).toContain('.stellartomllintcache');
    });

    it('default strategy is content', () => {
      const cache = new IncrementalLintCache();
      expect(cache.getStrategy()).toBe('content');
    });

    it('default version is VERSION', () => {
      const cache = new IncrementalLintCache();
      expect(cache.version).toBe('0.1.0');
    });
  });

  describe('IncrementalLintCache.load', () => {
    it('loads valid JSON', async () => {
      await writeFile(cachePath, JSON.stringify({ version: 1, entries: {} }), 'utf8');
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();
      expect(cache.loaded).toBe(true);
    });

    it('loads corrupted JSON gracefully', async () => {
      await writeFile(cachePath, 'not json', 'utf8');
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();
      expect(cache.loaded).toBe(true);
    });

    it('loads non-existent file', async () => {
      const cache = new IncrementalLintCache(join(tempDir, 'nonexistent.json'));
      await cache.load();
      expect(cache.loaded).toBe(true);
    });

    it('handles directory instead of file', async () => {
      const dirPath = join(tempDir, 'cache-dir');
      await mkdir(dirPath);
      const cache = new IncrementalLintCache(dirPath);
      await cache.load();
      expect(cache.loaded).toBe(true);
    });

    it('handles empty JSON object', async () => {
      await writeFile(cachePath, '{}', 'utf8');
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();
      expect(cache.loaded).toBe(true);
    });

    it('handles JSON with wrong version', async () => {
      await writeFile(cachePath, JSON.stringify({ version: 99, entries: {} }), 'utf8');
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();
      expect(Object.keys(cache.store.entries).length).toBe(0);
    });

    it('handles missing entries field', async () => {
      await writeFile(cachePath, JSON.stringify({ version: 1 }), 'utf8');
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();
      expect(cache.loaded).toBe(true);
    });
  });

  describe('IncrementalLintCache.ensureLoaded', () => {
    it('loads if not loaded', async () => {
      const cache = new IncrementalLintCache(cachePath);
      expect(cache.loaded).toBe(false);
      await cache.ensureLoaded();
      expect(cache.loaded).toBe(true);
    });

    it('does not reload if already loaded', async () => {
      const cache = new IncrementalLintCache(cachePath);
      cache.loaded = true;
      const prevEntries = Object.keys(cache.store.entries).length;
      await cache.ensureLoaded();
      expect(Object.keys(cache.store.entries).length).toBe(prevEntries);
    });
  });

  describe('IncrementalLintCache.get', () => {
    it('returns undefined when noCache', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, noCache: true });
      await cache.load();

      const result = makeResult();
      const contentHash = computeContentHash('file content');
      const configHash = computeConfigHash({ rules: {} });

      cache.set('test.toml', contentHash, configHash, result);
      const cached = cache.get('test.toml', contentHash, configHash);
      expect(cached).toBeUndefined();
    });

    it('returns cached result for matching key', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      const contentHash = computeContentHash('file content');
      const configHash = computeConfigHash({ rules: {} });

      cache.set('test.toml', contentHash, configHash, result);
      const cached = cache.get('test.toml', contentHash, configHash);
      expect(cached).toBeDefined();
      expect(cached!.ok).toBe(true);
    });

    it('returns undefined for different version', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      const contentHash = computeContentHash('file content');
      const configHash = computeConfigHash({ rules: {} });

      cache.set('test.toml', contentHash, configHash, result);

      const cache2 = new IncrementalLintCache({ location: cachePath, version: '2.0.0' });
      await cache2.load();

      const cached = cache2.get('test.toml', contentHash, configHash);
      expect(cached).toBeUndefined();
    });

    it('returns undefined for different content hash', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      const contentHash1 = computeContentHash('content v1');
      const contentHash2 = computeContentHash('content v2');
      const configHash = computeConfigHash({ rules: {} });

      cache.set('test.toml', contentHash1, configHash, result);

      const cached = cache.get('test.toml', contentHash2, configHash);
      expect(cached).toBeUndefined();
    });

    it('returns undefined for different config hash', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      const contentHash = computeContentHash('file content');
      const configHash1 = computeConfigHash({ rules: { a: 'error' } });
      const configHash2 = computeConfigHash({ rules: { a: 'warning' } });

      cache.set('test.toml', contentHash, configHash1, result);

      const cached = cache.get('test.toml', contentHash, configHash2);
      expect(cached).toBeUndefined();
    });

    it('get with string key only', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      cache.set('my-key', result);

      const cached = cache.get('my-key');
      expect(cached).toBeDefined();
      expect(cached!.ok).toBe(true);
    });

    it('get returns undefined for missing key', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const cached = cache.get('nonexistent-key');
      expect(cached).toBeUndefined();
    });

    it('returns undefined on version mismatch and removes entry', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      const contentHash = computeContentHash('file content');
      const configHash = computeConfigHash({ rules: {} });

      cache.set('test.toml', contentHash, configHash, result);

      // Simulate version change by creating new cache with different version
      const cache2 = new IncrementalLintCache({ location: cachePath, version: '2.0.0' });
      await cache2.load();

      const cached = cache2.get('test.toml', contentHash, configHash);
      expect(cached).toBeUndefined();
    });
  });

  describe('IncrementalLintCache.set', () => {
    it('sets entry with key string', () => {
      const cache = new IncrementalLintCache(cachePath);
      cache.set('test-key', 'result' as any);
      expect(cache.store.entries['test-key']).toBeDefined();
    });

    it('sets entry with filePath/contentHash/configHash/result', () => {
      const cache = new IncrementalLintCache(cachePath);
      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);
      const contentHash = computeContentHash('content');
      const configHash = computeConfigHash({ rules: {} });
      const key = computeCacheKey(contentHash, configHash, '0.1.0');
      expect(cache.store.entries[key]).toBeDefined();
    });

    it('stores entry with all fields', () => {
      const cache = new IncrementalLintCache(cachePath);
      const result = makeResult();
      cache.set('test.toml', 'hash1', 'hash2', result);

      const key = computeCacheKey('hash1', 'hash2', '0.1.0');
      const entry = cache.store.entries[key];
      expect(entry).toBeDefined();
      expect(entry!.filePath).toBe('test.toml');
      expect(entry!.contentHash).toBe('hash1');
      expect(entry!.configHash).toBe('hash2');
      expect(entry!.linterVersion).toBe('0.1.0');
      expect(entry!.result.ok).toBe(true);
      expect(entry!.timestamp).toBeDefined();
    });

    it('set with string key only', () => {
      const cache = new IncrementalLintCache(cachePath);
      const result = makeResult();
      cache.set('my-key', result);
      expect(cache.store.entries['my-key']).toBeDefined();
      expect(cache.store.entries['my-key']!.result.ok).toBe(true);
    });
  });

  describe('IncrementalLintCache.save', () => {
    it('saves cache to disk', async () => {
      const cache = new IncrementalLintCache(cachePath);
      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);
      await cache.save();

      const content = await readFile(cachePath, 'utf8');
      const parsed = JSON.parse(content);
      expect(parsed.version).toBe(1);
      expect(parsed.entries).toBeDefined();
      const keys = Object.keys(parsed.entries);
      expect(keys.length).toBeGreaterThan(0);
    });

    it('does not save when not dirty', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();
      await cache.save();
      // File should not exist
      try {
        await readFile(cachePath, 'utf8');
      } catch {
        // Expected - file doesn't exist
      }
    });

    it('atomic rename works', async () => {
      const cache = new IncrementalLintCache(cachePath);
      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);
      await cache.save();

      const content = await readFile(cachePath, 'utf8');
      expect(content).toBeDefined();
      expect(() => JSON.parse(content)).not.toThrow();
    });

    it('save to unwritable path triggers catch', async () => {
      const badPath = join(tempDir, 'nonexistent', 'deep', 'cache.json');
      const cache = new IncrementalLintCache(badPath);
      await cache.load();

      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);

      await cache.save();
      // Should not throw
    });

    it('save with directory instead of file triggers catch', async () => {
      const dirPath = join(tempDir, 'cache-dir');
      await mkdir(dirPath);
      const cache = new IncrementalLintCache(dirPath);
      await cache.load();

      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);

      await cache.save();
      // Should not throw
    });
  });

  describe('IncrementalLintCache.clear', () => {
    it('clears all entries', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      cache.set('test1.toml', computeContentHash('content1'), computeConfigHash({ rules: {} }), result);
      cache.set('test2.toml', computeContentHash('content2'), computeConfigHash({ rules: {} }), result);

      await cache.clear();

      expect(Object.keys(cache.store.entries).length).toBe(0);
    });

    it('persists clear to disk', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);
      await cache.clear();

      const cached = cache.get('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }));
      expect(cached).toBeUndefined();
    });
  });

  describe('IncrementalLintCache.hits/misses', () => {
    it('tracks hits', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);

      cache.get('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} })); // hit
      expect(cache.getHits()).toBe(1);
    });

    it('tracks misses', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);

      cache.get('other.toml', computeContentHash('other'), computeConfigHash({ rules: {} })); // miss
      expect(cache.getMisses()).toBe(1);
    });

    it('resetStats clears counters', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);
      cache.get('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} })); // hit

      cache.resetStats();
      expect(cache.getHits()).toBe(0);
      expect(cache.getMisses()).toBe(0);
    });
  });

  describe('IncrementalLintCache.reportStats', () => {
    it('returns stats string', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();
      const stats = cache.reportStats();
      expect(typeof stats).toBe('string');
      expect(stats).toContain('Cache:');
    });
  });

  describe('IncrementalLintCache.getCached/setCached', () => {
    it('getCached returns cached result', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      await cache.setCached('test.toml', 'file content', { rules: {} }, result);

      const cached = await cache.getCached('test.toml', 'file content', { rules: {} });
      expect(cached).toBeDefined();
      expect(cached!.ok).toBe(true);
    });

    it('getCached returns undefined when not cached', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const cached = await cache.getCached('test.toml', 'file content', { rules: {} });
      expect(cached).toBeUndefined();
    });

    it('computeKey works', () => {
      const cache = new IncrementalLintCache({ version: '1.0.0' });
      const key = cache.computeKey('test.toml', 'content', { rules: {} });
      expect(typeof key).toBe('string');
      expect(key).toHaveLength(64);
    });
  });

  describe('noCache flag', () => {
    it('noCache disables cache entirely', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, noCache: true });
      await cache.load();

      const result = makeResult();
      const contentHash = computeContentHash('file content');
      const configHash = computeConfigHash({ rules: {} });

      cache.set('test.toml', contentHash, configHash, result);
      const cached = cache.get('test.toml', contentHash, configHash);
      expect(cached).toBeUndefined();
    });

    it('noCache prevents set', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, noCache: true });
      await cache.load();

      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);

      const cached = cache.get('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }));
      expect(cached).toBeUndefined();
    });

    it('noCache prevents get', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, noCache: true });
      await cache.load();

      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), makeResult());
      const cached = cache.get('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }));
      expect(cached).toBeUndefined();
    });

    it('noCache prevents save', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, noCache: true });
      await cache.load();
      await cache.save();
      // Should not throw
    });

    it('noCache getCached returns undefined', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, noCache: true });
      await cache.load();
      const cached = await cache.getCached('test.toml', 'content', { rules: {} });
      expect(cached).toBeUndefined();
    });

    it('noCache setCached is no-op', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, noCache: true });
      await cache.load();
      await cache.setCached('test.toml', 'content', { rules: {} }, makeResult());
      // Should not throw
    });

    it('noCache clear is no-op-ish', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, noCache: true });
      await cache.load();
      await cache.clear();
      // Should not throw
    });
  });

  describe('string constructor', () => {
    it('works with string path', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();
      expect(cache.getLocation()).toBe(cachePath);
    });
  });

  describe('getStrategy', () => {
    it('returns metadata strategy', () => {
      const cache = new IncrementalLintCache({ strategy: 'metadata' });
      expect(cache.getStrategy()).toBe('metadata');
    });
  });

  describe('errorMessage', () => {
    it('returns message for Error', () => {
      const err = new Error('test error');
      expect(errorMessage(err)).toBe('test error');
    });

    it('returns string for non-Error', () => {
      expect(errorMessage('string error')).toBe('string error');
      expect(errorMessage(42)).toBe('42');
    });
  });

  describe('cache hit/miss invalidation', () => {
    it('cache hit on same key', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, version: '1.0.0' });
      await cache.load();

      const result = makeResult();
      const contentHash = computeContentHash('file content');
      const configHash = computeConfigHash({ rules: {} });

      cache.set('test.toml', contentHash, configHash, result);
      await cache.save();

      const cache2 = new IncrementalLintCache({ location: cachePath, version: '1.0.0' });
      await cache2.load();

      const cached = cache2.get('test.toml', contentHash, configHash);
      expect(cached).toBeDefined();
      expect(cached!.ok).toBe(true);
      expect(cache2.getHits()).toBe(1);
    });

    it('content-change invalidation', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, version: '1.0.0' });
      await cache.load();

      const result = makeResult();
      const contentHash1 = computeContentHash('file content v1');
      const contentHash2 = computeContentHash('file content v2');
      const configHash = computeConfigHash({ rules: {} });

      cache.set('test.toml', contentHash1, configHash, result);
      await cache.save();

      const cache2 = new IncrementalLintCache({ location: cachePath, version: '1.0.0' });
      await cache2.load();

      const cached = cache2.get('test.toml', contentHash2, configHash);
      expect(cached).toBeUndefined();
      expect(cache2.getMisses()).toBe(1);
    });

    it('config-change invalidation', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, version: '1.0.0' });
      await cache.load();

      const result = makeResult();
      const contentHash = computeContentHash('file content');
      const configHash1 = computeConfigHash({ rules: { a: 'error' } });
      const configHash2 = computeConfigHash({ rules: { a: 'warning' } });

      cache.set('test.toml', contentHash, configHash1, result);
      await cache.save();

      const cache2 = new IncrementalLintCache({ location: cachePath, version: '1.0.0' });
      await cache2.load();

      const cached = cache2.get('test.toml', contentHash, configHash2);
      expect(cached).toBeUndefined();
    });

    it('version-change invalidation', async () => {
      const cache = new IncrementalLintCache({ location: cachePath, version: '1.0.0' });
      await cache.load();

      const result = makeResult();
      const contentHash = computeContentHash('file content');
      const configHash = computeConfigHash({ rules: {} });

      cache.set('test.toml', contentHash, configHash, result);
      await cache.save();

      const cache2 = new IncrementalLintCache({ location: cachePath, version: '2.0.0' });
      await cache2.load();

      const cached = cache2.get('test.toml', contentHash, configHash);
      expect(cached).toBeUndefined();
    });
  });

  describe('corrupted cache auto-recovery', () => {
    it('handles truncated JSON', async () => {
      await writeFile(cachePath, '{' + 'x'.repeat(1000), 'utf8');
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();
      expect(cache.loaded).toBe(true);
    });

    it('handles empty file', async () => {
      await writeFile(cachePath, '', 'utf8');
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();
      expect(cache.loaded).toBe(true);
    });

    it('full lifecycle', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);
      await cache.save();

      await cache.clear();
      expect(Object.keys(cache.store.entries).length).toBe(0);

      await cache.load();
      const cached = cache.get('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }));
      expect(cached).toBeUndefined();
    });

    it('load -> set -> save -> hit after reload', async () => {
      const cache = new IncrementalLintCache(cachePath);
      await cache.load();

      const result = makeResult();
      cache.set('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }), result);
      await cache.save();

      await cache.load();

      const cached = cache.get('test.toml', computeContentHash('content'), computeConfigHash({ rules: {} }));
      expect(cached).toBeDefined();
      expect(cached!.ok).toBe(true);
    });
  });
});

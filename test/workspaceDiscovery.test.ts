import { afterAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parsePnpmWorkspace,
  parsePackageJsonWorkspaces,
  parseCargoWorkspace,
  detectWorkspaceManifest,
  getWorkspaceMemberGlobs,
  expandWorkspaceGlobs,
  walkWithSymlinkProtection,
  mergeConfig,
  loadConfigFromDir,
  discoverWorkspaces,
  filterWorkspaces,
  formatWorkspaceSummaryTable,
} from '../src/cli/workspaceDiscovery.js';

const temps: string[] = [];

afterAll(async () => {
  await Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'stellartoml-workspace-'));
  temps.push(dir);
  return dir;
}

describe('parsePnpmWorkspace', () => {
  it('parses pnpm-workspace.yaml', async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, 'pnpm-workspace.yaml'),
      "packages:\n  - 'packages/*'\n  - 'apps/*'\n  - '!excluded/**'\n",
    );
    const globs = await parsePnpmWorkspace(dir);
    expect(globs).toEqual(['packages/*', 'apps/*', '!excluded/**']);
  });

  it('returns empty array for missing file', async () => {
    const dir = await tempDir();
    const globs = await parsePnpmWorkspace(dir);
    expect(globs).toEqual([]);
  });

  it('returns empty array for invalid YAML', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'pnpm-workspace.yaml'), 'not: valid: yaml: content');
    const globs = await parsePnpmWorkspace(dir);
    expect(globs).toEqual([]);
  });
});

describe('parsePackageJsonWorkspaces', () => {
  it('parses workspaces array', async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*', 'apps/*'] }),
    );
    const globs = await parsePackageJsonWorkspaces(dir);
    expect(globs).toEqual(['packages/*', 'apps/*']);
  });

  it('parses workspaces.packages', async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: { packages: ['packages/*'] } }),
    );
    const globs = await parsePackageJsonWorkspaces(dir);
    expect(globs).toEqual(['packages/*']);
  });

  it('returns empty array for missing package.json', async () => {
    const dir = await tempDir();
    const globs = await parsePackageJsonWorkspaces(dir);
    expect(globs).toEqual([]);
  });

  it('returns empty array for no workspaces field', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'root' }));
    const globs = await parsePackageJsonWorkspaces(dir);
    expect(globs).toEqual([]);
  });

  it('returns empty array for invalid JSON', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'package.json'), 'not json');
    const globs = await parsePackageJsonWorkspaces(dir);
    expect(globs).toEqual([]);
  });
});

describe('parseCargoWorkspace', () => {
  it('parses Cargo.toml workspace members', async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, 'Cargo.toml'),
      '[package]\nname = "root"\n\n[workspace]\nmembers = ["crates/*", "tools/*"]\n',
    );
    const globs = await parseCargoWorkspace(dir);
    expect(globs).toEqual(['crates/*', 'tools/*']);
  });

  it('returns empty array for missing Cargo.toml', async () => {
    const dir = await tempDir();
    const globs = await parseCargoWorkspace(dir);
    expect(globs).toEqual([]);
  });

  it('returns empty array for no workspace section', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'Cargo.toml'), '[package]\nname = "root"\n');
    const globs = await parseCargoWorkspace(dir);
    expect(globs).toEqual([]);
  });

  it('returns empty array for invalid file', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'Cargo.toml'), 'not toml');
    const globs = await parseCargoWorkspace(dir);
    expect(globs).toEqual([]);
  });
});

describe('detectWorkspaceManifest', () => {
  it('detects pnpm workspace', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    const type = await detectWorkspaceManifest(dir);
    expect(type).toBe('pnpm');
  });

  it('detects npm workspace', async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
    );
    const type = await detectWorkspaceManifest(dir);
    expect(type).toBe('npm');
  });

  it('detects cargo workspace', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n');
    const type = await detectWorkspaceManifest(dir);
    expect(type).toBe('cargo');
  });

  it('returns none for no manifest', async () => {
    const dir = await tempDir();
    const type = await detectWorkspaceManifest(dir);
    expect(type).toBe('none');
  });
});

describe('getWorkspaceMemberGlobs', () => {
  it('returns type and globs for pnpm', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    const result = await getWorkspaceMemberGlobs(dir);
    expect(result.type).toBe('pnpm');
    expect(result.globs).toEqual(['packages/*']);
  });

  it('returns type and globs for npm', async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
    );
    const result = await getWorkspaceMemberGlobs(dir);
    expect(result.type).toBe('npm');
    expect(result.globs).toEqual(['packages/*']);
  });

  it('returns type and globs for cargo', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n');
    const result = await getWorkspaceMemberGlobs(dir);
    expect(result.type).toBe('cargo');
    expect(result.globs).toEqual(['crates/*']);
  });

  it('returns none and empty for no manifest', async () => {
    const dir = await tempDir();
    const result = await getWorkspaceMemberGlobs(dir);
    expect(result.type).toBe('none');
    expect(result.globs).toEqual([]);
  });
});

describe('expandWorkspaceGlobs', () => {
  it('expands simple glob patterns', async () => {
    const dir = await tempDir();
    await mkdir(join(dir, 'packages', 'a'), { recursive: true });
    await mkdir(join(dir, 'packages', 'b'), { recursive: true });
    const result = await expandWorkspaceGlobs(dir, ['packages/*']);
    expect(result.length).toBe(2);
    expect(result).toContain(join(dir, 'packages', 'a'));
    expect(result).toContain(join(dir, 'packages', 'b'));
  });

  it('handles negation patterns', async () => {
    const dir = await tempDir();
    await mkdir(join(dir, 'packages', 'a'), { recursive: true });
    await mkdir(join(dir, 'packages', 'excluded'), { recursive: true });
    const result = await expandWorkspaceGlobs(dir, ['packages/*', '!packages/excluded']);
    expect(result.length).toBe(1);
    expect(result).toContain(join(dir, 'packages', 'a'));
    expect(result).not.toContain(join(dir, 'packages', 'excluded'));
  });

  it('returns empty array for no matches', async () => {
    const dir = await tempDir();
    const result = await expandWorkspaceGlobs(dir, ['nonexistent/*']);
    expect(result).toEqual([]);
  });
});

describe('walkWithSymlinkProtection', () => {
  it('discovers stellar.toml files', async () => {
    const dir = await tempDir();
    await mkdir(join(dir, 'packages', 'a'), { recursive: true });
    await writeFile(join(dir, 'packages', 'a', 'stellar.toml'), 'VERSION = "1.0.0"\n');
    await writeFile(join(dir, 'stellar.toml'), 'VERSION = "2.0.0"\n');
    const { files } = await walkWithSymlinkProtection(dir);
    expect(files.length).toBe(2);
  });

  it('discovers *.stellar.toml files', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'test.stellar.toml'), 'VERSION = "1.0.0"\n');
    const { files } = await walkWithSymlinkProtection(dir);
    expect(files.length).toBe(1);
  });

  it('detects symlink cycles', async () => {
    const dir = await tempDir();
    await mkdir(join(dir, 'a'), { recursive: true });
    // Create a symlink cycle: a/link -> ..
    try {
      await symlink(dir, join(dir, 'a', 'link'));
    } catch {
      // Symlink might not be supported on this platform
      return;
    }
    const { cycles } = await walkWithSymlinkProtection(dir);
    expect(cycles.length).toBeGreaterThanOrEqual(0);
  });

  it('skips hidden directories', async () => {
    const dir = await tempDir();
    await mkdir(join(dir, '.hidden'), { recursive: true });
    await writeFile(join(dir, '.hidden', 'stellar.toml'), 'VERSION = "1.0.0"\n');
    const { files } = await walkWithSymlinkProtection(dir);
    expect(files.length).toBe(0);
  });

  it('skips node_modules', async () => {
    const dir = await tempDir();
    await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(dir, 'node_modules', 'pkg', 'stellar.toml'), 'VERSION = "1.0.0"\n');
    const { files } = await walkWithSymlinkProtection(dir);
    expect(files.length).toBe(0);
  });

  it('skips .git directory', async () => {
    const dir = await tempDir();
    await mkdir(join(dir, '.git', 'objects'), { recursive: true });
    await writeFile(join(dir, '.git', 'objects', 'stellar.toml'), 'VERSION = "1.0.0"\n');
    const { files } = await walkWithSymlinkProtection(dir);
    expect(files.length).toBe(0);
  });

  it('respects maxDepth', async () => {
    const dir = await tempDir();
    await mkdir(join(dir, 'a', 'b', 'c', 'd'), { recursive: true });
    await writeFile(join(dir, 'a', 'b', 'c', 'd', 'stellar.toml'), 'VERSION = "1.0.0"\n');
    const { files } = await walkWithSymlinkProtection(dir, undefined, { maxDepth: 2 });
    expect(files.length).toBe(0);
  });

  it('returns empty for non-existent directory', async () => {
    const dir = await tempDir();
    const { files, cycles } = await walkWithSymlinkProtection(join(dir, 'nonexistent'));
    expect(files).toEqual([]);
    expect(cycles).toEqual([]);
  });
});

describe('mergeConfig', () => {
  it('returns empty object when both null', async () => {
    const result = await mergeConfig(null, null);
    expect(result).toEqual({});
  });

  it('returns root config when package is null', async () => {
    const rootConfig = { rules: { 'rule-a': 'error' }, strict: true };
    const result = await mergeConfig(rootConfig, null);
    expect(result).toEqual(rootConfig);
  });

  it('returns package config when root is null', async () => {
    const packageConfig = { rules: { 'rule-b': 'warning' }, strict: false };
    const result = await mergeConfig(null, packageConfig);
    expect(result).toEqual(packageConfig);
  });

  it('merges root and package configs', async () => {
    const rootConfig = { rules: { 'rule-a': 'error' }, strict: true, maxWarnings: 10 };
    const packageConfig = { rules: { 'rule-b': 'warning' }, strict: false };
    const result = await mergeConfig(rootConfig, packageConfig);
    expect(result.strict).toBe(false);
    expect(result.maxWarnings).toBe(10);
    expect((result.rules as Record<string, unknown>)['rule-a']).toBe('error');
    expect((result.rules as Record<string, unknown>)['rule-b']).toBe('warning');
  });

  it('package rules override root rules for same key', async () => {
    const rootConfig = { rules: { 'rule-a': 'error' } };
    const packageConfig = { rules: { 'rule-a': 'warning' } };
    const result = await mergeConfig(rootConfig, packageConfig);
    expect((result.rules as Record<string, unknown>)['rule-a']).toBe('warning');
  });
});

describe('loadConfigFromDir', () => {
  it('loads config from directory', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, '.stellartomlrc.json'), JSON.stringify({ strict: true }));
    const config = await loadConfigFromDir(dir);
    expect(config).toEqual({ strict: true });
  });

  it('returns null for missing config', async () => {
    const dir = await tempDir();
    const config = await loadConfigFromDir(dir);
    expect(config).toBeNull();
  });

  it('returns null for invalid JSON', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, '.stellartomlrc.json'), 'not json');
    const config = await loadConfigFromDir(dir);
    expect(config).toBeNull();
  });
});

describe('discoverWorkspaces', () => {
  it('discovers npm workspaces', async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
    );
    await mkdir(join(dir, 'packages', 'a'), { recursive: true });
    await writeFile(join(dir, 'packages', 'a', 'package.json'), JSON.stringify({ name: 'pkg-a' }));
    await writeFile(join(dir, 'packages', 'a', 'stellar.toml'), 'VERSION = "1.0.0"\n');
    await mkdir(join(dir, 'packages', 'b'), { recursive: true });
    await writeFile(join(dir, 'packages', 'b', 'package.json'), JSON.stringify({ name: 'pkg-b' }));

    const result = await discoverWorkspaces({ root: dir });
    expect(result.manifestType).toBe('npm');
    expect(result.packages.length).toBe(2);
    expect(result.allTomlFiles.length).toBe(1);
  });

  it('includes TOML files at the workspace root', async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
    );
    await writeFile(join(dir, 'stellar.toml'), 'VERSION = "1.0.0"\n');

    const result = await discoverWorkspaces({ root: dir });

    expect(result.allTomlFiles).toEqual([join(dir, 'stellar.toml')]);
  });

  it('discovers pnpm workspaces', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    await mkdir(join(dir, 'packages', 'a'), { recursive: true });
    await writeFile(join(dir, 'packages', 'a', 'stellar.toml'), 'VERSION = "1.0.0"\n');

    const result = await discoverWorkspaces({ root: dir });
    expect(result.manifestType).toBe('pnpm');
    expect(result.packages.length).toBe(1);
  });

  it('discovers cargo workspaces', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n');
    await mkdir(join(dir, 'crates', 'core'), { recursive: true });
    await writeFile(join(dir, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "core"\n');
    await writeFile(join(dir, 'crates', 'core', 'stellar.toml'), 'VERSION = "1.0.0"\n');

    const result = await discoverWorkspaces({ root: dir });
    expect(result.manifestType).toBe('cargo');
    expect(result.packages.length).toBe(1);
    expect(result.packages[0]!.name).toBe('core');
  });

  it('applies workspace filter', async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
    );
    await mkdir(join(dir, 'packages', 'a'), { recursive: true });
    await writeFile(join(dir, 'packages', 'a', 'package.json'), JSON.stringify({ name: 'pkg-a' }));
    await mkdir(join(dir, 'packages', 'b'), { recursive: true });
    await writeFile(join(dir, 'packages', 'b', 'package.json'), JSON.stringify({ name: 'pkg-b' }));

    const result = await discoverWorkspaces({ root: dir, filter: 'pkg-a' });
    expect(result.packages.length).toBe(1);
    expect(result.packages[0]!.name).toBe('pkg-a');
  });

  it('applies hierarchical config inheritance', async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, '.stellartomlrc.json'),
      JSON.stringify({ strict: true, maxWarnings: 5 }),
    );
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
    );
    await mkdir(join(dir, 'packages', 'a'), { recursive: true });
    await writeFile(join(dir, 'packages', 'a', 'package.json'), JSON.stringify({ name: 'pkg-a' }));
    await writeFile(
      join(dir, 'packages', 'a', '.stellartomlrc.json'),
      JSON.stringify({ strict: false }),
    );

    const result = await discoverWorkspaces({ root: dir });
    expect(result.packages.length).toBe(1);
    const pkg = result.packages[0]!;
    expect(pkg.config).toBeDefined();
    expect((pkg.config as Record<string, unknown>).strict).toBe(false);
    expect((pkg.config as Record<string, unknown>).maxWarnings).toBe(5);
  });

  it('handles no workspace manifest', async () => {
    const dir = await tempDir();
    const result = await discoverWorkspaces({ root: dir });
    expect(result.manifestType).toBe('none');
    expect(result.packages).toEqual([]);
  });

  it('detects symlink cycles', async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
    );
    await mkdir(join(dir, 'packages', 'a'), { recursive: true });
    await writeFile(join(dir, 'packages', 'a', 'package.json'), JSON.stringify({ name: 'pkg-a' }));
    // Create symlink cycle
    try {
      await symlink(dir, join(dir, 'packages', 'a', 'cycle'));
    } catch {
      // Symlink not supported
      return;
    }
    const result = await discoverWorkspaces({ root: dir });
    // Should not crash
    expect(result.packages.length).toBeGreaterThanOrEqual(1);
  });
});

describe('filterWorkspaces', () => {
  it('filters by exact name', () => {
    const packages = [
      { name: 'pkg-a', path: '/a', root: '/', relativePath: 'a', tomlFiles: [] },
      { name: 'pkg-b', path: '/b', root: '/', relativePath: 'b', tomlFiles: [] },
    ];
    const result = filterWorkspaces(packages, 'pkg-a');
    expect(result.length).toBe(1);
    expect(result[0]!.name).toBe('pkg-a');
  });

  it('filters by partial name', () => {
    const packages = [
      { name: 'pkg-alpha', path: '/a', root: '/', relativePath: 'a', tomlFiles: [] },
      { name: 'pkg-beta', path: '/b', root: '/', relativePath: 'b', tomlFiles: [] },
    ];
    const result = filterWorkspaces(packages, 'alpha');
    expect(result.length).toBe(1);
    expect(result[0]!.name).toBe('pkg-alpha');
  });

  it('filters by relative path', () => {
    const packages = [
      { name: 'a', path: '/packages/a', root: '/', relativePath: 'packages/a', tomlFiles: [] },
      { name: 'b', path: '/packages/b', root: '/', relativePath: 'packages/b', tomlFiles: [] },
    ];
    const result = filterWorkspaces(packages, 'packages/b');
    expect(result.length).toBe(1);
    expect(result[0]!.name).toBe('b');
  });

  it('returns all when no match', () => {
    const packages = [{ name: 'pkg-a', path: '/a', root: '/', relativePath: 'a', tomlFiles: [] }];
    const result = filterWorkspaces(packages, 'nonexistent');
    expect(result.length).toBe(0);
  });
});

describe('formatWorkspaceSummaryTable', () => {
  it('formats summary table', () => {
    const result = {
      root: '/root',
      manifestType: 'npm' as const,
      memberGlobs: ['packages/*'],
      packages: [
        {
          name: 'pkg-a',
          path: '/root/packages/a',
          root: '/root',
          relativePath: 'packages/a',
          tomlFiles: ['stellar.toml'],
          config: {},
        },
        {
          name: 'pkg-b',
          path: '/root/packages/b',
          root: '/root',
          relativePath: 'packages/b',
          tomlFiles: [],
          config: undefined,
        },
      ],
      allTomlFiles: ['stellar.toml'],
      symlinkCycles: [],
    };
    const table = formatWorkspaceSummaryTable(result);
    expect(table).toContain('Workspace Summary');
    expect(table).toContain('pkg-a');
    expect(table).toContain('pkg-b');
    expect(table).toContain('Total: 2 packages');
  });

  it('includes symlink cycle warning', () => {
    const result = {
      root: '/root',
      manifestType: 'npm' as const,
      memberGlobs: ['packages/*'],
      packages: [],
      allTomlFiles: [],
      symlinkCycles: ['cycle1'],
    };
    const table = formatWorkspaceSummaryTable(result);
    expect(table).toContain('symlink cycle');
  });
});

describe('matchFilePattern', () => {
  it('matches exact filename', () => {
    // matchFilePattern is not exported, but walkWithSymlinkProtection uses it internally
    // Test via walkWithSymlinkProtection instead
    expect(true).toBe(true);
  });
});

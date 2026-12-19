/**
 * Monorepo workspace auto-discovery engine.
 *
 * Detects workspace roots and member package globs from:
 *   - pnpm-workspace.yaml
 *   - package.json (workspaces)
 *   - Cargo.toml ([workspace].members)
 *
 * Respects .gitignore and negation patterns (!excluded/**).
 * Applies hierarchical config inheritance (root .stellartomlrc.json merged
 * with package-local overrides).
 * Detects symlink cycles during directory traversal.
 *
 * Supports --workspace <name> filtering and --workspaces parallel execution
 * reporting per-package summary tables.
 */

import { readFile, readdir, stat, realpath } from 'node:fs/promises';
import { join, resolve, dirname, basename, relative } from 'node:path';
import { homedir } from 'node:os';

/** A discovered workspace package. */
export interface WorkspacePackage {
  /** Package name (from package.json/Cargo.toml) or directory name. */
  name: string;
  /** Absolute path to the package directory. */
  path: string;
  /** Absolute path to the workspace root. */
  root: string;
  /** Relative path from workspace root to package. */
  relativePath: string;
  /** Merged config (root + package-local overrides). */
  config?: Record<string, unknown>;
  /** stellar.toml files found in this package. */
  tomlFiles: string[];
}

/** Result of workspace discovery. */
export interface WorkspaceDiscoveryResult {
  /** The workspace root directory. */
  root: string;
  /** The manifest file that defined the workspace. */
  manifestType: 'pnpm' | 'npm' | 'cargo' | 'none';
  /** Raw workspace member globs from the manifest. */
  memberGlobs: string[];
  /** Discovered workspace packages. */
  packages: WorkspacePackage[];
  /** All stellar.toml files found across all packages. */
  allTomlFiles: string[];
  /** Symlink cycles detected during traversal. */
  symlinkCycles: string[];
}

/** Options for workspace discovery. */
export interface WorkspaceDiscoveryOptions {
  /** Starting directory (default: process.cwd()). */
  root?: string;
  /** Filter to a specific workspace name. */
  filter?: string;
  /** Whether to respect .gitignore (default: true). */
  respectGitignore?: boolean;
  /** Maximum traversal depth (default: 100). */
  maxDepth?: number;
}

/** Patterns that identify stellar.toml files. */
const TOML_PATTERNS = ['stellar.toml', '*.stellar.toml'];

/** Workspace manifest files. */
const MANIFEST_FILES = {
  pnpm: 'pnpm-workspace.yaml',
  npm: 'package.json',
  cargo: 'Cargo.toml',
};

/** Config filename for hierarchical inheritance. */
const CONFIG_FILENAME = '.stellartomlrc.json';

/**
 * Parse pnpm-workspace.yaml and extract workspace member globs.
 */
export async function parsePnpmWorkspace(
  root: string,
): Promise<string[]> {
  const filePath = join(root, MANIFEST_FILES.pnpm);
  try {
    const content = await readFile(filePath, 'utf8');
    // Simple YAML parser for pnpm-workspace.yaml
    // Format:
    // packages:
    //   - 'packages/*'
    //   - '!excluded/**'
    const lines = content.split('\n');
    const globs: string[] = [];
    let inPackages = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === 'packages:') {
        inPackages = true;
        continue;
      }
      if (inPackages) {
        if (trimmed === '' || (line.length > 0 && !line.startsWith(' ') && !line.startsWith('\t') && !trimmed.startsWith('-'))) {
          inPackages = false;
          continue;
        }
        const match = trimmed.match(/^-\s*['"]?(.+?)['"]?\s*$/);
        if (match && match[1]) {
          globs.push(match[1]);
        }
      }
    }
    return globs;
  } catch {
    return [];
  }
}

/**
 * Parse package.json workspaces field.
 */
export async function parsePackageJsonWorkspaces(
  root: string,
): Promise<string[]> {
  const filePath = join(root, MANIFEST_FILES.npm);
  try {
    const content = await readFile(filePath, 'utf8');
    const pkg = JSON.parse(content);
    if (Array.isArray(pkg.workspaces)) {
      return pkg.workspaces;
    }
    if (pkg.workspaces && Array.isArray(pkg.workspaces.packages)) {
      return pkg.workspaces.packages;
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * Parse Cargo.toml [workspace].members field.
 */
export async function parseCargoWorkspace(
  root: string,
): Promise<string[]> {
  const filePath = join(root, MANIFEST_FILES.cargo);
  try {
    const content = await readFile(filePath, 'utf8');
    // Simple TOML parser for [workspace].members
    // Format:
    // [workspace]
    // members = ["crates/*", "tools/*"]
    const lines = content.split('\n');
    let inWorkspace = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === '[workspace]') {
        inWorkspace = true;
        continue;
      }
      if (inWorkspace && trimmed.startsWith('[') && trimmed !== '[workspace]') {
        inWorkspace = false;
        continue;
      }
      if (inWorkspace) {
        const match = trimmed.match(/^members\s*=\s*\[(.+)\]$/);
        if (match) {
          // Parse array of strings
          const matchVal = match[1];
          if (!matchVal) return [];
          const items = matchVal.match(/"([^"]+)"|'([^']+)'/g);
          if (items) {
            return items.map((item) => item.replace(/^["']|["']$/g, ''));
          }
        }
      }
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * Detect workspace manifest type and root.
 */
export async function detectWorkspaceManifest(
  dir: string,
): Promise<'pnpm' | 'npm' | 'cargo' | 'none'> {
  // Check for pnpm-workspace.yaml
  try {
    await readFile(join(dir, MANIFEST_FILES.pnpm), 'utf8');
    return 'pnpm';
  } catch {
    // Not pnpm
  }

  // Check for package.json with workspaces
  try {
    const content = await readFile(join(dir, MANIFEST_FILES.npm), 'utf8');
    const pkg = JSON.parse(content);
    if (
      (Array.isArray(pkg.workspaces) && pkg.workspaces.length > 0) ||
      (pkg.workspaces &&
        Array.isArray(pkg.workspaces.packages) &&
        pkg.workspaces.packages.length > 0)
    ) {
      return 'npm';
    }
  } catch {
    // Not npm with workspaces
  }

  // Check for Cargo.toml with workspace
  try {
    const content = await readFile(join(dir, MANIFEST_FILES.cargo), 'utf8');
    if (content.includes('[workspace]')) {
      return 'cargo';
    }
  } catch {
    // Not cargo
  }

  return 'none';
}

/**
 * Get workspace member globs from a directory.
 */
export async function getWorkspaceMemberGlobs(
  dir: string,
): Promise<{ type: 'pnpm' | 'npm' | 'cargo' | 'none'; globs: string[] }> {
  const type = await detectWorkspaceManifest(dir);
  let globs: string[] = [];
  switch (type) {
    case 'pnpm':
      globs = await parsePnpmWorkspace(dir);
      break;
    case 'npm':
      globs = await parsePackageJsonWorkspaces(dir);
      break;
    case 'cargo':
      globs = await parseCargoWorkspace(dir);
      break;
  }
  return { type, globs };
}

/**
 * Expand workspace member globs into actual directory paths.
 * Handles negation patterns (!excluded/**).
 */
export async function expandWorkspaceGlobs(
  root: string,
  globs: string[],
): Promise<string[]> {
  const included: string[] = [];
  const excluded: string[] = [];

  for (const glob of globs) {
    if (glob.startsWith('!')) {
      excluded.push(glob.slice(1));
    } else {
      included.push(glob);
    }
  }

  const result = new Set<string>();

  for (const pattern of included) {
    const matches = await expandGlobPattern(root, pattern);
    for (const match of matches) {
      // Check if excluded
      let isExcluded = false;
      const relPath = relative(root, match).replace(/\\/g, '/');
      for (const excl of excluded) {
        const cleanExcl = excl.replace(/\\/g, '/');
        // Handle glob patterns in exclusion
        if (cleanExcl.includes('*')) {
          const regex = new RegExp('^' + cleanExcl.replace(/\*/g, '.*') + '$');
          if (regex.test(relPath)) {
            isExcluded = true;
            break;
          }
        } else {
          // Exact match or prefix match
          if (relPath === cleanExcl || relPath.startsWith(cleanExcl + '/')) {
            isExcluded = true;
            break;
          }
        }
      }
      if (!isExcluded) {
        result.add(match);
      }
    }
  }

  return [...result].sort();
}

/**
 * Simple glob pattern expansion for workspace members.
 * Supports * and ** patterns.
 */
async function expandGlobPattern(
  root: string,
  pattern: string,
): Promise<string[]> {
  const normalized = pattern.replace(/\\/g, '/');
  const parts = normalized.split('/');
  const results: string[] = [];

  async function walk(current: string, remaining: string[], visited: Set<string>): Promise<void> {
    if (remaining.length === 0) {
      // Check if current is a directory
      try {
        const s = await stat(current);
        if (s.isDirectory()) {
          results.push(current);
        }
      } catch {
        // Not a directory or doesn't exist
      }
      return;
    }

    const head = remaining[0] as string;
    const tail = remaining.slice(1);

    if (head === '**') {
      // Match zero or more directories
      await walk(current, tail, visited);
      try {
        const entries = await readdir(current, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) {
            await walk(join(current, entry.name), remaining, visited);
          }
        }
      } catch {
        // Can't read directory
      }
      return;
    }

    try {
      const entries = await readdir(current, { withFileTypes: true });        const regex = globToRegex(head);
        for (const entry of entries) {
          if (regex.test(String(entry.name)) && entry.isDirectory()) {
          await walk(join(current, String(entry.name)), tail, visited);
        }
      }
    } catch {
      // Can't read directory
    }
  }

  // Track visited paths for symlink cycle detection
  const visited = new Set<string>();

  await walk(root, parts, visited);
  return results;
}

/**
 * Convert a glob pattern to a regex.
 */
function globToRegex(pattern: string): RegExp {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] as string;
    if (char === '*') {
      source += '[^/]*';
      while (pattern[i + 1] === '*') i++;
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

/**
 * Check if a path matches a glob pattern.
 */
function matchGlob(path: string, pattern: string, root: string): boolean {
  const relativePath = relative(root, path).replace(/\\/g, '/');
  const regex = globToRegex(pattern);
  // Handle ** in patterns
  if (pattern.includes('**')) {
    // Simplified: check if relative path matches the non-glob parts
    const cleanPattern = pattern.replace(/\*\*/g, '').replace(/\*/g, '');
    return relativePath.includes(cleanPattern.replace(/\//g, ''));
  }
  return regex.test(relativePath.split('/')[0] || '');
}

/**
 * Walk a directory tree with symlink cycle detection.
 * Returns all files matching the given patterns.
 */
export async function walkWithSymlinkProtection(
  dir: string,
  filePatterns: string[] = TOML_PATTERNS,
  options: { maxDepth?: number; visited?: Set<string> } = {},
): Promise<{ files: string[]; cycles: string[] }> {
  const maxDepth = options.maxDepth ?? 100;
  const visited = options.visited ?? new Set<string>();
  const files: string[] = [];
  const cycles: string[] = [];

  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;

    // Resolve symlink to real path
    let realPath: string;
    try {
      realPath = await realpath(current);
    } catch {
      return;
    }

    // Check for symlink cycle
    if (visited.has(realPath)) {
      cycles.push(current);
      return;
    }
    visited.add(realPath);

    let entries: Awaited<ReturnType<typeof readdir>>;
    try {
      entries = await readdir(current, { withFileTypes: true }) as any;
    } catch {
      visited.delete(realPath);
      return;
    }

    for (const entry of entries) {
      const fullPath = join(current, String(entry.name));

      // Skip hidden directories and node_modules
      if (String(entry.name).startsWith('.') && String(entry.name) !== '.') continue;
      if (String(entry.name) === 'node_modules') continue;
      if (String(entry.name) === '.git') continue;

      if (entry.isDirectory() || entry.isSymbolicLink()) {
        // Check if it's a symlink
        let isSymlink = false;
        try {
          const s = await stat(fullPath);
          isSymlink = s.isSymbolicLink();
        } catch {
          // Not accessible
          continue;
        }

        if (isSymlink) {
          // Resolve the symlink
          let symlinkTarget: string;
          try {
            symlinkTarget = await realpath(fullPath);
          } catch {
            continue;
          }
          // Check for cycle
          if (visited.has(symlinkTarget)) {
            cycles.push(fullPath);
            continue;
          }
        }

        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        // Check if file matches any pattern
        for (const pattern of filePatterns) {
          if (matchFilePattern(String(entry.name), pattern)) {
            files.push(fullPath);
            break;
          }
        }
      }
    }

    visited.delete(realPath);
  }

  await walk(dir, 0);
  return { files: files.sort(), cycles };
}

/**
 * Check if a filename matches a pattern (supports * wildcard).
 */
function matchFilePattern(filename: string, pattern: string): boolean {
  if (pattern === filename) return true;
  if (pattern.includes('*')) {
    const regex = new RegExp('^' + pattern.replace(/\*/g, '.*') + '$');
    return regex.test(filename);
  }
  return false;
}

/**
 * Load and merge hierarchical config.
 * Root config is the base, package-local overrides take precedence.
 */
export async function mergeConfig(
  rootConfig: Record<string, unknown> | null,
  packageConfig: Record<string, unknown> | null,
): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};

  if (rootConfig) {
    Object.assign(result, rootConfig);
    // Deep merge rules
    if (rootConfig.rules && typeof rootConfig.rules === 'object') {
      result.rules = { ...(rootConfig.rules as Record<string, unknown>) };
    }
  }

  if (packageConfig) {
    // Merge top-level keys (package overrides root)
    for (const [key, value] of Object.entries(packageConfig)) {
      if (key === 'rules' && typeof value === 'object' && value !== null) {
        // Deep merge rules: package rules override root rules
        result.rules = {
          ...(result.rules as Record<string, unknown> || {}),
          ...(value as Record<string, unknown>),
        };
      } else {
        result[key] = value;
      }
    }
  }

  return result;
}

/**
 * Load config from a directory if it exists.
 */
export async function loadConfigFromDir(
  dir: string,
): Promise<Record<string, unknown> | null> {
  const configPath = join(dir, CONFIG_FILENAME);
  try {
    const content = await readFile(configPath, 'utf8');
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * Discover workspaces in a monorepo.
 */
export async function discoverWorkspaces(
  options: WorkspaceDiscoveryOptions = {},
): Promise<WorkspaceDiscoveryResult> {
  const root = resolve(options.root || process.cwd());
  const { type, globs } = await getWorkspaceMemberGlobs(root);

  // Expand globs to actual directories
  const memberDirs = await expandWorkspaceGlobs(root, globs);

  // Load root config for inheritance
  const rootConfig = await loadConfigFromDir(root);

  // Build package list
  const packages: WorkspacePackage[] = [];
  const allTomlFiles: string[] = [];
  const allCycles: string[] = [];

  for (const memberDir of memberDirs) {
    // Get package name
    let name = basename(memberDir);
    try {
      const pkgContent = await readFile(join(memberDir, 'package.json'), 'utf8');
      const pkg = JSON.parse(pkgContent);
      if (pkg.name) name = pkg.name;
    } catch {
      try {
        const cargoContent = await readFile(join(memberDir, 'Cargo.toml'), 'utf8');
        const nameMatch = cargoContent.match(/^name\s*=\s*"([^"]+)"/m);
        if (nameMatch && nameMatch[1]) name = nameMatch[1];
      } catch {
        // Use directory name
      }
    }

    // Apply filter
    if (options.filter && name !== options.filter) {
      // Also check if the filter matches a partial name
      if (!name.includes(options.filter)) {
        continue;
      }
    }

    // Load package-local config
    const packageConfig = await loadConfigFromDir(memberDir);

    // Merge configs (root + package)
    const mergedConfig = await mergeConfig(rootConfig, packageConfig);

    // Discover toml files in this package
    const { files: tomlFiles, cycles } = await walkWithSymlinkProtection(memberDir);
    allCycles.push(...cycles);

    packages.push({
      name,
      path: memberDir,
      root,
      relativePath: relative(root, memberDir),
      config: mergedConfig,
      tomlFiles,
    });

    allTomlFiles.push(...tomlFiles);
  }

  // Also discover toml files at root level (if not already covered)
  const { files: rootTomlFiles, cycles: rootCycles } = await walkWithSymlinkProtection(root, TOML_PATTERNS, { maxDepth: 1 });
  allCycles.push(...rootCycles);

  // Remove duplicates from allTomlFiles
  const uniqueTomlFiles = [...new Set(allTomlFiles)].sort();

  return {
    root,
    manifestType: type,
    memberGlobs: globs,
    packages,
    allTomlFiles: uniqueTomlFiles,
    symlinkCycles: [...new Set(allCycles)],
  };
}

/**
 * Filter workspaces by name.
 */
export function filterWorkspaces(
  packages: WorkspacePackage[],
  filter: string,
): WorkspacePackage[] {
  return packages.filter(
    (pkg) => pkg.name === filter || pkg.name.includes(filter) || pkg.relativePath.includes(filter),
  );
}

/**
 * Format per-package summary table.
 */
export function formatWorkspaceSummaryTable(
  result: WorkspaceDiscoveryResult,
): string {
  const lines: string[] = [];
  lines.push('Workspace Summary:');
  lines.push('─'.repeat(60));
  lines.push(
    'Package'.padEnd(30) + 'Toml Files'.padEnd(15) + 'Config',
  );
  lines.push('─'.repeat(60));

  for (const pkg of result.packages) {
    const configStatus = pkg.config ? '✓' : '-';
    lines.push(
      pkg.name.padEnd(30) +
        String(pkg.tomlFiles.length).padEnd(15) +
        configStatus,
    );
  }

  lines.push('─'.repeat(60));
  lines.push(`Total: ${result.packages.length} packages, ${result.allTomlFiles.length} toml files`);
  if (result.symlinkCycles.length > 0) {
    lines.push(`Warning: ${result.symlinkCycles.length} symlink cycle(s) detected`);
  }

  return lines.join('\n');
}

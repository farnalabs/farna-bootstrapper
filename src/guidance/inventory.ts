import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DRIFT_CODE,
  GUIDANCE_INVENTORY_EXCLUDED_DIRS,
  GUIDANCE_OUTPUT_DIR,
  GUIDANCE_ROOT_FILE,
  LOCK_PATH,
  OUTSIDE_OWNERSHIP_CODE,
} from '../core/constants.js';
import { compareCodepoints, sha256Hex } from '../core/json.js';
import { type Lockfile, recordedEntry } from '../lock/lockfile.js';

/**
 * The guidance inventory and the profile tree digest.
 *
 * `check` must not merely compare the files the current plan produces: an
 * `AGENTS.md` somewhere else in the repository could shadow, duplicate or
 * contradict a native one. The inventory walks the profile root, without
 * following symbolic links, and classifies every `AGENTS.md` it finds:
 *
 * - recorded and byte-equal: pass;
 * - recorded and drifted: drift;
 * - unrecorded and not declared by `guidance.userOwned`: fail closed;
 * - declared user-owned and digest-matched: pass;
 * - a symlinked `AGENTS.md` or a symlinked ancestor: fail;
 * - nested under, or containing, a native directory: fail.
 *
 * The gate runs only when the source declares guidance, so a repository with no
 * guidance is never failed for an unrelated `AGENTS.md`. `.git` and
 * `node_modules` are excluded.
 *
 * The profile tree digest is computed over the generated profile tree so a
 * pipeline can compare the tree `check` inspected with the tree a run observed:
 * sort the set of `AGENTS.md` (root and native), every `.farna-guidance/**`
 * file, the generated `.opencode/agents/<persona>.md` and `.farna/lock.json`;
 * for each path in sorted order feed the relative POSIX path, a NUL byte, the
 * file's SHA-256 hex digest and a newline into one SHA-256. The digest is an
 * observed value about the checked tree and is never recorded in the lockfile.
 */

export type UserOwnedGuidance = { path: string; sha256: string };

export type GuidanceInventoryIssue = {
  path: string;
  /** `modified` for a recorded file whose bytes changed; `unexpected` otherwise. */
  kind: 'modified' | 'unexpected';
  code: typeof DRIFT_CODE | typeof OUTSIDE_OWNERSHIP_CODE;
  detail: string;
};

export type GuidanceInventory = {
  /** Every `AGENTS.md` the walk found, repository-relative. */
  scanned: string[];
  /** Every `AGENTS.md` that is recorded or declared user-owned and matches. */
  passed: string[];
  /** Every classification that is not a pass. */
  issues: GuidanceInventoryIssue[];
};

export type GuidanceInventoryOptions = {
  lockfile: Lockfile | undefined;
  /** Directories the source and the lockfile record as native. */
  nativeDirectories: readonly string[];
  /** `<directory>/AGENTS.md` for every native directory. */
  nativePaths: readonly string[];
  userOwned: readonly UserOwnedGuidance[];
};

type WalkResult = {
  found: string[];
  symlinks: string[];
};

type ChildDirectory = { absolute: string; path: string };

/** The classification of one `AGENTS.md`: either a pass or one issue. */
type FileClassification = { passed: string } | { issue: GuidanceInventoryIssue };

function isExcludedDirectory(name: string): boolean {
  return (GUIDANCE_INVENTORY_EXCLUDED_DIRS as readonly string[]).includes(name);
}

function joinPrefix(prefix: string, name: string): string {
  return prefix === '' ? name : `${prefix}/${name}`;
}

/** Sorted directory entries, or an empty list when the directory cannot be read. */
async function sortedEntries(absolute: string): Promise<Dirent[]> {
  try {
    const entries = await readdir(absolute, { withFileTypes: true });
    return entries.sort((a, b) => compareCodepoints(a.name, b.name));
  } catch {
    return [];
  }
}

function symlinkAncestorIssue(path: string, ancestor: string): GuidanceInventoryIssue {
  return {
    path,
    kind: 'modified',
    code: DRIFT_CODE,
    detail: `a symlinked ancestor "${ancestor}" makes the native guidance path unsafe`,
  };
}

/** Collect the child directories first, then recurse concurrently. */
async function walkAgentsFiles(
  absolute: string,
  prefix: string,
  result: WalkResult,
): Promise<void> {
  const entries = await sortedEntries(absolute);
  const children: ChildDirectory[] = [];
  for (const entry of entries) {
    const path = joinPrefix(prefix, entry.name);
    if (entry.isSymbolicLink()) {
      result.symlinks.push(path);
      continue;
    }
    if (entry.isDirectory()) {
      if (!isExcludedDirectory(entry.name)) {
        children.push({ absolute: join(absolute, entry.name), path });
      }
      continue;
    }
    if (entry.isFile() && entry.name === GUIDANCE_ROOT_FILE) {
      result.found.push(path);
    }
  }
  await Promise.all(children.map((child) => walkAgentsFiles(child.absolute, child.path, result)));
}

/** The first directory segment of `path` that is a symbolic link, if any. */
async function symlinkedAncestor(repoRoot: string, path: string): Promise<string | undefined> {
  const segments = path.split('/').slice(0, -1);
  let walked = '';
  for (const segment of segments) {
    walked = walked === '' ? segment : `${walked}/${segment}`;
    const stats = await lstat(join(repoRoot, ...walked.split('/'))).catch(() => undefined);
    if (stats === undefined) {
      return undefined;
    }
    if (stats.isSymbolicLink()) {
      return walked;
    }
    if (!stats.isDirectory()) {
      return walked;
    }
  }
  return undefined;
}

/** A native file must not sit behind a symlink and must not be a symlink itself. */
async function nativePathSymlinkIssue(
  repoRoot: string,
  nativePath: string,
): Promise<GuidanceInventoryIssue | undefined> {
  const ancestor = await symlinkedAncestor(repoRoot, nativePath);
  if (ancestor !== undefined) {
    return symlinkAncestorIssue(nativePath, ancestor);
  }
  const stats = await lstat(join(repoRoot, ...nativePath.split('/'))).catch(() => undefined);
  if (stats?.isSymbolicLink() === true) {
    return {
      path: nativePath,
      kind: 'modified',
      code: DRIFT_CODE,
      detail: 'the managed path is a symbolic link, not a regular file',
    };
  }
  return undefined;
}

/**
 * Every issue a symlink found during the walk implies: an `AGENTS.md` link is
 * refused, and a link on a native path's ancestor chain marks that native path
 * unsafe.
 */
function symlinkIssuesFor(link: string, nativePaths: readonly string[]): GuidanceInventoryIssue[] {
  if (link === GUIDANCE_ROOT_FILE || link.endsWith(`/${GUIDANCE_ROOT_FILE}`)) {
    return [
      {
        path: link,
        kind: 'unexpected',
        code: OUTSIDE_OWNERSHIP_CODE,
        detail: 'an AGENTS.md is a symbolic link; the inventory never follows one',
      },
    ];
  }
  return nativePaths
    .filter((nativePath) => nativePath.startsWith(`${link}/`))
    .map((nativePath) => symlinkAncestorIssue(nativePath, link));
}

function directoryOf(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? '' : path.slice(0, index);
}

/** An `AGENTS.md` that nests with a native directory, or `undefined`. */
function nestedIssue(
  path: string,
  nativeDirectories: ReadonlySet<string>,
): GuidanceInventoryIssue | undefined {
  const directory = directoryOf(path);
  if (directory === '' || nativeDirectories.has(directory)) {
    return undefined;
  }
  const nested = [...nativeDirectories].some(
    (native) =>
      directory === native ||
      directory.startsWith(`${native}/`) ||
      native.startsWith(`${directory}/`),
  );
  if (!nested) {
    return undefined;
  }
  return {
    path,
    kind: 'unexpected',
    code: OUTSIDE_OWNERSHIP_CODE,
    detail:
      'the AGENTS.md nests with a native guidance directory; nested per-directory guidance is refused in this slice',
  };
}

async function readRegularFile(repoRoot: string, path: string): Promise<Buffer | undefined> {
  try {
    const stats = await lstat(join(repoRoot, ...path.split('/')));
    if (!stats.isFile()) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return await readFile(join(repoRoot, ...path.split('/')));
}

/** The recorded / user-owned classification of one regular `AGENTS.md`. */
async function classifyFoundFile(
  repoRoot: string,
  path: string,
  options: GuidanceInventoryOptions,
): Promise<FileClassification> {
  const bytes = await readRegularFile(repoRoot, path);
  if (bytes === undefined) {
    return {
      issue: {
        path,
        kind: 'unexpected',
        code: OUTSIDE_OWNERSHIP_CODE,
        detail: 'the AGENTS.md is not a regular file',
      },
    };
  }
  const digest = sha256Hex(bytes);
  const recorded = recordedEntry(options.lockfile, path);
  if (recorded !== undefined) {
    return recorded.sha256 === digest
      ? { passed: path }
      : {
          issue: {
            path,
            kind: 'modified',
            code: DRIFT_CODE,
            detail: 'the AGENTS.md content differs from the recorded bytes',
          },
        };
  }
  const declared = options.userOwned.find((entry) => entry.path === path);
  if (declared !== undefined) {
    return declared.sha256 === digest
      ? { passed: path }
      : {
          issue: {
            path,
            kind: 'unexpected',
            code: OUTSIDE_OWNERSHIP_CODE,
            detail: 'the AGENTS.md digest does not match its guidance.userOwned declaration',
          },
        };
  }
  return {
    issue: {
      path,
      kind: 'unexpected',
      code: OUTSIDE_OWNERSHIP_CODE,
      detail:
        'the AGENTS.md is not recorded by this tool and is not declared in guidance.userOwned',
    },
  };
}

/**
 * Classify every `AGENTS.md` under the profile root. The caller decides whether
 * the gate applies; this function always performs the walk.
 */
export async function inventoryGuidanceTree(
  repoRoot: string,
  options: GuidanceInventoryOptions,
): Promise<GuidanceInventory> {
  const walk: WalkResult = { found: [], symlinks: [] };
  await walkAgentsFiles(repoRoot, '', walk);

  const issues = new Map<string, GuidanceInventoryIssue>();
  const passed: string[] = [];
  const nativeDirectories = new Set(options.nativeDirectories);
  const setIssue = (issue: GuidanceInventoryIssue): void => {
    if (!issues.has(issue.path)) {
      issues.set(issue.path, issue);
    }
  };

  const nativeIssues = await Promise.all(
    options.nativePaths.map((nativePath) => nativePathSymlinkIssue(repoRoot, nativePath)),
  );
  for (const issue of nativeIssues) {
    if (issue !== undefined) {
      setIssue(issue);
    }
  }

  for (const issue of walk.symlinks.flatMap((link) =>
    symlinkIssuesFor(link, options.nativePaths),
  )) {
    setIssue(issue);
  }

  const unclassified = walk.found.filter((path) => !issues.has(path));
  for (const path of unclassified) {
    const issue = nestedIssue(path, nativeDirectories);
    if (issue !== undefined) {
      setIssue(issue);
    }
  }

  const classifications = await Promise.all(
    walk.found
      .filter((path) => !issues.has(path))
      .map((path) => classifyFoundFile(repoRoot, path, options)),
  );
  for (const classification of classifications) {
    if ('passed' in classification) {
      passed.push(classification.passed);
    } else {
      setIssue(classification.issue);
    }
  }

  return {
    scanned: walk.found.toSorted(compareCodepoints),
    passed: passed.toSorted(compareCodepoints),
    issues: [...issues.values()].toSorted((a, b) => compareCodepoints(a.path, b.path)),
  };
}

export type ProfileTreeDigestOptions = {
  nativePaths: readonly string[];
  activePersona: string | null;
};

/** Collect the regular files under one output directory, without following links. */
async function walkOutputFiles(absolute: string, prefix: string, found: string[]): Promise<void> {
  const entries = await sortedEntries(absolute);
  const children: ChildDirectory[] = [];
  for (const entry of entries) {
    const path = `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      children.push({ absolute: join(absolute, entry.name), path });
    } else if (entry.isFile()) {
      found.push(path);
    }
  }
  await Promise.all(children.map((child) => walkOutputFiles(child.absolute, child.path, found)));
}

async function collectGuidanceOutputFiles(repoRoot: string): Promise<string[]> {
  const found: string[] = [];
  await walkOutputFiles(join(repoRoot, GUIDANCE_OUTPUT_DIR), GUIDANCE_OUTPUT_DIR, found);
  return found;
}

/**
 * The deterministic profile tree digest. See the module comment for the exact
 * algorithm. Only regular files that exist are fed; a deletion shrinks the set,
 * which changes the digest. Reads are issued concurrently, then folded into the
 * hash in sorted order so the digest stays deterministic.
 */
export async function computeProfileTreeSha(
  repoRoot: string,
  options: ProfileTreeDigestOptions,
): Promise<string> {
  const paths = new Set<string>([GUIDANCE_ROOT_FILE, LOCK_PATH]);
  for (const nativePath of options.nativePaths) {
    paths.add(nativePath);
  }
  for (const path of await collectGuidanceOutputFiles(repoRoot)) {
    paths.add(path);
  }
  if (options.activePersona !== null) {
    paths.add(`.opencode/agents/${options.activePersona}.md`);
  }
  const ordered = [...paths].toSorted(compareCodepoints);
  const contents = await Promise.all(ordered.map((path) => readRegularFile(repoRoot, path)));
  const hash = createHash('sha256');
  for (const [index, path] of ordered.entries()) {
    const bytes = contents[index];
    if (bytes === undefined) {
      continue;
    }
    hash.update(path, 'utf8');
    hash.update('\0');
    hash.update(sha256Hex(bytes));
    hash.update('\n');
  }
  return hash.digest('hex');
}

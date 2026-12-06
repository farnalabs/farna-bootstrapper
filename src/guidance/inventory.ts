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

function isExcludedDirectory(name: string): boolean {
  return (GUIDANCE_INVENTORY_EXCLUDED_DIRS as readonly string[]).includes(name);
}

async function walkAgentsFiles(
  absolute: string,
  prefix: string,
  result: WalkResult,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(absolute, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => compareCodepoints(a.name, b.name))) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      result.symlinks.push(path);
      continue;
    }
    if (entry.isDirectory()) {
      if (isExcludedDirectory(entry.name)) {
        continue;
      }
      await walkAgentsFiles(join(absolute, entry.name), path, result);
      continue;
    }
    if (entry.isFile() && entry.name === GUIDANCE_ROOT_FILE) {
      result.found.push(path);
    }
  }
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

function directoryOf(path: string): string {
  const index = path.lastIndexOf('/');
  return index === -1 ? '' : path.slice(0, index);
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

  // A declared native file must not sit behind a symlink. The walk cannot see
  // an `AGENTS.md` behind one (it never descends into a link), so the native
  // layout is checked explicitly.
  for (const nativePath of options.nativePaths) {
    const ancestor = await symlinkedAncestor(repoRoot, nativePath);
    if (ancestor !== undefined) {
      setIssue({
        path: nativePath,
        kind: 'modified',
        code: DRIFT_CODE,
        detail: `a symlinked ancestor "${ancestor}" makes the native guidance path unsafe`,
      });
      continue;
    }
    try {
      const stats = await lstat(join(repoRoot, ...nativePath.split('/')));
      if (stats.isSymbolicLink()) {
        setIssue({
          path: nativePath,
          kind: 'modified',
          code: DRIFT_CODE,
          detail: 'the managed path is a symbolic link, not a regular file',
        });
      }
    } catch {
      // Missing is handled by the plan comparison; the inventory adds nothing.
    }
  }

  // A symlinked `AGENTS.md`, or a symlinked directory on a native path's
  // ancestor chain, is refused wherever the walk encountered it.
  for (const link of walk.symlinks) {
    if (link === GUIDANCE_ROOT_FILE || link.endsWith(`/${GUIDANCE_ROOT_FILE}`)) {
      setIssue({
        path: link,
        kind: 'unexpected',
        code: OUTSIDE_OWNERSHIP_CODE,
        detail: 'an AGENTS.md is a symbolic link; the inventory never follows one',
      });
      continue;
    }
    for (const nativePath of options.nativePaths) {
      if (nativePath.startsWith(`${link}/`)) {
        setIssue({
          path: nativePath,
          kind: 'modified',
          code: DRIFT_CODE,
          detail: `a symlinked ancestor "${link}" makes the native guidance path unsafe`,
        });
      }
    }
  }

  for (const path of walk.found) {
    if (issues.has(path)) {
      continue;
    }
    const directory = directoryOf(path);
    if (directory !== '' && !nativeDirectories.has(directory)) {
      const nested = [...nativeDirectories].some(
        (native) =>
          directory === native ||
          directory.startsWith(`${native}/`) ||
          native.startsWith(`${directory}/`),
      );
      if (nested) {
        setIssue({
          path,
          kind: 'unexpected',
          code: OUTSIDE_OWNERSHIP_CODE,
          detail:
            'the AGENTS.md nests with a native guidance directory; nested per-directory guidance is refused in this slice',
        });
        continue;
      }
    }

    const bytes = await readRegularFile(repoRoot, path);
    if (bytes === undefined) {
      setIssue({
        path,
        kind: 'unexpected',
        code: OUTSIDE_OWNERSHIP_CODE,
        detail: 'the AGENTS.md is not a regular file',
      });
      continue;
    }
    const digest = sha256Hex(bytes);
    const recorded = recordedEntry(options.lockfile, path);
    if (recorded !== undefined) {
      if (recorded.sha256 === digest) {
        passed.push(path);
      } else {
        setIssue({
          path,
          kind: 'modified',
          code: DRIFT_CODE,
          detail: 'the AGENTS.md content differs from the recorded bytes',
        });
      }
      continue;
    }
    const declared = options.userOwned.find((entry) => entry.path === path);
    if (declared !== undefined) {
      if (declared.sha256 === digest) {
        passed.push(path);
      } else {
        setIssue({
          path,
          kind: 'unexpected',
          code: OUTSIDE_OWNERSHIP_CODE,
          detail: 'the AGENTS.md digest does not match its guidance.userOwned declaration',
        });
      }
      continue;
    }
    setIssue({
      path,
      kind: 'unexpected',
      code: OUTSIDE_OWNERSHIP_CODE,
      detail:
        'the AGENTS.md is not recorded by this tool and is not declared in guidance.userOwned',
    });
  }

  return {
    scanned: [...walk.found].sort(compareCodepoints),
    passed: passed.sort(compareCodepoints),
    issues: [...issues.values()].sort((a, b) => compareCodepoints(a.path, b.path)),
  };
}

export type ProfileTreeDigestOptions = {
  nativePaths: readonly string[];
  activePersona: string | null;
};

async function collectGuidanceOutputFiles(repoRoot: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (absolute: string, prefix: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(absolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => compareCodepoints(a.name, b.name))) {
      const path = `${prefix}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(join(absolute, entry.name), path);
      } else if (entry.isFile()) {
        found.push(path);
      }
    }
  };
  await walk(join(repoRoot, GUIDANCE_OUTPUT_DIR), GUIDANCE_OUTPUT_DIR);
  return found;
}

/**
 * The deterministic profile tree digest. See the module comment for the exact
 * algorithm. Only regular files that exist are fed; a deletion shrinks the set,
 * which changes the digest.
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
  const hash = createHash('sha256');
  for (const path of [...paths].sort(compareCodepoints)) {
    const bytes = await readRegularFile(repoRoot, path);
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

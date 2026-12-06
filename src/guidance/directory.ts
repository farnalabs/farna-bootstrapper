import {
  GUIDANCE_INVENTORY_EXCLUDED_DIRS,
  GUIDANCE_OUTPUT_DIR,
  GUIDANCE_ROOT_FILE,
} from '../core/constants.js';
import { compareCodepoints } from '../core/json.js';
import { scopeEntryProblem } from './scope.js';

/**
 * The per-directory native guidance target.
 *
 * A native unit writes its whole body to `<directory>/AGENTS.md`. The directory
 * is repo-relative and root-confined, like a scope, but it carries three extra
 * rules the scope grammar does not:
 *
 * 1. it is a real directory, never the repository root itself (`"."`), because
 *    the root is owned by the always-on router file;
 * 2. it is never the compiler's own `.farna-guidance/` output directory (or a
 *    descendant), because those names are the router-emitted scoped files; and
 * 3. it never nests with another native directory. This slice refuses nested
 *    per-directory files by default rather than assuming a harness precedence
 *    order: two native files on one ancestor chain would make the loaded text
 *    depend on the harness, not on this source.
 *
 * The grammar half is shared with the scope matcher (`scopeEntryProblem`), so a
 * native directory and a scope cannot disagree about what "repo-relative" means.
 */

/** Why a native guidance directory is invalid, or `undefined` when it is valid. */
export function guidanceDirectoryProblem(directory: string): string | undefined {
  const grammar = scopeEntryProblem(directory);
  if (grammar !== undefined) {
    return grammar;
  }
  if (directory === '.') {
    return 'the repository root is not a valid native guidance directory; the root AGENTS.md is the always-on router';
  }
  const segments = directory.split('/');
  if (segments.some((segment) => segment === '.')) {
    return 'a native guidance directory cannot contain a "." segment';
  }
  if (segments[0] === GUIDANCE_OUTPUT_DIR) {
    return `"${GUIDANCE_OUTPUT_DIR}" is compiler-owned; a native guidance file cannot live there`;
  }
  for (const segment of segments) {
    if ((GUIDANCE_INVENTORY_EXCLUDED_DIRS as readonly string[]).includes(segment)) {
      return `a native guidance directory cannot be inside "${segment}": the inventory excludes it, so the emitted file would never be checked`;
    }
  }
  return undefined;
}

/** True when `repoRelative` is the directory itself or lies inside it. */
export function isRepoPathInsideDirectory(directory: string, repoRelative: string): boolean {
  if (directory === '') {
    return true;
  }
  return repoRelative === directory || repoRelative.startsWith(`${directory}/`);
}

/**
 * Two native directories may not write one file, and one may not sit on the
 * other's ancestor chain. Returns the pair description, or `undefined` when
 * every pair is disjoint.
 */
export function nativeDirectoryConflict(directories: readonly string[]): string | undefined {
  const unique = [...new Set(directories)].sort(compareCodepoints);
  for (const directory of unique) {
    const duplicates = directories.filter((entry) => entry === directory).length;
    if (duplicates > 1) {
      return `two native guidance units write the same file: ${directory}/${GUIDANCE_ROOT_FILE}`;
    }
  }
  for (let index = 0; index < unique.length; index += 1) {
    for (let other = index + 1; other < unique.length; other += 1) {
      const left = unique[index] as string;
      const right = unique[other] as string;
      if (isRepoPathInsideDirectory(left, right)) {
        return `"${right}" is nested under the native guidance directory "${left}"; nested per-directory guidance is not supported in this slice`;
      }
      if (isRepoPathInsideDirectory(right, left)) {
        return `"${left}" is nested under the native guidance directory "${right}"; nested per-directory guidance is not supported in this slice`;
      }
    }
  }
  return undefined;
}

/**
 * A `guidance.userOwned` declaration names a file this tool did not write. The
 * path is repo-relative, confined to the root, and names an `AGENTS.md` (the
 * only file the inventory classifies). The digest is the whole file's SHA-256.
 */
export function userOwnedPathProblem(path: string): string | undefined {
  const grammar = scopeEntryProblem(path);
  if (grammar !== undefined) {
    return grammar;
  }
  const segments = path.split('/');
  if (segments[segments.length - 1] !== 'AGENTS.md') {
    return 'a user-owned guidance file must be named "AGENTS.md"';
  }
  for (const segment of segments.slice(0, -1)) {
    if ((GUIDANCE_INVENTORY_EXCLUDED_DIRS as readonly string[]).includes(segment)) {
      return `a user-owned guidance file cannot be inside "${segment}": the inventory excludes it`;
    }
  }
  return undefined;
}

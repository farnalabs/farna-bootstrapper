import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { invalidConfig, pathUnsafe } from '../core/errors.js';

/**
 * The guidance scope grammar and matcher.
 *
 * A scope entry is a repo-relative glob. Matching follows the workspace
 * Context Router rules verbatim:
 *
 * - the repository prefix is matched exact-or-separator: the absolute path
 *   equals the canonical root or starts with root + separator;
 * - a glob matches ANY `/-normalised` suffix of the repo-relative path;
 * - matching is case-insensitive;
 * - several matches load every unit, and no match loads none.
 *
 * The matcher is shared by emission, `doctor --explain` and the tests, so the
 * router a run writes and the answer an operator reads are the same function.
 */

/** The glob grammar this build understands. Anything else is a literal. */
const REGEX_SPECIALS = new Set(['.', '+', '(', ')', '|', '^', '$', '{', '}', '[', ']', '\\']);

/**
 * A scope entry must be repo-relative and root-confined. The refusal is typed
 * (`F003_PATH_UNSAFE`) because a scope that escaped the root would make the
 * selector read outside the repository the profile describes.
 */
export function scopeEntryProblem(entry: string): string | undefined {
  if (entry.trim() === '') {
    return 'scope entry is empty';
  }
  if (entry !== entry.trim()) {
    return 'scope entry has leading or trailing whitespace';
  }
  if (entry.startsWith('/')) {
    return 'scope entry is absolute; use a path relative to the repository root';
  }
  if (/^[A-Za-z]:/.test(entry)) {
    return 'scope entry names a drive letter; use a path relative to the repository root';
  }
  if (entry.startsWith('\\\\') || entry.startsWith('//')) {
    return 'scope entry is a UNC path; use a path relative to the repository root';
  }
  if (entry.includes('\\')) {
    return 'scope entry uses a backslash; use "/" as the separator';
  }
  const segments = entry.split('/');
  if (segments.includes('..')) {
    return 'scope entry contains ".." and is not root-confined';
  }
  if (segments.includes('')) {
    return 'scope entry contains an empty path segment';
  }
  return undefined;
}

/** Throw the typed error for a scope entry that violates the grammar. */
export function assertScopeEntry(entry: string, subject: string): void {
  const problem = scopeEntryProblem(entry);
  if (problem === undefined) {
    return;
  }
  throw pathUnsafe(`invalid guidance scope "${entry}": ${problem}`, {
    subject,
    action:
      'use a repo-relative glob such as "src/**" or "**/README.md"; absolute paths, "..", drive letters, UNC paths and backslashes are refused',
  });
}

/**
 * Compile one scope glob to an anchored, case-insensitive regular expression.
 *
 * `*` matches within one segment, `**` crosses segments, `?` matches one
 * non-separator character. A trailing `/**` also matches the directory's own
 * files, so `src/**` matches `src/a.ts` and `src/x/y.ts`.
 */
export function compileScope(scope: string): RegExp {
  let source = '';
  let index = 0;
  while (index < scope.length) {
    const character = scope[index] as string;
    if (character === '*') {
      if (scope[index + 1] === '*') {
        // `**/` may consume zero directories, so `**/x` matches `x`.
        if (scope[index + 2] === '/') {
          source += '(?:.*/)?';
          index += 3;
          continue;
        }
        source += '.*';
        index += 2;
        continue;
      }
      source += '[^/]*';
      index += 1;
      continue;
    }
    if (character === '?') {
      source += '[^/]';
      index += 1;
      continue;
    }
    source += REGEX_SPECIALS.has(character) ? `\\${character}` : character;
    index += 1;
  }
  return new RegExp(`^${source}$`, 'i');
}

/** Every `/-normalised` suffix of a repo-relative path, longest first. */
export function pathSuffixes(repoRelative: string): string[] {
  const segments = repoRelative.split('/').filter((segment) => segment !== '');
  const suffixes: string[] = [];
  for (let start = 0; start < segments.length; start += 1) {
    suffixes.push(segments.slice(start).join('/'));
  }
  return suffixes;
}

/** Whether one scope glob matches a repo-relative path under the router rules. */
export function matchScope(scope: string, repoRelative: string): boolean {
  const matcher = compileScope(scope);
  return pathSuffixes(repoRelative).some((suffix) => matcher.test(suffix));
}

/** One scope's result, so `--explain` can print the selector chain. */
export type ScopeMatch = {
  scope: string;
  matched: boolean;
  /** The suffix that matched, or `null` when nothing did. */
  matchedSuffix: string | null;
};

/** Every scope's match against one path, in declared order. */
export function matchScopes(scopes: readonly string[], repoRelative: string): ScopeMatch[] {
  return scopes.map((scope) => {
    const matcher = compileScope(scope);
    const suffix = pathSuffixes(repoRelative).find((candidate) => matcher.test(candidate));
    return { scope, matched: suffix !== undefined, matchedSuffix: suffix ?? null };
  });
}

/**
 * Refuse a symlink at any level of a path. A missing level is skipped: a path
 * that does not exist yet is still a valid selector question. Levels are walked
 * root-first, so the refusal always names the first symlinked segment.
 */
async function assertNoSymlinkAlong(root: string, segments: readonly string[]): Promise<void> {
  let walked = '';
  for (const [index, segment] of segments.entries()) {
    walked = walked === '' ? segment : `${walked}/${segment}`;
    let stats: Stats;
    try {
      stats = await lstat(join(root, ...segments.slice(0, index + 1))); // NOSONAR typescript:S9382 — walked root-first so a symlink refusal names the same (first) segment on every run
    } catch (error) {
      // A path that does not exist yet is still a valid selector question.
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw pathUnsafe(`symlink not allowed: ${walked}`, {
        subject: walked,
        action: 'explain a real path inside the repository, not a symbolic link',
      });
    }
  }
}

/**
 * Resolve an `--explain` path to a repo-relative, `/`-normalised path.
 *
 * An absolute input is accepted only when it lies in the canonical repository
 * root (exact-or-separator). Relative input is joined under the root. A
 * symlinked target or a symlinked ancestor is refused: the profile describes
 * the repository it reads, so it never follows a link outside it.
 */
export async function resolveExplainPath(repoRoot: string, input: string): Promise<string> {
  if (input.trim() === '' || input.includes('\0')) {
    throw pathUnsafe('--explain needs a non-empty path', {
      subject: '--explain',
      action: 'pass a repository-relative path, or an absolute path inside the repository',
    });
  }
  const root = await realpath(repoRoot);
  const candidate = isAbsolute(input) ? input : join(root, input);
  const rel = relative(root, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw pathUnsafe('--explain path resolves outside the repository root', {
      subject: input,
      action: 'pass a path inside the repository',
    });
  }
  const segments = rel === '' ? [] : rel.split(sep);
  await assertNoSymlinkAlong(root, segments);
  const normalised = segments.join('/');
  if (normalised.split('/').includes('..')) {
    throw invalidConfig('--explain path cannot traverse ".."', {
      subject: input,
      action: 'pass a path inside the repository',
    });
  }
  return normalised;
}

import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FarnaError } from '../../src/core/errors.js';
import {
  matchScope,
  matchScopes,
  resolveExplainPath,
  scopeEntryProblem,
} from '../../src/guidance/scope.js';
import { createEmptyTempDir, createTempRepo, symlinkFixture } from '../support/temp-repo.js';

const skipSymlinks = process.platform === 'win32';

async function expectPathUnsafe(run: () => Promise<unknown>): Promise<FarnaError> {
  let failure: FarnaError | undefined;
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(FarnaError);
    failure = error as FarnaError;
  }
  expect(failure?.code).toBe('F003_PATH_UNSAFE');
  return failure as FarnaError;
}

describe('guidance scope matching', () => {
  it('matches the repository prefix exact-or-separator and refuses a sibling prefix', async () => {
    const repo = await createEmptyTempDir();
    try {
      expect(await resolveExplainPath(repo.root, repo.root)).toBe('');
      expect(await resolveExplainPath(repo.root, join(repo.root, 'src/index.ts'))).toBe(
        'src/index.ts',
      );
      const sibling = `${repo.root}-other`;
      const failure = await expectPathUnsafe(() =>
        resolveExplainPath(repo.root, join(sibling, 'src/index.ts')),
      );
      expect(failure.message).toContain('outside the repository root');
    } finally {
      await repo.cleanup();
    }
  });

  it('matches any /-normalised suffix of a path', () => {
    expect(matchScope('src/**', 'src/index.ts')).toBe(true);
    expect(matchScope('src/**', 'packages/api/src/index.ts')).toBe(true);
    expect(matchScope('**/*.md', 'docs/guide/intro.md')).toBe(true);
    expect(matchScope('*.md', 'docs/guide/intro.md')).toBe(true);
  });

  it('matches case-insensitively', () => {
    expect(matchScope('SRC/**', 'src/index.ts')).toBe(true);
    expect(matchScope('src/**', 'SRC/INDEX.TS')).toBe(true);
  });

  it('loads every matching scope and none when nothing matches', () => {
    const matches = matchScopes(['src/**', '**/*.ts', 'docs/**'], 'src/index.ts');
    expect(matches.filter((match) => match.matched).map((match) => match.scope)).toEqual([
      'src/**',
      '**/*.ts',
    ]);
    expect(matchScopes(['docs/**'], 'src/index.ts').every((match) => !match.matched)).toBe(true);
  });

  it('does not let a sibling prefix satisfy a path glob', () => {
    expect(matchScope('repo/src/**', 'repo-other/src/index.ts')).toBe(false);
    expect(matchScope('src/**', 'src-other/index.ts')).toBe(false);
  });

  it('refuses absolute, parent-traversal, drive-letter and UNC scopes', () => {
    expect(scopeEntryProblem('/etc/passwd')).toContain('absolute');
    expect(scopeEntryProblem('../outside/**')).toContain('..');
    expect(scopeEntryProblem('C:/repo/src/**')).toContain('drive letter');
    expect(scopeEntryProblem('\\\\server\\share\\**')).toContain('UNC');
    expect(scopeEntryProblem('src\\**')).toContain('backslash');
    expect(scopeEntryProblem('src//**')).toContain('empty path segment');
    expect(scopeEntryProblem('src/**')).toBeUndefined();
  });

  it.skipIf(skipSymlinks)('refuses a symlinked explain target', async () => {
    const repo = await createTempRepo('guidance');
    try {
      await symlinkFixture(repo.root, 'src', 'linked-src');
      const failure = await expectPathUnsafe(() =>
        resolveExplainPath(repo.root, 'linked-src/index.ts'),
      );
      expect(failure.message).toContain('symlink');
    } finally {
      await repo.cleanup();
    }
  });
});

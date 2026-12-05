import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allCheckDrift, runCheck } from '../../src/cli/commands/check.js';
import { runGenerate } from '../../src/cli/commands/generate.js';
import { UpstreamRenderTarget } from '../../src/render/upstream.js';
import { createTempRepo, readText, type TempRepo } from '../support/temp-repo.js';

async function generated(): Promise<TempRepo> {
  const repo = await createTempRepo('guidance');
  await runGenerate({ cwd: repo.root, dryRun: false }, new UpstreamRenderTarget());
  return repo;
}

describe('check covers the guidance tree', () => {
  it('passes on a freshly generated tree', async () => {
    const repo = await generated();
    try {
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(true);
      expect(result.targets[0]?.checked).toContain('AGENTS.md');
      expect(result.targets[0]?.checked).toContain('.farna-guidance/backend-rules.md');
    } finally {
      await repo.cleanup();
    }
  });

  it('reports a missing scoped guidance file as drift', async () => {
    const repo = await generated();
    try {
      await rm(join(repo.root, '.farna-guidance/backend-rules.md'));
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(false);
      expect(allCheckDrift(result)).toContainEqual(
        expect.objectContaining({
          path: '.farna-guidance/backend-rules.md',
          kind: 'missing',
          code: 'F007_DRIFT',
        }),
      );
    } finally {
      await repo.cleanup();
    }
  });

  it('reports an extra file in the guidance directory as drift and never deletes it', async () => {
    const repo = await generated();
    try {
      await writeFile(join(repo.root, '.farna-guidance/extra.md'), 'extra\n', 'utf8');
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(false);
      expect(allCheckDrift(result)).toContainEqual(
        expect.objectContaining({
          path: '.farna-guidance/extra.md',
          kind: 'unexpected',
          code: 'W107_OUTSIDE_OWNERSHIP',
        }),
      );
      expect(await readText(repo.root, '.farna-guidance/extra.md')).toBe('extra\n');
    } finally {
      await repo.cleanup();
    }
  });

  it('reports a changed scoped guidance file as drift', async () => {
    const repo = await generated();
    try {
      const path = join(repo.root, '.farna-guidance/backend-rules.md');
      await writeFile(path, `${await readFile(path, 'utf8')}tampered\n`, 'utf8');
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(false);
      expect(allCheckDrift(result)).toContainEqual(
        expect.objectContaining({
          path: '.farna-guidance/backend-rules.md',
          kind: 'modified',
        }),
      );
    } finally {
      await repo.cleanup();
    }
  });

  it('reports a scope edit even when it renders the same bytes', async () => {
    const repo = await generated();
    try {
      const rootBefore = await readText(repo.root, 'AGENTS.md');
      const scopedBefore = await readText(repo.root, '.farna-guidance/backend-rules.md');
      const path = join(repo.root, '.farna/resources/guidance/backend-rules.md');
      const text = await readFile(path, 'utf8');
      // Reorder the two scopes. The loader canonicalises scope order, so the
      // rendered root and scoped bytes are unchanged; the source digest is not.
      await writeFile(
        path,
        text.replace('scope:\n  - src/**\n  - "**/src/**"', 'scope:\n  - "**/src/**"\n  - src/**'),
        'utf8',
      );
      expect(await readText(repo.root, 'AGENTS.md')).toBe(rootBefore);
      expect(await readText(repo.root, '.farna-guidance/backend-rules.md')).toBe(scopedBefore);
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(false);
      expect(allCheckDrift(result)).toContainEqual(
        expect.objectContaining({
          path: '.farna/lock.json',
          kind: 'modified',
          code: 'F007_DRIFT',
        }),
      );
    } finally {
      await repo.cleanup();
    }
  });
});

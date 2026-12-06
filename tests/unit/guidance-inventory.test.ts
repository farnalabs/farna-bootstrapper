import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allCheckDrift, runCheck } from '../../src/cli/commands/check.js';
import { runGenerate } from '../../src/cli/commands/generate.js';
import { FarnaError } from '../../src/core/errors.js';
import { sha256Hex } from '../../src/core/json.js';
import { UpstreamRenderTarget } from '../../src/render/upstream.js';
import { createTempRepo, readText, type TempRepo } from '../support/temp-repo.js';

const skipSymlinks = process.platform === 'win32';

const NATIVE_UNIT = [
  '---',
  'kind: guidance',
  'id: api-rules',
  'displayName: API rules',
  'load: scoped',
  'emit: native',
  'directory: packages/api',
  'scope:',
  '  - "**/src/**"',
  '---',
  '',
  'FBS_GUIDANCE_NATIVE_4f2a: keep the API handlers thin.',
  '',
].join('\n');

async function nativeRepo(): Promise<TempRepo> {
  const repo = await createTempRepo('guidance');
  await writeFile(join(repo.root, '.farna/resources/guidance/api-rules.md'), NATIVE_UNIT, 'utf8');
  const personaPath = join(repo.root, '.farna/personas/builder.yaml');
  const persona = await readFile(personaPath, 'utf8');
  await writeFile(personaPath, `${persona}  - guidance/api-rules\n`, 'utf8');
  await runGenerate({ cwd: repo.root, dryRun: false }, new UpstreamRenderTarget());
  return repo;
}

async function writeUserOwnedConfig(repo: TempRepo, path: string, digest: string): Promise<void> {
  await writeFile(
    join(repo.root, '.farna/config.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        targets: { opencode: { active: 'builder' } },
        guidance: { userOwned: [{ path, sha256: digest }] },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

function driftPaths(result: Awaited<ReturnType<typeof runCheck>>): string[] {
  return allCheckDrift(result).map((item) => item.path);
}

describe('the guidance inventory gate', () => {
  it('passes a freshly generated native tree', async () => {
    const repo = await nativeRepo();
    try {
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(true);
      expect(result.profileTreeSha).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await repo.cleanup();
    }
  });

  it('reports a recorded native file that drifted', async () => {
    const repo = await nativeRepo();
    try {
      const path = join(repo.root, 'packages/api/AGENTS.md');
      await writeFile(path, `${await readFile(path, 'utf8')}tampered\n`, 'utf8');
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(false);
      expect(driftPaths(result)).toContain('packages/api/AGENTS.md');
    } finally {
      await repo.cleanup();
    }
  });

  it('fails closed on an unrecorded AGENTS.md and names the path', async () => {
    const repo = await nativeRepo();
    try {
      await mkdir(join(repo.root, 'stray'), { recursive: true });
      await writeFile(join(repo.root, 'stray/AGENTS.md'), 'unexpected\n', 'utf8');
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(false);
      const item = allCheckDrift(result).find((entry) => entry.path === 'stray/AGENTS.md');
      expect(item).toBeDefined();
      expect(item?.detail).toContain('not recorded');
    } finally {
      await repo.cleanup();
    }
  });

  it('passes a user-owned AGENTS.md declared with a matching digest', async () => {
    const repo = await nativeRepo();
    try {
      const notes = join(repo.root, 'notes/AGENTS.md');
      await mkdir(join(repo.root, 'notes'), { recursive: true });
      await writeFile(notes, 'review checklist\n', 'utf8');
      const digest = sha256Hex(await readFile(notes));
      await writeUserOwnedConfig(repo, 'notes/AGENTS.md', digest);
      await runGenerate({ cwd: repo.root, dryRun: false }, new UpstreamRenderTarget());
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(true);
    } finally {
      await repo.cleanup();
    }
  });

  it('fails a user-owned AGENTS.md whose digest does not match', async () => {
    const repo = await nativeRepo();
    try {
      const notes = join(repo.root, 'notes/AGENTS.md');
      await mkdir(join(repo.root, 'notes'), { recursive: true });
      await writeFile(notes, 'review checklist\n', 'utf8');
      const digest = sha256Hex(await readFile(notes));
      await writeUserOwnedConfig(repo, 'notes/AGENTS.md', digest);
      await runGenerate({ cwd: repo.root, dryRun: false }, new UpstreamRenderTarget());
      await writeFile(notes, 'changed after the declaration\n', 'utf8');
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(false);
      const item = allCheckDrift(result).find((entry) => entry.path === 'notes/AGENTS.md');
      expect(item).toBeDefined();
      expect(item?.detail).toContain('does not match');
    } finally {
      await repo.cleanup();
    }
  });

  it.skipIf(skipSymlinks)('fails a symlinked AGENTS.md', async () => {
    const repo = await nativeRepo();
    try {
      const path = join(repo.root, 'packages/api/AGENTS.md');
      const target = join(repo.root, '.farna/resources/guidance/api-rules.md');
      await rm(path);
      await symlink(target, path, 'file');
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(false);
      expect(driftPaths(result)).toContain('packages/api/AGENTS.md');
    } finally {
      await repo.cleanup();
    }
  });

  it.skipIf(skipSymlinks)('fails a native path behind a symlinked ancestor', async () => {
    const repo = await nativeRepo();
    try {
      const directory = join(repo.root, 'packages/api');
      await rename(directory, join(repo.root, 'packages/api-real'));
      await symlink('api-real', directory, 'dir');
      let failure: FarnaError | undefined;
      try {
        await runCheck(repo.root, new UpstreamRenderTarget());
      } catch (error) {
        expect(error).toBeInstanceOf(FarnaError);
        failure = error as FarnaError;
      }
      expect(failure?.code).toBe('F003_PATH_UNSAFE');
    } finally {
      await repo.cleanup();
    }
  });

  it('does not fail a repository with no guidance for an unrelated AGENTS.md', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await runGenerate({ cwd: repo.root, dryRun: false }, new UpstreamRenderTarget());
      await writeFile(join(repo.root, 'AGENTS.md'), 'the repository own notes\n', 'utf8');
      const result = await runCheck(repo.root, new UpstreamRenderTarget());
      expect(result.ok).toBe(true);
      expect(result.profileTreeSha).toBeUndefined();
      expect(await readText(repo.root, 'AGENTS.md')).toBe('the repository own notes\n');
    } finally {
      await repo.cleanup();
    }
  });
});

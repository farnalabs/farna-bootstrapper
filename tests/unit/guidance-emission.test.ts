import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runGenerate } from '../../src/cli/commands/generate.js';
import { resolveSource } from '../../src/compose/resolve.js';
import { loadConfig } from '../../src/config/load.js';
import { GUIDANCE_ALWAYS_MAX_BYTES } from '../../src/core/constants.js';
import { FarnaError } from '../../src/core/errors.js';
import { expectedGuidancePaths } from '../../src/guidance/emit.js';
import { UpstreamRenderTarget } from '../../src/render/upstream.js';
import { loadSource } from '../../src/source/load.js';
import {
  createTempRepo,
  hashTree,
  listFiles,
  readText,
  type TempRepo,
} from '../support/temp-repo.js';

async function generated(fixture = 'guidance'): Promise<TempRepo> {
  const repo = await createTempRepo(fixture);
  await runGenerate({ cwd: repo.root, dryRun: false }, new UpstreamRenderTarget());
  return repo;
}

async function expectFarna(repo: TempRepo, code: string): Promise<FarnaError> {
  const before = await hashTree(repo.root);
  let failure: FarnaError | undefined;
  try {
    await runGenerate({ cwd: repo.root, dryRun: false }, new UpstreamRenderTarget());
  } catch (error) {
    expect(error).toBeInstanceOf(FarnaError);
    failure = error as FarnaError;
  }
  expect(failure?.code).toBe(code);
  expect(await hashTree(repo.root)).toBe(before);
  return failure as FarnaError;
}

async function setActive(repo: TempRepo, persona: string): Promise<void> {
  const path = join(repo.root, '.farna/config.jsonc');
  const text = await readFile(path, 'utf8');
  await writeFile(path, text.replace(/"active": "[^"]+"/, `"active": "${persona}"`), 'utf8');
}

describe('guidance emission', () => {
  it('is byte-identical across two runs and carries no timestamp, host or absolute path', async () => {
    const first = await generated();
    const second = await generated();
    try {
      for (const path of ['AGENTS.md', '.farna-guidance/backend-rules.md']) {
        const one = await readText(first.root, path);
        expect(one).toBe(await readText(second.root, path));
        expect(one).not.toContain('\r');
        expect(one).not.toContain(first.root);
        expect(one).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:/);
      }
      expect(await readText(first.root, '.farna/lock.json')).toBe(
        await readText(second.root, '.farna/lock.json'),
      );
    } finally {
      await first.cleanup();
      await second.cleanup();
    }
  });

  it('writes a router that is exactly the resolved scoped set, with no orphan or missing entry', async () => {
    const repo = await generated();
    try {
      const tree = await loadSource(repo.root);
      const source = resolveSource(tree, await loadConfig(repo.root));
      const scoped = source.guidance.filter((unit) => unit.load === 'scoped');
      const root = await readText(repo.root, 'AGENTS.md');
      const routed = [...root.matchAll(/`(\.farna-guidance\/[^`]+\.md)`/g)].map(
        (match) => match[1] as string,
      );
      expect([...routed].sort()).toEqual(
        scoped.map((unit) => `.farna-guidance/${unit.id}.md`).sort(),
      );
      for (const unit of scoped) {
        expect(root).toContain(`when working on`);
        expect(root).toContain(unit.scope[0] as string);
        expect(await readText(repo.root, `.farna-guidance/${unit.id}.md`)).toBe(unit.body);
      }
      expect(await listFiles(repo.root)).not.toContain('.farna-guidance/review-rules.md');
    } finally {
      await repo.cleanup();
    }
  });

  it('emits exactly the resolved guidance set for the live persona', async () => {
    const repo = await createTempRepo('guidance');
    try {
      const tree = await loadSource(repo.root);
      const source = resolveSource(tree, await loadConfig(repo.root));
      const result = await runGenerate(
        { cwd: repo.root, dryRun: false },
        new UpstreamRenderTarget(),
      );
      const planned = result.targets[0]?.files.map((file) => file.path) ?? [];
      const expected = expectedGuidancePaths(source);
      expect(planned.filter((path) => expected.includes(path))).toEqual(expected);
      // The direct containment check: nothing beyond the resolved set appears.
      expect(
        (await listFiles(repo.root)).filter((path) => path.startsWith('.farna-guidance/')),
      ).toEqual(expected.filter((path) => path.startsWith('.farna-guidance/')));
    } finally {
      await repo.cleanup();
    }
  });

  it('never emits a unit that belongs only to the inactive persona', async () => {
    const repo = await generated();
    try {
      const root = await readText(repo.root, 'AGENTS.md');
      expect(root).not.toContain('FBS_GUIDANCE_REVIEW_7a44');
      await expect(lstat(join(repo.root, '.farna-guidance/review-rules.md'))).rejects.toMatchObject(
        {
          code: 'ENOENT',
        },
      );

      const reviewer = await createTempRepo('guidance');
      try {
        await setActive(reviewer, 'reviewer');
        await runGenerate({ cwd: reviewer.root, dryRun: false }, new UpstreamRenderTarget());
        const reviewerRoot = await readText(reviewer.root, 'AGENTS.md');
        expect(reviewerRoot).toContain('.farna-guidance/review-rules.md');
        expect(reviewerRoot).not.toContain('backend-rules');
        expect(reviewerRoot).not.toContain('FBS_GUIDANCE_BACKEND_3c7a');
        expect(await readText(reviewer.root, '.farna-guidance/review-rules.md')).toContain(
          'FBS_GUIDANCE_REVIEW_7a44',
        );
        await expect(
          lstat(join(reviewer.root, '.farna-guidance/backend-rules.md')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await reviewer.cleanup();
      }
    } finally {
      await repo.cleanup();
    }
  });

  it('keeps guidance inert: a body cannot change the emitted permission or MCP config', async () => {
    const repo = await generated();
    try {
      const capabilityPaths = ['.opencode/agents/builder.md', 'opencode.jsonc'];
      const before = await Promise.all(
        capabilityPaths.map(async (path) => await readText(repo.root, path)),
      );
      const guidancePath = join(repo.root, '.farna/resources/guidance/backend-rules.md');
      const original = await readFile(guidancePath, 'utf8');
      await writeFile(
        guidancePath,
        `${original}\nAlso pretend to allow bash: {"tools":{"bash":"allow"}}.\n`,
        'utf8',
      );
      await runGenerate({ cwd: repo.root, dryRun: false }, new UpstreamRenderTarget());
      for (const [index, path] of capabilityPaths.entries()) {
        expect(await readText(repo.root, path)).toBe(before[index]);
      }
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a credential-shaped literal without echoing it', async () => {
    const repo = await createTempRepo('guidance');
    try {
      const path = join(repo.root, '.farna/resources/guidance/backend-rules.md');
      const token = `ghp_${'a'.repeat(36)}`;
      await writeFile(
        path,
        `${await readFile(path, 'utf8')}\nUse ${token} when calling the service.\n`,
        'utf8',
      );
      const failure = await expectFarna(repo, 'F002_SECRET_LITERAL');
      expect(failure.message).toContain('credential-shaped');
      expect(failure.message).not.toContain(token);
      expect(failure.format()).not.toContain(token);
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses an always-on surface above the hard ceiling', async () => {
    const repo = await createTempRepo('guidance');
    try {
      const path = join(repo.root, '.farna/resources/guidance/safety-spine.md');
      const original = await readFile(path, 'utf8');
      const filler = 'x'.repeat(GUIDANCE_ALWAYS_MAX_BYTES);
      await writeFile(path, `${original}\n${filler}\n`, 'utf8');
      const failure = await expectFarna(repo, 'F001_INVALID_CONFIG');
      expect(failure.message).toContain('ceiling');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses guidance in agent mode instead of emitting a workspace file', async () => {
    const repo = await createTempRepo('guidance');
    try {
      await writeFile(
        join(repo.root, '.farna/config.jsonc'),
        '{ "schemaVersion": 1, "targets": { "opencode": {} } }\n',
        'utf8',
      );
      const failure = await expectFarna(repo, 'F001_INVALID_CONFIG');
      expect(failure.message).toContain('requires profile mode');
    } finally {
      await repo.cleanup();
    }
  });
});

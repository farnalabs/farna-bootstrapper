import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runDoctor } from '../../src/cli/commands/doctor.js';
import { resolveSource } from '../../src/compose/resolve.js';
import { loadConfig } from '../../src/config/load.js';
import { FarnaError } from '../../src/core/errors.js';
import { explainGuidance } from '../../src/guidance/emit.js';
import { formatDoctor } from '../../src/report/format.js';
import { loadSource } from '../../src/source/load.js';
import { createTempRepo, type TempRepo } from '../support/temp-repo.js';

async function expectDoctorRefusal(repo: TempRepo): Promise<FarnaError> {
  let failure: FarnaError | undefined;
  try {
    await runDoctor(repo.root);
  } catch (error) {
    expect(error).toBeInstanceOf(FarnaError);
    failure = error as FarnaError;
  }
  if (failure === undefined) {
    throw new Error('expected doctor to refuse the source');
  }
  return failure;
}

describe('doctor validates guidance', () => {
  it('reports the metadata checks and the resolved guidance set', async () => {
    const repo = await createTempRepo('guidance');
    try {
      const result = await runDoctor(repo.root);
      const target = result.targets[0];
      expect(target?.checks.map((check) => check.name)).toContain('guidance units');
      expect(target?.checks.map((check) => check.name)).toContain('guidance scope grammar');
      expect(target?.checks.map((check) => check.name)).toContain('guidance safety spine');
      expect(target?.checks.map((check) => check.name)).toContain('guidance always-on ceiling');
      expect(target?.guidance.map((unit) => unit.id)).toEqual([
        'backend-rules',
        'docs-format',
        'safety-spine',
      ]);
      expect(target?.guidance.find((unit) => unit.safety)?.output).toBe('AGENTS.md');
    } finally {
      await repo.cleanup();
    }
  });

  it('explains a path with the same selector the resolver uses', async () => {
    const repo = await createTempRepo('guidance');
    try {
      const tree = await loadSource(repo.root);
      const source = resolveSource(tree, await loadConfig(repo.root));
      const expected = explainGuidance(source.guidance, 'src/db/index.ts');
      const result = await runDoctor(repo.root, { explain: 'src/db/index.ts' });
      const explained = result.explain?.targets[0]?.units ?? [];
      expect(explained.map((unit) => [unit.id, unit.selected])).toEqual(
        expected.map((unit) => [unit.unit.id, unit.selected]),
      );
      expect(explained.map((unit) => unit.scopes)).toEqual(expected.map((unit) => unit.scopes));
      expect(result.explain?.path).toBe('src/db/index.ts');
      const text = formatDoctor(result);
      expect(text).toContain('explain src/db/index.ts');
      expect(text).toContain('matches src/db/index.ts');
    } finally {
      await repo.cleanup();
    }
  });

  it('accepts an absolute explain path under the repository root', async () => {
    const repo = await createTempRepo('guidance');
    try {
      const result = await runDoctor(repo.root, {
        explain: join(repo.root, 'docs/guide.md'),
      });
      expect(result.explain?.path).toBe('docs/guide.md');
      const docs = result.explain?.targets[0]?.units.find((unit) => unit.id === 'docs-format');
      expect(docs?.selected).toBe(true);
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses guidance not referenced by any persona', async () => {
    const repo = await createTempRepo('guidance');
    try {
      await writeFile(
        join(repo.root, '.farna/resources/guidance/orphan.md'),
        [
          '---',
          'kind: guidance',
          'id: orphan',
          'displayName: Orphan',
          '---',
          '',
          'orphan.',
          '',
        ].join('\n'),
        'utf8',
      );
      const failure = await expectDoctorRefusal(repo);
      expect(failure.code).toBe('F001_INVALID_CONFIG');
      expect(failure.message).toContain('no persona references it');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a scope that is not root-confined', async () => {
    const repo = await createTempRepo('guidance');
    try {
      const path = join(repo.root, '.farna/resources/guidance/backend-rules.md');
      const text = await readFile(path, 'utf8');
      await writeFile(path, text.replace('  - src/**', '  - ../outside/**'), 'utf8');
      const failure = await expectDoctorRefusal(repo);
      expect(failure.code).toBe('F001_INVALID_CONFIG');
      expect(failure.message).toContain('root-confined');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a scoped safety unit', async () => {
    const repo = await createTempRepo('guidance');
    try {
      const path = join(repo.root, '.farna/resources/guidance/safety-spine.md');
      const text = await readFile(path, 'utf8');
      await writeFile(
        path,
        text
          .replace('load: always', 'load: scoped')
          .replace('safety: true', 'safety: true\nscope:\n  - src/**'),
        'utf8',
      );
      const failure = await expectDoctorRefusal(repo);
      expect(failure.code).toBe('F001_INVALID_CONFIG');
      expect(failure.message).toContain('always-on');
    } finally {
      await repo.cleanup();
    }
  });
});

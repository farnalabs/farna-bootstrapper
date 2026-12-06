import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runDoctor } from '../../src/cli/commands/doctor.js';
import { FarnaError } from '../../src/core/errors.js';
import { createTempRepo, type TempRepo } from '../support/temp-repo.js';

function unit(id: string, directory: string): string {
  return [
    '---',
    'kind: guidance',
    `id: ${id}`,
    `displayName: ${id}`,
    'load: scoped',
    'emit: native',
    `directory: ${directory}`,
    'scope:',
    '  - "**/*.ts"',
    '---',
    '',
    `${id} body.`,
    '',
  ].join('\n');
}

async function addUnit(repo: TempRepo, id: string, directory: string): Promise<void> {
  await writeFile(
    join(repo.root, `.farna/resources/guidance/${id}.md`),
    unit(id, directory),
    'utf8',
  );
  const personaPath = join(repo.root, '.farna/personas/builder.yaml');
  const persona = await readFile(personaPath, 'utf8');
  await writeFile(personaPath, `${persona}  - guidance/${id}\n`, 'utf8');
}

async function refusalFor(directory: string): Promise<FarnaError> {
  const repo = await createTempRepo('guidance');
  try {
    await addUnit(repo, 'native-one', directory);
    let failure: FarnaError | undefined;
    try {
      await runDoctor(repo.root);
    } catch (error) {
      expect(error).toBeInstanceOf(FarnaError);
      failure = error as FarnaError;
    }
    if (failure === undefined) {
      throw new Error(`expected a refusal for directory ${JSON.stringify(directory)}`);
    }
    return failure;
  } finally {
    await repo.cleanup();
  }
}

async function twoUnitRefusal(
  first: string,
  second: string,
): Promise<{ failure: FarnaError; repo: TempRepo }> {
  const repo = await createTempRepo('guidance');
  await addUnit(repo, 'native-one', first);
  await addUnit(repo, 'native-two', second);
  try {
    await runDoctor(repo.root);
  } catch (error) {
    expect(error).toBeInstanceOf(FarnaError);
    return { failure: error as FarnaError, repo };
  }
  await repo.cleanup();
  throw new Error('expected the overlapping native directories to be refused');
}

describe('native guidance directory validation', () => {
  it('refuses the repository root itself', async () => {
    const failure = await refusalFor('.');
    expect(failure.code).toBe('F001_INVALID_CONFIG');
    expect(failure.message).toContain('repository root');
  });

  it('refuses the compiler-owned guidance output directory and its descendants', async () => {
    for (const directory of ['.farna-guidance', '.farna-guidance/nested']) {
      const failure = await refusalFor(directory);
      expect(failure.code).toBe('F001_INVALID_CONFIG');
      expect(failure.message).toContain('.farna-guidance');
    }
  });

  it('refuses an absolute, parent-traversal, drive-letter or UNC directory', async () => {
    const cases = ['/etc/guidance', '../outside', 'C:/repo', '\\\\server\\share'];
    for (const directory of cases) {
      const failure = await refusalFor(directory);
      expect(failure.code, directory).toBe('F001_INVALID_CONFIG');
    }
  });

  it('refuses a directory nested under another native directory', async () => {
    const { failure, repo } = await twoUnitRefusal('packages/api', 'packages/api/nested');
    try {
      expect(failure.code).toBe('F001_INVALID_CONFIG');
      expect(failure.message).toContain('nested');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a directory that contains another native directory', async () => {
    const { failure, repo } = await twoUnitRefusal('packages', 'packages/api');
    try {
      expect(failure.code).toBe('F001_INVALID_CONFIG');
      expect(failure.message).toContain('nested');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses two native units that write the same file', async () => {
    const { failure, repo } = await twoUnitRefusal('packages/api', 'packages/api');
    try {
      expect(failure.code).toBe('F001_INVALID_CONFIG');
      expect(failure.message).toContain('same file');
    } finally {
      await repo.cleanup();
    }
  });
});

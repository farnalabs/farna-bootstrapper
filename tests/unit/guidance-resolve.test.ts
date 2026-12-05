import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveSource } from '../../src/compose/resolve.js';
import { loadConfig } from '../../src/config/load.js';
import type { Config } from '../../src/config/schema.js';
import { FarnaError } from '../../src/core/errors.js';
import { loadSource } from '../../src/source/load.js';
import { createTempRepo, type TempRepo } from '../support/temp-repo.js';

async function configOf(repo: TempRepo): Promise<Config> {
  return await loadConfig(repo.root);
}

async function setActive(repo: TempRepo, persona: string): Promise<void> {
  const path = join(repo.root, '.farna/config.jsonc');
  const text = await readFile(path, 'utf8');
  await writeFile(path, text.replace(/"active": "[^"]+"/, `"active": "${persona}"`), 'utf8');
}

describe('guidance resolution', () => {
  it('unions guidance across the extends chain, dedupes by id and attributes the winner', async () => {
    const repo = await createTempRepo('guidance');
    try {
      await writeFile(
        join(repo.root, '.farna/personas/builder-plus.yaml'),
        [
          'kind: persona',
          'id: builder-plus',
          'displayName: Builder Plus',
          'purpose: Writes more code.',
          'extends: builder',
          'resources:',
          '  - guidance/backend-rules',
          '  - guidance/safety-spine',
          '',
        ].join('\n'),
        'utf8',
      );
      await setActive(repo, 'builder-plus');
      const tree = await loadSource(repo.root);
      const source = resolveSource(tree, await configOf(repo));
      expect(source.mode).toBe('profile');
      expect(source.guidance.map((unit) => unit.id)).toEqual([
        'backend-rules',
        'docs-format',
        'safety-spine',
      ]);
      // The child declares the unit again with the same body, so the duplicate
      // is one unit attributed to the most derived persona.
      expect(source.guidance.find((unit) => unit.id === 'backend-rules')?.fromPersona).toBe(
        'builder-plus',
      );
      expect(source.guidance.find((unit) => unit.id === 'safety-spine')?.safety).toBe(true);
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses two guidance units with one id and different content', async () => {
    const repo = await createTempRepo('guidance');
    try {
      const tree = await loadSource(repo.root);
      const config = await configOf(repo);
      const backend = tree.guidance.find((unit) => unit.id === 'backend-rules');
      expect(backend).toBeDefined();
      const corrupted = {
        ...tree,
        guidance: [
          ...tree.guidance,
          {
            ...(backend as NonNullable<typeof backend>),
            body: 'a different body\n',
            sha256: 'f'.repeat(64),
            path: '.farna/resources/guidance/duplicate.md',
          },
        ],
      };
      let failure: FarnaError | undefined;
      try {
        resolveSource(corrupted, config);
      } catch (error) {
        expect(error).toBeInstanceOf(FarnaError);
        failure = error as FarnaError;
      }
      expect(failure?.code).toBe('F005_CONFLICT');
      expect(failure?.message).toContain('backend-rules');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a guidance reference in agent mode', async () => {
    const repo = await createTempRepo('guidance');
    try {
      const path = join(repo.root, '.farna/config.jsonc');
      await writeFile(path, '{ "schemaVersion": 1, "targets": { "opencode": {} } }\n', 'utf8');
      const tree = await loadSource(repo.root);
      const config = await configOf(repo);
      let failure: FarnaError | undefined;
      try {
        resolveSource(tree, config);
      } catch (error) {
        expect(error).toBeInstanceOf(FarnaError);
        failure = error as FarnaError;
      }
      expect(failure?.code).toBe('F001_INVALID_CONFIG');
      expect(failure?.message).toContain('requires profile mode');
    } finally {
      await repo.cleanup();
    }
  });
});

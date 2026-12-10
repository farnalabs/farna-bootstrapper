import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { runGenerate } from '../src/cli/commands/generate.js';
import { loadConfig } from '../src/config/load.js';
import { configSchema } from '../src/config/schema.js';
import { FarnaError } from '../src/core/errors.js';
import {
  decodeUtf8,
  describeFsError,
  firstInvalidUtf8Offset,
  inspectionFailed,
  readBoundedBytes,
  readUtf8File,
} from '../src/core/fs.js';
import { UpstreamRenderTarget } from '../src/render/upstream.js';
import { MutatingRenderTarget, readOutput, writeOutput } from './support/mutating-renderer.js';
import {
  createEmptyTempDir,
  createTempRepo,
  hashTree,
  type TempRepo,
} from './support/temp-repo.js';

const skipSymlinks = process.platform === 'win32';
const SHA = 'a'.repeat(64);

/** Await a promise expected to reject with a typed diagnostic, and return it. */
async function rejectFarna(run: Promise<unknown>): Promise<FarnaError> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(FarnaError);
    return error as FarnaError;
  }
  throw new Error('expected a FarnaError, but nothing was thrown');
}

/** Invoke a function expected to throw a typed diagnostic, and return it. */
function throwFarna(run: () => unknown): FarnaError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FarnaError);
    return error as FarnaError;
  }
  throw new Error('expected a FarnaError, but nothing was thrown');
}

/**
 * Render a fixture with the pinned renderer, then let the test change the staged
 * output before containment runs. The gate must refuse the mutation and leave
 * the repository byte-for-byte unchanged.
 */
async function rejectContainment(
  fixture: string,
  mutate: (outputRoot: string) => Promise<void>,
  message: string,
): Promise<void> {
  const repo = await createTempRepo(fixture);
  try {
    const before = await hashTree(repo.root);
    let failure: FarnaError | undefined;
    try {
      await runGenerate(
        { cwd: repo.root, dryRun: false },
        new MutatingRenderTarget(async (request, result) => {
          await mutate(request.outputRoot);
          return result;
        }),
      );
    } catch (error) {
      expect(error).toBeInstanceOf(FarnaError);
      failure = error as FarnaError;
    }
    expect(failure?.code).toBe('F008_DECLARED_NOT_EMITTED');
    expect(failure?.message).toContain(message);
    expect(await hashTree(repo.root)).toBe(before);
  } finally {
    await repo.cleanup();
  }
}

describe('config schema validation', () => {
  function issuesFor(config: unknown): ReturnType<typeof configSchema.safeParse> {
    const result = configSchema.safeParse(config);
    expect(result.success).toBe(false);
    return result;
  }

  it('accepts a valid config with a declared user-owned guidance file', () => {
    const result = configSchema.safeParse({
      schemaVersion: 1,
      targets: { claudecode: { active: 'builder' } },
      models: { standard: { claudecode: 'claude-sonnet-4-5' } },
      guidance: { userOwned: [{ path: 'docs/AGENTS.md', sha256: SHA }] },
    });
    expect(result.success).toBe(true);
  });

  it('rejects a model class that is not lower-case kebab-case', () => {
    const result = issuesFor({
      schemaVersion: 1,
      targets: { claudecode: {} },
      models: { Standard: { claudecode: 'claude-sonnet-4-5' } },
    });
    if (result.success) {
      throw new Error('expected the schema to refuse a non-kebab model class');
    }
    const issue = result.error.issues.find((entry) => entry.path.join('.') === 'models.Standard');
    expect(issue?.message).toContain('lower-case kebab-case');
  });

  it('rejects a model mapping that names a target the config does not declare', () => {
    const result = issuesFor({
      schemaVersion: 1,
      targets: { claudecode: {} },
      models: { standard: { opencode: 'anthropic/claude-sonnet-4-5' } },
    });
    if (result.success) {
      throw new Error('expected the schema to refuse an unconfigured target mapping');
    }
    const issue = result.error.issues.find(
      (entry) => entry.path.join('.') === 'models.standard.opencode',
    );
    expect(issue?.message).toContain('"opencode" is not configured');
  });

  it('rejects a user-owned guidance path that is not an AGENTS.md', () => {
    const result = issuesFor({
      schemaVersion: 1,
      targets: { claudecode: {} },
      guidance: { userOwned: [{ path: 'docs/README.md', sha256: SHA }] },
    });
    if (result.success) {
      throw new Error('expected the schema to refuse a non-AGENTS.md user-owned path');
    }
    const issue = result.error.issues.find(
      (entry) => entry.path.join('.') === 'guidance.userOwned.0.path',
    );
    expect(issue?.message).toContain('AGENTS.md');
  });

  it('rejects a duplicate user-owned guidance path', () => {
    const result = issuesFor({
      schemaVersion: 1,
      targets: { claudecode: {} },
      guidance: {
        userOwned: [
          { path: 'docs/AGENTS.md', sha256: SHA },
          { path: 'docs/AGENTS.md', sha256: SHA },
        ],
      },
    });
    if (result.success) {
      throw new Error('expected the schema to refuse a duplicate user-owned path');
    }
    const issue = result.error.issues.find((entry) =>
      entry.message.includes('duplicate user-owned path'),
    );
    expect(issue?.path.join('.')).toBe('guidance.userOwned.1.path');
  });

  it('requires at least one target', () => {
    const result = issuesFor({ schemaVersion: 1, targets: {} });
    if (result.success) {
      throw new Error('expected the schema to require at least one target');
    }
    expect(result.error.issues.some((entry) => entry.message.includes('at least one target'))).toBe(
      true,
    );
  });
});

/**
 * The schema parser never throws anything but a ZodError, and a ZodError always
 * carries at least one issue. Those two facts make the load boundary's fallback
 * branches unreachable from any real file; inject each impossible failure for
 * the duration of one call to prove the boundary's policy for it, then restore
 * the shared schema so no later test sees the stub.
 */
function stubSchemaParse(fail: () => never): () => void {
  Object.defineProperty(configSchema, 'parse', { configurable: true, value: fail });
  return () => {
    Reflect.deleteProperty(configSchema, 'parse');
  };
}

describe('config loading refusals', () => {
  it('loads the fixture config', async () => {
    const repo = await createTempRepo('demo');
    try {
      const config = await loadConfig(repo.root);
      expect(config.schemaVersion).toBe(1);
      expect(Object.keys(config.targets)).toEqual(['claudecode']);
    } finally {
      await repo.cleanup();
    }
  });

  it('names the file, not a field, when the document is not an object', async () => {
    const repo = await createTempRepo('demo');
    try {
      await writeFile(join(repo.root, '.farna/config.jsonc'), 'null\n', 'utf8');
      const error = await rejectFarna(loadConfig(repo.root));
      expect(error.code).toBe('F001_INVALID_CONFIG');
      // A root-level issue has no pointer, so the subject is the bare path.
      expect(error.subject).toBe('.farna/config.jsonc');
      expect(error.message).toContain('object');
    } finally {
      await repo.cleanup();
    }
  });

  it('names the failing field when the schema version is wrong', async () => {
    const repo = await createTempRepo('demo');
    try {
      await writeFile(
        join(repo.root, '.farna/config.jsonc'),
        '{"schemaVersion":2,"targets":{"claudecode":{}}}\n',
        'utf8',
      );
      const error = await rejectFarna(loadConfig(repo.root));
      expect(error.code).toBe('F001_INVALID_CONFIG');
      expect(error.subject).toBe('.farna/config.jsonc:schemaVersion');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a missing config file before anything is read', async () => {
    const repo = await createTempRepo('demo');
    try {
      await rm(join(repo.root, '.farna/config.jsonc'));
      const error = await rejectFarna(loadConfig(repo.root));
      expect(error.code).toBe('F001_INVALID_CONFIG');
      expect(error.subject).toBe('.farna/config.jsonc');
      expect(error.action).toContain('init');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a repository with no .farna directory', async () => {
    const repo: TempRepo = await createEmptyTempDir();
    try {
      const error = await rejectFarna(loadConfig(repo.root));
      expect(error.code).toBe('F001_INVALID_CONFIG');
      expect(error.subject).toBe('.farna/config.jsonc');
    } finally {
      await repo.cleanup();
    }
  });

  it('rethrows an unexpected parser failure instead of reporting it as invalid config', async () => {
    const repo = await createTempRepo('demo');
    try {
      const failure = new Error('the schema parser crashed');
      const restore = stubSchemaParse(() => {
        throw failure;
      });
      try {
        let caught: unknown;
        try {
          await loadConfig(repo.root);
        } catch (error) {
          caught = error;
        }
        // A programming error is never disguised as a user-facing config error.
        expect(caught).toBe(failure);
      } finally {
        restore();
      }
    } finally {
      await repo.cleanup();
    }
  });

  it('reports a generic diagnostic when a ZodError carries no issue', async () => {
    const repo = await createTempRepo('demo');
    try {
      const restore = stubSchemaParse(() => {
        throw new ZodError([]);
      });
      try {
        const error = await rejectFarna(loadConfig(repo.root));
        expect(error.code).toBe('F001_INVALID_CONFIG');
        expect(error.message).toContain('config did not validate');
        expect(error.subject).toBe('.farna/config.jsonc');
      } finally {
        restore();
      }
    } finally {
      await repo.cleanup();
    }
  });
});

describe('strict UTF-8 reads', () => {
  it('reads a file with the default options', async () => {
    const dir = await createEmptyTempDir();
    try {
      const path = join(dir.root, 'plain.txt');
      await writeFile(path, 'plain text\n', 'utf8');
      expect((await readBoundedBytes(path, 'plain.txt')).toString('utf8')).toBe('plain text\n');
      expect(await readUtf8File(path, 'plain.txt')).toBe('plain text\n');
    } finally {
      await dir.cleanup();
    }
  });

  it('refuses a UTF-8 BOM instead of silently carrying it', async () => {
    const dir = await createEmptyTempDir();
    try {
      const path = join(dir.root, 'bom.txt');
      await writeFile(path, Buffer.from([0xef, 0xbb, 0xbf, 0x61]), null);
      const error = await rejectFarna(readUtf8File(path, 'bom.txt'));
      expect(error.code).toBe('F001_INVALID_CONFIG');
      expect(error.message).toContain('BOM');
    } finally {
      await dir.cleanup();
    }
  });

  it('refuses invalid UTF-8 and names the byte offset', async () => {
    const dir = await createEmptyTempDir();
    try {
      const path = join(dir.root, 'bad.txt');
      await writeFile(path, Buffer.from([0x66, 0xff, 0x66]), null);
      const error = await rejectFarna(readUtf8File(path, 'bad.txt'));
      expect(error.message).toContain('byte offset 1');
    } finally {
      await dir.cleanup();
    }
  });

  it('refuses a file larger than the caller bound', async () => {
    const dir = await createEmptyTempDir();
    try {
      const path = join(dir.root, 'big.txt');
      await writeFile(path, 'abcd', 'utf8');
      const error = await rejectFarna(readBoundedBytes(path, 'big.txt', { maxBytes: 2 }));
      expect(error.code).toBe('F003_PATH_UNSAFE');
      expect(error.message).toContain('larger than 2 bytes');
    } finally {
      await dir.cleanup();
    }
  });

  it('names a missing file as a typed read failure', async () => {
    const dir = await createEmptyTempDir();
    try {
      const error = await rejectFarna(readUtf8File(join(dir.root, 'gone.txt'), 'gone.txt'));
      expect(error.code).toBe('F001_INVALID_CONFIG');
      expect(error.message).toContain('cannot read gone.txt');
    } finally {
      await dir.cleanup();
    }
  });

  it.skipIf(skipSymlinks)('refuses a symbolic link rather than following it', async () => {
    const dir = await createEmptyTempDir();
    try {
      const target = join(dir.root, 'target.txt');
      const link = join(dir.root, 'link.txt');
      await writeFile(target, 'target\n', 'utf8');
      await symlink(target, link, 'file');
      const error = await rejectFarna(readBoundedBytes(link, 'link.txt'));
      expect(error.code).toBe('F003_PATH_UNSAFE');
      expect(error.message).toContain('symlink not allowed');
    } finally {
      await dir.cleanup();
    }
  });

  it.skipIf(skipSymlinks)('refuses a directory that is not a regular file', async () => {
    const dir = await createEmptyTempDir();
    try {
      const path = join(dir.root, 'a-directory');
      await mkdir(path);
      const error = await rejectFarna(readBoundedBytes(path, 'a-directory'));
      expect(error.code).toBe('F003_PATH_UNSAFE');
      expect(error.message).toContain('not a regular file');
    } finally {
      await dir.cleanup();
    }
  });

  it('decodes valid two-, three- and four-byte sequences', () => {
    expect(decodeUtf8(Uint8Array.from([0xc3, 0xa9]), 'two')).toBe('é');
    expect(decodeUtf8(Uint8Array.from([0xe2, 0x82, 0xac]), 'three')).toBe('€');
    expect(decodeUtf8(Uint8Array.from([0xf0, 0x9f, 0x98, 0x80]), 'four')).toBe('😀');
    expect(firstInvalidUtf8Offset(Uint8Array.from([0x61, 0xc3, 0xa9]))).toBeUndefined();
  });

  it('finds the offset of an invalid continuation byte', () => {
    expect(firstInvalidUtf8Offset(Uint8Array.from([0xc3, 0x28]))).toBe(1);
    expect(firstInvalidUtf8Offset(Uint8Array.from([0xe2, 0x82]))).toBe(0);
  });

  it('refuses overlong encodings, surrogates and out-of-range codepoints', () => {
    expect(firstInvalidUtf8Offset(Uint8Array.from([0xe0, 0x80, 0x80]))).toBe(0);
    expect(firstInvalidUtf8Offset(Uint8Array.from([0xed, 0xa0, 0x80]))).toBe(0);
    expect(firstInvalidUtf8Offset(Uint8Array.from([0xf4, 0x90, 0x80, 0x80]))).toBe(0);
  });

  it('refuses a byte that cannot start a sequence', () => {
    expect(firstInvalidUtf8Offset(Uint8Array.from([0x80]))).toBe(0);
    const error = throwFarna(() => decodeUtf8(Uint8Array.from([0xff]), 'stray'));
    expect(error.message).toContain('not valid UTF-8');
  });

  it('describes a filesystem error without echoing an absolute path', () => {
    expect(describeFsError(new Error('plain failure'))).toBe('plain failure');
    expect(describeFsError('not an error')).toBe('not an error');
    expect(describeFsError(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe('EACCES');
  });

  it('turns an inspection failure into a typed unsafe-path diagnostic', () => {
    const error = throwFarna(() => inspectionFailed('some/file', new Error('boom')));
    expect(error.code).toBe('F003_PATH_UNSAFE');
    expect(error.subject).toBe('some/file');
  });
});

describe('containment refusals on rendered OpenCode output', () => {
  it('refuses a declared skill file the renderer did not write', async () => {
    await rejectContainment(
      'profile',
      async (outputRoot) => {
        await rm(join(outputRoot, '.opencode/skills/secure-review/SKILL.md'));
      },
      'declared resource produced no artefact',
    );
  });

  it('refuses a skill emitted under a different name', async () => {
    await rejectContainment(
      'profile',
      async (outputRoot) => {
        const path = '.opencode/skills/secure-review/SKILL.md';
        const text = await readOutput(outputRoot, path);
        expect(text).toContain('name: secure-review');
        await writeOutput(outputRoot, path, text.replace(/^name: .*$/m, 'name: impostor'));
      },
      'was emitted under name',
    );
  });

  it('refuses a skill body that differs from the declared body', async () => {
    await rejectContainment(
      'profile',
      async (outputRoot) => {
        const path = '.opencode/skills/secure-review/SKILL.md';
        const text = await readOutput(outputRoot, path);
        expect(text).toContain('FBS_SKILL_BODY_2b8e');
        await writeOutput(
          outputRoot,
          path,
          text.replace('FBS_SKILL_BODY_2b8e', 'FBS_SKILL_BODY_X'),
        );
      },
      'body differs from the declared body',
    );
  });

  it('refuses a command whose description differs from the declared description', async () => {
    await rejectContainment(
      'profile',
      async (outputRoot) => {
        const path = '.opencode/commands/pytest.md';
        const text = await readOutput(outputRoot, path);
        expect(text).toContain('description: Run the Python tests.');
        await writeOutput(
          outputRoot,
          path,
          text.replace(/^description: .*$/m, 'description: Other'),
        );
      },
      'description differs from the declared description',
    );
  });

  it('refuses a command body that differs from the declared body', async () => {
    await rejectContainment(
      'profile',
      async (outputRoot) => {
        const path = '.opencode/commands/pytest.md';
        const text = await readOutput(outputRoot, path);
        expect(text).toContain('FBS_COMMAND_BODY_4d6c');
        await writeOutput(
          outputRoot,
          path,
          text.replace('FBS_COMMAND_BODY_4d6c', 'FBS_COMMAND_BODY_X'),
        );
      },
      'body differs from the declared body',
    );
  });

  it('refuses an agent file with no frontmatter block', async () => {
    await rejectContainment(
      'profile',
      async (outputRoot) => {
        await writeOutput(outputRoot, '.opencode/agents/builder.md', 'no frontmatter here\n');
      },
      'does not start with a "---" frontmatter block',
    );
  });

  it('refuses an opencode config that is not valid JSON', async () => {
    await rejectContainment(
      'profile',
      async (outputRoot) => {
        await writeOutput(outputRoot, 'opencode.jsonc', '{ not valid json');
      },
      'opencode config is not valid JSON',
    );
  });

  it('refuses an opencode config carrying a top-level key other than mcp', async () => {
    await rejectContainment(
      'profile',
      async (outputRoot) => {
        await writeOutput(outputRoot, 'opencode.jsonc', '{"mcp":{"servers":{}},"extra":{}}');
      },
      'this render declares only mcp',
    );
  });

  it('refuses an mcp envelope that carries keys other than servers', async () => {
    await rejectContainment(
      'profile',
      async (outputRoot) => {
        await writeOutput(outputRoot, 'opencode.jsonc', '{"mcp":{"servers":{},"extra":1}}');
      },
      'opencode config mcp carries keys',
    );
  });

  it('refuses an empty hooks plugin', async () => {
    await rejectContainment(
      'profile',
      async (outputRoot) => {
        await writeOutput(outputRoot, '.opencode/plugins/rulesync-hooks.js', '');
      },
      'hooks plugin is empty',
    );
  });
});

describe('containment refusals on rendered Claude Code output', () => {
  it('refuses an .mcp.json that is not valid JSON', async () => {
    await rejectContainment(
      'claudecode-profile',
      async (outputRoot) => {
        await writeOutput(outputRoot, '.mcp.json', '{ not valid json');
      },
      '.mcp.json is not valid JSON',
    );
  });

  it('refuses instruction text that differs from the live persona body', async () => {
    await rejectContainment(
      'claudecode-profile',
      async (outputRoot) => {
        const text = await readOutput(outputRoot, 'CLAUDE.md');
        await writeOutput(outputRoot, 'CLAUDE.md', `${text}\nmanual addition\n`);
      },
      'instruction text does not match the live persona',
    );
  });

  it('refuses a settings hooks map the source does not declare', async () => {
    await rejectContainment(
      'claudecode-profile',
      async (outputRoot) => {
        await writeOutput(outputRoot, '.claude/settings.json', '{}');
      },
      'settings hooks are',
    );
  });
});

describe('upstream renderer baseline', () => {
  it('renders the OpenCode profile fixture cleanly before any mutation', async () => {
    const repo = await createTempRepo('profile');
    try {
      const result = await runGenerate(
        { cwd: repo.root, dryRun: false },
        new UpstreamRenderTarget(),
      );
      expect(result.ok).toBe(true);
      const agent = await readOutput(join(repo.root, '.opencode/agents'), 'builder.md');
      expect(agent).toContain('permissions:');
    } finally {
      await repo.cleanup();
    }
  });
});

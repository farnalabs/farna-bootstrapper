import { chmod, lstat, mkdir, readdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Capability, SupportedTarget } from '../src/core/constants.js';
import { FarnaError } from '../src/core/errors.js';
import { escapeControlCharacters, hasControlCharacters } from '../src/core/text.js';
import {
  type CapabilityCell,
  type CapabilitySnapshot,
  MATRIX_CAPABILITIES,
  type PermissionKeyCell,
  permissionCategories,
  SNAPSHOT,
  type TargetStatus,
} from '../src/matrix/snapshot.js';
import type { PermissionCategory } from '../src/permissions/permissions.js';
import { withGenerateLock } from '../src/render/generate-lock.js';
import { isStagingName, stagingName, stagingPid, sweepStaging } from '../src/render/staging.js';
import {
  canonicalOwnedSubset,
  mergeStructuredText,
  ownedSubset,
  parseStructuredDocument,
  structuredOwnedDigest,
  structuredOwnedKeys,
} from '../src/render/structured.js';
import { buildCapabilityReport, formatCapabilityReport } from '../src/report/capability.js';
import type { TempRepo } from './support/temp-repo.js';
import { createEmptyTempDir } from './support/temp-repo.js';

const LOCK = '.farna/.generate.lock';
/** A pid that cannot be alive on any supported platform. */
const DEAD_PID = 2_147_483_646;
const UUID = '123e4567-e89b-12d3-a456-426614174000';
// The filesystem-permission scenarios need a POSIX user that is not root: root
// ignores the mode bits the tests set to make an operation fail.
const skipPermissions = process.platform === 'win32' || process.getuid?.() === 0;

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A temporary repo root that already carries the `.farna` source directory. */
async function lockRepo(): Promise<TempRepo> {
  const repo = await createEmptyTempDir();
  await mkdir(join(repo.root, '.farna'));
  return repo;
}

describe('withGenerateLock edge paths', () => {
  it('runs the body without taking a lock when .farna is absent', async () => {
    const repo = await createEmptyTempDir();
    try {
      const value = await withGenerateLock(repo.root, async () => 'ran');
      expect(value).toBe('ran');
      // Nothing was created: the body reports the missing source itself.
      expect(await exists(join(repo.root, '.farna'))).toBe(false);
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a recent pid-less lock instead of reclaiming it', async () => {
    const repo = await lockRepo();
    try {
      await mkdir(join(repo.root, LOCK));
      await expect(withGenerateLock(repo.root, async () => 'x')).rejects.toMatchObject({
        code: 'F001_INVALID_CONFIG',
        subject: LOCK,
      });
    } finally {
      await repo.cleanup();
    }
  });

  it('treats a non-positive pid as unreadable', async () => {
    const repo = await lockRepo();
    try {
      await mkdir(join(repo.root, LOCK));
      await writeFile(join(repo.root, LOCK, 'pid'), '0\n', 'utf8');
      await expect(withGenerateLock(repo.root, async () => 'x')).rejects.toMatchObject({
        code: 'F001_INVALID_CONFIG',
        subject: LOCK,
      });
    } finally {
      await repo.cleanup();
    }
  });

  it('reclaims a pid-less lock once it is older than the grace window', async () => {
    const repo = await lockRepo();
    try {
      await mkdir(join(repo.root, LOCK));
      const old = new Date(Date.now() - 5 * 60 * 1000);
      await utimes(join(repo.root, LOCK), old, old);
      const value = await withGenerateLock(repo.root, async () => 'acquired');
      expect(value).toBe('acquired');
      expect(await exists(join(repo.root, LOCK))).toBe(false);
    } finally {
      await repo.cleanup();
    }
  });

  it('admits exactly one of many concurrent runs against a stale lock', async () => {
    // The race is timing-dependent, so repeat it: without serialised reclaim a
    // racer can rename a fresh lock away and leave its owner with a raw ENOENT
    // while writing the pid, or let two bodies run at once.
    for (let round = 0; round < 3; round += 1) {
      const repo = await lockRepo();
      try {
        await mkdir(join(repo.root, LOCK));
        await writeFile(join(repo.root, LOCK, 'pid'), `${DEAD_PID}\n`, 'utf8');

        const outcomes = await Promise.allSettled(
          Array.from({ length: 12 }, async () =>
            withGenerateLock(repo.root, async () => {
              await delay(60);
              return 'ran';
            }),
          ),
        );

        const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
        const failures = outcomes.filter(
          (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected',
        );
        expect(fulfilled).toHaveLength(1);
        expect(failures).toHaveLength(11);
        for (const failure of failures) {
          expect(failure.reason).toBeInstanceOf(FarnaError);
          expect((failure.reason as FarnaError).code).toBe('F001_INVALID_CONFIG');
        }
        expect(await exists(join(repo.root, LOCK))).toBe(false);
        expect(await exists(join(repo.root, `${LOCK}.reclaim-guard`))).toBe(false);
      } finally {
        await repo.cleanup();
      }
    }
  });

  it('refuses a contender while another run is reclaiming the stale lock', async () => {
    const repo = await lockRepo();
    try {
      await mkdir(join(repo.root, LOCK));
      await writeFile(join(repo.root, LOCK, 'pid'), `${DEAD_PID}\n`, 'utf8');
      // Another contender owns the exclusive reclaim guard, so this run must
      // lose as a typed lock-held failure and leave the stale lock untouched
      // for the guard's owner to replace.
      await mkdir(join(repo.root, `${LOCK}.reclaim-guard`));
      await expect(withGenerateLock(repo.root, async () => 'x')).rejects.toMatchObject({
        code: 'F001_INVALID_CONFIG',
        subject: LOCK,
      });
      expect(await exists(join(repo.root, LOCK))).toBe(true);
    } finally {
      await repo.cleanup();
    }
  });

  it('reports the lock held when the stale lock is replaced under the reclaim guard', async () => {
    const repo = await lockRepo();
    try {
      await mkdir(join(repo.root, LOCK));
      await writeFile(join(repo.root, LOCK, 'pid'), `${DEAD_PID}\n`, 'utf8');
      let reads = 0;
      vi.resetModules();
      vi.doMock('node:fs/promises', async (importOriginal) => {
        const actual = await importOriginal<typeof import('node:fs/promises')>();
        return {
          ...actual,
          readFile: async (...args: Parameters<typeof actual.readFile>) => {
            const target = String(args[0]);
            if (target.endsWith('/pid') || target.endsWith('\\pid')) {
              reads += 1;
              return reads === 1 ? `${DEAD_PID}\n` : `${process.pid}\n`;
            }
            return await actual.readFile(...args);
          },
        };
      });
      try {
        const { withGenerateLock: withMockedLock } = await import('../src/render/generate-lock.js');
        await expect(withMockedLock(repo.root, async () => 'x')).rejects.toMatchObject({
          code: 'F001_INVALID_CONFIG',
          subject: LOCK,
        });
        expect(reads).toBe(2);
      } finally {
        vi.doUnmock('node:fs/promises');
        vi.resetModules();
      }
      expect(await exists(join(repo.root, LOCK))).toBe(true);
    } finally {
      await repo.cleanup();
    }
  });

  it.skipIf(skipPermissions)(
    'reports a stale lock it cannot reclaim when the guard cannot be created',
    async () => {
      const repo = await lockRepo();
      try {
        await mkdir(join(repo.root, LOCK));
        await writeFile(join(repo.root, LOCK, 'pid'), `${DEAD_PID}\n`, 'utf8');
        await chmod(join(repo.root, '.farna'), 0o555);
        let failure: unknown;
        try {
          await withGenerateLock(repo.root, async () => 'x');
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(FarnaError);
        expect((failure as FarnaError).code).toBe('F001_INVALID_CONFIG');
        expect((failure as FarnaError).message).toContain('cannot reclaim a stale generate lock');
      } finally {
        await chmod(join(repo.root, '.farna'), 0o755);
        await repo.cleanup();
      }
    },
  );

  it('treats a non-Error from the liveness probe as a dead owner', async () => {
    const repo = await lockRepo();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      // A throw that is not an Error has no `code`, so liveness cannot be
      // proven and the lock is reclaimed rather than reported as held.
      throw { code: 'EPERM' };
    });
    try {
      await mkdir(join(repo.root, LOCK));
      await writeFile(join(repo.root, LOCK, 'pid'), '424242\n', 'utf8');
      const value = await withGenerateLock(repo.root, async () => 'reclaimed');
      expect(value).toBe('reclaimed');
    } finally {
      kill.mockRestore();
      await repo.cleanup();
    }
  });

  it.skipIf(skipPermissions)(
    'reports a lock it cannot create instead of an unknown error',
    async () => {
      const repo = await lockRepo();
      try {
        await chmod(join(repo.root, '.farna'), 0o555);
        let failure: unknown;
        try {
          await withGenerateLock(repo.root, async () => 'x');
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(FarnaError);
        expect((failure as FarnaError).code).toBe('F001_INVALID_CONFIG');
        expect((failure as FarnaError).message).toContain('cannot create the generate lock');
        expect((failure as FarnaError).message).toContain('EACCES');
      } finally {
        await chmod(join(repo.root, '.farna'), 0o755);
        await repo.cleanup();
      }
    },
  );

  it.skipIf(skipPermissions)(
    'warns rather than throwing when the lock cannot be released',
    async () => {
      const repo = await lockRepo();
      const writes = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const value = await withGenerateLock(repo.root, async () => {
          // Removing the lock needs write permission on `.farna`; without it the
          // release is a warning, never an error that replaces the body's result.
          await chmod(join(repo.root, '.farna'), 0o555);
          return 'held';
        });
        expect(value).toBe('held');
        expect(writes).toHaveBeenCalledWith(expect.stringContaining('could not release'));
      } finally {
        writes.mockRestore();
        await chmod(join(repo.root, '.farna'), 0o755);
        await chmod(join(repo.root, LOCK), 0o755);
        await repo.cleanup();
      }
    },
  );

  it.skipIf(skipPermissions)(
    'warns when the released lock directory cannot be removed',
    async () => {
      const repo = await lockRepo();
      const writes = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const value = await withGenerateLock(repo.root, async () => {
          // The rename succeeds (its parent stays writable) but the recursive
          // removal now fails on the read-only directory itself.
          await chmod(join(repo.root, LOCK), 0o555);
          return 'done';
        });
        expect(value).toBe('done');
        expect(writes).toHaveBeenCalledWith(
          expect.stringContaining('could not remove the released lock'),
        );
        // Restore the renamed-aside directory so cleanup can remove it.
        for (const name of await readdir(join(repo.root, '.farna'))) {
          if (name.startsWith('.generate.lock.release.')) {
            await chmod(join(repo.root, '.farna', name), 0o755);
          }
        }
      } finally {
        writes.mockRestore();
        await repo.cleanup();
      }
    },
  );
});

describe('the staging namespace predicates', () => {
  it('builds a name that carries its own pid and recognises it', () => {
    const name = stagingName('/repo/.claude/agents/builder.md');
    expect(name.startsWith('.builder.md.farna-tmp-')).toBe(true);
    expect(isStagingName(name)).toBe(true);
    expect(stagingPid(name)).toBe(process.pid);
  });

  it('rejects names outside the namespace', () => {
    expect(isStagingName('notes.farna-tmp.md')).toBe(false);
    expect(stagingPid('notes.farna-tmp.md')).toBeUndefined();
    // A name in the namespace shape but with no pid encoded is not ours.
    expect(stagingPid(`.builder.md.farna-tmp-${UUID}`)).toBeUndefined();
  });

  it('rejects a zero or unsafe pid', () => {
    expect(isStagingName(`.builder.md.farna-tmp-0-${UUID}`)).toBe(true);
    expect(stagingPid(`.builder.md.farna-tmp-0-${UUID}`)).toBeUndefined();
    expect(stagingPid(`.builder.md.farna-tmp-99999999999999999999-${UUID}`)).toBeUndefined();
  });
});

describe('sweepStaging', () => {
  it('returns quietly when the directory cannot be read', async () => {
    const repo = await createEmptyTempDir();
    try {
      await expect(sweepStaging(join(repo.root, 'missing'))).resolves.toBeUndefined();
    } finally {
      await repo.cleanup();
    }
  });

  it('leaves a directory that merely carries the staging name', async () => {
    const repo = await createEmptyTempDir();
    try {
      const planted = join(repo.root, `.builder.md.farna-tmp-${DEAD_PID}-${UUID}`);
      await mkdir(planted);
      await sweepStaging(repo.root);
      // Never recurse: a directory under our name is not ours to delete.
      expect(await exists(planted)).toBe(true);
    } finally {
      await repo.cleanup();
    }
  });

  it('removes a symlink planted under the staging name and keeps its target', async () => {
    const repo = await createEmptyTempDir();
    try {
      const target = join(repo.root, 'target.txt');
      await writeFile(target, 'keep', 'utf8');
      const planted = join(repo.root, `.builder.md.farna-tmp-${DEAD_PID}-${UUID}`);
      await symlink(target, planted);
      await sweepStaging(repo.root);
      expect(await exists(planted)).toBe(false);
      expect(await exists(target)).toBe(true);
    } finally {
      await repo.cleanup();
    }
  });

  it('keeps a live staging file and sweeps a dead one in the same directory', async () => {
    const repo = await createEmptyTempDir();
    try {
      const live = join(repo.root, `.builder.md.farna-tmp-${process.pid}-${UUID}`);
      const dead = join(repo.root, `.builder.md.farna-tmp-${DEAD_PID}-${UUID}`);
      const unrelated = join(repo.root, 'notes.farna-tmp.md');
      await writeFile(live, 'live', 'utf8');
      await writeFile(dead, 'dead', 'utf8');
      await writeFile(unrelated, 'user file', 'utf8');
      await sweepStaging(repo.root);
      expect(await exists(live)).toBe(true);
      expect(await exists(dead)).toBe(false);
      expect(await exists(unrelated)).toBe(true);
    } finally {
      await repo.cleanup();
    }
  });
});

describe('structured documents', () => {
  it('refuses a document whose top-level value is not an object', () => {
    for (const text of ['null', '[1, 2]', '"text"', '42', 'true']) {
      expect(() => parseStructuredDocument(text, 'opencode.jsonc')).toThrowError(
        /must contain a JSON object/,
      );
    }
  });

  it('accepts an object, including one behind a byte-order mark', () => {
    expect(parseStructuredDocument('{"a":1}', 'opencode.jsonc')).toEqual({ a: 1 });
    expect(parseStructuredDocument('\uFEFF{"a":1}', 'opencode.jsonc')).toEqual({ a: 1 });
  });

  it('reports only the owned keys the document actually carries', () => {
    expect(ownedSubset({ mcp: { a: 1 }, theme: 'dark' }, ['mcp'])).toEqual({ mcp: { a: 1 } });
    expect(ownedSubset({ theme: 'dark' }, ['mcp'])).toEqual({});
  });

  it('digests only the owned subset, with keys sorted', () => {
    const first = structuredOwnedDigest({ mcp: { b: 2, a: 1 }, theme: 'dark' }, ['mcp']);
    const second = structuredOwnedDigest({ mcp: { a: 1, b: 2 } }, ['mcp']);
    expect(first).toEqual(second);
    expect(first.size).toBeGreaterThan(0);
    expect(second.size).toBe(first.size);
    // The digest covers the file form (pretty, trailing newline) rather than the
    // compact form used for an equality comparison.
    expect(canonicalOwnedSubset({ mcp: { a: 1, b: 2 } }, ['mcp'])).toBe('{"mcp":{"a":1,"b":2}}');
    expect(structuredOwnedDigest({ mcp: { a: 9 } }, ['mcp']).sha256).not.toBe(first.sha256);
  });

  it('knows which files it owns part of', () => {
    expect(structuredOwnedKeys('opencode.jsonc')).toEqual(['mcp']);
    expect(structuredOwnedKeys('.mcp.json')).toEqual(['mcpServers']);
    expect(structuredOwnedKeys('package.json')).toBeUndefined();
  });

  it('leaves a document untouched when deleting an owned key it does not carry', () => {
    const existing = '{\n  "theme": "dark"\n}\n';
    expect(mergeStructuredText(existing, '{}\n', ['mcp'], 'opencode.jsonc')).toBe(existing);
  });

  it('edits a document written on a single line', () => {
    const set = mergeStructuredText(
      '{"theme":"dark","mcp":{"old":1}}',
      '{"mcp":{"new":2}}',
      ['mcp'],
      'opencode.jsonc',
    );
    expect(parseStructuredDocument(set, 'opencode.jsonc')).toEqual({
      theme: 'dark',
      mcp: { new: 2 },
    });

    const inserted = mergeStructuredText(
      '{"theme":"dark"}',
      '{"mcp":{}}',
      ['mcp'],
      'opencode.jsonc',
    );
    expect(parseStructuredDocument(inserted, 'opencode.jsonc')).toEqual({
      theme: 'dark',
      mcp: {},
    });

    const deleted = mergeStructuredText('{"mcp":{"a":1},"b":2}', '{}\n', ['mcp'], 'opencode.jsonc');
    expect(parseStructuredDocument(deleted, 'opencode.jsonc')).toEqual({ b: 2 });
  });

  it('inserts into an empty object that has no trailing newline', () => {
    const merged = mergeStructuredText('{}', '{"mcp":{}}', ['mcp'], 'opencode.jsonc');
    expect(merged).toBe('{\n  "mcp": {}\n}');
    expect(parseStructuredDocument(merged, 'opencode.jsonc')).toEqual({ mcp: {} });
  });

  it('steps over a line comment when locating the insertion point', () => {
    const existing = ['{', '  "theme": "dark"', '  // the option this tool adds', '}', ''].join(
      '\n',
    );
    const merged = mergeStructuredText(existing, '{"mcp":{}}', ['mcp'], 'opencode.jsonc');
    expect(merged).toContain('// the option this tool adds');
    expect(parseStructuredDocument(merged, 'opencode.jsonc')).toEqual({
      theme: 'dark',
      mcp: {},
    });
  });

  it('steps over a block comment when locating the insertion point', () => {
    const existing = ['{', '  "theme": "dark"', '  /* a note */', '}', ''].join('\n');
    const merged = mergeStructuredText(existing, '{"mcp":{}}', ['mcp'], 'opencode.jsonc');
    expect(merged).toContain('/* a note */');
    expect(parseStructuredDocument(merged, 'opencode.jsonc')).toEqual({
      theme: 'dark',
      mcp: {},
    });
  });

  it('refuses a malformed generated or existing document before editing', () => {
    expect(() =>
      mergeStructuredText('{"a":1}', 'not json', ['mcp'], 'opencode.jsonc'),
    ).toThrowError();
    expect(() =>
      mergeStructuredText('not json', '{"mcp":{}}', ['mcp'], 'opencode.jsonc'),
    ).toThrowError();
  });
});

function cloneSnapshot(): CapabilitySnapshot {
  return JSON.parse(JSON.stringify(SNAPSHOT)) as CapabilitySnapshot;
}

function allNativeCell(): CapabilityCell {
  return {
    agent: 'native',
    workspace: 'native',
    basis: 'emitted',
    testId: null,
    consequence: null,
  };
}

/** The single target of a snapshot, failing loudly when the clone is empty. */
function onlyTarget(snapshot: CapabilitySnapshot) {
  const [target] = snapshot.targets;
  if (target === undefined) {
    throw new Error('expected the snapshot to carry a target');
  }
  return target;
}

describe('the capability table edge paths', () => {
  it('prints the all-native notes and pads an over-wide target id', () => {
    const snapshot = cloneSnapshot();
    const template = onlyTarget(snapshot);
    const longId = 'x'.repeat(24) as unknown as SupportedTarget;
    const cells = Object.fromEntries(
      MATRIX_CAPABILITIES.map((capability) => [capability, allNativeCell()]),
    ) as Record<Capability, CapabilityCell>;
    const permissionKeys = Object.fromEntries(
      permissionCategories().map((key) => [
        key,
        { emission: 'native', code: null, consequence: null, testId: 'tests/x.test.ts' },
      ]),
    ) as Record<PermissionCategory, PermissionKeyCell>;

    snapshot.targets = [
      {
        ...template,
        id: longId,
        status: 'unverified',
        cells,
        permissionKeys,
      },
    ];

    const text = formatCapabilityReport(buildCapabilityReport(snapshot));

    expect(text).toContain('none: every cell is native');
    expect(text).toContain('none: every permission key is native');
    // A value wider than its column keeps its own space rather than truncating.
    expect(text).toContain(`${longId} `);
  });

  it('renders a non-native cell and key with no consequence and no code', () => {
    const snapshot = cloneSnapshot();
    const target = onlyTarget(snapshot);
    target.cells.rule = {
      agent: 'emulated',
      workspace: 'native',
      basis: 'emitted',
      testId: null,
      consequence: null,
    };
    target.permissionKeys.read = {
      emission: 'dropped',
      code: null,
      consequence: null,
      testId: 'tests/x.test.ts',
    };

    const text = formatCapabilityReport(buildCapabilityReport(snapshot));

    expect(text).toContain('agent [~] emulated');
    const keyLine = text
      .split('\n')
      .find((line) => line.includes('read') && line.includes('[ ] dropped'));
    if (keyLine === undefined) {
      throw new Error('expected a permission consequence line for read');
    }
    // A null diagnostic code adds no parenthesised suffix.
    expect(keyLine).not.toContain('(');
  });

  it('escapes control characters in an id, a status and a consequence', () => {
    const snapshot = cloneSnapshot();
    const target = onlyTarget(snapshot);
    target.id = 'bad\u0007id' as unknown as SupportedTarget;
    target.status = 'prom\u0085ised' as unknown as TargetStatus;
    target.cells.rule = {
      agent: 'unknown',
      workspace: 'native',
      basis: 'none',
      testId: null,
      consequence: 'line\u0007break',
    };

    const text = formatCapabilityReport(buildCapabilityReport(snapshot));

    expect(text).toContain('bad\\u0007id');
    expect(text).toContain('prom\\u0085ised');
    expect(text).toContain('line\\u0007break');
  });
});

describe('control characters in human text', () => {
  it('flags C0, DEL and C1 characters but not printable text', () => {
    expect(hasControlCharacters('plain text')).toBe(false);
    expect(hasControlCharacters('line\nbreak')).toBe(true);
    expect(hasControlCharacters('\u007f')).toBe(true);
    expect(hasControlCharacters('\u0085')).toBe(true);
    // Above the C1 range: not a control code, so it is left as written.
    expect(hasControlCharacters('\u00e9')).toBe(false);
  });

  it('escapes every control character as a visible sequence', () => {
    expect(escapeControlCharacters('plain')).toBe('plain');
    expect(escapeControlCharacters('a\tb')).toBe('a\\u0009b');
    expect(escapeControlCharacters('\u009f')).toBe('\\u009f');
    expect(escapeControlCharacters('\u00e9te')).toBe('\u00e9te');
    expect(escapeControlCharacters('')).toBe('');
  });
});

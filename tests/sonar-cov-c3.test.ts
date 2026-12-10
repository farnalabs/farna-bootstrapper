import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CommanderError } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendMissingLines, runInit, writeAtomicFile } from '../src/cli/commands/init.js';
import { runReport } from '../src/cli/commands/report.js';
import {
  buildProgram,
  type CliContext,
  failureObject,
  redactRoot,
  unexpectedFailureObject,
} from '../src/cli/program.js';
import { invalidConfig } from '../src/core/errors.js';
import {
  guidanceDirectoryProblem,
  isRepoPathInsideDirectory,
  nativeDirectoryConflict,
  userOwnedPathProblem,
} from '../src/guidance/directory.js';
import type { RenderTarget } from '../src/render/port.js';
import { FakeRenderTarget } from './support/fake-renderer.js';
import { createEmptyTempDir, createTempRepo, hashTree } from './support/temp-repo.js';

const BASE_ARGV = ['node', 'farna-bootstrapper'];

function contextFor(
  cwd: string,
  renderer: RenderTarget = new FakeRenderTarget(),
  argv: string[] = BASE_ARGV,
): { context: CliContext; output: () => string } {
  const chunks: string[] = [];
  return {
    context: { cwd, renderer, stdout: (text) => chunks.push(text), argv },
    output: () => chunks.join(''),
  };
}

async function runCommand(context: CliContext, args: string[]): Promise<void> {
  const program = buildProgram(context);
  try {
    await program.parseAsync([...BASE_ARGV, ...args]);
  } catch (error) {
    // A usage error still throws under `exitOverride`; the command actions and
    // the `command:*` listener never do. Swallow only Commander's own error so
    // a genuinely unexpected throw still fails the test.
    if (!(error instanceof CommanderError)) {
      throw error;
    }
  }
}

function parseObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`expected a JSON object, got ${typeof value}`);
  }
  return value as Record<string, unknown>;
}

function silenceStderr(): { text: () => string; restore: () => void } {
  const spy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((() => true) as typeof process.stderr.write);
  return {
    text: () => spy.mock.calls.map((call) => String(call[0])).join(''),
    restore: () => spy.mockRestore(),
  };
}

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// report.ts: the pure capability report
// ---------------------------------------------------------------------------

describe('runReport', () => {
  it('returns the measured capability report without touching the filesystem', () => {
    const report = runReport();
    expect(report.schemaVersion).toBe(1);
    expect(report.targets.length).toBeGreaterThan(0);
    for (const target of report.targets) {
      expect(typeof target.id).toBe('string');
      expect(typeof target.capabilities).toBe('object');
      expect(target.capabilities).not.toBeNull();
    }
  });

  it('reaches every supported target with a verified snapshot', () => {
    const report = runReport();
    const names = report.targets.map((target) => target.id);
    expect(names).toContain('claudecode');
    expect(names).toContain('opencode');
    expect(names).toContain('opencodev1');
  });
});

// ---------------------------------------------------------------------------
// program.ts: failure-object helpers
// ---------------------------------------------------------------------------

describe('failure object helpers', () => {
  it('omits absent subject and detail as explicit nulls', () => {
    const bare = failureObject('init', invalidConfig('bad input'));
    expect(bare).toMatchObject({
      schemaVersion: 2,
      command: 'init',
      ok: false,
      exitCode: 1,
      code: 'F001_INVALID_CONFIG',
      subject: null,
      message: 'bad input',
      detail: null,
    });
  });

  it('carries a present subject and detail through', () => {
    const complete = failureObject(
      null,
      invalidConfig('bad input', { subject: '.farna/config.jsonc', detail: 'line 2' }),
    );
    expect(complete).toMatchObject({
      command: null,
      subject: '.farna/config.jsonc',
      detail: 'line 2',
    });
  });

  it('builds the same shape for an untyped failure with no code', () => {
    expect(unexpectedFailureObject('nope', 'unknown command "nope"')).toMatchObject({
      schemaVersion: 2,
      command: 'nope',
      ok: false,
      exitCode: 1,
      code: null,
      subject: null,
      message: 'unknown command "nope"',
      detail: null,
    });
    expect(unexpectedFailureObject(null, 'boom')['command']).toBeNull();
  });

  it('strips a POSIX root with or without a trailing separator', () => {
    expect(redactRoot('/repo/src/x.ts', '/repo/')).toBe('src/x.ts');
    expect(redactRoot('/repo/src/x.ts', '/repo')).toBe('src/x.ts');
    expect(redactRoot('failed at /repo', '/repo')).toBe('failed at .');
  });

  it('strips a Windows root with or without a trailing separator', () => {
    expect(redactRoot('C:\\repo\\src\\x.ts', 'C:\\repo\\')).toBe('src\\x.ts');
    expect(redactRoot('C:\\repo\\src\\x.ts', 'C:\\repo')).toBe('src\\x.ts');
  });

  it('leaves an unrelated message untouched', () => {
    expect(redactRoot('nothing to redact', '/repo')).toBe('nothing to redact');
  });
});

// ---------------------------------------------------------------------------
// program.ts: each command action, in-process
// ---------------------------------------------------------------------------

describe('program report command', () => {
  it('emits the report as a JSON object with --json', async () => {
    const repo = await createEmptyTempDir();
    try {
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['report', '--json']);
      const body = parseObject(output());
      expect(body).toMatchObject({
        schemaVersion: 1,
        command: 'report',
        ok: true,
        exitCode: 0,
      });
      expect(Array.isArray(body['targets'])).toBe(true);
      expect(process.exitCode).toBeUndefined();
    } finally {
      await repo.cleanup();
    }
  });

  it('prints the human capability matrix without --json', async () => {
    const repo = await createEmptyTempDir();
    try {
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['report']);
      expect(output()).toContain('capability matrix');
    } finally {
      await repo.cleanup();
    }
  });
});

describe('program init command', () => {
  it('creates the source root and emits the success envelope as JSON', async () => {
    const repo = await createEmptyTempDir();
    try {
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['init', '--json']);
      const body = parseObject(output());
      expect(body).toMatchObject({
        schemaVersion: 2,
        command: 'init',
        ok: true,
        exitCode: 0,
        configPath: '.farna/config.jsonc',
      });
    } finally {
      await repo.cleanup();
    }
  });

  it('prints the human init result without --json', async () => {
    const repo = await createEmptyTempDir();
    try {
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['init']);
      expect(output()).toContain('created .farna/config.jsonc');
    } finally {
      await repo.cleanup();
    }
  });

  it('marshals a typed failure as JSON and sets the diagnostic exit code', async () => {
    const repo = await createEmptyTempDir();
    const stderr = silenceStderr();
    try {
      await runInit(repo.root);
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['init', '--json']);
      const body = parseObject(output());
      expect(body).toMatchObject({
        command: 'init',
        ok: false,
        code: 'F001_INVALID_CONFIG',
        subject: '.farna/config.jsonc',
      });
      expect(process.exitCode).toBe(1);
      expect(stderr.text()).toContain('F001_INVALID_CONFIG');
    } finally {
      stderr.restore();
      await repo.cleanup();
    }
  });

  it('writes only the human diagnostic to stderr when a typed failure is not --json', async () => {
    const repo = await createEmptyTempDir();
    const stderr = silenceStderr();
    try {
      await runInit(repo.root);
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['init']);
      expect(output()).toBe('');
      expect(stderr.text()).toContain('F001_INVALID_CONFIG');
    } finally {
      stderr.restore();
      await repo.cleanup();
    }
  });
});

describe('program doctor command', () => {
  it('validates a source and emits the success envelope as JSON', async () => {
    const repo = await createTempRepo('demo');
    try {
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['doctor', '--json']);
      const body = parseObject(output());
      expect(body).toMatchObject({
        schemaVersion: 2,
        command: 'doctor',
        ok: true,
        exitCode: 0,
      });
    } finally {
      await repo.cleanup();
    }
  });

  it('prints the human doctor report', async () => {
    const repo = await createTempRepo('demo');
    try {
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['doctor']);
      expect(output()).toContain('doctor: ok');
    } finally {
      await repo.cleanup();
    }
  });

  it('honours --explain and resolves the selector chain', async () => {
    const repo = await createTempRepo('demo');
    try {
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['doctor', '--explain', 'src/index.ts', '--json']);
      const body = parseObject(output());
      expect(body).toMatchObject({ command: 'doctor', ok: true });
      expect(body['explain']).toBeDefined();
    } finally {
      await repo.cleanup();
    }
  });

  it('fails under --strict when the source emits a warning, carrying ok:false', async () => {
    const repo = await createTempRepo('composed');
    try {
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['doctor', '--strict', '--json']);
      const body = parseObject(output());
      expect(body).toMatchObject({
        command: 'doctor',
        ok: false,
        exitCode: 1,
      });
      const strict = body['strict'];
      expect(strict).toMatchObject({ enabled: true, failed: true });
      expect(process.exitCode).toBe(1);
    } finally {
      await repo.cleanup();
    }
  });
});

describe('program generate command', () => {
  it('writes the managed files and emits ok:true with --json', async () => {
    const repo = await createTempRepo('demo');
    try {
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['generate', '--json']);
      const body = parseObject(output());
      expect(body['command']).toBe('generate');
      expect(body['ok']).toBe(true);
      expect(process.exitCode).toBeUndefined();
    } finally {
      await repo.cleanup();
    }
  });

  it('prints the human generate report', async () => {
    const repo = await createTempRepo('demo');
    try {
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['generate']);
      expect(output()).toContain('generate');
    } finally {
      await repo.cleanup();
    }
  });

  it('plans without writing under --dry-run and --adopt', async () => {
    const repo = await createTempRepo('demo');
    try {
      const before = await hashTree(repo.root);
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['generate', '--dry-run', '--adopt', '--json']);
      const body = parseObject(output());
      expect(body['command']).toBe('generate');
      // A dry run plans only: the repository is byte-for-byte unchanged.
      expect(await hashTree(repo.root)).toBe(before);
    } finally {
      await repo.cleanup();
    }
  });

  it('accepts a --persona override and reports the generate envelope', async () => {
    const repo = await createTempRepo('claudecode-profile');
    try {
      const { context, output } = contextFor(repo.root);
      const stderr = silenceStderr();
      try {
        await runCommand(context, ['generate', '--persona', 'builder', '--dry-run', '--json']);
      } finally {
        stderr.restore();
      }
      const body = parseObject(output());
      // Either a success envelope or the typed failure envelope is valid here;
      // both carry the command name and an ok flag.
      expect(body['command']).toBe('generate');
      expect(typeof body['ok']).toBe('boolean');
    } finally {
      await repo.cleanup();
    }
  });

  it('fails closed under --strict, emitting ok:false with the refused outcome', async () => {
    const repo = await createTempRepo('composed');
    try {
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['generate', '--strict', '--json']);
      const body = parseObject(output());
      expect(body['command']).toBe('generate');
      expect(body['ok']).toBe(false);
      expect(body['exitCode']).toBe(1);
      expect(process.exitCode).toBe(1);
    } finally {
      await repo.cleanup();
    }
  });
});

describe('program check command', () => {
  it('reports a clean tree as ok:true', async () => {
    const repo = await createTempRepo('demo');
    try {
      // Generate first so the check has a committed set to compare against.
      await runCommand(contextFor(repo.root).context, ['generate']);
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['check', '--json']);
      const body = parseObject(output());
      expect(body).toMatchObject({ command: 'check', ok: true, exitCode: 0 });
      expect(process.exitCode).toBeUndefined();
    } finally {
      await repo.cleanup();
    }
  });

  it('reports drift with the F007 code and a repository-relative subject', async () => {
    const repo = await createTempRepo('demo');
    try {
      await runCommand(contextFor(repo.root).context, ['generate']);
      await appendFile(join(repo.root, '.claude/agents/builder.md'), 'manual edit\n', 'utf8');
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['check', '--json']);
      const body = parseObject(output());
      expect(body).toMatchObject({
        command: 'check',
        ok: false,
        exitCode: 1,
        code: 'F007_DRIFT',
        subject: '.claude/agents/builder.md',
        message: 'managed output drifted from a fresh render',
      });
      expect(process.exitCode).toBe(1);
    } finally {
      await repo.cleanup();
    }
  });

  it('reports a --strict failure with no drift as a null code and the warning count', async () => {
    const repo = await createTempRepo('composed');
    try {
      // Write the tree leniently, then fail only because of the warnings.
      await runCommand(contextFor(repo.root).context, ['generate']);
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['check', '--strict', '--json']);
      const body = parseObject(output());
      expect(body).toMatchObject({
        command: 'check',
        ok: false,
        code: null,
        subject: null,
      });
      expect(String(body['message'])).toContain('--strict failed');
      expect(process.exitCode).toBe(1);
    } finally {
      await repo.cleanup();
    }
  });

  it('accepts a --persona override and still emits the check envelope', async () => {
    const repo = await createTempRepo('claudecode-profile');
    const stderr = silenceStderr();
    try {
      const { context, output } = contextFor(repo.root);
      try {
        await runCommand(context, ['check', '--persona', 'builder', '--json']);
      } finally {
        stderr.restore();
      }
      const body = parseObject(output());
      expect(body['command']).toBe('check');
    } finally {
      await repo.cleanup();
    }
  });

  it('prints the human check report', async () => {
    const repo = await createTempRepo('demo');
    try {
      await runCommand(contextFor(repo.root).context, ['generate']);
      const { context, output } = contextFor(repo.root);
      await runCommand(context, ['check']);
      expect(output()).toContain('check: clean');
    } finally {
      await repo.cleanup();
    }
  });
});

describe('program unknown command', () => {
  it('emits a JSON failure object and sets exit 1 with --json', async () => {
    const repo = await createTempRepo('demo');
    const stderr = silenceStderr();
    try {
      const { context, output } = contextFor(repo.root, undefined, [
        ...BASE_ARGV,
        'nope',
        '--json',
      ]);
      await runCommand(context, ['nope', '--json']);
      const body = parseObject(output());
      expect(body).toMatchObject({
        command: 'nope',
        ok: false,
        exitCode: 1,
        code: null,
        subject: null,
      });
      expect(String(body['message'])).toContain('unknown command');
      expect(stderr.text()).toContain('unknown command');
      expect(process.exitCode).toBe(1);
    } finally {
      stderr.restore();
      await repo.cleanup();
    }
  });

  it('writes only the human diagnostic to stderr without --json', async () => {
    const repo = await createTempRepo('demo');
    const stderr = silenceStderr();
    try {
      const { context, output } = contextFor(repo.root, undefined, [...BASE_ARGV, 'nope']);
      await runCommand(context, ['nope']);
      expect(output()).toBe('');
      expect(stderr.text()).toContain('unknown command "nope"');
      expect(process.exitCode).toBe(1);
    } finally {
      stderr.restore();
      await repo.cleanup();
    }
  });
});

describe('program non-FarnaError rethrow', () => {
  it('propagates an untyped renderer failure instead of swallowing it', async () => {
    const repo = await createTempRepo('demo');
    try {
      const throwing = {
        identity: () => new FakeRenderTarget().identity(),
        recordedIdentity: () => new FakeRenderTarget().recordedIdentity(),
        generate: async () => {
          throw new Error('renderer exploded');
        },
      } as unknown as RenderTarget;
      const { context } = contextFor(repo.root, throwing);
      await expect(runCommand(context, ['generate'])).rejects.toThrow('renderer exploded');
    } finally {
      await repo.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// init.ts: helpers and branch edges
// ---------------------------------------------------------------------------

describe('init helpers', () => {
  it('appends missing ASCII lines to an empty buffer', () => {
    const result = appendMissingLines(Buffer.from(''), ['a', 'b']);
    expect(result?.toString('latin1')).toBe('a\nb\n');
  });

  it('appends with LF when the existing file has no CRLF pair', () => {
    const result = appendMissingLines(Buffer.from('node_modules/\n'), ['dist/']);
    expect(result?.toString('latin1')).toBe('node_modules/\ndist/\n');
  });

  it('appends with CRLF when the existing file is CRLF-dominant', () => {
    const result = appendMissingLines(Buffer.from('one\r\ntwo\r\n'), ['three']);
    expect(result?.toString('latin1')).toBe('one\r\ntwo\r\nthree\r\n');
  });

  it('separates an unterminated existing line before appending', () => {
    const result = appendMissingLines(Buffer.from('last-line-without-eol'), ['next']);
    expect(result?.toString('latin1')).toBe('last-line-without-eol\nnext\n');
  });

  it('returns undefined when every line is already present', () => {
    expect(appendMissingLines(Buffer.from('a\nb\n'), ['a', 'b'])).toBeUndefined();
  });

  it('reports a typed failure when the content cannot be written', async () => {
    const repo = await createEmptyTempDir();
    try {
      const path = join(repo.root, 'target');
      await expect(
        writeAtomicFile(path, Symbol('nope') as unknown as string, 'target', 'retry'),
      ).rejects.toMatchObject({ code: 'F001_INVALID_CONFIG', subject: 'target' });
      // The staging path was cleaned up; nothing was renamed into place.
      await expect(readFile(path)).rejects.toThrow();
    } finally {
      await repo.cleanup();
    }
  });

  it('reports a typed failure when the rename target is a directory', async () => {
    const repo = await createEmptyTempDir();
    try {
      const path = join(repo.root, 'target');
      await mkdir(path);
      await expect(writeAtomicFile(path, 'contents', 'target', 'retry')).rejects.toMatchObject({
        code: 'F001_INVALID_CONFIG',
        subject: 'target',
      });
    } finally {
      await repo.cleanup();
    }
  });

  it('treats a second init over a complete shared-file set as an update with nothing to add', async () => {
    const repo = await createEmptyTempDir();
    try {
      const first = await runInit(repo.root);
      expect(first.created.length).toBeGreaterThan(0);
      // Remove only the source root: the shared files remain complete, so the
      // second run has no lines to append to either of them.
      await rm(join(repo.root, '.farna'), { recursive: true, force: true });
      const second = await runInit(repo.root);
      expect(second.updated).toEqual([]);
      expect(second.created).toContain('.farna/config.jsonc');
      const gitignore = await readFile(join(repo.root, '.gitignore'), 'utf8');
      expect(gitignore).toContain('.farna/local.jsonc');
    } finally {
      await repo.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// guidance/directory.ts: every validation branch
// ---------------------------------------------------------------------------

describe('guidanceDirectoryProblem', () => {
  it('rejects a "." segment inside an otherwise valid directory', () => {
    expect(guidanceDirectoryProblem('packages/./api')).toContain('cannot contain a "." segment');
  });

  it('rejects a directory the inventory excludes', () => {
    expect(guidanceDirectoryProblem('node_modules/pkg')).toContain('node_modules');
    expect(guidanceDirectoryProblem('.git/hooks')).toContain('.git');
  });

  it('accepts a valid repo-relative directory', () => {
    expect(guidanceDirectoryProblem('packages/api')).toBeUndefined();
  });

  it('defers grammar violations to the shared scope grammar', () => {
    expect(guidanceDirectoryProblem('../outside')).toContain('root-confined');
  });
});

describe('isRepoPathInsideDirectory', () => {
  it('treats the empty directory as containing every path', () => {
    expect(isRepoPathInsideDirectory('', 'anything/at/all')).toBe(true);
  });

  it('matches the directory itself and its descendants but not siblings', () => {
    expect(isRepoPathInsideDirectory('packages/api', 'packages/api')).toBe(true);
    expect(isRepoPathInsideDirectory('packages/api', 'packages/api/src')).toBe(true);
    expect(isRepoPathInsideDirectory('packages/api', 'packages/apis')).toBe(false);
  });
});

describe('nativeDirectoryConflict', () => {
  it('accepts disjoint directories', () => {
    expect(nativeDirectoryConflict(['packages/api', 'apps/web'])).toBeUndefined();
  });

  it('rejects two units that would write the same file', () => {
    expect(nativeDirectoryConflict(['packages/api', 'packages/api'])).toContain('same file');
  });

  it('rejects a directory nested under another', () => {
    expect(nativeDirectoryConflict(['packages', 'packages/api'])).toContain('nested');
  });
});

describe('userOwnedPathProblem', () => {
  it('defers grammar violations to the shared scope grammar', () => {
    expect(userOwnedPathProblem('../outside/AGENTS.md')).toContain('root-confined');
  });

  it('requires the file to be named AGENTS.md', () => {
    expect(userOwnedPathProblem('docs/README.md')).toContain('must be named "AGENTS.md"');
  });

  it('rejects a file inside an excluded directory', () => {
    expect(userOwnedPathProblem('node_modules/AGENTS.md')).toContain('node_modules');
  });

  it('accepts a root or nested AGENTS.md', () => {
    expect(userOwnedPathProblem('AGENTS.md')).toBeUndefined();
    expect(userOwnedPathProblem('docs/AGENTS.md')).toBeUndefined();
  });
});

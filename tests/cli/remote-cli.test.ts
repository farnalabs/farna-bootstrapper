import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { BUNDLE_TOKEN_ENV } from '../../src/core/constants.js';
import { NPM, NPM_PREFIX } from '../support/npm.js';
import {
  type BundleFixture,
  bundleFromRepo,
  startLoopbackServer,
} from '../support/remote-bundle.js';
import { createEmptyTempDir, createTempRepo, hashTree } from '../support/temp-repo.js';

const execFileAsync = promisify(execFile);
const ROOT = process.cwd();
const CLI = join(ROOT, 'dist', 'cli', 'main.js');
const DEMO_FIXTURE = fileURLToPath(new URL('../fixtures/demo', import.meta.url));

type CliRun = { code: number; stdout: string; stderr: string };

async function runCli(
  cwd: string,
  args: string[],
  environment: Record<string, string | undefined> = {},
): Promise<CliRun> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[BUNDLE_TOKEN_ENV];
  delete env['FARNA_CONTROL_URL'];
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      cwd,
      env,
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

function remoteArgs(serverUrl: string, fixture: BundleFixture): string[] {
  return [
    '--source',
    'farna-control',
    '--agent-version-id',
    fixture.bundle.agentVersionId,
    '--expect-digest',
    fixture.digest,
    '--control-url',
    serverUrl,
    '--allow-insecure-http',
  ];
}

async function fixtureBundle(): Promise<BundleFixture> {
  return await bundleFromRepo(DEMO_FIXTURE);
}

describe('the built CLI in remote source mode', () => {
  beforeAll(async () => {
    await execFileAsync(NPM, [...NPM_PREFIX, 'run', 'build'], { cwd: ROOT, timeout: 180_000 });
  }, 180_000);

  it('generates and checks from a loopback bundle without leaking token or URL', async () => {
    const fixture = await fixtureBundle();
    const server = await startLoopbackServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(fixture.bytes);
    });
    const output = await createEmptyTempDir();
    const env = {
      [BUNDLE_TOKEN_ENV]: fixture.token,
      FARNA_CONTROL_URL: server.url,
    };
    try {
      const generated = await runCli(
        output.root,
        ['generate', ...remoteArgs(server.url, fixture), '--json'],
        env,
      );
      expect(generated.code, generated.stderr).toBe(0);
      const body = JSON.parse(generated.stdout) as {
        ok: boolean;
        source: Record<string, unknown>;
      };
      expect(body.ok).toBe(true);
      expect(body.source).toEqual({
        kind: 'farna-control',
        agentId: fixture.bundle.agentId,
        agentVersionId: fixture.bundle.agentVersionId,
        bundleDigest: fixture.digest,
        networkAccess: true,
      });
      const lockText = await readFile(join(output.root, '.farna/lock.json'), 'utf8');
      const agentText = await readFile(join(output.root, '.claude/agents/builder.md'), 'utf8');
      for (const surface of [generated.stdout, generated.stderr, lockText, agentText]) {
        expect(surface).not.toContain(fixture.token);
        expect(surface).not.toContain(server.url);
        expect(surface).not.toContain('127.0.0.1');
      }
      expect(lockText).toContain('"kind": "farna-control"');

      const checked = await runCli(
        output.root,
        ['check', ...remoteArgs(server.url, fixture), '--json'],
        env,
      );
      expect(checked.code, checked.stderr).toBe(0);
      expect(JSON.parse(checked.stdout)).toMatchObject({ ok: true, exitCode: 0 });
      expect(server.requests).toHaveLength(2);

      const doctor = await runCli(output.root, ['doctor', ...remoteArgs(server.url, fixture)], env);
      expect(doctor.code, doctor.stderr).toBe(0);
      expect(doctor.stdout).toContain('remote source used the network');
      expect(doctor.stdout).not.toContain(fixture.token);
      expect(doctor.stdout).not.toContain(server.url);
    } finally {
      await server.close();
      await output.cleanup();
    }
  }, 30_000);

  it('reports a digest mismatch as exit 6 JSON before writing anything', async () => {
    const fixture = await fixtureBundle();
    const server = await startLoopbackServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(fixture.bytes);
    });
    const output = await createTempRepo('demo');
    try {
      const before = await hashTree(output.root);
      const result = await runCli(
        output.root,
        [
          'generate',
          '--source',
          'farna-control',
          '--agent-version-id',
          fixture.bundle.agentVersionId,
          '--expect-digest',
          '0'.repeat(64),
          '--control-url',
          server.url,
          '--allow-insecure-http',
          '--json',
        ],
        { [BUNDLE_TOKEN_ENV]: fixture.token },
      );
      expect(result.code).toBe(6);
      const body = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(body).toMatchObject({
        ok: false,
        exitCode: 6,
        code: 'F016_SOURCE_DIGEST_MISMATCH',
      });
      expect(result.stdout).not.toContain(fixture.token);
      expect(result.stderr).not.toContain(fixture.token);
      expect(result.stderr).toContain('F016_SOURCE_DIGEST_MISMATCH');
      expect(await hashTree(output.root)).toBe(before);
    } finally {
      await server.close();
      await output.cleanup();
    }
  }, 30_000);

  it('refuses a missing token without contacting the server', async () => {
    const fixture = await fixtureBundle();
    const server = await startLoopbackServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(fixture.bytes);
    });
    const output = await createEmptyTempDir();
    try {
      const result = await runCli(
        output.root,
        ['doctor', ...remoteArgs(server.url, fixture), '--json'],
        { FARNA_CONTROL_URL: server.url },
      );
      expect(result.code).toBe(6);
      expect(JSON.parse(result.stdout)).toMatchObject({
        code: 'F014_SOURCE_AUTH_FAILED',
        exitCode: 6,
      });
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
      await output.cleanup();
    }
  }, 30_000);

  it('rejects remote source flags on init and report without fetching', async () => {
    const fixture = await fixtureBundle();
    const server = await startLoopbackServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(fixture.bytes);
    });
    const output = await createEmptyTempDir();
    try {
      const init = await runCli(output.root, [
        'init',
        '--source',
        'farna-control',
        '--agent-version-id',
        fixture.bundle.agentVersionId,
      ]);
      expect(init.code).toBe(1);
      const report = await runCli(output.root, ['report', '--source', 'farna-control']);
      expect(report.code).toBe(1);
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
      await output.cleanup();
    }
  }, 30_000);

  it('documents the remote source options in command help', async () => {
    for (const command of ['doctor', 'generate', 'check']) {
      const result = await runCli(ROOT, [command, '--help']);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('--source <source>');
      expect(result.stdout).toContain('--agent-version-id <id>');
      expect(result.stdout).toContain('--expect-digest <sha256>');
      expect(result.stdout).toContain('--control-url <url>');
      expect(result.stdout).toContain('--allow-insecure-http');
    }
  }, 30_000);
});

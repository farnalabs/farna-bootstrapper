import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { allCheckDrift, runCheck } from '../../src/cli/commands/check.js';
import { runDoctor } from '../../src/cli/commands/doctor.js';
import { runGenerate } from '../../src/cli/commands/generate.js';
import { runInit } from '../../src/cli/commands/init.js';
import { runReport } from '../../src/cli/commands/report.js';
import { BUNDLE_MAX_BYTES, BUNDLE_TOKEN_ENV } from '../../src/core/constants.js';
import { FarnaError } from '../../src/core/errors.js';
import { canonicalJson, sha256Hex } from '../../src/core/json.js';
import { UpstreamRenderTarget } from '../../src/render/upstream.js';
import { formatCheck, formatDoctor, formatGenerate } from '../../src/report/format.js';
import type { SourceCommandOptions } from '../../src/source/remote.js';
import { FakeRenderTarget } from '../support/fake-renderer.js';
import {
  type BundleFixture,
  bundleFromRepo,
  type LoopbackServer,
  startLoopbackServer,
} from '../support/remote-bundle.js';
import { createEmptyTempDir, createTempRepo, hashTree, readText } from '../support/temp-repo.js';

const DEMO_FIXTURE = fileURLToPath(new URL('../fixtures/demo', import.meta.url));

async function demoBundle(): Promise<BundleFixture> {
  return await bundleFromRepo(DEMO_FIXTURE);
}

function remoteOptions(serverUrl: string, fixture: BundleFixture): SourceCommandOptions {
  return {
    source: 'farna-control',
    agentVersionId: fixture.bundle.agentVersionId,
    expectDigest: fixture.digest,
    controlUrl: serverUrl,
    allowInsecureHttp: true,
    env: { [BUNDLE_TOKEN_ENV]: fixture.token },
  };
}

async function bundleServer(
  body: Buffer,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Promise<LoopbackServer> {
  return await startLoopbackServer((_request, response) => {
    response.writeHead(status, {
      'content-type': 'application/json',
      ...extraHeaders,
    });
    response.end(body);
  });
}

async function expectFarnaCode(run: () => Promise<unknown>, code: string): Promise<FarnaError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(FarnaError);
    const failure = error as FarnaError;
    expect(failure.code).toBe(code);
    return failure;
  }
  throw new Error(`expected ${code}`);
}

describe('remote source mode over a loopback control server', () => {
  it('doctor validates the fetched source without writing and reports the remote source', async () => {
    const fixture = await demoBundle();
    const server = await bundleServer(fixture.bytes);
    const output = await createEmptyTempDir();
    try {
      const before = await hashTree(output.root);
      const result = await runDoctor(output.root, remoteOptions(server.url, fixture));
      expect(result.ok).toBe(true);
      expect(result.source).toEqual({
        kind: 'farna-control',
        agentId: fixture.bundle.agentId,
        agentVersionId: fixture.bundle.agentVersionId,
        bundleDigest: fixture.digest,
        networkAccess: true,
      });
      expect(await hashTree(output.root)).toBe(before);
      expect(server.requests).toEqual([
        {
          method: 'GET',
          url: `/api/v1/agent-versions/${fixture.bundle.agentVersionId}/bundle`,
          authorization: `Bearer ${fixture.token}`,
        },
      ]);
      const text = formatDoctor(result);
      expect(text).toContain('remote source used the network');
      expect(text).not.toContain(fixture.token);
      expect(text).not.toContain(server.url);
      expect(text).not.toContain('127.0.0.1');
    } finally {
      await server.close();
      await output.cleanup();
    }
  });

  it('generate writes the verified output and a deterministic v3 lockfile, and check stays clean', async () => {
    const fixture = await demoBundle();
    const server = await bundleServer(fixture.bytes);
    const output = await createEmptyTempDir();
    try {
      const generated = await runGenerate(
        { cwd: output.root, dryRun: false, ...remoteOptions(server.url, fixture) },
        new FakeRenderTarget(),
      );
      expect(generated.ok).toBe(true);
      expect(generated.source).toEqual({
        kind: 'farna-control',
        agentId: fixture.bundle.agentId,
        agentVersionId: fixture.bundle.agentVersionId,
        bundleDigest: fixture.digest,
        networkAccess: true,
      });
      expect(await readText(output.root, '.claude/agents/builder.md')).toContain(
        'FBS_RULE_BUILDER_4a1c',
      );
      const lockText = await readText(output.root, '.farna/lock.json');
      const lock = JSON.parse(lockText) as {
        schemaVersion: number;
        product: { name: string; version: string };
        renderer: { name: string; version: string; integrity: string };
        source: Record<string, unknown>;
      };
      expect(lock.schemaVersion).toBe(3);
      expect(lock.product).toMatchObject({ name: 'farna-bootstrapper', version: '0.5.1' });
      expect(lock.renderer).toMatchObject({ name: 'fake-renderer', version: '0.0.0-test' });
      expect(lock.source).toEqual({
        kind: 'farna-control',
        agentId: fixture.bundle.agentId,
        agentVersionId: fixture.bundle.agentVersionId,
        bundleDigest: fixture.digest,
        networkAccess: true,
      });
      for (const forbidden of [
        fixture.token,
        server.url,
        '127.0.0.1',
        'fetchedAt',
        'timestamp',
        'Authorization',
        'Bearer',
      ]) {
        expect(lockText).not.toContain(forbidden);
      }
      const generatedText = formatGenerate(generated);
      expect(generatedText).toContain('remote source used the network');
      expect(generatedText).not.toContain(fixture.token);
      expect(generatedText).not.toContain(server.url);

      const clean = await runCheck(
        output.root,
        new FakeRenderTarget(),
        remoteOptions(server.url, fixture),
      );
      expect(clean.ok).toBe(true);
      expect(clean.source.kind).toBe('farna-control');
      expect(allCheckDrift(clean)).toEqual([]);
      expect(server.requests).toHaveLength(2);

      await writeFile(
        join(output.root, '.claude/agents/builder.md'),
        `${await readText(output.root, '.claude/agents/builder.md')}edited\n`,
        'utf8',
      );
      const drifted = await runCheck(
        output.root,
        new FakeRenderTarget(),
        remoteOptions(server.url, fixture),
      );
      expect(drifted.ok).toBe(false);
      expect(drifted.exitCode).toBe(1);
      expect(allCheckDrift(drifted).map((item) => item.path)).toContain(
        '.claude/agents/builder.md',
      );
      expect(formatCheck(drifted)).toContain('remote source used the network');
    } finally {
      await server.close();
      await output.cleanup();
    }
  }, 20_000);

  it('produces identical output and lockfile bytes in two independent roots', async () => {
    const fixture = await demoBundle();
    const server = await bundleServer(fixture.bytes);
    const first = await createEmptyTempDir();
    const second = await createEmptyTempDir();
    try {
      await runGenerate(
        { cwd: first.root, dryRun: false, ...remoteOptions(server.url, fixture) },
        new FakeRenderTarget(),
      );
      await runGenerate(
        { cwd: second.root, dryRun: false, ...remoteOptions(server.url, fixture) },
        new FakeRenderTarget(),
      );
      expect(await readText(first.root, '.farna/lock.json')).toBe(
        await readText(second.root, '.farna/lock.json'),
      );
      expect(await hashTree(join(first.root, '.claude'))).toBe(
        await hashTree(join(second.root, '.claude')),
      );
    } finally {
      await server.close();
      await first.cleanup();
      await second.cleanup();
    }
  }, 20_000);

  it('composes with the real pinned renderer end to end', async () => {
    const fixture = await demoBundle();
    const server = await bundleServer(fixture.bytes);
    const output = await createEmptyTempDir();
    try {
      const generated = await runGenerate(
        { cwd: output.root, dryRun: false, ...remoteOptions(server.url, fixture) },
        new UpstreamRenderTarget(),
      );
      expect(generated.ok).toBe(true);
      const builder = await readText(output.root, '.claude/agents/builder.md');
      expect(builder).toContain('name: builder');
      expect(builder).toContain('FBS_RULE_BUILDER_4a1c');
      const checked = await runCheck(
        output.root,
        new UpstreamRenderTarget(),
        remoteOptions(server.url, fixture),
      );
      expect(checked.ok).toBe(true);
    } finally {
      await server.close();
      await output.cleanup();
    }
  }, 30_000);

  it('fails on an expected-digest mismatch before parsing, rendering or writing', async () => {
    const fixture = await demoBundle();
    const invalidJson = Buffer.from('this is not json', 'utf8');
    const server = await bundleServer(invalidJson);
    const output = await createTempRepo('demo');
    try {
      const before = await hashTree(output.root);
      const renderer = new FakeRenderTarget();
      const render = vi.spyOn(renderer, 'generate');
      const error = await expectFarnaCode(
        () =>
          runGenerate(
            { cwd: output.root, dryRun: false, ...remoteOptions(server.url, fixture) },
            renderer,
          ),
        'F016_SOURCE_DIGEST_MISMATCH',
      );
      expect(error.format()).not.toContain(fixture.token);
      expect(render).not.toHaveBeenCalled();
      expect(await hashTree(output.root)).toBe(before);
    } finally {
      await server.close();
      await output.cleanup();
    }
  });

  it('never falls back to a local .farna source when the fetch fails', async () => {
    const fixture = await demoBundle();
    const server = await bundleServer(fixture.bytes, 401);
    const output = await createTempRepo('demo');
    try {
      const before = await hashTree(output.root);
      const error = await expectFarnaCode(
        () =>
          runGenerate(
            { cwd: output.root, dryRun: false, ...remoteOptions(server.url, fixture) },
            new FakeRenderTarget(),
          ),
        'F014_SOURCE_AUTH_FAILED',
      );
      expect(error.format()).toContain('HTTP 401');
      expect(error.format()).not.toContain(fixture.token);
      expect(await hashTree(output.root)).toBe(before);
    } finally {
      await server.close();
      await output.cleanup();
    }
  });

  const invalidResponses: Array<{
    name: string;
    code: string;
    bytes: () => Buffer;
  }> = [
    {
      name: 'invalid schema',
      code: 'F017_SOURCE_INVALID_BUNDLE',
      bytes: () => Buffer.from(canonicalJson({ schemaVersion: 1, files: [] }), 'utf8'),
    },
    {
      name: 'unknown schema version',
      code: 'F020_SOURCE_UNSUPPORTED_SCHEMA',
      bytes: () =>
        Buffer.from(
          canonicalJson({
            schemaVersion: 2,
            agentId: 'a',
            agentVersionId: 'b',
            harness: 'claudecode',
            personaId: 'builder',
            modelId: 'm',
            files: [],
          }),
          'utf8',
        ),
    },
    {
      name: 'unsafe path',
      code: 'F019_SOURCE_PATH_UNSAFE',
      bytes: () =>
        Buffer.from(
          canonicalJson({
            schemaVersion: 1,
            agentId: 'a',
            agentVersionId: 'b',
            harness: 'claudecode',
            personaId: 'builder',
            modelId: 'm',
            files: [{ path: '../escape.md', content: 'x' }],
          }),
          'utf8',
        ),
    },
    {
      name: 'secret reference',
      code: 'F017_SOURCE_INVALID_BUNDLE',
      bytes: () =>
        Buffer.from(
          canonicalJson({
            schemaVersion: 1,
            agentId: 'a',
            agentVersionId: 'b',
            harness: 'claudecode',
            personaId: 'builder',
            modelId: 'm',
            files: [{ path: 'config.jsonc', content: 'secretref://key' }],
          }),
          'utf8',
        ),
    },
    {
      name: 'oversize response',
      code: 'F018_SOURCE_TOO_LARGE',
      bytes: () => Buffer.alloc(BUNDLE_MAX_BYTES + 1, 0x20),
    },
  ];

  for (const entry of invalidResponses) {
    it(`rejects ${entry.name} with ${entry.code} and writes nothing`, async () => {
      const response = entry.bytes();
      const digest = sha256Hex(response);
      const server = await bundleServer(response);
      const output = await createTempRepo('demo');
      try {
        const before = await hashTree(output.root);
        const renderer = new FakeRenderTarget();
        const render = vi.spyOn(renderer, 'generate');
        await expectFarnaCode(
          () =>
            runGenerate(
              {
                cwd: output.root,
                dryRun: false,
                source: 'farna-control',
                agentVersionId: 'b',
                expectDigest: digest,
                controlUrl: server.url,
                allowInsecureHttp: true,
                env: { [BUNDLE_TOKEN_ENV]: 'tok' },
              },
              renderer,
            ),
          entry.code,
        );
        expect(render).not.toHaveBeenCalled();
        expect(await hashTree(output.root)).toBe(before);
      } finally {
        await server.close();
        await output.cleanup();
      }
    }, 15_000);
  }

  it('refuses redirects without following the cross-origin location', async () => {
    const fixture = await demoBundle();
    const server = await startLoopbackServer((_request, response) => {
      response.writeHead(302, {
        location: 'https://other.example.test/api/v1/agent-versions/x/bundle',
      });
      response.end();
    });
    const output = await createTempRepo('demo');
    try {
      const before = await hashTree(output.root);
      await expectFarnaCode(
        () =>
          runGenerate(
            { cwd: output.root, dryRun: false, ...remoteOptions(server.url, fixture) },
            new FakeRenderTarget(),
          ),
        'F017_SOURCE_INVALID_BUNDLE',
      );
      expect(server.requests).toHaveLength(1);
      expect(await hashTree(output.root)).toBe(before);
    } finally {
      await server.close();
      await output.cleanup();
    }
  });

  it('refuses a 404 and a dropped connection with F015, never a local fallback', async () => {
    const fixture = await demoBundle();
    const notFound = await bundleServer(fixture.bytes, 404);
    const dropped = await startLoopbackServer((request) => {
      request.socket.destroy();
    });
    const output = await createTempRepo('demo');
    try {
      const before = await hashTree(output.root);
      await expectFarnaCode(
        () =>
          runGenerate(
            { cwd: output.root, dryRun: false, ...remoteOptions(notFound.url, fixture) },
            new FakeRenderTarget(),
          ),
        'F015_SOURCE_UNREACHABLE',
      );
      await expectFarnaCode(
        () =>
          runGenerate(
            { cwd: output.root, dryRun: false, ...remoteOptions(dropped.url, fixture) },
            new FakeRenderTarget(),
          ),
        'F015_SOURCE_UNREACHABLE',
      );
      expect(await hashTree(output.root)).toBe(before);
    } finally {
      await notFound.close();
      await dropped.close();
      await output.cleanup();
    }
  });

  it('refuses plain HTTP without the explicit opt-in and makes no request', async () => {
    const fixture = await demoBundle();
    const server = await bundleServer(fixture.bytes);
    const output = await createEmptyTempDir();
    try {
      await expectFarnaCode(
        () =>
          runGenerate(
            {
              cwd: output.root,
              dryRun: false,
              ...remoteOptions(server.url, fixture),
              allowInsecureHttp: false,
            },
            new FakeRenderTarget(),
          ),
        'F013_SOURCE_CONFIG',
      );
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
      await output.cleanup();
    }
  });

  it('reports a legacy lockfile as lockfile drift in remote check', async () => {
    const fixture = await demoBundle();
    const server = await bundleServer(fixture.bytes);
    const output = await createEmptyTempDir();
    try {
      await runGenerate(
        { cwd: output.root, dryRun: false, ...remoteOptions(server.url, fixture) },
        new FakeRenderTarget(),
      );
      const lockPath = join(output.root, '.farna/lock.json');
      const lock = JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>;
      delete lock['source'];
      lock['schemaVersion'] = 2;
      await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
      const result = await runCheck(
        output.root,
        new FakeRenderTarget(),
        remoteOptions(server.url, fixture),
      );
      expect(result.ok).toBe(false);
      expect(allCheckDrift(result)).toEqual([
        expect.objectContaining({
          code: 'F007_DRIFT',
          path: '.farna/lock.json',
          kind: 'modified',
          detail: expect.stringContaining('predates the farna-control source'),
        }),
      ]);
    } finally {
      await server.close();
      await output.cleanup();
    }
  }, 20_000);

  it('keeps local source commands zero-network even with remote env configured', async () => {
    const repo = await createTempRepo('demo');
    const empty = await createEmptyTempDir();
    const previousToken = process.env[BUNDLE_TOKEN_ENV];
    const previousUrl = process.env['FARNA_CONTROL_URL'];
    const fetchBefore = globalThis.fetch;
    const fetchSpy = vi.fn(() => {
      throw new Error('network access attempted by a local source command');
    });
    process.env[BUNDLE_TOKEN_ENV] = 'should-not-be-used';
    process.env['FARNA_CONTROL_URL'] = 'https://control.example.test';
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    try {
      await runGenerate({ cwd: repo.root, dryRun: false }, new FakeRenderTarget());
      await runCheck(repo.root, new FakeRenderTarget());
      await runDoctor(repo.root);
      await runInit(empty.root);
      runReport();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = fetchBefore;
      if (previousToken === undefined) {
        delete process.env[BUNDLE_TOKEN_ENV];
      } else {
        process.env[BUNDLE_TOKEN_ENV] = previousToken;
      }
      if (previousUrl === undefined) {
        delete process.env['FARNA_CONTROL_URL'];
      } else {
        process.env['FARNA_CONTROL_URL'] = previousUrl;
      }
      await repo.cleanup();
      await empty.cleanup();
    }
  }, 20_000);
});

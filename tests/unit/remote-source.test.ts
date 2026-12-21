import { lstat, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveSource } from '../../src/compose/resolve.js';
import { loadConfig } from '../../src/config/load.js';
import { BUNDLE_MAX_BYTES, BUNDLE_MAX_FILES, BUNDLE_TOKEN_ENV } from '../../src/core/constants.js';
import { FarnaError } from '../../src/core/errors.js';
import { canonicalJson, sha256Hex } from '../../src/core/json.js';
import { loadSource } from '../../src/source/load.js';
import {
  assertBundleHarnessConfigured,
  assertBundleMatchesResolvedSource,
  type Bundle,
  fetchRemoteBundle,
  materialiseBundle,
  parseSourceRequest,
  type SourceRequest,
  verifyBundleResponse,
} from '../../src/source/remote.js';
import {
  buildBundle,
  bundleFromRepo,
  DEFAULT_AGENT_ID,
  DEFAULT_AGENT_VERSION_ID,
  identityFor,
} from '../support/remote-bundle.js';
import { createTempRepo } from '../support/temp-repo.js';

const DEMO = new URL('../fixtures/demo', import.meta.url);
const GOLDEN = new URL('../fixtures/remote-bundle/demo.bundle.json', import.meta.url);
const UNICODE_GOLDEN = new URL('../fixtures/remote-bundle/unicode.bundle.json', import.meta.url);
const TOKEN = 'test-bundle-token-never-logged';

function errorOf(run: () => unknown): FarnaError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FarnaError);
    return error as FarnaError;
  }
  throw new Error('expected a typed FarnaError');
}

async function asyncErrorOf(run: () => Promise<unknown>): Promise<FarnaError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(FarnaError);
    return error as FarnaError;
  }
  throw new Error('expected a typed FarnaError');
}

function rawBundleBytes(value: unknown): Buffer {
  return Buffer.from(canonicalJson(value), 'utf8');
}

function verified(bundle: unknown, expectedAgentVersionId = DEFAULT_AGENT_VERSION_ID) {
  const bytes = rawBundleBytes(bundle);
  return verifyBundleResponse(bytes, {
    expectDigest: sha256Hex(bytes),
    agentVersionId: expectedAgentVersionId,
    token: TOKEN,
  });
}

function bundleWithFile(path: string, content: string): Bundle {
  const files =
    path === 'config.jsonc'
      ? [{ path, content }]
      : [
          { path: 'config.jsonc', content: '{ "schemaVersion": 1 }\n' },
          { path, content },
        ];
  return buildBundle(identityFor(), files);
}

describe('source option parsing', () => {
  it('defaults to local and rejects remote-only flags', () => {
    expect(parseSourceRequest({}, {}).kind).toBe('local');
    const error = errorOf(() => parseSourceRequest({ agentVersionId: DEFAULT_AGENT_ID }, {}));
    expect(error.code).toBe('F013_SOURCE_CONFIG');
    expect(error.message).toContain('--source farna-control');
  });

  it('requires a known source mode and exact pinned remote inputs', () => {
    expect(errorOf(() => parseSourceRequest({ source: 'latest' }, {})).code).toBe(
      'F013_SOURCE_CONFIG',
    );
    const base = {
      source: 'farna-control',
      agentVersionId: DEFAULT_AGENT_VERSION_ID,
      expectDigest: 'a'.repeat(64),
      controlUrl: 'https://control.example.test',
    };
    expect(errorOf(() => parseSourceRequest({ ...base, agentVersionId: undefined }, {})).code).toBe(
      'F013_SOURCE_CONFIG',
    );
    expect(errorOf(() => parseSourceRequest({ ...base, expectDigest: 'latest' }, {})).code).toBe(
      'F013_SOURCE_CONFIG',
    );
    expect(errorOf(() => parseSourceRequest({ ...base, controlUrl: undefined }, {})).code).toBe(
      'F013_SOURCE_CONFIG',
    );
  });

  it('requires the token only from the environment and never echoes it', () => {
    const options = {
      source: 'farna-control',
      agentVersionId: DEFAULT_AGENT_VERSION_ID,
      expectDigest: 'a'.repeat(64),
      controlUrl: 'https://control.example.test',
    };
    expect(errorOf(() => parseSourceRequest(options, {})).code).toBe('F014_SOURCE_AUTH_FAILED');
    expect(
      errorOf(() => parseSourceRequest(options, { [BUNDLE_TOKEN_ENV]: 'bad token\n' })).code,
    ).toBe('F014_SOURCE_AUTH_FAILED');
    const request = parseSourceRequest(options, { [BUNDLE_TOKEN_ENV]: TOKEN });
    expect(request).toMatchObject({ kind: 'farna-control', token: TOKEN });
  });

  it('resolves the control URL from flag or environment, flag first', () => {
    const options = {
      source: 'farna-control',
      agentVersionId: DEFAULT_AGENT_VERSION_ID,
      expectDigest: 'a'.repeat(64),
    };
    const env = {
      [BUNDLE_TOKEN_ENV]: TOKEN,
      FARNA_CONTROL_URL: 'https://env-control.example.test',
    };
    expect(parseSourceRequest(options, env)).toMatchObject({
      controlUrl: 'https://env-control.example.test',
    });
    expect(
      parseSourceRequest({ ...options, controlUrl: 'https://flag-control.example.test' }, env),
    ).toMatchObject({ controlUrl: 'https://flag-control.example.test' });
  });

  it('requires HTTPS except opted-in loopback/private plain HTTP', () => {
    const base = {
      source: 'farna-control',
      agentVersionId: DEFAULT_AGENT_VERSION_ID,
      expectDigest: 'a'.repeat(64),
    };
    const env = { [BUNDLE_TOKEN_ENV]: TOKEN };
    expect(
      errorOf(() => parseSourceRequest({ ...base, controlUrl: 'http://127.0.0.1:3001' }, env)).code,
    ).toBe('F013_SOURCE_CONFIG');
    expect(
      parseSourceRequest(
        { ...base, controlUrl: 'http://127.0.0.1:3001', allowInsecureHttp: true },
        env,
      ).kind,
    ).toBe('farna-control');
    expect(
      parseSourceRequest(
        { ...base, controlUrl: 'http://10.1.2.3:3001', allowInsecureHttp: true },
        env,
      ).kind,
    ).toBe('farna-control');
    expect(
      errorOf(() =>
        parseSourceRequest(
          { ...base, controlUrl: 'http://control.example.test', allowInsecureHttp: true },
          env,
        ),
      ).code,
    ).toBe('F013_SOURCE_CONFIG');
    expect(
      errorOf(() =>
        parseSourceRequest({ ...base, controlUrl: 'https://user:pass@control.example.test' }, env),
      ).code,
    ).toBe('F013_SOURCE_CONFIG');
    expect(
      errorOf(() =>
        parseSourceRequest(
          { ...base, controlUrl: 'http://fcbarcelona.example.test', allowInsecureHttp: true },
          env,
        ),
      ).code,
    ).toBe('F013_SOURCE_CONFIG');
    for (const url of ['not a url', 'http://8.8.8.8:3001', 'http://[2001:db8::1]:3001']) {
      expect(
        errorOf(() =>
          parseSourceRequest({ ...base, controlUrl: url, allowInsecureHttp: true }, env),
        ).code,
      ).toBe('F013_SOURCE_CONFIG');
    }
    for (const url of ['http://[::1]:3001', 'http://[fd00::1]:3001', 'http://[fe80::1]:3001']) {
      expect(
        parseSourceRequest({ ...base, controlUrl: url, allowInsecureHttp: true }, env).kind,
      ).toBe('farna-control');
    }
    expect(
      errorOf(() =>
        parseSourceRequest({ ...base, controlUrl: 'https://control.example.test/?a=1' }, env),
      ).code,
    ).toBe('F013_SOURCE_CONFIG');
    expect(
      errorOf(() => parseSourceRequest({ ...base, controlUrl: 'file:///tmp/x' }, env)).code,
    ).toBe('F013_SOURCE_CONFIG');
  });
});

describe('the canonical bundle contract', () => {
  it('pins the shared golden fixture and verifies it against the source tree', async () => {
    const goldenBytes = await readFile(GOLDEN);
    const fixture = await bundleFromRepo(fileURLToPath(DEMO));
    expect(goldenBytes.equals(fixture.bytes)).toBe(true);
    const parsed = JSON.parse(goldenBytes.toString('utf8')) as Bundle;
    expect(rawBundleBytes(parsed).equals(goldenBytes)).toBe(true);
    const result = verifyBundleResponse(goldenBytes, {
      expectDigest: fixture.digest,
      agentVersionId: DEFAULT_AGENT_VERSION_ID,
      token: TOKEN,
    });
    expect(result.bundle.agentId).toBe(DEFAULT_AGENT_ID);
    expect(result.bundle.files.map((file) => file.path)).toEqual([
      'config.jsonc',
      'personas/builder.yaml',
      'personas/reviewer.yaml',
      'resources/rules/house-style.md',
      'resources/rules/review-checklist.md',
    ]);
  });

  it('pins UTF-8 bytes and JSON escaping in the shared unicode golden fixture', async () => {
    const bytes = await readFile(UNICODE_GOLDEN);
    expect(bytes.includes(Buffer.from('em—dash ✓', 'utf8'))).toBe(true);
    expect(sha256Hex(bytes)).toBe(
      '9a1828ca204da65165cd7706c416f26eb298ef2fbc8b084632688b0ebd40a21f',
    );
    const result = verifyBundleResponse(bytes, {
      expectDigest: sha256Hex(bytes),
      agentVersionId: DEFAULT_AGENT_VERSION_ID,
      token: TOKEN,
    });
    expect(result.bundle.files).toEqual([
      {
        path: 'config.jsonc',
        content: 'em—dash ✓\nquote " and backslash \\\n',
      },
    ]);
    expect(rawBundleBytes(JSON.parse(bytes.toString('utf8'))).equals(bytes)).toBe(true);
  });

  it('verifies the raw byte digest before parsing', () => {
    const bytes = Buffer.from('not json at all', 'utf8');
    const error = errorOf(() =>
      verifyBundleResponse(bytes, {
        expectDigest: '0'.repeat(64),
        agentVersionId: DEFAULT_AGENT_VERSION_ID,
        token: TOKEN,
      }),
    );
    expect(error.code).toBe('F016_SOURCE_DIGEST_MISMATCH');
    expect(error.message).not.toContain('not json');
  });

  it('rejects oversize bodies before hashing and caps file count', () => {
    const oversize = Buffer.alloc(BUNDLE_MAX_BYTES + 1, 0x20);
    expect(
      errorOf(() =>
        verifyBundleResponse(oversize, {
          expectDigest: '0'.repeat(64),
          agentVersionId: DEFAULT_AGENT_VERSION_ID,
          token: TOKEN,
        }),
      ).code,
    ).toBe('F018_SOURCE_TOO_LARGE');
    const tooMany = buildBundle(
      identityFor(),
      Array.from({ length: BUNDLE_MAX_FILES + 1 }, () => ({ path: 'config.jsonc', content: '' })),
    );
    expect(errorOf(() => verified(tooMany)).code).toBe('F018_SOURCE_TOO_LARGE');
  });

  it('rejects unknown schema versions separately from invalid schemas', () => {
    const unsupported = errorOf(() =>
      verified({
        ...buildBundle(identityFor(), [{ path: 'config.jsonc', content: '' }]),
        schemaVersion: 2,
      }),
    );
    expect(unsupported.code).toBe('F020_SOURCE_UNSUPPORTED_SCHEMA');
    const invalid = errorOf(() =>
      verified({
        ...buildBundle(identityFor(), [{ path: 'config.jsonc', content: '' }]),
        secretRefs: ['vault/key'],
      }),
    );
    expect(invalid.code).toBe('F017_SOURCE_INVALID_BUNDLE');
    expect(invalid.message).not.toContain('vault/key');
  });

  it('rejects duplicate keys, non-canonical bytes, BOM and invalid UTF-8', () => {
    const valid = buildBundle(identityFor(), [{ path: 'config.jsonc', content: '{}' }]);
    const duplicate = '{"schemaVersion":1,"agentId":"x","agentId":"y"}';
    const duplicateBytes = Buffer.from(duplicate, 'utf8');
    expect(
      errorOf(() =>
        verifyBundleResponse(duplicateBytes, {
          expectDigest: sha256Hex(duplicateBytes),
          agentVersionId: DEFAULT_AGENT_VERSION_ID,
          token: TOKEN,
        }),
      ).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');
    const nonCanonical = Buffer.from(JSON.stringify(valid, null, 2), 'utf8');
    expect(
      errorOf(() =>
        verifyBundleResponse(nonCanonical, {
          expectDigest: sha256Hex(nonCanonical),
          agentVersionId: DEFAULT_AGENT_VERSION_ID,
          token: TOKEN,
        }),
      ).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');
    const bom = Buffer.from(`\uFEFF${canonicalJson(valid)}`, 'utf8');
    expect(
      errorOf(() =>
        verifyBundleResponse(bom, {
          expectDigest: sha256Hex(bom),
          agentVersionId: DEFAULT_AGENT_VERSION_ID,
          token: TOKEN,
        }),
      ).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');
    const badUtf8 = Buffer.from(canonicalJson(valid), 'utf8');
    badUtf8[0] = 0xe9;
    expect(
      errorOf(() =>
        verifyBundleResponse(badUtf8, {
          expectDigest: sha256Hex(badUtf8),
          agentVersionId: DEFAULT_AGENT_VERSION_ID,
          token: TOKEN,
        }),
      ).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');
  });

  it('rejects a non-object bundle, a missing schemaVersion and invalid surrogate text', () => {
    for (const raw of [[], 'text', null]) {
      const bytes = Buffer.from(canonicalJson(raw), 'utf8');
      expect(
        errorOf(() =>
          verifyBundleResponse(bytes, {
            expectDigest: sha256Hex(bytes),
            agentVersionId: DEFAULT_AGENT_VERSION_ID,
            token: TOKEN,
          }),
        ).code,
      ).toBe('F017_SOURCE_INVALID_BUNDLE');
    }
    const missingVersion = { agentId: 'a', files: [] };
    expect(
      errorOf(() => {
        const bytes = rawBundleBytes(missingVersion);
        return verifyBundleResponse(bytes, {
          expectDigest: sha256Hex(bytes),
          agentVersionId: DEFAULT_AGENT_VERSION_ID,
          token: TOKEN,
        });
      }).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');
    expect(errorOf(() => verified(bundleWithFile('config.jsonc', '\uD800'))).code).toBe(
      'F017_SOURCE_INVALID_BUNDLE',
    );
    expect(errorOf(() => verified(bundleWithFile('config.jsonc', '\uDC00'))).code).toBe(
      'F017_SOURCE_INVALID_BUNDLE',
    );
    expect(
      verified(bundleWithFile('resources/skills/review/SKILL.md', 'ok \u{1F600}')).bundle.files,
    ).toHaveLength(2);
  });

  it('rejects unsafe or unsupported bundle paths and duplicate paths', () => {
    for (const path of [
      '/etc/passwd',
      '../config.jsonc',
      'personas/../../config.jsonc',
      'personas\\builder.yaml',
      '.git/config',
      'personas/nested/builder.yaml',
      'resources/unknown/x',
      'config.jsonc/',
      'C:/config.jsonc',
    ]) {
      expect(errorOf(() => verified(bundleWithFile(path, 'x'))).code, path).toBe(
        'F019_SOURCE_PATH_UNSAFE',
      );
    }
    const duplicated = buildBundle(identityFor(), [
      { path: 'config.jsonc', content: '{}' },
      { path: 'config.jsonc', content: '{}' },
    ]);
    expect(errorOf(() => verified(duplicated)).code).toBe('F017_SOURCE_INVALID_BUNDLE');
    const unsorted = buildBundle(identityFor(), [
      { path: 'resources/rules/a.md', content: 'a' },
      { path: 'config.jsonc', content: '{}' },
    ]);
    expect(errorOf(() => verified(unsorted)).code).toBe('F017_SOURCE_INVALID_BUNDLE');
    expect(
      verified(
        buildBundle(identityFor(), [
          { path: 'config.jsonc', content: '{}' },
          { path: 'resources/skills/review/SKILL.md', content: 'ok' },
          { path: 'resources/skills/review/scripts/check.sh', content: 'echo ok\n' },
        ]),
      ).bundle.files,
    ).toHaveLength(3);
  });

  it('rejects symlink/executable metadata, binary text, secret refs and credentials', () => {
    const withMode = {
      ...buildBundle(identityFor(), [{ path: 'config.jsonc', content: '{}' }]),
      files: [{ path: 'config.jsonc', content: '{}', mode: 493 }],
    };
    expect(errorOf(() => verified(withMode)).code).toBe('F017_SOURCE_INVALID_BUNDLE');
    const withLink = {
      ...buildBundle(identityFor(), [{ path: 'config.jsonc', content: '{}' }]),
      files: [{ path: 'config.jsonc', content: '{}', type: 'symlink' }],
    };
    expect(errorOf(() => verified(withLink)).code).toBe('F017_SOURCE_INVALID_BUNDLE');
    expect(errorOf(() => verified(bundleWithFile('config.jsonc', 'a\u0000b'))).code).toBe(
      'F017_SOURCE_INVALID_BUNDLE',
    );
    expect(
      errorOf(() => verified(bundleWithFile('resources/mcp/x.jsonc', 'secretref://key'))).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');
    expect(
      errorOf(() => verified(bundleWithFile('resources/mcp/x.jsonc', '{ "secretRefs": ["k"] }')))
        .code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');
    expect(
      errorOf(() =>
        verified(bundleWithFile('resources/rules/a.md', 'sk-live-ABCDEF0123456789abcdef')),
      ).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');
    const tokenLeak = bundleWithFile('resources/rules/a.md', `token ${TOKEN}`);
    const bytes = rawBundleBytes(tokenLeak);
    const error = errorOf(() =>
      verifyBundleResponse(bytes, {
        expectDigest: sha256Hex(bytes),
        agentVersionId: DEFAULT_AGENT_VERSION_ID,
        token: TOKEN,
      }),
    );
    expect(error.code).toBe('F017_SOURCE_INVALID_BUNDLE');
    expect(error.message).not.toContain(TOKEN);
  });

  it('never echoes or records the bearer token from bundle metadata, paths or JSON keys', () => {
    const bundle = buildBundle(identityFor({ agentId: TOKEN }), [
      { path: 'config.jsonc', content: '{}' },
    ]);
    const bytes = rawBundleBytes(bundle);
    const metadataError = errorOf(() =>
      verifyBundleResponse(bytes, {
        expectDigest: sha256Hex(bytes),
        agentVersionId: DEFAULT_AGENT_VERSION_ID,
        token: TOKEN,
      }),
    );
    expect(metadataError.code).toBe('F017_SOURCE_INVALID_BUNDLE');
    expect(metadataError.format()).not.toContain(TOKEN);

    const pathBundle = buildBundle(identityFor(), [
      { path: 'config.jsonc', content: '{}' },
      { path: `resources/rules/${TOKEN}.md`, content: 'ok' },
    ]);
    const pathBytes = rawBundleBytes(pathBundle);
    const pathError = errorOf(() =>
      verifyBundleResponse(pathBytes, {
        expectDigest: sha256Hex(pathBytes),
        agentVersionId: DEFAULT_AGENT_VERSION_ID,
        token: TOKEN,
      }),
    );
    expect(pathError.code).toBe('F017_SOURCE_INVALID_BUNDLE');
    expect(pathError.format()).not.toContain(TOKEN);

    const duplicateKeyBytes = Buffer.from(`{"${TOKEN}":1,"${TOKEN}":2}`, 'utf8');
    const duplicateError = errorOf(() =>
      verifyBundleResponse(duplicateKeyBytes, {
        expectDigest: sha256Hex(duplicateKeyBytes),
        agentVersionId: DEFAULT_AGENT_VERSION_ID,
        token: TOKEN,
      }),
    );
    expect(duplicateError.code).toBe('F017_SOURCE_INVALID_BUNDLE');
    expect(duplicateError.format()).not.toContain(TOKEN);

    const extraKeyBundle = {
      ...buildBundle(identityFor(), [{ path: 'config.jsonc', content: '{}' }]),
      [TOKEN]: 'value',
    };
    const extraKeyBytes = rawBundleBytes(extraKeyBundle);
    const extraKeyError = errorOf(() =>
      verifyBundleResponse(extraKeyBytes, {
        expectDigest: sha256Hex(extraKeyBytes),
        agentVersionId: DEFAULT_AGENT_VERSION_ID,
        token: TOKEN,
      }),
    );
    expect(extraKeyError.code).toBe('F017_SOURCE_INVALID_BUNDLE');
    expect(extraKeyError.format()).not.toContain(TOKEN);
  });

  it('refuses a bundle naming a different agent version than requested', () => {
    const bundle = buildBundle(identityFor(), [{ path: 'config.jsonc', content: '{}' }]);
    expect(errorOf(() => verified(bundle, 'another-version')).code).toBe(
      'F017_SOURCE_INVALID_BUNDLE',
    );
    expect(verified(bundle).bundle.schemaVersion).toBe(1);
  });
});

describe('remote source transport', () => {
  const request = (
    allowInsecureHttp = true,
  ): Extract<SourceRequest, { kind: 'farna-control' }> => ({
    kind: 'farna-control',
    agentVersionId: DEFAULT_AGENT_VERSION_ID,
    expectDigest: 'a'.repeat(64),
    controlUrl: 'http://127.0.0.1:1',
    token: TOKEN,
    allowInsecureHttp,
  });

  it('maps a timeout to F015 without echoing token or URL', async () => {
    const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('aborted while contacting https://secret.example.test'));
        });
      })) as typeof fetch;
    const error = await asyncErrorOf(() =>
      fetchRemoteBundle(request(), { fetchImpl, timeoutMs: 20 }),
    );
    expect(error.code).toBe('F015_SOURCE_UNREACHABLE');
    expect(error.format()).not.toContain(TOKEN);
    expect(error.format()).not.toContain('secret.example.test');
  });

  it('maps a TLS or connection failure to F015 without leaking details', async () => {
    const fetchImpl = (() => {
      throw new Error(`self-signed certificate for https://host/${TOKEN}`);
    }) as typeof fetch;
    const error = await asyncErrorOf(() =>
      fetchRemoteBundle(request(), { fetchImpl, timeoutMs: 1000 }),
    );
    expect(error.code).toBe('F015_SOURCE_UNREACHABLE');
    expect(error.format()).not.toContain(TOKEN);
    expect(error.format()).not.toContain('https://');
  });

  it('rejects invalid, non-JSON, bodiless and cross-origin responses', async () => {
    const headers = (contentType: string) => ({
      get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null),
    });
    const rawResponse = (
      overrides: {
        status?: number;
        url?: string;
        redirected?: boolean;
        type?: string;
        headers?: { get: (name: string) => string | null };
        body?: ReadableStream<Uint8Array> | null;
      } = {},
    ) =>
      ({
        status: 200,
        url: '',
        redirected: false,
        type: 'basic',
        headers: headers('application/json'),
        body: null,
        ...overrides,
      }) as unknown as Response;
    const noBodyFetch = (() => Promise.resolve(rawResponse())) as typeof fetch;
    expect(
      (await asyncErrorOf(() => fetchRemoteBundle(request(), { fetchImpl: noBodyFetch }))).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');

    const wrongType = (() =>
      Promise.resolve(rawResponse({ headers: headers('text/plain') }))) as typeof fetch;
    expect(
      (await asyncErrorOf(() => fetchRemoteBundle(request(), { fetchImpl: wrongType }))).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');

    const redirected = (() => Promise.resolve(rawResponse({ redirected: true }))) as typeof fetch;
    expect(
      (await asyncErrorOf(() => fetchRemoteBundle(request(), { fetchImpl: redirected }))).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');

    const crossOrigin = (() =>
      Promise.resolve(rawResponse({ url: 'https://other.example/bundle' }))) as typeof fetch;
    expect(
      (await asyncErrorOf(() => fetchRemoteBundle(request(), { fetchImpl: crossOrigin }))).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');

    const malformedUrl = (() => Promise.resolve(rawResponse({ url: 'not a url' }))) as typeof fetch;
    expect(
      (await asyncErrorOf(() => fetchRemoteBundle(request(), { fetchImpl: malformedUrl }))).code,
    ).toBe('F017_SOURCE_INVALID_BUNDLE');

    const declaredOversize = ((_url: string | URL | Request, init?: RequestInit) =>
      Promise.resolve(
        rawResponse({
          headers: {
            get: (name: string) => {
              if (name.toLowerCase() === 'content-type') {
                return 'application/json';
              }
              return name.toLowerCase() === 'content-length' ? String(BUNDLE_MAX_BYTES + 1) : null;
            },
          },
          body: new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
            },
          }),
        }),
      )) as typeof fetch;
    expect(
      (
        await asyncErrorOf(() =>
          fetchRemoteBundle(request(), { fetchImpl: declaredOversize, timeoutMs: 1000 }),
        )
      ).code,
    ).toBe('F018_SOURCE_TOO_LARGE');
  });

  it('maps a body-stream timeout and a stream read failure to F015', async () => {
    const streamingFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )) as typeof fetch;
    const timedOut = await asyncErrorOf(() =>
      fetchRemoteBundle(request(), { fetchImpl: streamingFetch, timeoutMs: 20 }),
    );
    expect(timedOut.code).toBe('F015_SOURCE_UNREACHABLE');

    const brokenFetch = (() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('reset'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )) as typeof fetch;
    const broken = await asyncErrorOf(() =>
      fetchRemoteBundle(request(), { fetchImpl: brokenFetch, timeoutMs: 1000 }),
    );
    expect(broken.code).toBe('F015_SOURCE_UNREACHABLE');
  });

  it('reports a materialisation collision and checks harness configuration', async () => {
    const bundle = buildBundle(identityFor(), [
      { path: 'config.jsonc', content: '{}' },
      { path: 'config.jsonc', content: '{}' },
    ]);
    expect((await asyncErrorOf(() => materialiseBundle(bundle))).code).toBe('F013_SOURCE_CONFIG');
    expect(() => {
      assertBundleHarnessConfigured(identityFor({ harness: 'opencode' }), ['claudecode']);
    }).toThrowError(FarnaError);
    expect(() =>
      assertBundleHarnessConfigured(identityFor({ harness: 'claudecode' }), ['claudecode']),
    ).not.toThrow();
  });

  it('materialises with non-executable file modes and cleans up', async () => {
    const bundle = buildBundle(identityFor(), [
      { path: 'config.jsonc', content: '{ "schemaVersion": 1 }\n' },
      { path: 'personas/builder.yaml', content: 'kind: persona\n' },
    ]);
    const materialised = await materialiseBundle(bundle);
    try {
      const file = join(materialised.sourceRoot, '.farna/config.jsonc');
      expect(await readFile(file, 'utf8')).toBe('{ "schemaVersion": 1 }\n');
      if (process.platform !== 'win32') {
        const info = await lstat(file);
        expect(info.mode & 0o111).toBe(0);
        expect(info.mode & 0o777).toBe(0o644);
        const outer = await stat(materialised.sourceRoot);
        expect(outer.isDirectory()).toBe(true);
      }
    } finally {
      await materialised.cleanup();
    }
    await expect(lstat(materialised.sourceRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('checks the bundle persona and model against the resolved source', async () => {
    const repo = await createTempRepo('demo');
    try {
      const config = await loadConfig(repo.root);
      const tree = await loadSource(repo.root);
      const resolved = resolveSource(tree, config);
      const bundle = buildBundle(identityFor(), [{ path: 'config.jsonc', content: '' }]);
      expect(() => assertBundleMatchesResolvedSource(bundle, resolved)).not.toThrow();
      expect(() =>
        assertBundleMatchesResolvedSource({ ...bundle, personaId: 'missing' }, resolved),
      ).toThrowError(FarnaError);
      expect(() =>
        assertBundleMatchesResolvedSource({ ...bundle, modelId: 'other-model' }, resolved),
      ).toThrowError(FarnaError);
      expect(() =>
        assertBundleMatchesResolvedSource({ ...bundle, harness: 'opencode' }, {
          ...resolved,
          target: 'claudecode',
        } as typeof resolved),
      ).not.toThrow();
    } finally {
      await repo.cleanup();
    }
  });
});

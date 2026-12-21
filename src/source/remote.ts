import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { z } from 'zod';
import type { ResolvedSource } from '../compose/resolve.js';
import {
  BUNDLE_FETCH_TIMEOUT_MS,
  BUNDLE_MAX_BYTES,
  BUNDLE_MAX_FILES,
  BUNDLE_SCHEMA_VERSION,
  BUNDLE_TOKEN_ENV,
  COMMANDS_DIR,
  CONTROL_URL_ENV,
  GUIDANCE_DIR,
  HOOKS_DIR,
  ID_RE,
  MCP_DIR,
  PERMISSIONS_DIR,
  PERSONA_FILE_EXT,
  PERSONAS_DIR,
  RESOURCES_DIR,
  ROOT_DIR,
  RULES_DIR,
  SKILLS_DIR,
  SOURCE_FARNA_CONTROL,
  SOURCE_LOCAL,
  SOURCE_MODES,
  type SourceMode,
  type SupportedTarget,
  TARGET_ENUM,
} from '../core/constants.js';
import {
  FarnaError,
  sourceAuthFailed,
  sourceConfig,
  sourceDigestMismatch,
  sourceInvalidBundle,
  sourcePathUnsafe,
  sourceTooLarge,
  sourceUnreachable,
  sourceUnsupportedSchema,
} from '../core/errors.js';
import { decodeUtf8, describeFsError } from '../core/fs.js';
import {
  canonicalJson,
  compareCodepoints,
  hasBom,
  parseStrictJson,
  sha256Hex,
} from '../core/json.js';
import { hasControlCharacters } from '../core/text.js';
import type { LockSource } from '../lock/lockfile.js';
import { looksSecretShaped } from './load.js';

export type SourceCommandOptions = {
  source?: string | undefined;
  agentVersionId?: string | undefined;
  expectDigest?: string | undefined;
  controlUrl?: string | undefined;
  allowInsecureHttp?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
};

export type BundleFile = {
  path: string;
  content: string;
};

export type BundleIdentity = {
  schemaVersion: typeof BUNDLE_SCHEMA_VERSION;
  agentId: string;
  agentVersionId: string;
  harness: SupportedTarget;
  personaId: string;
  modelId: string;
};

export type Bundle = BundleIdentity & {
  files: BundleFile[];
};

export type SourceRequest =
  | { kind: typeof SOURCE_LOCAL }
  | {
      kind: typeof SOURCE_FARNA_CONTROL;
      agentVersionId: string;
      expectDigest: string;
      controlUrl: string;
      token: string;
      allowInsecureHttp: boolean;
    };

export type PreparedSourceContext = {
  sourceRoot: string | undefined;
  bundle: Bundle | undefined;
  source: LockSource;
  cleanup: () => Promise<void>;
};

export type FetchBundleOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const AGENT_BUNDLE_SUBJECT = 'agent bundle';
const BUNDLE_FILE_SUBJECT = 'bundle file';

const bundleFileSchema = z.strictObject({
  path: z.string().min(1).max(512),
  content: z.string(),
});

const bundleSchema = z.strictObject({
  schemaVersion: z.literal(BUNDLE_SCHEMA_VERSION),
  agentId: z.string().regex(SAFE_ID_RE, 'must be a non-empty safe identifier'),
  agentVersionId: z.string().regex(SAFE_ID_RE, 'must be a non-empty safe identifier'),
  harness: z.enum(TARGET_ENUM),
  personaId: z.string().regex(ID_RE, 'must be a lower-case kebab-case persona id'),
  modelId: z.string().min(1).max(256),
  files: z.array(bundleFileSchema).min(1),
});

function describeZodIssues(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) {
    return 'bundle did not validate';
  }
  const pointer = issue.path.join('.');
  return pointer === '' ? issue.message : `${pointer}: ${issue.message}`;
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  return value === undefined || value === '' ? undefined : value;
}

function isSafeIPv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return false;
  }
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function isPrivateIpv4(host: string): boolean {
  if (!isSafeIPv4(host)) {
    return false;
  }
  const [a, b] = host.split('.').map(Number);
  if (a === undefined || b === undefined) {
    return false;
  }
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

function isPrivateIpv6(host: string): boolean {
  if (!host.includes(':')) {
    return false;
  }
  if (host === '::1') {
    return true;
  }
  const first = host.split(':')[0] ?? '';
  if (!/^[0-9a-f]{1,4}$/.test(first)) {
    return false;
  }
  const group = Number.parseInt(first, 16);
  return (group & 0xfe00) === 0xfc00 || (group & 0xffc0) === 0xfe80;
}

function isLoopbackOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }
  return isPrivateIpv4(host) || isPrivateIpv6(host);
}

function controlEndpoint(rawUrl: string, agentVersionId: string, allowInsecureHttp: boolean): URL {
  let base: URL;
  try {
    base = new URL(rawUrl);
  } catch {
    throw sourceConfig('the control URL is not a valid absolute URL', {
      subject: 'control URL',
      action: `set --control-url or ${CONTROL_URL_ENV} to an https:// base URL`,
    });
  }
  if (base.username !== '' || base.password !== '') {
    throw sourceConfig('the control URL must not contain credentials', {
      subject: 'control URL',
      action: `remove userinfo from the URL and use ${BUNDLE_TOKEN_ENV} for the bundle token`,
    });
  }
  if (base.search !== '' || base.hash !== '') {
    throw sourceConfig('the control URL must not carry a query or fragment', {
      subject: 'control URL',
      action: 'pass only the base URL of the Farna Control instance',
    });
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw sourceConfig('the control URL must use https (or opted-in http for a private host)', {
      subject: 'control URL',
      action: `use an https:// URL; ${CONTROL_URL_ENV} is the pinned control origin`,
    });
  }
  if (base.protocol === 'http:') {
    if (!allowInsecureHttp) {
      throw sourceConfig('plain HTTP control URLs require --allow-insecure-http', {
        subject: 'control URL',
        action:
          'use https://, or pass --allow-insecure-http only for a loopback or private endpoint',
      });
    }
    if (!isLoopbackOrPrivateHost(base.hostname)) {
      throw sourceConfig('plain HTTP is allowed only for loopback or private control hosts', {
        subject: 'control URL',
        action: 'use https:// for a public control host; TLS/CA trust uses NODE_EXTRA_CA_CERTS',
      });
    }
  }
  const pathname = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  const originBase = new URL(`${base.protocol}//${base.host}${pathname}`);
  const endpoint = new URL(
    `api/v1/agent-versions/${encodeURIComponent(agentVersionId)}/bundle`,
    originBase,
  );
  if (endpoint.origin !== base.origin || endpoint.username !== '' || endpoint.password !== '') {
    throw sourceConfig('the bundle endpoint does not stay on the control origin', {
      subject: 'control URL',
      action: 'use the base URL of the Farna Control instance without a path override',
    });
  }
  return endpoint;
}

/** Parse and validate the explicit source-mode options against the environment. */
export function parseSourceRequest(
  options: SourceCommandOptions,
  env: NodeJS.ProcessEnv = process.env,
): SourceRequest {
  const rawMode = options.source ?? SOURCE_LOCAL;
  if (!(SOURCE_MODES as readonly string[]).includes(rawMode)) {
    throw sourceConfig('unknown source mode', {
      subject: '--source',
      action: `use one of: ${SOURCE_MODES.join(', ')}`,
    });
  }
  const mode = rawMode as SourceMode;
  if (mode === SOURCE_LOCAL) {
    if (
      options.agentVersionId !== undefined ||
      options.expectDigest !== undefined ||
      options.controlUrl !== undefined ||
      options.allowInsecureHttp === true
    ) {
      throw sourceConfig('remote source options require --source farna-control', {
        subject: '--source',
        action:
          'omit --agent-version-id, --expect-digest, --control-url and --allow-insecure-http for local source',
      });
    }
    return { kind: SOURCE_LOCAL };
  }
  const agentVersionId = options.agentVersionId;
  if (agentVersionId === undefined || !SAFE_ID_RE.test(agentVersionId)) {
    throw sourceConfig('--agent-version-id must name one exact agent version id', {
      subject: '--agent-version-id',
      action: 'pass the exact published agent version id; "latest" is never resolved',
    });
  }
  const expectDigest = options.expectDigest;
  if (expectDigest === undefined || !SHA256_RE.test(expectDigest)) {
    throw sourceConfig('--expect-digest must be a lower-case SHA-256 hex digest', {
      subject: '--expect-digest',
      action: 'pass the pinned bundle_digest for the exact agent version',
    });
  }
  const controlUrl = options.controlUrl ?? envValue(env, CONTROL_URL_ENV);
  if (controlUrl === undefined) {
    throw sourceConfig('no control URL is configured', {
      subject: 'control URL',
      action: `pass --control-url or set ${CONTROL_URL_ENV}`,
    });
  }
  controlEndpoint(controlUrl, agentVersionId, options.allowInsecureHttp === true);
  const token = envValue(env, BUNDLE_TOKEN_ENV);
  if (token === undefined) {
    throw sourceAuthFailed('no agent bundle token is available', {
      subject: BUNDLE_TOKEN_ENV,
      action: `set ${BUNDLE_TOKEN_ENV} in the process environment; it is never read from argv, files or logs`,
    });
  }
  if (hasControlCharacters(token) || /\s/.test(token)) {
    throw sourceAuthFailed('the agent bundle token contains forbidden characters', {
      subject: BUNDLE_TOKEN_ENV,
      action: `set ${BUNDLE_TOKEN_ENV} to the raw bearer token value`,
    });
  }
  return {
    kind: SOURCE_FARNA_CONTROL,
    agentVersionId,
    expectDigest,
    controlUrl,
    token,
    allowInsecureHttp: options.allowInsecureHttp === true,
  };
}

function validateBundlePath(path: string): void {
  if (
    path.length === 0 ||
    path.length > 512 ||
    path.includes('\\') ||
    path.startsWith('/') ||
    /^[A-Za-z]:/.test(path) ||
    hasControlCharacters(path) ||
    posix.normalize(path) !== path
  ) {
    throw sourcePathUnsafe('a bundle file path is not a normalised relative path', {
      subject: BUNDLE_FILE_SUBJECT,
      action: 'use a relative POSIX path inside the .farna source root without ".." segments',
    });
  }
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw sourcePathUnsafe('a bundle file path contains an empty or dot segment', {
      subject: BUNDLE_FILE_SUBJECT,
      action: 'use a relative POSIX path inside the .farna source root without ".." segments',
    });
  }
  if (segments.some((segment) => segment.startsWith('.'))) {
    throw sourcePathUnsafe('a bundle file path uses a hidden segment', {
      subject: BUNDLE_FILE_SUBJECT,
      action: 'use the documented .farna source paths only',
    });
  }
  if (path === 'config.jsonc') {
    return;
  }
  if (segments.length === 2 && segments[0] === PERSONAS_DIR && path.endsWith(PERSONA_FILE_EXT)) {
    return;
  }
  if (segments[0] === RESOURCES_DIR && segments.length >= 3) {
    const kind = segments[1];
    const leafCount = segments.length - 2;
    if (kind === SKILLS_DIR) {
      return;
    }
    const singleFileKinds: readonly string[] = [
      RULES_DIR,
      PERMISSIONS_DIR,
      MCP_DIR,
      COMMANDS_DIR,
      HOOKS_DIR,
      GUIDANCE_DIR,
    ];
    if (kind !== undefined && singleFileKinds.includes(kind) && leafCount === 1) {
      return;
    }
  }
  throw sourcePathUnsafe('a bundle file path is outside the supported .farna source layout', {
    subject: BUNDLE_FILE_SUBJECT,
    action:
      'use config.jsonc, personas/<id>.yaml, resources/<kind>/<id> or resources/skills/<id>/...',
  });
}

function assertUtf8Text(content: string): void {
  if (content.includes('\u0000')) {
    throw sourceInvalidBundle('a bundle file contains a NUL character', {
      subject: BUNDLE_FILE_SUBJECT,
      action: 'bundle file contents must be UTF-8 text without NUL bytes',
    });
  }
  for (let index = 0; index < content.length; index += 1) {
    const codePoint = content.codePointAt(index) ?? 0;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      throw sourceInvalidBundle('a bundle file contains an unpaired surrogate', {
        subject: BUNDLE_FILE_SUBJECT,
        action: 'bundle file contents must be valid UTF-8 text',
      });
    }
    if (codePoint > 0xffff) {
      index += 1;
    }
  }
}

function assertNoToken(value: string, token: string): void {
  if (token !== '' && value.includes(token)) {
    throw sourceInvalidBundle('the bundle contains a credential', {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'remove the credential; a bundle never carries the bearer token',
    });
  }
}

function validateBundleIdentity(bundle: Bundle, token: string): void {
  assertNoToken(bundle.agentId, token);
  assertNoToken(bundle.agentVersionId, token);
  assertNoToken(bundle.harness, token);
  assertNoToken(bundle.personaId, token);
  assertNoToken(bundle.modelId, token);
}

const SECRET_KEY_NAMES = [
  'secretref',
  'secretrefs',
  'secret_ref',
  'secret_refs',
  'vaultkey',
  'vaultkeys',
  'vault_key',
  'vault_keys',
] as const;
const LEADING_TOKEN_PUNCTUATION: ReadonlySet<string> = new Set(['`', '"', "'", '(', '[', '{']);
const TRAILING_TOKEN_PUNCTUATION: ReadonlySet<string> = new Set([
  '`',
  '"',
  "'",
  ')',
  ']',
  '}',
  '>',
  '.',
  ',',
  ';',
  ':',
  '!',
  '?',
]);

function isWhitespaceChar(char: string | undefined): boolean {
  return (
    char === ' ' ||
    char === '\t' ||
    char === '\n' ||
    char === '\r' ||
    char === '\f' ||
    char === '\v'
  );
}

function hasQuotedKeySyntax(lower: string, key: string): boolean {
  const needle = `"${key}"`;
  let index = lower.indexOf(needle);
  while (index !== -1) {
    let cursor = index + needle.length;
    while (cursor < lower.length && isWhitespaceChar(lower[cursor])) {
      cursor += 1;
    }
    if (lower[cursor] === ':') {
      return true;
    }
    index = lower.indexOf(needle, index + 1);
  }
  return false;
}

function hasYamlKeySyntax(lower: string, key: string): boolean {
  let lineStart = 0;
  for (;;) {
    let cursor = lineStart;
    while (cursor < lower.length && (lower[cursor] === ' ' || lower[cursor] === '\t')) {
      cursor += 1;
    }
    if (lower.startsWith(key, cursor)) {
      let after = cursor + key.length;
      while (after < lower.length && isWhitespaceChar(lower[after])) {
        after += 1;
      }
      if (lower[after] === ':') {
        return true;
      }
    }
    const newline = lower.indexOf('\n', lineStart);
    if (newline === -1) {
      return false;
    }
    lineStart = newline + 1;
  }
}

function containsSecretReference(content: string): boolean {
  const lower = content.toLowerCase();
  if (lower.includes('secretref://')) {
    return true;
  }
  return SECRET_KEY_NAMES.some(
    (key) => hasQuotedKeySyntax(lower, key) || hasYamlKeySyntax(lower, key),
  );
}

function trimTokenPunctuation(raw: string): string {
  let start = 0;
  while (start < raw.length && LEADING_TOKEN_PUNCTUATION.has(raw[start] ?? '')) {
    start += 1;
  }
  let end = raw.length;
  while (end > start && TRAILING_TOKEN_PUNCTUATION.has(raw[end - 1] ?? '')) {
    end -= 1;
  }
  return raw.slice(start, end);
}

function validateBundleFiles(files: readonly BundleFile[], token: string): void {
  if (files.length > BUNDLE_MAX_FILES) {
    throw sourceTooLarge(`bundle carries more than ${BUNDLE_MAX_FILES} files`, {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'split the agent definition; a bundle is bounded in file count',
    });
  }
  let previous = '';
  const seen = new Set<string>();
  for (const file of files) {
    assertNoToken(file.path, token);
    validateBundlePath(file.path);
    if (seen.has(file.path.toLowerCase())) {
      throw sourceInvalidBundle('bundle contains a duplicate or case-colliding path', {
        subject: BUNDLE_FILE_SUBJECT,
        action: 'give every source file one unique path',
      });
    }
    if (previous !== '' && compareCodepoints(previous, file.path) >= 0) {
      throw sourceInvalidBundle('bundle files must be sorted by path with no duplicates', {
        subject: BUNDLE_FILE_SUBJECT,
        action: 'emit files in codepoint path order',
      });
    }
    previous = file.path;
    seen.add(file.path.toLowerCase());
    assertUtf8Text(file.content);
    if (containsSecretReference(file.content)) {
      throw sourceInvalidBundle('a bundle file contains a secret reference or vault key name', {
        subject: BUNDLE_FILE_SUBJECT,
        action: 'a runner-facing bundle carries no secret references, vault keys or credentials',
      });
    }
    for (const raw of file.content.split(/\s+/)) {
      const candidate = trimTokenPunctuation(raw);
      if (candidate.length > 0 && looksSecretShaped(candidate)) {
        throw sourceInvalidBundle('a bundle file contains a credential-shaped literal', {
          subject: BUNDLE_FILE_SUBJECT,
          action: 'remove the credential; use environment-variable references only',
        });
      }
    }
    assertNoToken(file.content, token);
  }
}

function unsupportedSchemaVersion(): never {
  throw sourceUnsupportedSchema(
    `unsupported bundle schemaVersion; this build supports schemaVersion ${BUNDLE_SCHEMA_VERSION}`,
    {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'fetch from a Farna Control version that emits the supported bundle schema',
    },
  );
}

function parseBundleBytes(bytes: Buffer, expectedAgentVersionId: string, token: string): Bundle {
  let text: string;
  try {
    text = decodeUtf8(bytes, 'agent bundle');
  } catch {
    throw sourceInvalidBundle('the bundle response is not valid UTF-8', {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'the endpoint must return canonical JSON UTF-8 bytes',
    });
  }
  if (hasBom(text)) {
    throw sourceInvalidBundle('the bundle response starts with a UTF-8 BOM', {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'the endpoint must return canonical JSON UTF-8 without a BOM',
    });
  }
  const parsed = parseStrictJson(text);
  if (!parsed.ok) {
    throw sourceInvalidBundle(`the bundle response is not valid strict JSON (${parsed.message})`, {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'the endpoint must return canonical JSON without duplicates or comments',
    });
  }
  let canonical: string;
  try {
    canonical = canonicalJson(parsed.value);
  } catch {
    throw sourceInvalidBundle('the bundle response could not be canonicalised', {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'the endpoint must emit canonical JSON bytes',
    });
  }
  if (canonical !== text) {
    throw sourceInvalidBundle('the bundle response is not canonical JSON', {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'emit sorted-key compact UTF-8 JSON with no extra whitespace',
    });
  }
  if (
    parsed.value === null ||
    typeof parsed.value !== 'object' ||
    Array.isArray(parsed.value) ||
    !('schemaVersion' in parsed.value)
  ) {
    throw sourceInvalidBundle('the bundle response is not a bundle object', {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'the endpoint must return the canonical bundle JSON object',
    });
  }
  const rawVersion = (parsed.value as Record<string, unknown>)['schemaVersion'];
  if (rawVersion !== BUNDLE_SCHEMA_VERSION) {
    if (typeof rawVersion === 'number' || typeof rawVersion === 'string') {
      unsupportedSchemaVersion();
    }
    throw sourceInvalidBundle('the bundle response names no schemaVersion', {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'include schemaVersion in the canonical bundle object',
    });
  }
  const validated = bundleSchema.safeParse(parsed.value);
  if (!validated.success) {
    throw sourceInvalidBundle(
      `the bundle did not validate (${describeZodIssues(validated.error)})`,
      {
        subject: AGENT_BUNDLE_SUBJECT,
        action: 'the endpoint must emit the strict canonical bundle schema',
      },
    );
  }
  validateBundleIdentity(validated.data, token);
  validateBundleFiles(validated.data.files, token);
  if (validated.data.agentVersionId !== expectedAgentVersionId) {
    throw sourceInvalidBundle('the bundle names a different agent version than requested', {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'fetch the exact pinned agent version id',
    });
  }
  return validated.data;
}

/** Hash the raw bytes, verify the pinned digest, then validate the canonical bundle. */
export function verifyBundleResponse(
  bytes: Uint8Array,
  options: { expectDigest: string; agentVersionId: string; token: string },
): { bundle: Bundle; digest: string } {
  if (bytes.byteLength > BUNDLE_MAX_BYTES) {
    throw bundleTooLargeError();
  }
  const buffer = Buffer.from(bytes);
  const digest = sha256Hex(buffer);
  if (digest !== options.expectDigest) {
    throw sourceDigestMismatch(
      `the bundle response digest ${digest} does not match the expected ${options.expectDigest}`,
      {
        subject: AGENT_BUNDLE_SUBJECT,
        action: 'refusing to parse or write a bundle whose raw bytes differ from the pinned digest',
      },
    );
  }
  try {
    const bundle = parseBundleBytes(buffer, options.agentVersionId, options.token);
    return { bundle, digest };
  } catch (error) {
    if (
      error instanceof FarnaError &&
      options.token !== '' &&
      (error.message.includes(options.token) ||
        (error.subject?.includes(options.token) ?? false) ||
        (error.action?.includes(options.token) ?? false))
    ) {
      throw new FarnaError(error.code, 'the bundle response is invalid', {
        subject: AGENT_BUNDLE_SUBJECT,
        action: 'the endpoint must emit the canonical bundle schema without echoing credentials',
      });
    }
    throw error;
  }
}

function cancelBody(response: Response): void {
  const body = response.body;
  if (body !== null) {
    body.cancel().catch(() => undefined);
  }
}

function bundleTooLargeError(): FarnaError {
  return sourceTooLarge(`the bundle response exceeds ${BUNDLE_MAX_BYTES} bytes`, {
    subject: AGENT_BUNDLE_SUBJECT,
    action: 'keep the flattened bundle within the response size cap',
  });
}

function bundleTimeoutError(timeoutMs: number): FarnaError {
  return sourceUnreachable(`the bundle fetch timed out after ${timeoutMs} ms`, {
    subject: AGENT_BUNDLE_SUBJECT,
    action: 'check control reachability and the timeout budget, then retry',
  });
}

function bundleStreamError(controller: AbortController, timeoutMs: number): FarnaError {
  if (controller.signal.aborted) {
    return bundleTimeoutError(timeoutMs);
  }
  return sourceUnreachable('the bundle response stream could not be read', {
    subject: AGENT_BUNDLE_SUBJECT,
    action: 'check control reachability and TLS configuration, then retry',
  });
}

function assertDeclaredSize(response: Response): void {
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader === null) {
    return;
  }
  const declared = Number(lengthHeader);
  if (!Number.isFinite(declared) || declared <= BUNDLE_MAX_BYTES) {
    return;
  }
  cancelBody(response);
  throw bundleTooLargeError();
}

async function collectBody(
  body: ReadableStream<Uint8Array>,
  controller: AbortController,
  timeoutMs: number,
): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return Buffer.concat(chunks, total);
      }
      if (value === undefined) {
        continue;
      }
      total += value.byteLength;
      if (total > BUNDLE_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw bundleTooLargeError();
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof FarnaError) {
      throw error;
    }
    throw bundleStreamError(controller, timeoutMs);
  }
}

async function readBoundedBody(
  response: Response,
  controller: AbortController,
  timeoutMs: number,
): Promise<Buffer> {
  assertDeclaredSize(response);
  const body = response.body;
  if (body === null) {
    throw sourceInvalidBundle('the bundle response has no body', {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'the endpoint must return the canonical bundle bytes',
    });
  }
  return await collectBody(body, controller, timeoutMs);
}

/** Perform the one bounded fetch and validate the response against the pinned contract. */
export async function fetchRemoteBundle(
  request: Extract<SourceRequest, { kind: typeof SOURCE_FARNA_CONTROL }>,
  options: FetchBundleOptions = {},
): Promise<{ bundle: Bundle; digest: string }> {
  const timeoutMs = options.timeoutMs ?? BUNDLE_FETCH_TIMEOUT_MS;
  const endpoint = controlEndpoint(
    request.controlUrl,
    request.agentVersionId,
    request.allowInsecureHttp,
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  try {
    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${request.token}`,
        },
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) {
        throw bundleTimeoutError(timeoutMs);
      }
      throw sourceUnreachable('the control endpoint could not be reached', {
        subject: AGENT_BUNDLE_SUBJECT,
        action:
          'check the control URL, network route and TLS trust (NODE_EXTRA_CA_CERTS), then retry',
      });
    }
    if (response.redirected) {
      cancelBody(response);
      throw sourceInvalidBundle('redirects are refused for the bundle fetch', {
        subject: AGENT_BUNDLE_SUBJECT,
        action: 'configure the pinned control origin directly; cross-origin redirects are refused',
      });
    }
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      cancelBody(response);
      throw sourceInvalidBundle('redirects are refused for the bundle fetch', {
        subject: AGENT_BUNDLE_SUBJECT,
        action: 'configure the pinned control origin directly; cross-origin redirects are refused',
      });
    }
    if (response.url !== '' && response.url !== endpoint.href) {
      let responseOrigin: string | undefined;
      try {
        responseOrigin = new URL(response.url).origin;
      } catch {
        responseOrigin = undefined;
      }
      if (responseOrigin !== endpoint.origin) {
        cancelBody(response);
        throw sourceInvalidBundle('a cross-origin bundle response is refused', {
          subject: AGENT_BUNDLE_SUBJECT,
          action: 'keep the bundle response on the pinned control origin',
        });
      }
    }
    if (response.status === 401 || response.status === 403) {
      cancelBody(response);
      throw sourceAuthFailed(
        `the control endpoint refused the fetch token (HTTP ${response.status})`,
        {
          subject: AGENT_BUNDLE_SUBJECT,
          action: `check that ${BUNDLE_TOKEN_ENV} holds a live bundle-fetch token`,
        },
      );
    }
    if (response.status !== 200) {
      cancelBody(response);
      throw sourceUnreachable(`the control endpoint returned HTTP ${response.status}`, {
        subject: AGENT_BUNDLE_SUBJECT,
        action: 'check the control URL, agent version id and endpoint availability',
      });
    }
    const contentType = response.headers.get('content-type');
    if (contentType === null || !/^application\/json(?:\s*;|$)/i.test(contentType.trim())) {
      cancelBody(response);
      throw sourceInvalidBundle('the bundle response content-type must be application/json', {
        subject: AGENT_BUNDLE_SUBJECT,
        action: 'the endpoint must return canonical JSON bytes',
      });
    }
    const bytes = await readBoundedBody(response, controller, timeoutMs);
    return verifyBundleResponse(bytes, {
      expectDigest: request.expectDigest,
      agentVersionId: request.agentVersionId,
      token: request.token,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Materialise a validated bundle into a disposable .farna source root. */
export async function materialiseBundle(bundle: Bundle): Promise<{
  sourceRoot: string;
  cleanup: () => Promise<void>;
}> {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'farna-bootstrapper-source-'));
  const sourceRoot = join(root, ROOT_DIR);
  const cleanup = async (): Promise<void> => {
    await rm(root, { recursive: true, force: true });
  };
  try {
    await mkdir(sourceRoot, { mode: 0o700 });
    for (const file of bundle.files) {
      const target = join(sourceRoot, ...file.path.split('/'));
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, file.content, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
      await chmod(target, 0o644);
    }
  } catch (error) {
    await cleanup();
    throw sourceConfig(`the fetched bundle could not be materialised (${describeFsError(error)})`, {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'retry with a writable temporary directory',
    });
  }
  return { sourceRoot: root, cleanup };
}

/** Resolve local or remote source for one command; remote failures never fall back. */
export async function resolveSourceContext(
  options: SourceCommandOptions,
  fetchOptions: FetchBundleOptions = {},
): Promise<PreparedSourceContext> {
  const request = parseSourceRequest(options, options.env ?? process.env);
  if (request.kind === SOURCE_LOCAL) {
    return {
      sourceRoot: undefined,
      bundle: undefined,
      source: { kind: 'local' },
      cleanup: async () => undefined,
    };
  }
  const fetched = await fetchRemoteBundle(request, fetchOptions);
  const materialised = await materialiseBundle(fetched.bundle);
  return {
    sourceRoot: materialised.sourceRoot,
    bundle: fetched.bundle,
    source: {
      kind: 'farna-control',
      agentId: fetched.bundle.agentId,
      agentVersionId: fetched.bundle.agentVersionId,
      bundleDigest: fetched.digest,
      networkAccess: true,
    },
    cleanup: materialised.cleanup,
  };
}

/** The bundle's harness target must be configured in the fetched source. */
export function assertBundleHarnessConfigured(
  bundle: BundleIdentity,
  targets: readonly SupportedTarget[],
): void {
  if (!targets.includes(bundle.harness)) {
    throw sourceInvalidBundle('the bundle harness target is not configured in its source', {
      subject: AGENT_BUNDLE_SUBJECT,
      action: 'publish a bundle whose .farna/config.jsonc configures its declared harness',
    });
  }
}

/** The resolved source must agree with the bundle persona and model id. */
export function assertBundleMatchesResolvedSource(
  bundle: BundleIdentity,
  source: ResolvedSource,
): void {
  if (source.target !== bundle.harness) {
    return;
  }
  const persona = source.personas.find((entry) => entry.id === bundle.personaId);
  if (persona === undefined) {
    throw sourceInvalidBundle('the bundle persona is not live in its declared harness source', {
      subject: bundle.personaId,
      action: 'align the bundle persona id with the source config and selection',
    });
  }
  if (persona.model !== bundle.modelId) {
    throw sourceInvalidBundle('the bundle model id does not match the resolved source model', {
      subject: bundle.personaId,
      action: 'publish the bundle from the same resolved model mapping as its source',
    });
  }
}

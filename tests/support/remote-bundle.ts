import { readdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative, sep } from 'node:path';
import { canonicalJson, compareCodepoints, sha256Hex } from '../../src/core/json.js';
import type { Bundle, BundleFile, BundleIdentity } from '../../src/source/remote.js';

export const DEFAULT_AGENT_ID = '11111111-1111-4111-8111-111111111111';
export const DEFAULT_AGENT_VERSION_ID = '22222222-2222-4222-9222-222222222222';

export type BundleFixture = {
  bundle: Bundle;
  bytes: Buffer;
  digest: string;
  token: string;
};

async function listFiles(root: string, current = root): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true });
  const paths: string[] = [];
  for (const entry of entries) {
    const absolute = join(current, entry.name);
    if (entry.isDirectory()) {
      paths.push(...(await listFiles(root, absolute)));
    } else if (entry.isFile()) {
      paths.push(relative(root, absolute).split(sep).join('/'));
    }
  }
  return paths.sort(compareCodepoints);
}

export async function bundleFilesFromSource(repoRoot: string): Promise<BundleFile[]> {
  const sourceRoot = join(repoRoot, '.farna');
  const paths = await listFiles(sourceRoot);
  const files: BundleFile[] = [];
  for (const path of paths) {
    files.push({ path, content: await readFile(join(sourceRoot, path), 'utf8') });
  }
  return files.sort((left, right) => compareCodepoints(left.path, right.path));
}

export function identityFor(
  overrides: Partial<Omit<BundleIdentity, 'schemaVersion'>> = {},
): BundleIdentity {
  return {
    schemaVersion: 1,
    agentId: DEFAULT_AGENT_ID,
    agentVersionId: DEFAULT_AGENT_VERSION_ID,
    harness: 'claudecode',
    personaId: 'builder',
    modelId: 'claude-sonnet-4-5',
    ...overrides,
  };
}

export function buildBundle(
  identity: Omit<BundleIdentity, 'schemaVersion'>,
  files: BundleFile[],
): Bundle {
  return { schemaVersion: 1, ...identity, files };
}

export function bundleBytes(bundle: unknown): Buffer {
  return Buffer.from(canonicalJson(bundle), 'utf8');
}

export async function bundleFromRepo(
  repoRoot: string,
  overrides: Partial<Omit<BundleIdentity, 'schemaVersion'>> = {},
  token = 'test-bundle-token-never-logged',
): Promise<BundleFixture> {
  const bundle = buildBundle(identityFor(overrides), await bundleFilesFromSource(repoRoot));
  const bytes = bundleBytes(bundle);
  return { bundle, bytes, digest: sha256Hex(bytes), token };
}

export type LoopbackRequest = {
  method: string | undefined;
  url: string | undefined;
  authorization: string | undefined;
};

export type LoopbackServer = {
  url: string;
  requests: LoopbackRequest[];
  close: () => Promise<void>;
};

export async function startLoopbackServer(
  handler: (request: IncomingMessage, response: ServerResponse, index: number) => void,
): Promise<LoopbackServer> {
  const requests: LoopbackRequest[] = [];
  const server = createServer((request, response) => {
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
    });
    handler(request, response, requests.length - 1);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

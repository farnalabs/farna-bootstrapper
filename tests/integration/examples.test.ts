import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = join(ROOT, 'dist', 'cli', 'main.js');

type Run = { code: number; stdout: string; stderr: string };

/**
 * Run the built CLI in a working directory. The examples are only real if the
 * shipped entry point renders them and `check` accepts the result, so this
 * drives `dist/cli/main.js`, not the command modules directly.
 */
async function run(cwd: string, args: string[]): Promise<Run> {
  try {
    const result = await execFileAsync(process.execPath, [CLI, ...args], {
      cwd,
      timeout: 120_000,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

/**
 * Run the built CLI and require exit code 0. The stderr is the assertion message,
 * so a refused example names the CLI's own diagnostic instead of a bare code.
 */
async function runOk(cwd: string, args: string[]): Promise<string> {
  const result = await run(cwd, args);
  expect(result.code, result.stderr).toBe(0);
  return result.stdout;
}

/** The two OpenCode profile examples write the same workspace paths. */
function expectOpencodeWorkspace(root: string): void {
  expect(existsSync(join(root, 'opencode.jsonc'))).toBe(true);
  expect(existsSync(join(root, '.opencode/agents/builder.md'))).toBe(true);
  expect(existsSync(join(root, '.opencode/skills/release-check/SKILL.md'))).toBe(true);
  expect(existsSync(join(root, '.opencode/commands/run-tests.md'))).toBe(true);
  expect(existsSync(join(root, '.opencode/plugins/rulesync-hooks.js'))).toBe(true);
  // One persona per workspace: the inactive persona is not emitted.
  expect(existsSync(join(root, '.opencode/agents/reviewer.md'))).toBe(false);
}

/** The emitted hooks plugin is local and self-contained in both OpenCode majors. */
async function readHooksPlugin(root: string): Promise<string> {
  const plugin = await readFile(join(root, '.opencode/plugins/rulesync-hooks.js'), 'utf8');
  expect(plugin).toContain('farna-bootstrapper: session started');
  expect(plugin).not.toContain('prettier');
  return plugin;
}

/** Copy one example into a fresh directory so its generated output never lands here. */
async function copyExample(name: string): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), `fbs-example-${name}-`));
  await cp(join(ROOT, 'examples', name), root, { recursive: true });
  return {
    root,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

// Each test copies an example and drives the built CLI through `generate`,
// `check` and `doctor` (several subprocess launches), which takes roughly two
// to five seconds on its own. Under V8 coverage instrumentation the guidance
// example alone reaches the 5s default, so give the suite an explicit bound
// instead of relying on the framework default; the assertions are unchanged.
describe('the shipped examples', { timeout: 30_000 }, () => {
  it('renders the Claude Code example and passes check from its own directory', async () => {
    const example = await copyExample('claude-code');
    try {
      const generate = await runOk(example.root, ['generate']);
      expect(generate).toContain('target claudecode (agent mode)');
      expect(existsSync(join(example.root, '.claude/agents/builder.md'))).toBe(true);
      expect(existsSync(join(example.root, '.claude/agents/reviewer.md'))).toBe(true);
      expect(existsSync(join(example.root, '.farna/lock.json'))).toBe(true);

      // The reviewer's restriction is emitted, not merely promised in prose:
      // every mutating category reaches the exact Claude Code tool name.
      const reviewer = await readFile(join(example.root, '.claude/agents/reviewer.md'), 'utf8');
      const disallowed = reviewer.slice(reviewer.indexOf('disallowedTools:'));
      for (const tool of ['Agent', 'Bash', 'Edit', 'Write']) {
        expect(disallowed).toContain(`  - ${tool}\n`);
      }

      const check = await runOk(example.root, ['check']);
      expect(check).toContain('check: clean');
    } finally {
      await example.cleanup();
    }
  });

  it('reports drift in the Claude Code example after a hand edit', async () => {
    const example = await copyExample('claude-code');
    try {
      await runOk(example.root, ['generate']);
      const builder = join(example.root, '.claude/agents/builder.md');
      await writeFile(builder, `${await readFile(builder, 'utf8')} `, 'utf8');

      const check = await run(example.root, ['check']);
      expect(check.code).toBe(1);
      expect(check.stdout).toContain('.claude/agents/builder.md');
      expect(check.stdout).toContain('check: drift');
    } finally {
      await example.cleanup();
    }
  });

  it('renders the OpenCode 2.x profile example with one live persona and passes check', async () => {
    const example = await copyExample('opencode-v2');
    try {
      const generate = await runOk(example.root, ['generate']);
      expect(generate).toContain('target opencode (profile mode, active builder)');
      expect(generate).toContain('not live reviewer');
      expectOpencodeWorkspace(example.root);

      const workspace = await readFile(join(example.root, 'opencode.jsonc'), 'utf8');
      expect(workspace).toContain('DOCS_TOKEN');

      // The example's declared hook command reaches the emitted plugin. It is
      // local and self-contained: no `npx` package fetch and no undefined
      // `$FILE` variable.
      await readHooksPlugin(example.root);

      const check = await runOk(example.root, ['check']);
      expect(check).toContain('check: clean');
    } finally {
      await example.cleanup();
    }
  });

  it('renders the OpenCode 1.x profile example with the V1 shapes and passes check', async () => {
    const example = await copyExample('opencode-v1');
    try {
      const generate = await runOk(example.root, ['generate']);
      expect(generate).toContain('target opencodev1 (profile mode, active builder)');
      expect(generate).toContain('not live reviewer');
      expectOpencodeWorkspace(example.root);

      const agent = await readFile(join(example.root, '.opencode/agents/builder.md'), 'utf8');
      expect(agent).toContain('name: builder');
      expect(agent).toContain('permission:');
      const workspace = (await readFile(join(example.root, 'opencode.jsonc'), 'utf8')).trim();
      const mcp = JSON.parse(workspace) as { mcp: Record<string, unknown> };
      expect(Object.keys(mcp.mcp)).toEqual(['docs']);
      expect(mcp.mcp).not.toHaveProperty('servers');
      const plugin = await readHooksPlugin(example.root);
      expect(plugin).toContain('export const RulesyncHooksPlugin');

      const check = await runOk(example.root, ['check']);
      expect(check).toContain('check: clean');
    } finally {
      await example.cleanup();
    }
  });

  it('renders the guidance example, explains its scopes, and passes check and doctor', async () => {
    const example = await copyExample('guidance');
    try {
      const generate = await runOk(example.root, ['generate']);
      expect(generate).toContain('target opencode (profile mode, active builder)');
      expect(existsSync(join(example.root, 'AGENTS.md'))).toBe(true);
      expect(existsSync(join(example.root, '.farna-guidance/backend-rules.md'))).toBe(true);
      expect(existsSync(join(example.root, 'src/AGENTS.md'))).toBe(true);

      const root = await readFile(join(example.root, 'AGENTS.md'), 'utf8');
      expect(root).toContain('## Safety spine');
      expect(root.indexOf('## Safety spine')).toBeLessThan(root.indexOf('## House rules'));
      expect(root).toContain('`.farna-guidance/backend-rules.md`');
      // The router names the native file and the directory it lives in.
      expect(root).toContain('`src/AGENTS.md`');
      expect(root).toContain('`src`');
      const scoped = await readFile(join(example.root, '.farna-guidance/backend-rules.md'), 'utf8');
      expect(scoped).toContain('Keep database access behind the repository layer.');

      // The native unit is a generated whole file at <directory>/AGENTS.md.
      const native = await readFile(join(example.root, 'src/AGENTS.md'), 'utf8');
      expect(native).toContain('This file is generated by farna-bootstrapper.');
      expect(native).toContain('Keep each module small and free of side effects at import time.');

      const check = await runOk(example.root, ['check']);
      expect(check).toContain('check: clean');
      expect(check).toContain('5 managed file(s) match a fresh render');
      // The profile tree SHA is exposed for a pipeline to compare with a run tree.
      expect(check).toMatch(/profile_tree_sha: [0-9a-f]{64}/);

      const doctor = await runOk(example.root, ['doctor']);
      expect(doctor).toContain('guidance units');
      expect(doctor).toContain('guidance native directories');
      expect(doctor).toContain('guidance user-owned files');
      expect(doctor).toContain('guidance always-on ceiling');
      expect(doctor).toContain('guidance safety spine');

      const explainCases = [
        { path: 'src/db/index.ts', verdict: 'load', detail: 'matches src/db/index.ts' },
        { path: 'docs/guide.md', verdict: 'skip', detail: 'no match' },
      ] as const;
      for (const { path, verdict, detail } of explainCases) {
        const stdout = await runOk(example.root, ['doctor', '--explain', path]);
        expect(stdout).toContain(`explain ${path}`);
        expect(stdout).toContain(`${verdict}  backend-rules`);
        expect(stdout).toContain(detail);
      }

      // The native file path is named for a path inside its directory, and skipped outside it.
      const inside = await runOk(example.root, ['doctor', '--explain', 'src/db/index.ts']);
      expect(inside).toContain('load  source-rules  src/AGENTS.md');
      const outside = await runOk(example.root, ['doctor', '--explain', 'docs/guide.md']);
      expect(outside).toContain('skip  source-rules  src/AGENTS.md');
    } finally {
      await example.cleanup();
    }
  });
});

import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { FarnaError } from '../src/core/errors.js';
import { sourceConfigDigest } from '../src/source/digest.js';
import { splitFrontmatter } from '../src/source/frontmatter.js';
import { loadSource, looksSecretShaped } from '../src/source/load.js';
import { parseYamlStrict } from '../src/source/yaml.js';
import { createTempRepo, type TempRepo } from './support/temp-repo.js';

const skipSymlinks = process.platform === 'win32';
const skipPosixModes =
  process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0);

async function writeSource(root: string, relativePath: string, contents: string): Promise<void> {
  await mkdir(dirname(join(root, relativePath)), { recursive: true });
  await writeFile(join(root, relativePath), contents, 'utf8');
}

async function expectFarnaError(promise: Promise<unknown>, code: string): Promise<FarnaError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FarnaError);
    const farna = error as FarnaError;
    expect(farna.code).toBe(code);
    return farna;
  }
  throw new Error(`expected ${code} but nothing was thrown`);
}

/** Run `loadSource` and return the typed refusal it raises. */
async function loadRefusal(repo: TempRepo, code = 'F001_INVALID_CONFIG'): Promise<FarnaError> {
  return expectFarnaError(loadSource(repo.root), code);
}

/** Run a synchronous call inside the shared refusal helper. */
function sync<T>(run: () => T): Promise<T> {
  return Promise.resolve().then(run);
}

describe('source/frontmatter', () => {
  it('splits a well-formed block and keeps the body byte for byte', () => {
    const split = splitFrontmatter('---\nkind: rule\n---\n\nbody line\n', 'rules/a.md');
    expect(split.text).toBe('kind: rule\n');
    expect(split.body).toBe('\nbody line\n');
  });

  it('normalises CRLF before locating the delimiters', () => {
    const split = splitFrontmatter('---\r\nkind: rule\r\n---\r\nbody\r\n', 'rules/a.md');
    expect(split.text).toBe('kind: rule\n');
    expect(split.body).toBe('body\n');
  });

  it('returns an empty body when the closing delimiter ends the file', () => {
    const split = splitFrontmatter('---\nkind: rule\n---', 'rules/a.md');
    expect(split.text).toBe('kind: rule\n');
    expect(split.body).toBe('');
  });

  it('refuses a file whose first bytes are not the opening delimiter', async () => {
    const error = await expectFarnaError(
      sync(() => splitFrontmatter('\n---\nkind: rule\n---\n', 'rules/a.md')),
      'F001_INVALID_CONFIG',
    );
    expect(error.message).toContain('must start with a "---" frontmatter block');
    expect(error.subject).toBe('rules/a.md');
    expect(error.action).toContain('no leading blank line');
  });

  it('refuses a block with no closing delimiter', async () => {
    const error = await expectFarnaError(
      sync(() => splitFrontmatter('---\nkind: rule\n', 'rules/a.md')),
      'F001_INVALID_CONFIG',
    );
    expect(error.message).toContain('frontmatter block is not closed');
    expect(error.action).toContain('add a closing "---" line');
  });
});

describe('source/yaml', () => {
  it('parses one plain document into a plain value', () => {
    const value = parseYamlStrict('kind: rule\nid: house-style\n', { subject: 'rules/a.md' });
    expect(value).toEqual({ kind: 'rule', id: 'house-style' });
  });

  it('refuses a stream with more than one document', async () => {
    const error = await expectFarnaError(
      sync(() => parseYamlStrict('a: 1\n---\nb: 2\n', { subject: 'rules/a.md' })),
      'F001_INVALID_CONFIG',
    );
    expect(error.message).toContain('2 YAML documents');
    expect(error.subject).toBe('rules/a.md');
  });

  it('refuses a stream with no document at all', async () => {
    const error = await expectFarnaError(
      sync(() => parseYamlStrict('', { subject: 'rules/a.md' })),
      'F001_INVALID_CONFIG',
    );
    expect(error.message).toContain('0 YAML documents');
  });

  it('refuses an alias even when its anchor is declared later in the document', async () => {
    const error = await expectFarnaError(
      sync(() => parseYamlStrict('first: *shared\nshared: &shared 1\n', { subject: 'rules/a.md' })),
      'F001_INVALID_CONFIG',
    );
    expect(error.message).toContain('YAML aliases are not allowed');
    expect(error.subject).toBe('rules/a.md');
    expect(error.action).toContain('write the value out in full');
  });

  it('refuses an anchor', async () => {
    const error = await expectFarnaError(
      sync(() => parseYamlStrict('name: &shared value\n', { subject: 'rules/a.md' })),
      'F001_INVALID_CONFIG',
    );
    expect(error.message).toContain('YAML anchors are not allowed');
  });

  it('refuses a custom tag with the subject only, never the value', async () => {
    const error = await expectFarnaError(
      sync(() => parseYamlStrict('value: !mytag 1\n', { subject: 'rules/a.md' })),
      'F001_INVALID_CONFIG',
    );
    expect(error.message).toContain('YAML custom tags are not allowed');
    expect(error.subject).toBe('rules/a.md');
  });

  it('surfaces the parser message for a malformed document', async () => {
    const error = await expectFarnaError(
      sync(() => parseYamlStrict('value: [1\n', { subject: 'rules/a.md' })),
      'F001_INVALID_CONFIG',
    );
    expect(error.message.length).toBeGreaterThan(0);
    expect(error.subject).toBe('rules/a.md');
  });
});

describe('source/digest', () => {
  it('digests the raw config bytes, the parsed config and every source file', async () => {
    const repo = await createTempRepo('demo');
    try {
      const config = await loadConfig(repo.root);
      const first = await sourceConfigDigest(repo.root, config);
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(await sourceConfigDigest(repo.root, config)).toBe(first);

      // A comment changes the committed bytes but not the parsed value, so the
      // raw config text is hashed too.
      const configText = await readFile(join(repo.root, '.farna/config.jsonc'), 'utf8');
      await writeFile(join(repo.root, '.farna/config.jsonc'), `// reviewed\n${configText}`, 'utf8');
      expect(await sourceConfigDigest(repo.root, config)).not.toBe(first);
    } finally {
      await repo.cleanup();
    }
  });

  it('changes when a source file changes even though the parsed config does not', async () => {
    const repo = await createTempRepo('demo');
    try {
      const config = await loadConfig(repo.root);
      const before = await sourceConfigDigest(repo.root, config);
      const personaPath = join(repo.root, '.farna/personas/builder.yaml');
      const persona = await readFile(personaPath, 'utf8');
      await writeFile(personaPath, `${persona}\n# trailing comment\n`, 'utf8');
      expect(await sourceConfigDigest(repo.root, config)).not.toBe(before);
    } finally {
      await repo.cleanup();
    }
  });

  it('treats a missing source directory as empty', async () => {
    const repo = await createTempRepo('demo');
    try {
      const config = await loadConfig(repo.root);
      await rm(join(repo.root, '.farna/personas'), { recursive: true, force: true });
      await rm(join(repo.root, '.farna/resources'), { recursive: true, force: true });
      expect(await sourceConfigDigest(repo.root, config)).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a source path that cannot be listed for a reason other than absence', async () => {
    const repo = await createTempRepo('demo');
    try {
      const config = await loadConfig(repo.root);
      await rm(join(repo.root, '.farna/personas'), { recursive: true, force: true });
      await writeFile(join(repo.root, '.farna/personas'), 'not a directory\n', 'utf8');
      const error = await expectFarnaError(
        sourceConfigDigest(repo.root, config),
        'F003_PATH_UNSAFE',
      );
      expect(error.message).toContain('cannot read .farna/personas');
    } finally {
      await repo.cleanup();
    }
  });

  it('walks nested source directories and ignores OS metadata', async () => {
    const repo = await createTempRepo('demo');
    try {
      const config = await loadConfig(repo.root);
      const before = await sourceConfigDigest(repo.root, config);
      await writeFile(join(repo.root, '.farna/personas/.DS_Store'), 'metadata\n', 'utf8');
      expect(await sourceConfigDigest(repo.root, config)).toBe(before);
      await writeSource(repo.root, '.farna/personas/team/nested.yaml', 'kind: persona\n');
      expect(await sourceConfigDigest(repo.root, config)).not.toBe(before);
    } finally {
      await repo.cleanup();
    }
  });

  it.skipIf(skipSymlinks)('refuses a symlink under a source directory', async () => {
    const repo = await createTempRepo('demo');
    try {
      const config = await loadConfig(repo.root);
      await symlink(
        join(repo.root, '.farna/personas/builder.yaml'),
        join(repo.root, '.farna/personas/link.yaml'),
      );
      const error = await expectFarnaError(
        sourceConfigDigest(repo.root, config),
        'F003_PATH_UNSAFE',
      );
      expect(error.message).toContain('symlink not allowed: .farna/personas/link.yaml');
    } finally {
      await repo.cleanup();
    }
  });
});

describe('source/load: personas', () => {
  it('refuses a directory entry in personas/', async () => {
    const repo = await createTempRepo('demo');
    try {
      await mkdir(join(repo.root, '.farna/personas/nested'), { recursive: true });
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected entry in personas/');
      expect(error.subject).toBe('.farna/personas/nested');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a file that is not a persona extension', async () => {
    const repo = await createTempRepo('demo');
    try {
      await writeSource(repo.root, '.farna/personas/notes.txt', 'notes\n');
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected file in personas/');
      expect(error.subject).toBe('.farna/personas/notes.txt');
    } finally {
      await repo.cleanup();
    }
  });

  it.skipIf(skipPosixModes)('reports an unreadable personas/ directory once', async () => {
    const repo = await createTempRepo('demo');
    const personasDir = join(repo.root, '.farna/personas');
    try {
      await chmod(personasDir, 0o000);
      const error = await loadRefusal(repo);
      expect(error.message).toBe('cannot read .farna/personas');
      expect(error.action).toContain('farna-bootstrapper init');
    } finally {
      await chmod(personasDir, 0o755);
      await repo.cleanup();
    }
  });
});

describe('source/load: rules', () => {
  it('refuses a directory entry in resources/rules/', async () => {
    const repo = await createTempRepo('composed');
    try {
      await mkdir(join(repo.root, '.farna/resources/rules/nested'), { recursive: true });
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected entry in resources/rules/');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a file that is not a rule extension', async () => {
    const repo = await createTempRepo('composed');
    try {
      await writeSource(repo.root, '.farna/resources/rules/notes.txt', 'notes\n');
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected file in resources/rules/');
      expect(error.subject).toBe('.farna/resources/rules/notes.txt');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a rule id that does not match the file name', async () => {
    const repo = await createTempRepo('composed');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/rules/other.md',
        '---\nkind: rule\nid: house-style\n---\n\nA body.\n',
      );
      const error = await loadRefusal(repo);
      expect(error.message).toContain('does not match the file name "other"');
      expect(error.subject).toBe('.farna/resources/rules/other.md');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a rule whose body is empty', async () => {
    const repo = await createTempRepo('composed');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/rules/blank.md',
        '---\nkind: rule\nid: blank\ndisplayName: Blank\n---\n\n   \n',
      );
      const error = await loadRefusal(repo);
      expect(error.message).toBe('rule body is empty');
      expect(error.action).toContain('add the rule text');
    } finally {
      await repo.cleanup();
    }
  });

  it('falls back to the id when a rule declares no display name', async () => {
    const repo = await createTempRepo('composed');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/rules/plain.md',
        '---\nkind: rule\nid: plain\n---\n\nA rule with no display name.\n',
      );
      const source = await loadSource(repo.root);
      const plain = source.rules.find((rule) => rule.id === 'plain');
      expect(plain?.displayName).toBe('plain');
    } finally {
      await repo.cleanup();
    }
  });
});

describe('source/load: permissions', () => {
  it('refuses a directory entry in resources/permissions/', async () => {
    const repo = await createTempRepo('composed');
    try {
      await mkdir(join(repo.root, '.farna/resources/permissions/nested'), { recursive: true });
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected entry in resources/permissions/');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a file that is not a permission extension', async () => {
    const repo = await createTempRepo('composed');
    try {
      await writeSource(repo.root, '.farna/resources/permissions/notes.txt', 'notes\n');
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected file in resources/permissions/');
      expect(error.subject).toBe('.farna/resources/permissions/notes.txt');
    } finally {
      await repo.cleanup();
    }
  });

  it('names the offending field when a permission fails its schema', async () => {
    const repo = await createTempRepo('composed');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/permissions/empty.jsonc',
        '{"kind":"permission","id":"empty","tools":{}}\n',
      );
      const error = await loadRefusal(repo);
      expect(error.message).toContain('tools');
      expect(error.message).toContain('at least one category');
      expect(error.subject).toBe('.farna/resources/permissions/empty.jsonc');
    } finally {
      await repo.cleanup();
    }
  });
});

describe('source/load: commands', () => {
  it('refuses a directory entry in resources/commands/', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await mkdir(join(repo.root, '.farna/resources/commands/nested'), { recursive: true });
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected entry in resources/commands/');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a file that is not a command extension', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await writeSource(repo.root, '.farna/resources/commands/notes.txt', 'notes\n');
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected file in resources/commands/');
      expect(error.subject).toBe('.farna/resources/commands/notes.txt');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a command whose body is empty', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/commands/empty.md',
        '---\nkind: command\nid: empty\ndescription: Does nothing.\n---\n\n\n',
      );
      const error = await loadRefusal(repo);
      expect(error.message).toBe('command body is empty');
      expect(error.action).toContain('add the command prompt');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses two commands that share an id but not their content', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/commands/dup-one.md',
        '---\nkind: command\nid: dup\ndescription: First copy.\n---\n\nFirst body.\n',
      );
      await writeSource(
        repo.root,
        '.farna/resources/commands/dup-two.md',
        '---\nkind: command\nid: dup\ndescription: Second copy.\n---\n\nSecond body.\n',
      );
      const error = await loadRefusal(repo, 'F005_CONFLICT');
      expect(error.message).toBe('two command resources share the id "dup" with different content');
      expect(error.action).toContain('give one of them a different id');
    } finally {
      await repo.cleanup();
    }
  });
});

describe('source/load: mcp', () => {
  it('refuses a directory entry in resources/mcp/', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await mkdir(join(repo.root, '.farna/resources/mcp/nested'), { recursive: true });
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected entry in resources/mcp/');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a file that is not an mcp extension', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await writeSource(repo.root, '.farna/resources/mcp/notes.txt', 'notes\n');
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected file in resources/mcp/');
      expect(error.subject).toBe('.farna/resources/mcp/notes.txt');
    } finally {
      await repo.cleanup();
    }
  });

  it('warns W116 for a credential-shaped literal argument without echoing it', async () => {
    const repo = await createTempRepo('opencode');
    try {
      const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl';
      await writeSource(
        repo.root,
        '.farna/resources/mcp/args.jsonc',
        `${JSON.stringify(
          {
            kind: 'mcp',
            id: 'args',
            server: { type: 'stdio', command: 'npx', args: ['-y', token] },
          },
          null,
          2,
        )}\n`,
      );
      const source = await loadSource(repo.root);
      const warning = source.warnings.find((entry) => entry.code === 'W116_SECRET_IN_ARGS');
      expect(warning?.message).toContain('mcp/args argument 2');
      expect(warning?.message).not.toContain(token);
    } finally {
      await repo.cleanup();
    }
  });
});

describe('source/load: hooks', () => {
  it('refuses a directory entry in resources/hooks/', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await mkdir(join(repo.root, '.farna/resources/hooks/nested'), { recursive: true });
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected entry in resources/hooks/');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a file that is not a hook extension', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await writeSource(repo.root, '.farna/resources/hooks/notes.txt', 'notes\n');
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected file in resources/hooks/');
      expect(error.subject).toBe('.farna/resources/hooks/notes.txt');
    } finally {
      await repo.cleanup();
    }
  });

  it('names the matcher when a hook pattern does not compile', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/hooks/bad-matcher.jsonc',
        `${JSON.stringify(
          {
            kind: 'hook',
            id: 'bad-matcher',
            phase: 'before-tool',
            matcher: '(',
            command: 'echo safe',
          },
          null,
          2,
        )}\n`,
      );
      const error = await loadRefusal(repo);
      expect(error.message).toContain('matcher');
      expect(error.message).toContain('not a valid regular expression');
    } finally {
      await repo.cleanup();
    }
  });
});

describe('source/load: skills', () => {
  it('refuses a file in resources/skills/ instead of a skill directory', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await writeSource(repo.root, '.farna/resources/skills/stray.md', 'stray\n');
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected entry in resources/skills/');
      expect(error.subject).toBe('.farna/resources/skills/stray.md');
    } finally {
      await repo.cleanup();
    }
  });

  it('skips OS metadata inside a skill directory', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await writeFile(
        join(repo.root, '.farna/resources/skills/secure-review/.DS_Store'),
        'metadata\n',
        'utf8',
      );
      const source = await loadSource(repo.root);
      const skill = source.skills.find((entry) => entry.id === 'secure-review');
      expect(skill?.files.map((file) => file.path)).toEqual(['scripts/check.sh']);
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a skill id that does not match its directory', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/skills/other-id/SKILL.md',
        '---\nkind: skill\nid: secure-review\ndescription: A copy.\n---\n\nA body.\n',
      );
      const error = await loadRefusal(repo);
      expect(error.message).toContain('does not match the skill directory "other-id"');
      expect(error.action).toContain('rename the directory or change the id');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a skill whose body is empty', async () => {
    const repo = await createTempRepo('opencode');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/skills/empty-body/SKILL.md',
        '---\nkind: skill\nid: empty-body\ndescription: Nothing here.\n---\n\n  \n',
      );
      const error = await loadRefusal(repo);
      expect(error.message).toBe('skill body is empty');
      expect(error.action).toContain('add the skill text');
    } finally {
      await repo.cleanup();
    }
  });

  it.skipIf(skipSymlinks)('refuses a symlink inside a skill directory', async () => {
    const repo = await createTempRepo('opencode');
    try {
      const skillRoot = join(repo.root, '.farna/resources/skills/secure-review');
      await symlink(join(skillRoot, 'scripts/check.sh'), join(skillRoot, 'link.sh'));
      const error = await loadRefusal(repo, 'F003_PATH_UNSAFE');
      expect(error.message).toContain(
        'symlink not allowed: .farna/resources/skills/secure-review/link.sh',
      );
    } finally {
      await repo.cleanup();
    }
  });

  it.skipIf(skipPosixModes)('refuses a non-regular entry inside a skill directory', async () => {
    const repo = await createTempRepo('opencode');
    try {
      const skillRoot = join(repo.root, '.farna/resources/skills/secure-review');
      execFileSync('mkfifo', [join(skillRoot, 'pipe')]);
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected entry in a skill directory');
      expect(error.subject).toBe('.farna/resources/skills/secure-review/pipe');
    } finally {
      await repo.cleanup();
    }
  });
});

describe('source/load: guidance', () => {
  it('refuses a directory entry in resources/guidance/', async () => {
    const repo = await createTempRepo('guidance');
    try {
      await mkdir(join(repo.root, '.farna/resources/guidance/nested'), { recursive: true });
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected entry in resources/guidance/');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a file that is not a guidance extension', async () => {
    const repo = await createTempRepo('guidance');
    try {
      await writeSource(repo.root, '.farna/resources/guidance/notes.txt', 'notes\n');
      const error = await loadRefusal(repo);
      expect(error.message).toBe('unexpected file in resources/guidance/');
      expect(error.subject).toBe('.farna/resources/guidance/notes.txt');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a guidance id that does not match the file name', async () => {
    const repo = await createTempRepo('guidance');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/guidance/other-name.md',
        '---\nkind: guidance\nid: backend-rules\ndisplayName: Copy\nload: scoped\nscope:\n  - src/**\n---\n\nA body.\n',
      );
      const error = await loadRefusal(repo);
      expect(error.message).toContain('does not match the file name "other-name"');
      expect(error.action).toContain('rename the file or change the id');
    } finally {
      await repo.cleanup();
    }
  });

  it('refuses a guidance unit whose body is empty', async () => {
    const repo = await createTempRepo('guidance');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/guidance/empty-body.md',
        '---\nkind: guidance\nid: empty-body\ndisplayName: Empty\nload: always\n---\n\n  \n',
      );
      const error = await loadRefusal(repo);
      expect(error.message).toBe('guidance body is empty');
      expect(error.action).toContain('add the guidance text');
    } finally {
      await repo.cleanup();
    }
  });

  it('loads two native units whose directories are disjoint', async () => {
    const repo = await createTempRepo('guidance');
    try {
      await writeSource(
        repo.root,
        '.farna/resources/guidance/native-a.md',
        '---\nkind: guidance\nid: native-a\ndisplayName: Native A\nload: scoped\nemit: native\ndirectory: packages/a\nscope:\n  - "**/*.ts"\n---\n\nFBS_GUIDANCE_NATIVE_A: keep a thin.\n',
      );
      await writeSource(
        repo.root,
        '.farna/resources/guidance/native-b.md',
        '---\nkind: guidance\nid: native-b\ndisplayName: Native B\nload: scoped\nemit: native\ndirectory: packages/b\nscope:\n  - "**/*.ts"\n---\n\nFBS_GUIDANCE_NATIVE_B: keep b thin.\n',
      );
      const source = await loadSource(repo.root);
      const native = source.guidance.filter((unit) => unit.emit === 'native');
      expect(native.map((unit) => unit.id)).toEqual(['native-a', 'native-b']);
      expect(native.map((unit) => unit.directory)).toEqual(['packages/a', 'packages/b']);
    } finally {
      await repo.cleanup();
    }
  });
});

describe('source/load: looksSecretShaped', () => {
  it('treats a JWT-shaped value as a credential', () => {
    expect(looksSecretShaped('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln')).toBe(true);
  });

  it('treats a long mixed letter-and-digit token as a credential', () => {
    expect(looksSecretShaped('a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6')).toBe(true);
  });

  it('leaves ordinary flags, paths and short words alone', () => {
    expect(looksSecretShaped('-y')).toBe(false);
    expect(looksSecretShaped('scripts/check.sh')).toBe(false);
    expect(looksSecretShaped('a1b2c3')).toBe(false);
    expect(looksSecretShaped('abcdefghijklmnopqrstuvwxyzabcdef')).toBe(false);
  });
});

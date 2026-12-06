import { z } from 'zod';
import {
  GUIDANCE_DIRECTORY_MAX_LENGTH,
  GUIDANCE_EMITS,
  GUIDANCE_LOADS,
  GUIDANCE_SCOPE_MAX_ENTRIES,
  GUIDANCE_SCOPE_MAX_LENGTH,
  ID_MAX_LENGTH,
  ID_RE,
  PERSONA_MODES,
} from '../core/constants.js';
import { guidanceDirectoryProblem } from '../guidance/directory.js';
import { scopeEntryProblem } from '../guidance/scope.js';
import { PERMISSION_CATEGORIES, PERMISSION_KEYS } from '../permissions/permissions.js';

export const idSchema = z.string().regex(ID_RE, 'must be lower-case kebab-case').max(ID_MAX_LENGTH);

export const personaSchema = z
  .strictObject({
    kind: z.literal('persona'),
    id: idSchema,
    displayName: z.string().min(1).max(80),
    purpose: z.string().min(1).max(120),
    resources: z.array(z.string().min(1)).max(200),
    model: idSchema.optional(),
    /**
     * The OpenCode agent mode this persona is emitted with. It is
     * OpenCode-facing: `primary` is selectable as the main agent, `subagent`
     * is callable by another agent, and `all` is both. Absent means the
     * emitted default, `subagent`. A composed persona inherits the base's mode
     * and may override it, so a chain declares at most one effective value.
     * Claude Code has no such concept and reports W117 instead of carrying it.
     */
    mode: z.enum(PERSONA_MODES).optional(),
    extends: idSchema.optional(),
  })
  .superRefine((persona, ctx) => {
    if (persona.extends === persona.id) {
      ctx.addIssue({
        code: 'custom',
        path: ['extends'],
        message: 'a persona cannot extend itself',
      });
    }
    const seen = new Set<string>();
    for (const ref of persona.resources) {
      const match = /^([a-z]+)\/(.+)$/.exec(ref);
      if (match === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['resources'],
          message: `"${ref}" is not a "kind/id" reference`,
        });
        continue;
      }
      if (seen.has(ref)) {
        ctx.addIssue({
          code: 'custom',
          path: ['resources'],
          message: `duplicate reference "${ref}"`,
        });
      }
      seen.add(ref);
    }
  });

/**
 * A rule has no `description`: nothing would emit it, and a field the tool
 * accepts and ignores is the silent no-op this schema exists to reject. A
 * description is F001 (unknown key).
 */
export const ruleFrontmatterSchema = z.strictObject({
  kind: z.literal('rule'),
  id: idSchema,
  displayName: z.string().min(1).max(80).optional(),
});

/**
 * A command's `description` is required. OpenCode's command file carries it,
 * and a command without one cannot be rendered honestly; the missing field is a
 * deliberate F001 at the source boundary rather than a renderer error later.
 */
export const commandFrontmatterSchema = z.strictObject({
  kind: z.literal('command'),
  id: idSchema,
  description: z.string().min(1).max(200),
});

/**
 * A skill's description is required: OpenCode's `SKILL.md` frontmatter carries
 * it, and a skill without one is not loadable by the harness.
 */
export const skillFrontmatterSchema = z.strictObject({
  kind: z.literal('skill'),
  id: idSchema,
  description: z.string().min(1).max(200),
});

/**
 * One guidance unit. `load` defaults to `always`, which is the non-scopable
 * surface every session reads. A `scoped` unit must name at least one
 * repo-relative glob and an `always` unit must not name one, so the two load
 * modes can never be spelled ambiguously. `safety: true` is the spine: a safety
 * unit is always-on and cannot be scoped away.
 *
 * `emit` defaults to `router`, the slice-one behaviour: a root `AGENTS.md`
 * router instruction plus, for a scoped unit, `.farna-guidance/<id>.md`.
 * `emit: native` writes the unit's body to `<directory>/AGENTS.md` instead. A
 * native unit is necessarily `load: scoped` (the root file owns the always-on
 * surface) and names exactly one repo-relative `directory`. The `scope` stays
 * the selector the router and `doctor --explain` use; the `directory` is where
 * the file is written.
 */
const guidanceShapeSchema = z.strictObject({
  kind: z.literal('guidance'),
  id: idSchema,
  displayName: z.string().min(1).max(80),
  load: z.enum(GUIDANCE_LOADS).default('always'),
  emit: z.enum(GUIDANCE_EMITS).default('router'),
  directory: z.string().min(1).max(GUIDANCE_DIRECTORY_MAX_LENGTH).optional(),
  scope: z
    .array(z.string().min(1).max(GUIDANCE_SCOPE_MAX_LENGTH))
    .max(GUIDANCE_SCOPE_MAX_ENTRIES)
    .optional(),
  safety: z.boolean().optional(),
});

type GuidanceInput = z.infer<typeof guidanceShapeSchema>;

/** A scoped unit names at least one valid glob; an always unit names none. */
function validateGuidanceLoad(guidance: GuidanceInput, ctx: z.RefinementCtx): void {
  if (guidance.load === 'scoped') {
    if (guidance.scope === undefined || guidance.scope.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['scope'],
        message: 'a scoped guidance unit declares at least one repo-relative glob',
      });
    }
  } else if (guidance.scope !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['scope'],
      message: 'an always-on guidance unit cannot declare a scope',
    });
  }
  for (const [index, entry] of (guidance.scope ?? []).entries()) {
    const problem = scopeEntryProblem(entry);
    if (problem !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['scope', index],
        message: problem,
      });
    }
  }
}

/** A native unit is scoped and names a valid, disjoint-capable directory. */
function validateGuidanceEmit(guidance: GuidanceInput, ctx: z.RefinementCtx): void {
  if (guidance.emit !== 'native') {
    if (guidance.directory !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['directory'],
        message:
          'only a native guidance unit declares a directory; a router unit is emitted by the root file',
      });
    }
    return;
  }
  if (guidance.load !== 'scoped') {
    ctx.addIssue({
      code: 'custom',
      path: ['emit'],
      message:
        'a native guidance unit must be load: scoped; the always-on surface is the root AGENTS.md',
    });
  }
  if (guidance.directory === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['directory'],
      message: 'a native guidance unit declares the repo-relative directory it writes into',
    });
    return;
  }
  const problem = guidanceDirectoryProblem(guidance.directory);
  if (problem !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['directory'],
      message: problem,
    });
  }
}

/** The safety spine is always-on and router-emitted, never a native file. */
function validateGuidanceSafety(guidance: GuidanceInput, ctx: z.RefinementCtx): void {
  if (guidance.safety !== true) {
    return;
  }
  if (guidance.load !== 'always') {
    ctx.addIssue({
      code: 'custom',
      path: ['safety'],
      message: 'the safety spine must be always-on; a safety unit cannot be scoped',
    });
  }
  if (guidance.emit === 'native') {
    ctx.addIssue({
      code: 'custom',
      path: ['safety'],
      message:
        'the safety spine must be router-emitted and always-on; a native per-directory file cannot be its sole carrier',
    });
  }
}

/** A scope entry is listed once, so the router and lockfile stay deterministic. */
function validateGuidanceDuplicates(guidance: GuidanceInput, ctx: z.RefinementCtx): void {
  const duplicate = new Set<string>();
  for (const entry of guidance.scope ?? []) {
    if (duplicate.has(entry)) {
      ctx.addIssue({
        code: 'custom',
        path: ['scope'],
        message: `duplicate scope entry "${entry}"`,
      });
    }
    duplicate.add(entry);
  }
}

export const guidanceFrontmatterSchema = guidanceShapeSchema.superRefine((guidance, ctx) => {
  validateGuidanceLoad(guidance, ctx);
  validateGuidanceEmit(guidance, ctx);
  validateGuidanceSafety(guidance, ctx);
  validateGuidanceDuplicates(guidance, ctx);
});

/**
 * An environment-variable reference. The value is a variable name, never a
 * secret: a literal in a credential position is `F002_SECRET_LITERAL`.
 */
export const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
export const envRefSchema = z.strictObject({
  fromEnv: z
    .string()
    .regex(ENV_NAME_RE, 'environment variable names use upper-case letters, digits and underscore'),
});

/**
 * The parser accepts either a reference or a literal so the loader can raise
 * the precise security code. A literal never reaches the plan: the loader turns
 * any string value into `F002` naming the field and never echoing the value.
 */
const envValueSchema = z.union([envRefSchema, z.string()]);

/** Whitespace (including control whitespace) and other control characters. */
function hasWhitespaceOrControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x20 || code === 0x7f;
  });
}

const envKeySchema = z
  .string()
  .min(1)
  .max(200)
  .refine((key) => key !== '__proto__', '__proto__ is not a valid environment or header name');

const stdioServerSchema = z.strictObject({
  type: z.literal('stdio'),
  command: z
    .string()
    .min(1)
    .max(2048)
    .refine(
      (command) => !hasWhitespaceOrControl(command),
      'command must be the program only; put its arguments in args',
    ),
  // An argument is either a literal the server needs (`-y`, a path) or an
  // environment reference. `args` is not a declared credential position, so a
  // literal is allowed — but a credential-shaped one is reported as W116 rather
  // than silently written into `opencode.jsonc`, and `{ "fromEnv": "NAME" }` is
  // the supported way to pass a secret.
  args: z
    .array(z.union([envRefSchema, z.string().max(2048)]))
    .max(64)
    .optional(),
  env: z.record(envKeySchema, envValueSchema).optional(),
});

const httpServerSchema = z.strictObject({
  type: z.literal('http'),
  url: z
    .string()
    .max(2048)
    .refine((value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    }, 'an http MCP server needs an absolute http or https URL'),
  headers: z.record(envKeySchema, envValueSchema).optional(),
});

/**
 * One MCP server declaration. `env`, `headers` **and `args`** values may be
 * environment references; the materialiser writes rulesync's canonical
 * `${NAME}` reference, which the OpenCode adapter converts to `{env:NAME}`, so
 * no secret value is ever read by this tool or written into an artefact.
 *
 * `env` and `headers` accept references only: a literal there is `F002`. `args`
 * also accepts literals because a command genuinely needs them (`-y`, `serve`,
 * a path), and a credential-shaped literal is reported as
 * `W116_SECRET_IN_ARGS` instead of being refused.
 */
export const mcpSchema = z.strictObject({
  kind: z.literal('mcp'),
  id: idSchema,
  server: z.discriminatedUnion('type', [stdioServerSchema, httpServerSchema]),
});

export const HOOK_PHASES = [
  'before-tool',
  'after-tool',
  'session-start',
  'session-end',
  'stop',
] as const;

/**
 * A hook is data, never executed by this tool. The matcher is interpolated
 * into a generated JavaScript `RegExp`, so it must compile here; a malformed
 * matcher would otherwise produce a plugin that throws when it loads.
 */
export const hookSchema = z
  .strictObject({
    kind: z.literal('hook'),
    id: idSchema,
    phase: z.enum(HOOK_PHASES),
    matcher: z.string().min(1).max(200).optional(),
    command: z.string().min(1).max(2000),
  })
  .superRefine((hook, ctx) => {
    if (/[\n\r\0]/.test(hook.command)) {
      ctx.addIssue({
        code: 'custom',
        path: ['command'],
        message: 'command cannot contain a newline or NUL',
      });
    }
    if (hook.matcher === undefined) {
      return;
    }
    if (/[\n\r\0]/.test(hook.matcher)) {
      ctx.addIssue({
        code: 'custom',
        path: ['matcher'],
        message: 'matcher cannot contain a newline or NUL',
      });
      return;
    }
    try {
      new RegExp(hook.matcher);
    } catch {
      ctx.addIssue({
        code: 'custom',
        path: ['matcher'],
        message: 'matcher is not a valid regular expression',
      });
    }
  });

const permissionValueSchema = z.enum(['allow', 'ask', 'deny']);

const permissionValueMapSchema = z
  .partialRecord(z.enum(PERMISSION_KEYS), permissionValueSchema)
  .refine(
    (tools) => Object.keys(tools).length >= 1,
    'a permission resource declares at least one category',
  )
  .refine(
    (tools) => Object.keys(tools).length <= 16,
    'a permission resource declares at most sixteen categories',
  );

/**
 * A pattern is interpolated verbatim into the target's `Tool(pattern)` grammar.
 * A pattern carrying `)` or `,` would change the entry's meaning, a newline or
 * control character would break the line-oriented frontmatter, and padding is
 * never intentional. All are refused at the source boundary rather than escaped,
 * because the harness's grammar has no escaping this tool can verify.
 */
function describePatternProblem(pattern: string): string | undefined {
  if (pattern !== pattern.trim()) {
    return 'pattern has leading or trailing whitespace';
  }
  const hasControl = [...pattern].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f;
  });
  if (hasControl) {
    return 'pattern contains a newline or control character';
  }
  if (pattern.includes(')') || pattern.includes(',')) {
    return 'pattern cannot contain ")" or ",": it is interpolated into the target grammar Tool(pattern) and is not representable';
  }
  return undefined;
}

/**
 * JavaScript enumerates an object's own keys with every canonical array index
 * (`0`, `1`, `10`, ...) first, in ascending numeric order, and only then the
 * remaining string keys in insertion order. A pattern map is a plain object all
 * the way to the renderer, so a numeric pattern such as `"10"` would silently
 * move ahead of the patterns declared before it. OpenCode's last-match-wins
 * makes that a permission change, and the digest (which records the declared
 * order) would be identical for both spellings. Refuse the key at the source
 * boundary rather than emit an order the source did not declare.
 */
const CANONICAL_ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/;

const patternRecordSchema = z
  .record(z.string().min(1).max(200), permissionValueSchema)
  .superRefine((record, ctx) => {
    for (const pattern of Object.keys(record)) {
      if (CANONICAL_ARRAY_INDEX_RE.test(pattern)) {
        ctx.addIssue({
          code: 'custom',
          path: [pattern],
          message: `integer-like pattern key "${pattern}" cannot preserve declaration order: JavaScript enumerates canonical array-index keys first, so it would be emitted ahead of the patterns declared before it; use a non-numeric key such as "**/${pattern}/**" or another pattern that is not a bare integer`,
        });
        continue;
      }
      const problem = describePatternProblem(pattern);
      if (problem !== undefined) {
        ctx.addIssue({ code: 'custom', path: [pattern], message: problem });
      }
    }
  });

const permissionPatternMapSchema = z.partialRecord(
  z.enum(PERMISSION_CATEGORIES),
  patternRecordSchema,
);

export const permissionSchema = z
  .strictObject({
    kind: z.literal('permission'),
    id: idSchema,
    tools: permissionValueMapSchema,
    /**
     * Opt in to Claude Code's `tools` allow-list. The default is a deny-list:
     * an allow entry grants nothing extra, but a partial `tools` list removes
     * every tool it does not name. Only `true` narrows the persona.
     */
    allowlist: z.boolean().optional(),
    patterns: permissionPatternMapSchema.optional(),
  })
  .superRefine((permission, ctx) => {
    if (permission.tools['*'] !== undefined) {
      const combined = Object.keys(permission.tools).filter((key) => key !== '*');
      if (combined.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools'],
          message: '"*" cannot be combined with a specific category',
        });
      }
    }
  });

export type PersonaDeclaration = z.infer<typeof personaSchema>;
export type GuidanceFrontmatter = z.infer<typeof guidanceFrontmatterSchema>;
export type RuleFrontmatter = z.infer<typeof ruleFrontmatterSchema>;
export type CommandFrontmatter = z.infer<typeof commandFrontmatterSchema>;
export type SkillFrontmatter = z.infer<typeof skillFrontmatterSchema>;
export type PermissionDeclaration = z.infer<typeof permissionSchema>;
export type McpDeclaration = z.infer<typeof mcpSchema>;
export type HookDeclaration = z.infer<typeof hookSchema>;
export type McpServerDeclaration = McpDeclaration['server'];
export type EnvValueInput = z.infer<typeof envValueSchema>;
export type HookPhase = (typeof HOOK_PHASES)[number];

import type { Config } from '../config/schema.js';
import {
  CONFIG_PATH,
  isOpencodeTarget,
  MAX_EXTENDS_DEPTH,
  MODE_AGENT,
  MODE_PROFILE,
  type PersonaMode,
  PROFILE_FORCING_KINDS,
  PROFILE_TARGETS,
  type RenderMode,
  SUPPORTED_RESOURCE_KINDS,
  SUPPORTED_TARGETS,
  type SupportedTarget,
  targetSupportsProfile,
  workspaceKindsOf,
} from '../core/constants.js';
import { conflict, invalidConfig } from '../core/errors.js';
import { canonicalJson, compareCodepoints, sha256Hex } from '../core/json.js';
import { guidanceDirectoryProblem, nativeDirectoryConflict } from '../guidance/directory.js';
import {
  emptyResolvedPermissions,
  mapOpencodePermissions,
  mapPermissions,
  mergePermission,
  type OpencodePermissionCategory,
  type OpencodePermissionRecord,
  type PermissionContribution,
  permissionDigest,
  permissionResourceDigest,
  type ResolvedPermissions,
} from '../permissions/permissions.js';
import { sortWarnings, type Warning, warning } from '../report/warnings.js';
import type {
  CommandResource,
  GuidanceResource,
  HookResource,
  LoadedPersona,
  McpResource,
  PermissionResource,
  RuleResource,
  SkillFile,
  SkillResource,
  SourceTree,
} from '../source/load.js';

/** The persona field a source-derived warning carries when no persona declared it. */
const SOURCE_WARNING_SUBJECT = '<source>';

export type ResolvedRule = {
  kind: 'rule';
  id: string;
  displayName: string;
  body: string;
  sha256: string;
  path: string;
  /** The persona in the composition chain that contributed this resource. */
  fromPersona: string;
};

export type ResolvedPermission = {
  kind: 'permission';
  id: string;
  sha256: string;
  path: string;
  fromPersona: string;
};

export type ResolvedCommand = {
  kind: 'command';
  id: string;
  description?: string;
  body: string;
  sha256: string;
  path: string;
  fromPersona: string;
};

export type ResolvedSkill = {
  kind: 'skill';
  id: string;
  description: string;
  body: string;
  files: SkillFile[];
  sha256: string;
  path: string;
  fromPersona: string;
};

export type ResolvedMcp = {
  kind: 'mcp';
  id: string;
  server: McpResource['server'];
  sha256: string;
  path: string;
  fromPersona: string;
};

export type ResolvedHook = {
  kind: 'hook';
  id: string;
  phase: HookResource['phase'];
  matcher?: string;
  command: string;
  sha256: string;
  path: string;
  fromPersona: string;
};

/**
 * The first-class resolved guidance model. `fromPersona` is the winning persona
 * in the composition chain, `digest` is the content digest used for dedupe and
 * conflict, and `body` is the normalised text emitted verbatim. `safety` marks
 * the non-scopable spine.
 */
export type ResolvedGuidance = {
  kind: 'guidance';
  id: string;
  displayName: string;
  load: GuidanceResource['load'];
  emit: GuidanceResource['emit'];
  directory?: string | undefined;
  scope: string[];
  safety: boolean;
  body: string;
  /** The same content digest as `sha256`, named for the guidance record. */
  digest: string;
  sha256: string;
  path: string;
  fromPersona: string;
};

export type ResolvedResource =
  | ResolvedRule
  | ResolvedPermission
  | ResolvedCommand
  | ResolvedSkill
  | ResolvedMcp
  | ResolvedHook
  | ResolvedGuidance;

/**
 * A hook plus whether this target can carry it. A hook OpenCode cannot express
 * is kept in the resolved set (so the lockfile still records the declaration)
 * but is never materialised; `reason` is what the warning prints.
 */
export type ResolvedHookOutcome = ResolvedHook & {
  carried: boolean;
  reason?: string;
};

export type ResolvedPersona = {
  id: string;
  displayName: string;
  purpose: string;
  /** The base persona id when this persona is composed. */
  extends?: string;
  /** The full composition chain, base first, this persona last. */
  chain: string[];
  /**
   * The effective OpenCode agent mode this persona declares, with a composed
   * base's value overridden by its children. Absent means no persona in the
   * chain declared one, so the target emits its default (`subagent`). The
   * field is not emitted on Claude Code, which has no such concept.
   */
  mode?: PersonaMode;
  rules: ResolvedRule[];
  mcp: ResolvedMcp[];
  skills: ResolvedSkill[];
  commands: ResolvedCommand[];
  hooks: ResolvedHookOutcome[];
  /** The live persona's resolved guidance, canonically ordered. */
  guidance: ResolvedGuidance[];
  /** Every resolved resource, canonically ordered, each sorted by id. */
  resources: ResolvedResource[];
  permissions: ResolvedPermissions;
  /**
   * The exact Claude Code entries, already sorted and capitalised. Empty on a
   * target that is not Claude Code. `allowlist` is true only when a contributing
   * permission resource opted in: by default the entries are a deny-list,
   * because `tools` is an allow-list in the target.
   */
  claude: { allow: string[]; deny: string[]; allowlist: boolean };
  /** The rulesync permission map and the records OpenCode emits from it. */
  opencode: {
    permission: OpencodePermissionCategory[];
    records: OpencodePermissionRecord[];
  };
  model?: string;
  path: string;
  /** Canonical digest of the persona's resolved resources. */
  digest: string;
  /** Canonical digest of the resolved permission map. */
  permissionDigest: string;
  warnings: Warning[];
};

export type ResolvedSource = {
  target: SupportedTarget;
  /** `profile` when one persona owns the workspace, `agent` otherwise. */
  mode: RenderMode;
  /** The active persona id in profile mode; `null` in agent mode. */
  active: string | null;
  /** Every persona resolved but not live, sorted. Empty in agent mode. */
  notLive: string[];
  personas: ResolvedPersona[];
  /** Every workspace resource any live persona declares, deduplicated by id. */
  mcp: ResolvedMcp[];
  skills: ResolvedSkill[];
  commands: ResolvedCommand[];
  hooks: ResolvedHookOutcome[];
  /** The live persona's guidance in profile mode; empty in agent mode. */
  guidance: ResolvedGuidance[];
  warnings: Warning[];
};

/**
 * The one selection override the CLI accepts. A present persona wins over
 * `targets.<target>.active`; both select profile mode.
 */
export type SourceSelection = {
  persona?: string;
};

const KIND_ORDER: Record<string, number> = {
  rule: 0,
  permission: 1,
  model: 2,
  mcp: 3,
  skill: 4,
  command: 5,
  hook: 6,
  guidance: 7,
};

function splitRef(ref: string): { kind: string; id: string } {
  const separator = ref.indexOf('/');
  return { kind: ref.slice(0, separator), id: ref.slice(separator + 1) };
}

/** The one configured target. The config schema admits exactly one. */
export function configuredTarget(config: Config): SupportedTarget {
  const [id] = Object.keys(config.targets);
  if (id === undefined || !(SUPPORTED_TARGETS as readonly string[]).includes(id)) {
    throw invalidConfig('no supported target is configured', {
      subject: '.farna/config.jsonc',
      action: `configure exactly one of: ${SUPPORTED_TARGETS.join(', ')}`,
    });
  }
  return id as SupportedTarget;
}

/**
 * Resolve `extends` to the full chain, base first. Cycles, a missing base and a
 * depth over the limit are all F001; the cycle message names the whole path.
 */
function resolveChain(persona: LoadedPersona, byId: Map<string, LoadedPersona>): LoadedPersona[] {
  const chain: LoadedPersona[] = [];
  const visiting: string[] = [];
  let current: LoadedPersona | undefined = persona;
  while (current !== undefined) {
    const cycleAt = visiting.indexOf(current.id);
    if (cycleAt !== -1) {
      const path = [...visiting.slice(cycleAt), current.id].join(' -> ');
      throw invalidConfig(`extends cycle: ${path}`, {
        subject: current.path,
        action: 'remove one edge so the composition chain has a base',
      });
    }
    if (visiting.length >= MAX_EXTENDS_DEPTH) {
      throw invalidConfig(`extends chain is deeper than ${MAX_EXTENDS_DEPTH}`, {
        subject: persona.path,
      });
    }
    visiting.push(current.id);
    chain.unshift(current);
    if (current.extends === undefined) {
      break;
    }
    const base = byId.get(current.extends);
    if (base === undefined) {
      throw invalidConfig(`extends "${current.extends}" names no persona`, {
        subject: current.path,
        action: 'add the base persona under .farna/personas/',
      });
    }
    current = base;
  }
  return chain;
}

function resolveModelClass(
  modelClass: string,
  subject: string,
  config: Config,
  target: SupportedTarget,
): string {
  const mapping = config.models?.[modelClass];
  if (mapping === undefined) {
    throw invalidConfig(`model class "${modelClass}" is not declared in config.models`, {
      subject,
    });
  }
  const modelId = mapping[target];
  if (modelId === undefined) {
    throw invalidConfig(`model class "${modelClass}" has no "${target}" mapping`, {
      subject,
    });
  }
  return modelId;
}

/**
 * The model is inherited from the base or set on the persona. Two different
 * concrete models in one composed set is F005: composition never silently
 * changes the model. Two classes that resolve to the same model id are one
 * model and do not conflict.
 */
function resolveModel(
  chain: LoadedPersona[],
  config: Config,
  target: SupportedTarget,
): string | undefined {
  const declared = chain
    .filter((persona) => persona.model !== undefined)
    .map((persona) => ({
      persona,
      modelClass: persona.model as string,
      modelId: resolveModelClass(persona.model as string, persona.path, config, target),
    }));
  const distinct = [...new Set(declared.map((entry) => entry.modelId))];
  if (distinct.length > 1) {
    const [first, second] = declared as [(typeof declared)[number], (typeof declared)[number]];
    throw conflict(
      `composed persona declares two different models: "${first.modelClass}" -> "${first.modelId}" and "${second.modelClass}" -> "${second.modelId}"`,
      {
        subject: second.persona.path,
        action: `the same model must be inherited or set once; ${first.persona.path} sets "${first.modelClass}"`,
      },
    );
  }
  return distinct[0];
}

/**
 * The mode a composed persona declares. A mode is inherited from the base and
 * overridden by the most derived persona that declares one; a chain with no
 * declaration returns `undefined`, which is the target's default. Unlike the
 * model there is no conflict: the child is the more specific declaration, so
 * overriding is the intended composition.
 */
function resolveMode(chain: LoadedPersona[]): PersonaMode | undefined {
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const declared = chain[index]?.mode;
    if (declared !== undefined) {
      return declared;
    }
  }
  return undefined;
}

function assertSupportedRef(
  persona: LoadedPersona,
  ref: string,
  target: SupportedTarget,
  mode: RenderMode,
): void {
  const { kind } = splitRef(ref);
  if (kind === 'model') {
    throw invalidConfig('model resources are expressed with the persona "model" key', {
      subject: persona.path,
    });
  }
  if (!(SUPPORTED_RESOURCE_KINDS as readonly string[]).includes(kind)) {
    throw invalidConfig(`unknown resource kind "${kind}"`, {
      subject: persona.path,
      action: `a resource reference names one of: ${SUPPORTED_RESOURCE_KINDS.join(', ')}`,
    });
  }
  // Skills and commands are whole trees, not a structured file or an
  // instruction region, so Claude Code refuses them in every mode: profile mode
  // does not widen the ownership model to a managed directory.
  if (target === 'claudecode' && (kind === 'skill' || kind === 'command')) {
    throw invalidConfig(`the ${kind} resource kind is not carried by ${target} in this slice`, {
      subject: persona.path,
      action: `remove the ${kind} reference; ${target} carries skills and commands in a later slice`,
    });
  }
  // A workspace kind in agent mode has no per-recipient record, no opt-out and
  // no honest warning: a workspace emission would give every persona the
  // declarer's resource. Profile mode is the only mode that carries it, and its
  // absence is a refusal, never a silent workspace-wide emission.
  if (mode === MODE_AGENT && (workspaceKindsOf(target) as readonly string[]).includes(kind)) {
    const { id } = splitRef(ref);
    throw invalidConfig(
      `${kind}/${id} is declared by persona ${persona.id} and requires profile mode on ${target}`,
      {
        subject: persona.path,
        action: `set targets.${target}.active to this persona (or pass --persona <id>) to run profile mode, or remove the reference`,
      },
    );
  }
}

function addResource(resources: Map<string, ResolvedResource>, resource: ResolvedResource): void {
  const key = `${resource.kind}/${resource.id}`;
  const existing = resources.get(key);
  if (existing === undefined) {
    resources.set(key, resource);
    return;
  }
  if (existing.sha256 !== resource.sha256) {
    throw conflict(`two sources disagree on ${key}`, {
      subject: existing.path,
      action: `the same (kind, id) is also declared in ${resource.path}; their content differs`,
    });
  }
  // Identical content is deduplicated and attributed to the most derived persona.
  resources.set(key, resource);
}

/** Sorted canonically: resource-kind order, then codepoint id. */
function sortResources(resources: ResolvedResource[]): ResolvedResource[] {
  return [...resources].sort((a, b) => {
    const byKind = (KIND_ORDER[a.kind] ?? 99) - (KIND_ORDER[b.kind] ?? 99);
    return byKind === 0 ? compareCodepoints(a.id, b.id) : byKind;
  });
}

/**
 * Why this target cannot carry this hook, or `undefined` when it can.
 *
 * Measured at rulesync 43.20.1. OpenCode has no `session-end` event, and it
 * honours a matcher on the tool events only (`preToolUse`/`postToolUse`).
 * Claude Code emits all five phases, and preserves a matcher on every event
 * except `stop`, where the renderer drops it silently.
 */
function hookProblem(hook: ResolvedHook, target: SupportedTarget): string | undefined {
  if (isOpencodeTarget(target)) {
    if (hook.phase === 'session-end') {
      return 'OpenCode has no session-end event';
    }
    if (hook.matcher !== undefined && hook.phase !== 'before-tool' && hook.phase !== 'after-tool') {
      return `OpenCode honours a matcher on tool events only, not on ${hook.phase}`;
    }
    return undefined;
  }
  if (hook.matcher !== undefined && hook.phase === 'stop') {
    return 'Claude Code drops a matcher on the stop event';
  }
  return undefined;
}

/** The resource maps the resolver reads a reference against, one per kind. */
type ResourceMaps = {
  rules: Map<string, RuleResource>;
  permissions: Map<string, PermissionResource>;
  mcp: Map<string, McpResource>;
  skills: Map<string, SkillResource>;
  commands: Map<string, CommandResource>;
  hooks: Map<string, HookResource>;
  guidance: Map<string, GuidanceResource>;
};

/** Throw the F001 a dangling resource reference raises, naming where it belongs. */
function missingResource(kind: string, id: string, contributor: LoadedPersona): never {
  const dirs: Record<string, string> = {
    rule: 'rules',
    permission: 'permissions',
    mcp: 'mcp',
    skill: 'skills',
    command: 'commands',
    hook: 'hooks',
    guidance: 'guidance',
  };
  throw invalidConfig(`unknown ${kind} "${id}"`, {
    subject: contributor.path,
    action: `add the resource under .farna/resources/${dirs[kind] ?? kind}/`,
  });
}

function resolveRuleResource(
  id: string,
  contributor: LoadedPersona,
  byKind: ResourceMaps,
): ResolvedRule {
  const rule = byKind.rules.get(id) ?? missingResource('rule', id, contributor);
  return {
    kind: 'rule',
    id: rule.id,
    displayName: rule.displayName,
    body: rule.body,
    sha256: sha256Hex(rule.body),
    path: rule.path,
    fromPersona: contributor.id,
  };
}

function resolveMcpResource(
  id: string,
  contributor: LoadedPersona,
  byKind: ResourceMaps,
): ResolvedMcp {
  const server = byKind.mcp.get(id) ?? missingResource('mcp', id, contributor);
  return {
    kind: 'mcp',
    id: server.id,
    server: server.server,
    sha256: server.sha256,
    path: server.path,
    fromPersona: contributor.id,
  };
}

function resolveSkillResource(
  id: string,
  contributor: LoadedPersona,
  byKind: ResourceMaps,
): ResolvedSkill {
  const skill = byKind.skills.get(id) ?? missingResource('skill', id, contributor);
  return {
    kind: 'skill',
    id: skill.id,
    description: skill.description,
    body: skill.body,
    files: skill.files,
    sha256: skill.sha256,
    path: skill.path,
    fromPersona: contributor.id,
  };
}

function resolveCommandResource(
  id: string,
  contributor: LoadedPersona,
  byKind: ResourceMaps,
): ResolvedCommand {
  const command = byKind.commands.get(id) ?? missingResource('command', id, contributor);
  return {
    kind: 'command',
    id: command.id,
    ...(command.description === undefined ? {} : { description: command.description }),
    body: command.body,
    sha256: command.sha256,
    path: command.path,
    fromPersona: contributor.id,
  };
}

function resolveGuidanceResource(
  id: string,
  contributor: LoadedPersona,
  byKind: ResourceMaps,
): ResolvedGuidance {
  const guidance = byKind.guidance.get(id) ?? missingResource('guidance', id, contributor);
  return {
    kind: 'guidance',
    id: guidance.id,
    displayName: guidance.displayName,
    load: guidance.load,
    emit: guidance.emit,
    ...(guidance.directory === undefined ? {} : { directory: guidance.directory }),
    scope: guidance.scope,
    safety: guidance.safety,
    body: guidance.body,
    digest: guidance.sha256,
    sha256: guidance.sha256,
    path: guidance.path,
    fromPersona: contributor.id,
  };
}

function resolveHookResource(
  id: string,
  contributor: LoadedPersona,
  byKind: ResourceMaps,
): ResolvedHook {
  const hook = byKind.hooks.get(id) ?? missingResource('hook', id, contributor);
  return {
    kind: 'hook',
    id: hook.id,
    phase: hook.phase,
    ...(hook.matcher === undefined ? {} : { matcher: hook.matcher }),
    command: hook.command,
    sha256: hook.sha256,
    path: hook.path,
    fromPersona: contributor.id,
  };
}

/** Build one non-permission resource from its reference, dispatching only on kind. */
function resolveWorkspaceResource(
  kind: string,
  id: string,
  contributor: LoadedPersona,
  byKind: ResourceMaps,
): ResolvedResource {
  if (kind === 'rule') {
    return resolveRuleResource(id, contributor, byKind);
  }
  if (kind === 'mcp') {
    return resolveMcpResource(id, contributor, byKind);
  }
  if (kind === 'skill') {
    return resolveSkillResource(id, contributor, byKind);
  }
  if (kind === 'command') {
    return resolveCommandResource(id, contributor, byKind);
  }
  if (kind === 'guidance') {
    return resolveGuidanceResource(id, contributor, byKind);
  }
  return resolveHookResource(id, contributor, byKind);
}

/**
 * Add one permission resource and, the first time it appears, merge its
 * contribution into the persona's effective permission map. A permission a
 * target cannot express is refused before anything is merged.
 */
function resolvePermissionResource(
  id: string,
  contributor: LoadedPersona,
  byKind: ResourceMaps,
  resources: Map<string, ResolvedResource>,
  permissions: ResolvedPermissions,
  target: SupportedTarget,
  persona: LoadedPersona,
  warnings: Warning[],
  repeated: boolean,
): void {
  const permission: PermissionResource =
    byKind.permissions.get(id) ?? missingResource('permission', id, contributor);
  if (permission.allowlist === true && isOpencodeTarget(target)) {
    throw invalidConfig(
      `a permission resource opts into a tool allow-list, which the ${target} target cannot express`,
      {
        subject: permission.path,
        action: `remove "allowlist" or render this persona for claudecode; ${target} permission records are a deny-list`,
      },
    );
  }
  addResource(resources, {
    kind: 'permission',
    id: permission.id,
    sha256: permissionResourceDigest(permission.tools, permission.patterns, permission.allowlist),
    path: permission.path,
    fromPersona: contributor.id,
  });
  if (repeated) {
    return;
  }
  const contribution: PermissionContribution = {
    id: permission.id,
    tools: permission.tools,
    patterns: permission.patterns ?? {},
    allowlist: permission.allowlist,
  };
  mergePermission(permissions, contribution, {
    persona: persona.id,
    target,
    warnings,
  });
}

/** The shared mutable state one persona's reference loop threads into each add. */
type ResolveContext = {
  byKind: ResourceMaps;
  resources: Map<string, ResolvedResource>;
  permissions: ResolvedPermissions;
  target: SupportedTarget;
  persona: LoadedPersona;
  warnings: Warning[];
};

function addReferencedResource(
  context: ResolveContext,
  kind: string,
  id: string,
  contributor: LoadedPersona,
  repeated: boolean,
): void {
  if (kind === 'permission') {
    resolvePermissionResource(
      id,
      contributor,
      context.byKind,
      context.resources,
      context.permissions,
      context.target,
      context.persona,
      context.warnings,
      repeated,
    );
    return;
  }
  addResource(context.resources, resolveWorkspaceResource(kind, id, contributor, context.byKind));
}

/** Walk every persona's references and accumulate its resources and permissions. */
function collectPersonaResources(
  chain: LoadedPersona[],
  byKind: ResourceMaps,
  target: SupportedTarget,
  mode: RenderMode,
  persona: LoadedPersona,
  warnings: Warning[],
): { resources: Map<string, ResolvedResource>; permissions: ResolvedPermissions } {
  const resources = new Map<string, ResolvedResource>();
  const permissions = emptyResolvedPermissions();
  const seenRefs = new Set<string>();
  const context: ResolveContext = { byKind, resources, permissions, target, persona, warnings };
  for (const contributor of chain) {
    for (const ref of contributor.resources) {
      assertSupportedRef(contributor, ref, target, mode);
      const { kind, id } = splitRef(ref);
      const key = `${kind}/${id}`;
      const repeated = seenRefs.has(key);
      seenRefs.add(key);
      addReferencedResource(context, kind, id, contributor, repeated);
    }
  }
  return { resources, permissions };
}

/**
 * A declared mode has no representation on Claude Code, so dropping it silently
 * would hide that the source asked for something the target cannot do.
 */
function warnModeIgnoredForClaude(
  persona: LoadedPersona,
  personaMode: PersonaMode | undefined,
  target: SupportedTarget,
  warnings: Warning[],
): void {
  if (target !== 'claudecode' || personaMode === undefined) {
    return;
  }
  warnings.push(
    warning({
      code: 'W117_PERSONA_MODE_IGNORED',
      persona: persona.id,
      target,
      message: `persona "${persona.id}" declares mode "${personaMode}", which claudecode cannot carry: Claude Code has no primary/subagent mode, so no mode key is written`,
    }),
  );
}

/** Mark each hook with whether the target carries it, and why not when it does not. */
function carryHooks(
  sortedResources: ResolvedResource[],
  target: SupportedTarget,
): ResolvedHookOutcome[] {
  return sortedResources
    .filter((resource): resource is ResolvedHook => resource.kind === 'hook')
    .map((hook) => {
      const reason = hookProblem(hook, target);
      return reason === undefined
        ? { ...hook, carried: true }
        : { ...hook, carried: false, reason };
    });
}

/** A hook the target cannot represent is a real loss, never a silent omission. */
function warnDroppedHooks(
  persona: LoadedPersona,
  target: SupportedTarget,
  resolvedHooks: ResolvedHookOutcome[],
  warnings: Warning[],
): void {
  for (const hook of resolvedHooks) {
    if (hook.carried) {
      continue;
    }
    warnings.push(
      warning({
        code: 'W101_CAPABILITY_DROPPED',
        persona: persona.id,
        target,
        capability: 'hook',
        severity: 'high',
        message: `hook "${hook.id}" is not carried by ${target}: ${hook.reason ?? 'no matching event'}`,
      }),
    );
  }
}

function mapClaudePermissions(
  target: SupportedTarget,
  permissions: ResolvedPermissions,
  persona: LoadedPersona,
): ReturnType<typeof mapPermissions> | undefined {
  if (target !== 'claudecode') {
    return undefined;
  }
  return mapPermissions(permissions, { persona: persona.id, target });
}

function mapOpencodePermissionsFor(
  target: SupportedTarget,
  permissions: ResolvedPermissions,
  persona: LoadedPersona,
): ReturnType<typeof mapOpencodePermissions> | undefined {
  if (!isOpencodeTarget(target)) {
    return undefined;
  }
  return mapOpencodePermissions(permissions, { persona: persona.id, target });
}

function collectPermissionWarnings(
  mapped: ReturnType<typeof mapClaudePermissions>,
  mappedOpencode: ReturnType<typeof mapOpencodePermissionsFor>,
  warnings: Warning[],
): void {
  if (mapped !== undefined) {
    warnings.push(...mapped.warnings);
  }
  if (mappedOpencode !== undefined) {
    warnings.push(...mappedOpencode.warnings);
  }
}

function personaDigest(sortedResources: ResolvedResource[]): string {
  return sha256Hex(
    canonicalJson(
      sortedResources.map((resource) => ({
        kind: resource.kind,
        id: resource.id,
        sha256: resource.sha256,
        fromPersona: resource.fromPersona,
      })),
    ),
  );
}

type PersonaAssembly = {
  persona: LoadedPersona;
  chain: LoadedPersona[];
  personaMode: PersonaMode | undefined;
  sortedResources: ResolvedResource[];
  resolvedHooks: ResolvedHookOutcome[];
  permissions: ResolvedPermissions;
  mapped: ReturnType<typeof mapClaudePermissions>;
  mappedOpencode: ReturnType<typeof mapOpencodePermissionsFor>;
  model: string | undefined;
  digest: string;
  warnings: Warning[];
};

/** Build the final persona record from its already-resolved parts. */
function assembleResolvedPersona(parts: PersonaAssembly): ResolvedPersona {
  const { persona, chain, personaMode, sortedResources, resolvedHooks, permissions, mapped } =
    parts;
  const { mappedOpencode, model, digest, warnings } = parts;
  return {
    id: persona.id,
    displayName: persona.displayName,
    purpose: persona.purpose,
    ...(persona.extends === undefined ? {} : { extends: persona.extends }),
    chain: chain.map((entry) => entry.id),
    ...(personaMode === undefined ? {} : { mode: personaMode }),
    rules: sortedResources.filter((resource): resource is ResolvedRule => resource.kind === 'rule'),
    mcp: sortedResources.filter((resource): resource is ResolvedMcp => resource.kind === 'mcp'),
    skills: sortedResources.filter(
      (resource): resource is ResolvedSkill => resource.kind === 'skill',
    ),
    commands: sortedResources.filter(
      (resource): resource is ResolvedCommand => resource.kind === 'command',
    ),
    hooks: resolvedHooks,
    guidance: sortedResources.filter(
      (resource): resource is ResolvedGuidance => resource.kind === 'guidance',
    ),
    resources: sortedResources,
    permissions,
    claude: {
      allow: mapped?.entries.allow ?? [],
      deny: mapped?.entries.deny ?? [],
      allowlist: mapped?.allowlist ?? false,
    },
    opencode: {
      permission: mappedOpencode?.source ?? [],
      records: mappedOpencode?.records ?? [],
    },
    ...(model === undefined ? {} : { model }),
    path: persona.path,
    digest,
    permissionDigest: permissionDigest(permissions, mapped?.allowlist ?? false),
    warnings: sortWarnings(warnings),
  };
}

function resolveOne(
  persona: LoadedPersona,
  chain: LoadedPersona[],
  byKind: ResourceMaps,
  config: Config,
  target: SupportedTarget,
  mode: RenderMode,
): ResolvedPersona {
  const model = resolveModel(chain, config, target);
  const personaMode = resolveMode(chain);
  const warnings: Warning[] = [];

  // Claude Code models one agent per file and has no primary/subagent axis, so
  // a declared mode has no representation there. The declaration is still
  // valid; dropping it silently would hide that the source asked for something
  // the target cannot do. The warning names both the persona and the target,
  // and the emitted file carries no `mode` key at all.
  warnModeIgnoredForClaude(persona, personaMode, target, warnings);

  const { resources, permissions } = collectPersonaResources(
    chain,
    byKind,
    target,
    mode,
    persona,
    warnings,
  );
  const sortedResources = sortResources([...resources.values()]);
  const resolvedHooks = carryHooks(sortedResources, target);
  // `hook` is a boundary capability, so the loss is HIGH. This is reachable only
  // in profile mode: agent mode refuses a hook reference before attribution.
  warnDroppedHooks(persona, target, resolvedHooks, warnings);

  const mapped = mapClaudePermissions(target, permissions, persona);
  const mappedOpencode = mapOpencodePermissionsFor(target, permissions, persona);
  collectPermissionWarnings(mapped, mappedOpencode, warnings);

  return assembleResolvedPersona({
    persona,
    chain,
    personaMode,
    sortedResources,
    resolvedHooks,
    permissions,
    mapped,
    mappedOpencode,
    model,
    digest: personaDigest(sortedResources),
    warnings,
  });
}

function unionAcrossPersonas<T extends { id: string; sha256: string }>(
  kind: string,
  personas: ResolvedPersona[],
  select: (persona: ResolvedPersona) => T[],
): T[] {
  const byId = new Map<string, T>();
  for (const persona of personas) {
    for (const resource of select(persona)) {
      const existing = byId.get(resource.id);
      if (existing === undefined) {
        byId.set(resource.id, resource);
        continue;
      }
      if (existing.sha256 !== resource.sha256) {
        throw conflict(`two personas disagree on ${kind}/${resource.id}`, {
          subject: resource.id,
        });
      }
    }
  }
  return [...byId.values()].sort((a, b) => compareCodepoints(a.id, b.id));
}

/**
 * Resolve every persona's composition chain into its resource set. The base
 * persona's rules, permissions and workspace resources are unioned in; the
 * stricter permission value wins; two different models are a conflict, never a
 * silent override.
 *
 * The target's mode is computed here, never chosen by a heuristic:
 *
 * - `targets.<target>.active` (or the `--persona` override) selects profile
 *   mode, makes exactly that persona live, and refuses F001 when the persona or
 *   the target's profile support is missing;
 * - otherwise the target is in agent mode and every persona is live.
 *
 * In profile mode only the live persona's artefacts and workspace resources are
 * returned, so `materialise` and the containment gate cannot emit or accept
 * another persona's resources: the isolation is structural, not a filter applied
 * later. Every persona is still resolved, so a broken declaration anywhere in
 * the source is reported; only emission is scoped to the live persona.
 */
/** Map the loader's source-level warnings onto the target's persona attribution. */
function mapSourceWarnings(source: SourceTree, target: SupportedTarget): Warning[] {
  return source.warnings.map((entry) =>
    warning({
      code: entry.code,
      persona: SOURCE_WARNING_SUBJECT,
      target,
      ...(entry.capability === undefined ? {} : { capability: entry.capability }),
      message: entry.message,
    }),
  );
}

/**
 * Defence in depth: the loader already refuses two guidance units with one id
 * and different content, but the resolver is usable with a hand-built source
 * and must never let one id mean two bodies.
 */
function assertGuidanceIds(source: SourceTree): void {
  const guidanceById = new Map<string, string>();
  for (const unit of source.guidance) {
    const digest = guidanceById.get(unit.id);
    if (digest !== undefined && digest !== unit.sha256) {
      throw conflict(`two guidance units share the id "${unit.id}" with different content`, {
        subject: unit.path,
        action: 'give one of them a different id',
      });
    }
    guidanceById.set(unit.id, unit.sha256);
  }
}

/** Defence in depth: two native guidance directories must never overlap. */
function assertNativeDirectoriesDisjoint(source: SourceTree): void {
  const nativeDirectories = source.guidance
    .filter((unit) => unit.emit === 'native' && unit.directory !== undefined)
    .map((unit) => unit.directory as string);
  const overlap = nativeDirectoryConflict(nativeDirectories);
  if (overlap !== undefined) {
    throw invalidConfig(`native guidance directories overlap: ${overlap}`, {
      subject: source.guidance.map((unit) => unit.path).join(', '),
      action:
        'give each native unit a disjoint directory; nested per-directory guidance is refused in this slice',
    });
  }
}

function assertNativeGuidanceUnit(unit: GuidanceResource): void {
  if (unit.load !== 'scoped') {
    throw invalidConfig('a native guidance unit must be load: scoped', {
      subject: unit.path,
      action: 'set load: scoped; the always-on surface is the root AGENTS.md',
    });
  }
  if (unit.directory === undefined) {
    throw invalidConfig('a native guidance unit must declare a directory', {
      subject: unit.path,
      action: 'add the repo-relative directory the native AGENTS.md is written into',
    });
  }
  const problem = guidanceDirectoryProblem(unit.directory);
  if (problem !== undefined) {
    throw invalidConfig(`invalid native guidance directory "${unit.directory}": ${problem}`, {
      subject: unit.path,
      action: 'use a disjoint, root-confined directory that is not .farna-guidance',
    });
  }
}

/** One guidance unit's own safety and emission invariants. */
function assertGuidanceUnit(unit: GuidanceResource): void {
  if (unit.safety && (unit.load !== 'always' || unit.emit !== 'router')) {
    throw invalidConfig('the safety spine must be always-on and router-emitted', {
      subject: unit.path,
      action:
        'set load: always and emit: router on a safety unit; a native file cannot be its sole carrier',
    });
  }
  if (unit.emit === 'native') {
    assertNativeGuidanceUnit(unit);
  } else if (unit.directory !== undefined) {
    throw invalidConfig('only a native guidance unit declares a directory', {
      subject: unit.path,
      action: 'remove directory, or set emit: native',
    });
  }
}

/** Defence in depth over a hand-built source: every guidance unit is checked. */
function assertGuidanceUnits(source: SourceTree): void {
  for (const unit of source.guidance) {
    assertGuidanceUnit(unit);
  }
}

/**
 * Validate the persona selection. The committed `targets.<target>.active` is
 * checked even when `--persona` overrides it (a broken config must not be masked
 * by the flag), and a present active persona must be supported and declared.
 */
function assertActiveSelection(
  target: SupportedTarget,
  configuredActive: string | undefined,
  active: string | null,
  selectionSubject: string,
  byId: ReadonlyMap<string, LoadedPersona>,
): void {
  // The committed selection is validated even when `--persona` overrides it: a
  // `targets.<target>.active` that names no persona is a broken config, and the
  // flag must not mask it. The user commits this value; a run that ignores it
  // leaves the next run (without the flag) broken with no warning here.
  if (configuredActive !== undefined && !byId.has(configuredActive)) {
    throw invalidConfig(`targets.${target}.active "${configuredActive}" names no persona`, {
      subject: CONFIG_PATH,
      action: 'declare the persona under .farna/personas/, or remove the active key',
    });
  }

  if (active === null) {
    return;
  }
  if (!targetSupportsProfile(target)) {
    throw invalidConfig(`the ${target} target does not support profile mode`, {
      subject: selectionSubject,
      action: `remove the active persona for ${target}; profile mode is supported for: ${PROFILE_TARGETS.join(', ')}`,
    });
  }
  if (!byId.has(active)) {
    throw invalidConfig(`active persona "${active}" names no persona on ${target}`, {
      subject: selectionSubject,
      action: `declare the persona under .farna/personas/ for ${target}, or choose one that exists`,
    });
  }
}

function notLivePersonas(active: string | null, resolved: ResolvedPersona[]): string[] {
  if (active === null) {
    return [];
  }
  return resolved
    .map((persona) => persona.id)
    .filter((id) => id !== active)
    .sort(compareCodepoints);
}

/**
 * Profile mode is forced only when the live persona declares a boundary
 * capability the target carries at the workspace level and nowhere else.
 */
function isProfileForced(active: string | null, resolved: ResolvedPersona[]): boolean {
  const forcingScope = active === null ? resolved : resolved.filter((p) => p.id === active);
  return forcingScope.some((persona) =>
    persona.resources.some((resource) =>
      (PROFILE_FORCING_KINDS as readonly string[]).includes(resource.kind),
    ),
  );
}

/**
 * The W109 message describes the resolved state, not the invocation: the same
 * source and config must produce the same lockfile whether the persona came from
 * `active` or from `--persona`, or `check` would report drift for an identical
 * selection.
 */
function profileByChoiceMessage(
  target: SupportedTarget,
  active: string | null,
  notLive: readonly string[],
): string {
  const activeSuffix = active === null ? '' : ` as ${active}`;
  const subject = active === null ? 'no persona' : 'the live persona';
  const verb = notLive.length === 1 ? 'is' : 'are';
  const notLiveClause = notLive.length === 0 ? '' : `, and ${notLive.join(', ')} ${verb} not live`;
  return `profile mode is active for ${target}${activeSuffix}, but ${subject} declares no capability that requires it; agent mode is the default${notLiveClause}`;
}

function profileWarnings(
  mode: RenderMode,
  forced: boolean,
  target: SupportedTarget,
  active: string | null,
  notLive: readonly string[],
): Warning[] {
  if (mode !== MODE_PROFILE || forced) {
    return [];
  }
  return [
    warning({
      code: 'W109_PROFILE_BY_CHOICE',
      persona: active ?? SOURCE_WARNING_SUBJECT,
      target,
      message: profileByChoiceMessage(target, active, notLive),
    }),
  ];
}

/**
 * Resolve every persona's composition chain into its resource set. The base
 * persona's rules, permissions and workspace resources are unioned in; the
 * stricter permission value wins; two different models are a conflict, never a
 * silent override.
 *
 * The target's mode is computed here, never chosen by a heuristic:
 *
 * - `targets.<target>.active` (or the `--persona` override) selects profile
 *   mode, makes exactly that persona live, and refuses F001 when the persona or
 *   the target's profile support is missing;
 * - otherwise the target is in agent mode and every persona is live.
 *
 * In profile mode only the live persona's artefacts and workspace resources are
 * returned, so `materialise` and the containment gate cannot emit or accept
 * another persona's resources: the isolation is structural, not a filter applied
 * later. Every persona is still resolved, so a broken declaration anywhere in
 * the source is reported; only emission is scoped to the live persona.
 */
export function resolveSource(
  source: SourceTree,
  config: Config,
  selection: SourceSelection = {},
): ResolvedSource {
  const target = configuredTarget(config);
  const configuredActive = config.targets[target]?.active;
  const requested = selection.persona ?? configuredActive;
  const mode: RenderMode = requested === undefined ? MODE_AGENT : MODE_PROFILE;
  const active = requested ?? null;
  // The subject names the thing the user must edit: the flag they passed, or
  // the config field that selected the persona.
  const selectionSubject = selection.persona !== undefined ? '--persona' : CONFIG_PATH;

  const sourceWarningsList = mapSourceWarnings(source, target);
  const byId = new Map(source.personas.map((persona) => [persona.id, persona]));

  assertGuidanceIds(source);
  assertNativeDirectoriesDisjoint(source);
  assertGuidanceUnits(source);
  assertActiveSelection(target, configuredActive, active, selectionSubject, byId);

  const byKind: ResourceMaps = {
    rules: new Map(source.rules.map((rule) => [rule.id, rule])),
    permissions: new Map(source.permissions.map((permission) => [permission.id, permission])),
    mcp: new Map(source.mcp.map((server) => [server.id, server])),
    skills: new Map(source.skills.map((skill) => [skill.id, skill])),
    commands: new Map(source.commands.map((command) => [command.id, command])),
    hooks: new Map(source.hooks.map((hook) => [hook.id, hook])),
    guidance: new Map(source.guidance.map((unit) => [unit.id, unit])),
  };
  const resolved = source.personas.map((persona) =>
    resolveOne(persona, resolveChain(persona, byId), byKind, config, target, mode),
  );
  const notLive = notLivePersonas(active, resolved);
  const forced = isProfileForced(active, resolved);
  const profileWarningList = profileWarnings(mode, forced, target, active, notLive);
  const personas = active === null ? resolved : resolved.filter((persona) => persona.id === active);
  if (active === null) {
    return {
      target,
      mode,
      active,
      notLive,
      personas,
      mcp: unionAcrossPersonas('mcp', personas, (persona) => persona.mcp),
      skills: unionAcrossPersonas('skill', personas, (persona) => persona.skills),
      commands: unionAcrossPersonas('command', personas, (persona) => persona.commands),
      hooks: unionAcrossPersonas('hook', personas, (persona) => persona.hooks),
      // Guidance is profile-only; agent mode refuses a guidance reference
      // before this point, so the union is empty rather than a leak.
      guidance: unionAcrossPersonas('guidance', personas, (persona) => persona.guidance),
      warnings: sortWarnings([
        ...sourceWarningsList,
        ...personas.flatMap((persona) => persona.warnings),
      ]),
    };
  }
  const live = personas[0];
  if (personas.length !== 1 || live === undefined) {
    // Defensive: `active` was proven to name a persona above. Reaching here
    // means the source changed under the resolver, which must never be guessed.
    throw invalidConfig(`active persona "${active}" did not resolve to exactly one live persona`, {
      subject: selectionSubject,
    });
  }
  return {
    target,
    mode,
    active,
    notLive,
    personas,
    // Profile mode: the live persona's own resources, never a union across the
    // personas that are not live. Anything else would leak a resource the
    // workspace owner never declared.
    mcp: live.mcp,
    skills: live.skills,
    commands: live.commands,
    hooks: live.hooks,
    guidance: live.guidance,
    // Every resolved persona's source-derived warnings, not only the live
    // persona's: a warning carries its own `persona` and describes a
    // declaration that was validated, so dropping a non-live persona's W101 or
    // W112 would hide a real loss from the run that resolved it. The lockfile
    // records the same set, scoped by persona.
    warnings: sortWarnings([
      ...sourceWarningsList,
      ...resolved.flatMap((persona) => persona.warnings),
      ...profileWarningList,
    ]),
  };
}

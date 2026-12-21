import {
  type ResolvedGuidance,
  type ResolvedPersona,
  type ResolvedSource,
  resolveSource,
} from '../../compose/resolve.js';
import { loadConfig } from '../../config/load.js';
import type { Config } from '../../config/schema.js';
import { configuredTargets } from '../../config/targets.js';
import {
  CONFIG_PATH,
  GUIDANCE_ALWAYS_MAX_BYTES,
  GUIDANCE_ROOT_FILE,
  guidanceNativePath,
  guidanceOutputPath,
  type PersonaMode,
  type RenderMode,
  type ResourceKind,
  ROOT_DIR,
  type SupportedTarget,
} from '../../core/constants.js';
import { invalidConfig } from '../../core/errors.js';
import { assertGuidanceCeiling, explainGuidance, renderGuidanceRoot } from '../../guidance/emit.js';
import { resolveExplainPath, type ScopeMatch, scopeEntryProblem } from '../../guidance/scope.js';
import type { LockSource } from '../../lock/lockfile.js';
import {
  type StrictOutcome,
  sortWarnings,
  strictOutcome,
  type Warning,
} from '../../report/warnings.js';
import { loadSource, type SourceTree } from '../../source/load.js';
import {
  assertBundleHarnessConfigured,
  assertBundleMatchesResolvedSource,
  type BundleIdentity,
  resolveSourceContext,
  type SourceCommandOptions,
} from '../../source/remote.js';

/** One resolved resource with the attribution `doctor` prints. */
export type DoctorResource = {
  kind: ResourceKind;
  id: string;
  path: string;
  fromPersona: string;
  /** 0 for the persona itself, 1 for its immediate base, and so on. */
  rank: number;
};

export type DoctorPersona = {
  id: string;
  displayName: string;
  purpose: string;
  /** The composition chain, base first. */
  chain: string[];
  mode: PersonaMode | null;
  model: string | null;
  resources: DoctorResource[];
};

/** One resolved guidance unit as `doctor` reports it. */
export type DoctorGuidance = {
  id: string;
  displayName: string;
  load: 'always' | 'scoped';
  emit: 'router' | 'native';
  /** The directory a native unit writes into; absent for a router unit. */
  directory?: string | undefined;
  scope: string[];
  safety: boolean;
  fromPersona: string;
  /** The source path under `.farna/resources/guidance/`. */
  path: string;
  /** The emitted path: the root file, the scoped file, or the native file. */
  output: string;
  digest: string;
};

/** One unit's selector result for `doctor --explain`. */
export type DoctorExplainUnit = DoctorGuidance & {
  selected: boolean;
  scopes: ScopeMatch[];
  /** For a native unit, whether the explained path is inside its directory. */
  directoryMatch?: boolean;
};

export type DoctorExplainTarget = {
  target: SupportedTarget;
  mode: RenderMode;
  activePersona: string | null;
  units: DoctorExplainUnit[];
};

export type DoctorExplain = {
  /** The repo-relative, `/`-normalised path that was explained. */
  path: string;
  targets: DoctorExplainTarget[];
};

/**
 * One validation this run performed. `doctor` fails at the first error, so a
 * check appears here only when it ran and did not fail; a report never claims
 * a check it did not reach.
 */
export type DoctorCheck = {
  name: string;
  detail: string;
};

/** One configured target's validation. */
export type DoctorTargetResult = {
  target: SupportedTarget;
  mode: RenderMode;
  activePersona: string | null;
  notLive: string[];
  counts: {
    /** Personas declared in the source, live or not. */
    personas: number;
    /** Personas this target emits in the selected mode. */
    live: number;
    resourceReferences: number;
    modelClasses: number;
    warnings: number;
  };
  checks: DoctorCheck[];
  personas: DoctorPersona[];
  /** The live persona's resolved guidance, canonically ordered. Empty in agent mode. */
  guidance: DoctorGuidance[];
};

export type DoctorResult = {
  ok: boolean;
  configPath: string;
  /** The source record used for this validation. */
  source: LockSource;
  /** One entry per configured target, in target-id order. */
  targets: DoctorTargetResult[];
  /** Present only when `--explain <path>` was passed. */
  explain?: DoctorExplain;
  warnings: Warning[];
  /** The `--strict` outcome: any warning is a failure when strict was requested. */
  strict: StrictOutcome;
};

/** The emitted path for one unit: native directory, scoped file, or the root. */
function guidanceOutputOf(unit: ResolvedGuidance): string {
  if (unit.emit === 'native' && unit.directory !== undefined) {
    return guidanceNativePath(unit.directory);
  }
  if (unit.load === 'scoped') {
    return guidanceOutputPath(unit.id);
  }
  return GUIDANCE_ROOT_FILE;
}

function doctorGuidanceUnit(unit: ResolvedGuidance): DoctorGuidance {
  const output = guidanceOutputOf(unit);
  return {
    id: unit.id,
    displayName: unit.displayName,
    load: unit.load,
    emit: unit.emit,
    ...(unit.directory === undefined ? {} : { directory: unit.directory }),
    scope: unit.scope,
    safety: unit.safety,
    fromPersona: unit.fromPersona,
    path: unit.path,
    output,
    digest: unit.digest,
  };
}

function doctorGuidance(source: ResolvedSource): DoctorGuidance[] {
  return source.guidance.map(doctorGuidanceUnit);
}

function doctorPersona(persona: ResolvedPersona): DoctorPersona {
  return {
    id: persona.id,
    displayName: persona.displayName,
    purpose: persona.purpose,
    chain: persona.chain,
    mode: persona.mode ?? null,
    model: persona.model ?? null,
    resources: persona.resources.map((resource) => ({
      kind: resource.kind,
      id: resource.id,
      path: resource.path,
      fromPersona: resource.fromPersona,
      // Depth from the reported persona: its own resources are rank 0, an
      // immediate base's are rank 1, and so on.
      rank: persona.chain.length - 1 - persona.chain.indexOf(resource.fromPersona),
    })),
  };
}

function guidanceChecks(source: ResolvedSource, config: Config): DoctorCheck[] {
  const always = source.guidance.filter((unit) => unit.load === 'always');
  const scoped = source.guidance.filter((unit) => unit.load === 'scoped');
  const native = scoped.filter((unit) => unit.emit === 'native');
  const globs = scoped.flatMap((unit) => unit.scope);
  for (const unit of source.guidance) {
    for (const entry of unit.scope) {
      const problem = scopeEntryProblem(entry);
      if (problem !== undefined) {
        throw invalidConfig(`invalid guidance scope "${entry}": ${problem}`, {
          subject: unit.path,
          action:
            'use a repo-relative glob; absolute paths, "..", drive letters, UNC paths and backslashes are refused',
        });
      }
    }
    if (
      unit.safety &&
      (unit.load !== 'always' || unit.emit !== 'router' || unit.scope.length > 0)
    ) {
      throw invalidConfig('the safety spine must be always-on and router-emitted', {
        subject: unit.path,
        action:
          'set load: always and emit: router and remove scope from a safety unit; a native file cannot be its sole carrier',
      });
    }
  }
  // Directory grammar and nesting are validated by the loader; doctor states the
  // count so the check is visible in the report.
  const directories = native
    .map((unit) => unit.directory)
    .filter((directory): directory is string => directory !== undefined);
  // The ceiling is enforced here and in emission, so doctor reports the same
  // refusal generate would produce.
  assertGuidanceCeiling(source);
  const bytes = Buffer.byteLength(renderGuidanceRoot(source), 'utf8');
  const safety = always.filter((unit) => unit.safety);
  const userOwned = config.guidance?.userOwned ?? [];
  return [
    {
      name: 'guidance units',
      detail: `${source.guidance.length} resolved (${always.length} always, ${scoped.length} scoped, ${native.length} native)`,
    },
    {
      name: 'guidance scope grammar',
      detail: `${globs.length} repo-relative glob(s), root-confined`,
    },
    {
      name: 'guidance native directories',
      detail: `${directories.length} disjoint repo-relative director${directories.length === 1 ? 'y' : 'ies'}`,
    },
    {
      name: 'guidance user-owned files',
      detail: `${userOwned.length} declared AGENTS.md file(s)`,
    },
    {
      name: 'guidance safety spine',
      detail: `${safety.length} always-on safety unit(s)`,
    },
    {
      name: 'guidance always-on ceiling',
      detail: `${bytes} / ${GUIDANCE_ALWAYS_MAX_BYTES} bytes`,
    },
  ];
}

/**
 * Validate a `.farna` source without rendering or writing.
 *
 * The read → resolve half of `prepareRender` is reused wholesale: the config
 * loader, the source loader and the resolver are the same ones `generate` and
 * `check` run, so `doctor` cannot accept a source they refuse. Only the
 * materialise → render → verify half is skipped, because a report that renders
 * bytes would need the renderer and could mask a source error behind a render
 * error.
 *
 * A failure throws the loader's or resolver's own `FarnaError`, so the exit
 * code and the code are the ones `generate` would produce for the same source.
 */
function doctorTarget(
  tree: SourceTree,
  config: Config,
  target: SupportedTarget,
  expectedBundle?: BundleIdentity,
): { result: DoctorTargetResult; warnings: Warning[]; source: ResolvedSource } {
  // Resolve the target through a config scoped to that one id, so the loop is
  // genuinely per target rather than reusing the run's first target.
  const scoped: Config = { ...config, targets: { [target]: config.targets[target] ?? {} } };
  const source = resolveSource(tree, scoped);
  if (expectedBundle !== undefined && target === expectedBundle.harness) {
    assertBundleMatchesResolvedSource(expectedBundle, source);
  }

  const modelClasses = Object.keys(config.models ?? {}).length;
  const personas = source.personas.map(doctorPersona);
  const resourceReferences = personas.reduce(
    (total, persona) => total + persona.resources.length,
    0,
  );
  const categories = new Set<string>();
  let patterns = 0;
  for (const persona of source.personas) {
    for (const key of Object.keys(persona.permissions.values)) {
      categories.add(key);
    }
    for (const bucket of Object.values(persona.permissions.patterns)) {
      patterns += Object.keys(bucket).length;
    }
  }

  const modeDetail =
    source.mode === 'profile'
      ? `${source.target}, profile mode, active ${source.active ?? '<none>'}`
      : `${source.target}, agent mode, every persona live`;

  return {
    result: {
      target: source.target,
      mode: source.mode,
      activePersona: source.active,
      notLive: source.notLive,
      counts: {
        personas: tree.personas.length,
        live: source.personas.length,
        resourceReferences,
        modelClasses,
        warnings: source.warnings.length,
      },
      checks: [
        { name: 'config schema', detail: CONFIG_PATH },
        { name: 'source tree and paths', detail: ROOT_DIR },
        {
          name: 'personas and extends chains',
          detail: `${tree.personas.length} persona(s) resolved, no cycle`,
        },
        {
          name: 'resource references',
          detail: `${resourceReferences} reference(s) across ${source.personas.length} live persona(s)`,
        },
        {
          name: 'model map',
          detail:
            modelClasses === 0
              ? 'no model class declared'
              : `${modelClasses} model class(es) resolve for ${source.target}`,
        },
        { name: 'target and profile mode', detail: modeDetail },
        {
          name: 'permission categories and patterns',
          detail: `${categories.size} categor(ies), ${patterns} pattern(s)`,
        },
        {
          name: 'secret references',
          detail: 'MCP credential fields are fromEnv or header references only',
        },
        ...(tree.guidance.length > 0 ? guidanceChecks(source, config) : []),
      ],
      personas,
      guidance: doctorGuidance(source),
    },
    warnings: source.warnings,
    source,
  };
}

/**
 * Validate a `.farna` source without rendering or writing, for every configured
 * target.
 *
 * The read → resolve half of `prepareRender` is reused wholesale: the config
 * loader, the source loader and the resolver are the same ones `generate` and
 * `check` run, so `doctor` cannot accept a source they refuse. Only the
 * materialise → render → verify half is skipped, because a report that renders
 * bytes would need the renderer and could mask a source error behind a render
 * error.
 *
 * A failure throws the loader's or resolver's own `FarnaError`, so the exit
 * code and the code are the ones `generate` would produce for the same source.
 */
export type DoctorOptions = SourceCommandOptions & {
  /**
   * Explain one repo-relative path: print the resolved guidance set and, for
   * every scoped unit, each scope's selector result. The matcher is the one
   * emission and the router use, so this answer cannot disagree with a run.
   */
  explain?: string;
  /** Fail (exit 1) when the source produces any warning. */
  strict?: boolean;
};

/**
 * A guidance unit present in the source but referenced by no persona is dead
 * text: nothing would emit it, and a typo in a reference would silently drop a
 * unit. `doctor` refuses it rather than letting it sit invisible.
 */
function assertNoOrphanGuidance(tree: SourceTree): void {
  if (tree.guidance.length === 0) {
    return;
  }
  const referenced = new Set<string>();
  for (const persona of tree.personas) {
    for (const ref of persona.resources) {
      if (ref.startsWith('guidance/')) {
        referenced.add(ref.slice('guidance/'.length));
      }
    }
  }
  for (const unit of tree.guidance) {
    if (referenced.has(unit.id)) {
      continue;
    }
    throw invalidConfig(`guidance/${unit.id} is declared but no persona references it`, {
      subject: unit.path,
      action: `add "guidance/${unit.id}" to a persona's resources, or remove the file`,
    });
  }
}

export async function runDoctor(
  repoRoot: string,
  options: DoctorOptions = {},
): Promise<DoctorResult> {
  const context = await resolveSourceContext(options);
  try {
    return await executeDoctor(repoRoot, options, context);
  } finally {
    await context.cleanup();
  }
}

async function executeDoctor(
  repoRoot: string,
  options: DoctorOptions,
  context: Awaited<ReturnType<typeof resolveSourceContext>>,
): Promise<DoctorResult> {
  const sourceRoot = context.sourceRoot ?? repoRoot;
  const config = await loadConfig(sourceRoot);
  const tree = await loadSource(sourceRoot);
  assertNoOrphanGuidance(tree);
  const configured = configuredTargets(config);
  if (context.bundle !== undefined) {
    assertBundleHarnessConfigured(context.bundle, configured);
  }

  const targets: DoctorTargetResult[] = [];
  const warnings: Warning[] = [];
  const resolved: Array<{ result: DoctorTargetResult; source: ResolvedSource }> = [];
  for (const target of configured) {
    const validated = doctorTarget(tree, config, target, context.bundle);
    targets.push(validated.result);
    resolved.push({ result: validated.result, source: validated.source });
    warnings.push(...validated.warnings);
  }

  let explain: DoctorExplain | undefined;
  if (options.explain !== undefined) {
    const path = await resolveExplainPath(repoRoot, options.explain);
    explain = {
      path,
      targets: resolved.map(({ result, source }) => ({
        target: result.target,
        mode: result.mode,
        activePersona: result.activePersona,
        units: explainGuidance(source.guidance, path).map((selector) => ({
          ...doctorGuidanceUnit(selector.unit),
          selected: selector.selected,
          scopes: selector.scopes,
          ...(selector.directoryMatch === undefined
            ? {}
            : { directoryMatch: selector.directoryMatch }),
        })),
      })),
    };
  }

  const sorted = sortWarnings(warnings);
  const strict = strictOutcome(options.strict === true, sorted);
  return {
    ok: !strict.failed,
    configPath: CONFIG_PATH,
    source: context.source,
    targets,
    ...(explain === undefined ? {} : { explain }),
    warnings: sorted,
    strict,
  };
}

import { LOCK_PATH, type RenderMode } from '../../core/constants.js';
import { driftRefused, FarnaError } from '../../core/errors.js';
import { decodeUtf8 } from '../../core/fs.js';
import { compareCodepoints } from '../../core/json.js';
import {
  entryKey,
  type LockFileEntry,
  type Lockfile,
  type LockSource,
  lockfileFiles,
  lockfileTargetOf,
  readLockfile,
} from '../../lock/lockfile.js';
import {
  type CommitOperations,
  commitFiles,
  type FileStatus,
  inspectManagedTarget,
  type ManagedTarget,
} from '../../render/commit.js';
import { withGenerateLock } from '../../render/generate-lock.js';
import { planOrphans, removeOrphans } from '../../render/orphans.js';
import type { RenderTarget } from '../../render/port.js';
import { type PreparedRender, prepareRender } from '../../render/prepare.js';
import { mergeRegionText, regionEntryKey, regionIdOf } from '../../render/region.js';
import { mergeStructuredText, structuredOwnedKeys } from '../../render/structured.js';
import { type StrictOutcome, strictOutcome, type Warning } from '../../report/warnings.js';
import { resolveSourceContext, type SourceCommandOptions } from '../../source/remote.js';

export type GenerateOptions = SourceCommandOptions & {
  cwd: string;
  dryRun: boolean;
  /** The `--persona` override. It selects profile mode and wins over the config. */
  persona?: string;
  /**
   * Fail closed when the source produces any warning: nothing is written and
   * the command exits 1, with the warnings still reported.
   */
  strict?: boolean;
  /**
   * Take ownership of every existing planned managed output. Required when the
   * lockfile is absent and a planned output exists: without it the tool cannot
   * tell its own render from a file the user wrote.
   */
  adopt?: boolean;
  /**
   * The filesystem seam the commit uses. Production never sets it; a failure
   * test injects a rename or write failure to prove the recovery path.
   */
  commitOperations?: Partial<CommitOperations>;
};

export type OrphanStatus = 'removed' | 'would-remove' | 'updated' | 'would-update' | 'missing';

export type GenerateFileStatus = {
  path: string;
  /** `refused` means `--strict` found a warning and nothing was written. */
  status: FileStatus | 'would-write' | 'refused';
};
export type GenerateOrphan = { path: string; status: OrphanStatus };

/** One configured target's plan and outcome. */
export type GenerateTargetResult = {
  target: string;
  mode: RenderMode;
  activePersona: string | null;
  /** Personas resolved but not live. Empty in agent mode. */
  notLive: string[];
  personas: string[];
  files: GenerateFileStatus[];
  /**
   * Recorded paths this target no longer produces. A whole file is removed; a
   * structured file that still carries user keys is updated in place (its
   * owned key deleted) and the record dropped.
   */
  removed: GenerateOrphan[];
};

export type GenerateResult = {
  ok: boolean;
  dryRun: boolean;
  /** The source record written to the lockfile and reported in --json. */
  source: LockSource;
  /** Paths taken over by `--adopt` (or, in a dry run, that would be). */
  adopted: string[];
  /** One entry per configured target, in target-id order. */
  targets: GenerateTargetResult[];
  /**
   * Run-level managed paths outside any target (the lockfile), and any recorded
   * path whose target is no longer configured.
   */
  files: GenerateFileStatus[];
  removed: GenerateOrphan[];
  warnings: Warning[];
  /** The `--strict` outcome: a warning fails the run and writes nothing. */
  strict: StrictOutcome;
};

/**
 * What the committed lockfile proves this tool wrote. `keys` holds every
 * recorded entry key (a path, or `path#region:<id>` for a region) plus the
 * lockfile itself, which is always owned and never records itself; `entries`
 * excludes it. A present but unreadable lockfile is a typed error from
 * `readLockfile`, never an empty record set: treating it as absent skipped
 * orphan removal and rewrote a lockfile that had forgotten every earlier path.
 */
type RecordedState = {
  lockfile: Lockfile | undefined;
  keys: Set<string>;
  entries: readonly LockFileEntry[];
};

async function recordedState(cwd: string): Promise<RecordedState> {
  const lockfile = await readLockfile(cwd);
  const entries = lockfileFiles(lockfile);
  return {
    lockfile,
    keys: new Set([LOCK_PATH, ...entries.map((file) => entryKey(file))]),
    entries,
  };
}

/**
 * Assemble the per-target report from the run's flat status lists. A planned
 * path belongs to the target that produced it; the lockfile and any orphan
 * whose recording target is no longer configured stay run-level.
 */
function assembleResult(
  prepared: PreparedRender,
  lockfile: Lockfile | undefined,
  files: readonly GenerateFileStatus[],
  removed: readonly GenerateOrphan[],
  adopted: readonly string[],
  dryRun: boolean,
  strict: StrictOutcome,
): GenerateResult {
  const targets: GenerateTargetResult[] = prepared.targets.map((target) => {
    const paths = new Set(target.files.map((file) => file.path));
    return {
      target: target.source.target,
      mode: target.source.mode,
      activePersona: target.source.active,
      notLive: target.source.notLive,
      personas: target.source.personas.map((persona) => persona.id),
      files: files.filter((file) => paths.has(file.path)),
      removed: [],
    };
  });
  const owned = new Set(
    prepared.targets.flatMap((target) => target.files.map((file) => file.path)),
  );
  const runRemoved: GenerateOrphan[] = [];
  for (const entry of removed) {
    const owner = lockfileTargetOf(lockfile, entry.path);
    const bucket = targets.find((target) => target.target === owner);
    if (bucket === undefined) {
      runRemoved.push(entry);
    } else {
      bucket.removed.push(entry);
    }
  }
  return {
    ok: true,
    dryRun,
    source: prepared.source,
    adopted: [...adopted],
    targets,
    files: files.filter((file) => !owned.has(file.path)),
    removed: runRemoved,
    warnings: prepared.warnings,
    strict,
  };
}

/**
 * The result of a `--strict` run that found a warning before any write. Every
 * planned path is reported as `refused` and the tree is untouched: the gate
 * runs immediately after the verified render and before the lockfile is read or
 * an orphan is removed, so there is no partial update to describe.
 */
function refusedResult(
  prepared: PreparedRender,
  strict: StrictOutcome,
  dryRun: boolean,
): GenerateResult {
  return {
    ok: false,
    dryRun,
    source: prepared.source,
    adopted: [],
    targets: prepared.targets.map((target) => ({
      target: target.source.target,
      mode: target.source.mode,
      activePersona: target.source.active,
      notLive: target.source.notLive,
      personas: target.source.personas.map((persona) => persona.id),
      files: target.files.map((file) => ({ path: file.path, status: 'refused' as const })),
      removed: [],
    })),
    files: [{ path: LOCK_PATH, status: 'refused' }],
    removed: [],
    warnings: prepared.warnings,
    strict,
  };
}

/** The planned managed outputs that already exist on disk. */
function existingOutputs(
  files: PreparedRender['files'],
  inspected: Map<string, ManagedTarget>,
): string[] {
  return files
    .filter((file) => file.path !== LOCK_PATH)
    .filter((file) => inspected.get(file.path)?.existing !== undefined)
    .map((file) => file.path)
    .sort(compareCodepoints);
}

/**
 * A missing lockfile with outputs already on disk is not proof of ownership.
 * The tool cannot tell its own earlier render from a file the user wrote, so it
 * refuses and asks for an explicit `--adopt` rather than guessing from names.
 */
function lockfileMissing(existing: readonly string[]): FarnaError {
  return driftRefused(
    `refusing to continue: ${LOCK_PATH} is missing but ${existing.length} managed output(s) from this plan already exist (${existing.join(', ')})`,
    {
      ...(existing[0] === undefined ? {} : { subject: existing[0] }),
      action:
        'run generate --adopt to take ownership of every existing managed output; a file not in the plan is never adopted or removed',
    },
  );
}

/** Resolve every planned target to its current bytes, or `undefined` when absent. */
async function inspectPlan(
  cwd: string,
  files: PreparedRender['files'],
): Promise<Map<string, ManagedTarget>> {
  const inspected = new Map<string, ManagedTarget>();
  for (const file of files) {
    // Plan order is observable: when a directory is unreadable, the first
    // planned path is the one the refusal names (tests/unit/fs-errors.test.ts).
    inspected.set(file.path, await inspectManagedTarget(cwd, file.path)); // NOSONAR typescript:S9382 — plan order decides which unreadable path the refusal names
  }
  return inspected;
}

/**
 * Refuse an unrecorded path this tool cannot prove it owns, unless its bytes are
 * exactly what this run would write or the caller explicitly adopted it.
 *
 * An unrecorded path is adoptable when it already holds the fresh render: that
 * is the recovery path after a deleted lockfile, where the outputs are this
 * tool's own and only the record was lost. An unrecorded path that differs is
 * refused (F007) unless `--adopt` was passed, because taking it over would
 * destroy bytes this tool did not write.
 *
 * A region file is judged by its entry key and never by a whole-byte
 * comparison: the file legitimately carries the user's bytes around the region,
 * so it can never equal a fresh render, and a marker is not proof this tool
 * wrote it. An existing unrecorded region file is refused unless `--adopt` was
 * passed, even when its body already matches.
 */
export function assertOwnership(
  files: PreparedRender['files'],
  inspected: Map<string, ManagedTarget>,
  recorded: ReadonlySet<string>,
  adopt: boolean,
): void {
  if (adopt) {
    return;
  }
  for (const file of files) {
    const current = inspected.get(file.path)?.existing;
    if (current === undefined || recorded.has(entryKey(file))) {
      continue;
    }
    if (file.shape === 'region' && file.regionId !== undefined) {
      throw driftRefused(
        `refusing to write region "${file.regionId}" in ${file.path}: the file exists but is not recorded in the committed lockfile`,
        {
          subject: file.path,
          action:
            'run generate --adopt to take ownership of the existing managed output, or move it aside deliberately',
        },
      );
    }
    if (!current.equals(Buffer.from(file.bytes, 'utf8'))) {
      throw driftRefused(
        `refusing to overwrite ${file.path}: it exists but is not recorded in the committed lockfile and its bytes differ from a fresh render`,
        {
          subject: file.path,
          action:
            'run generate --adopt to take ownership of the existing managed output, or move it aside deliberately',
        },
      );
    }
  }
}

/**
 * The bytes this run will write for a structured or region file: the owned keys
 * or the region body merged into the user's document **in place**, preserving
 * every other byte including comments, whitespace, a leading BOM and a missing
 * final newline.
 *
 * The merge applies to an entry in the committed lockfile and, with `--adopt`,
 * to an existing planned file the lockfile does not record. Any other file is
 * either absent (the fresh render is written) or was refused by
 * `assertOwnership`.
 */
export function mergePlannedFiles(
  files: PreparedRender['files'],
  inspected: Map<string, ManagedTarget>,
  recorded: ReadonlySet<string>,
  adopt: boolean,
): Array<{ path: string; bytes: string }> {
  return files.map((file) => {
    const existing = inspected.get(file.path)?.existing;
    if (file.shape === 'region') {
      const regionId = file.regionId ?? regionIdOf(file.path);
      if (regionId === undefined) {
        throw driftRefused(`refusing to merge ${file.path}: the planned entry names no region id`, {
          subject: file.path,
          action:
            'delete the lockfile and re-run generate; a region entry is derived from the source',
        });
      }
      return {
        path: file.path,
        bytes: mergeRegionText(
          existing === undefined ? undefined : decodeUtf8(existing, file.path),
          regionId,
          file.bytes,
          file.path,
          { owned: recorded.has(regionEntryKey(file.path, regionId)), adopt },
        ),
      };
    }
    const ownedKeys = structuredOwnedKeys(file.path);
    const owned = recorded.has(entryKey(file)) || adopt;
    if (ownedKeys === undefined || existing === undefined || !owned) {
      return { path: file.path, bytes: file.bytes };
    }
    return {
      path: file.path,
      bytes: mergeStructuredText(decodeUtf8(existing, file.path), file.bytes, ownedKeys, file.path),
    };
  });
}

/**
 * Re-throw a commit failure with the removals this run already made named. The
 * commit's own message ("nothing was written") is true of the commit and false
 * of the run: the orphan removal happened first, so the tree is partially
 * updated and the reader must be told which paths are gone.
 */
function commitFailure(
  error: unknown,
  removed: readonly { path: string; status: 'removed' | 'updated' | 'missing' }[],
): unknown {
  const paths = removed.filter((entry) => entry.status === 'removed').map((entry) => entry.path);
  const updated = removed.filter((entry) => entry.status === 'updated').map((entry) => entry.path);
  if (!(error instanceof FarnaError) || (paths.length === 0 && updated.length === 0)) {
    return error;
  }
  const details: string[] = [];
  if (paths.length > 0) {
    details.push(`this run already removed ${paths.length} recorded path(s) (${paths.join(', ')})`);
  }
  if (updated.length > 0) {
    details.push(
      `this run already updated ${updated.length} recorded path(s) (${updated.join(', ')})`,
    );
  }
  return new FarnaError(
    error.code,
    `${error.message}; ${details.join('; ')} before the write failed, so the tree is partially updated`,
    {
      ...(error.subject === undefined ? {} : { subject: error.subject }),
      action:
        're-run generate after fixing the filesystem; the lockfile still records the affected paths',
      cause: error,
    },
  );
}

/**
 * Render the source tree, verify containment, then write the verified set.
 * In dry-run mode nothing is written, and every path is compared with the
 * working tree so the plan distinguishes `unchanged` from `would-write`.
 *
 * The whole read → plan → remove → commit sequence runs under an exclusive
 * `.farna/.generate.lock` directory, so two concurrent runs cannot each plan
 * from the same lockfile and delete each other's output.
 *
 * Ownership is explicit, never inferred from a file name. When the lockfile is
 * absent and a planned output already exists, this refuses (`F007`) and names
 * `generate --adopt`; `check` refuses the same tree and never adopts. With
 * `--adopt` every existing planned managed output is taken over: `opencode.jsonc`
 * keeps the user's other keys (only the owned `mcp` key is merged), every other
 * planned file is overwritten with the fresh render, and the lockfile records
 * the result. A file not in the plan is neither adopted nor removed.
 *
 * A recorded path the new plan no longer produces is an orphan (a persona
 * switch, a removed resource). It is preflighted with the same rigour and
 * removed before the new set is committed. Removing before the commit means a
 * failed commit leaves the tree visibly missing the old artefacts, which
 * `check` reports; writing first would leave an unrecorded orphan behind, which
 * nothing could ever find again. Only a recorded regular file in a managed
 * location whose bytes still match its recorded digest is removed; a symlink,
 * a directory, an edited file or an unrecorded user file is never touched.
 */
export async function runGenerate(
  options: GenerateOptions,
  renderer: RenderTarget,
): Promise<GenerateResult> {
  const adopt = options.adopt === true;
  const context = await resolveSourceContext(options);
  try {
    return await withGenerateLock(options.cwd, async () => {
      const prepared = await prepareRender(options.cwd, renderer, {
        ...(options.persona === undefined ? {} : { persona: options.persona }),
        ...(context.sourceRoot === undefined ? {} : { sourceRoot: context.sourceRoot }),
        ...(context.bundle === undefined ? {} : { expectedBundle: context.bundle }),
        source: context.source,
      });
      const strict = strictOutcome(options.strict === true, prepared.warnings);
      // `--strict` fails closed before the lockfile is read, an orphan is
      // removed or the first byte is written, so a warning cannot leave a
      // partially updated tree.
      if (strict.failed) {
        return refusedResult(prepared, strict, options.dryRun);
      }
      const recorded = await recordedState(options.cwd);
      const inspected = await inspectPlan(options.cwd, prepared.files);
      const existing = existingOutputs(prepared.files, inspected);
      if (recorded.lockfile === undefined && existing.length > 0 && !adopt) {
        throw lockfileMissing(existing);
      }
      assertOwnership(prepared.files, inspected, recorded.keys, adopt);
      // Adoption is keyed like every other recorded-set comparison: a region file
      // recorded as `path#region:<id>` is not adopted merely because its path is
      // new to the plan.
      const plannedKeys = new Map(prepared.files.map((file) => [file.path, entryKey(file)]));
      const adopted = existing.filter((path) => {
        const key = plannedKeys.get(path);
        return key === undefined || !recorded.keys.has(key);
      });
      const expected = new Set(prepared.files.map((file) => entryKey(file)));
      const orphans = await planOrphans(options.cwd, recorded.entries, expected);
      const planned = mergePlannedFiles(prepared.files, inspected, recorded.keys, adopt);

      if (options.dryRun) {
        const files: GenerateFileStatus[] = [];
        for (const file of planned) {
          // Compare bytes: decoded text can collapse an invalid byte and a genuine
          // U+FFFD to the same string, reporting "unchanged" for a file that needs
          // repair.
          const current = inspected.get(file.path)?.existing;
          const matches = current?.equals(Buffer.from(file.bytes, 'utf8')) === true;
          files.push({
            path: file.path,
            status: matches ? 'unchanged' : 'would-write',
          });
        }
        return assembleResult(
          prepared,
          recorded.lockfile,
          files,
          orphans.map((orphan) => ({
            path: orphan.entry.path,
            status:
              orphan.action === 'remove' ? ('would-remove' as const) : ('would-update' as const),
          })),
          adopted,
          true,
          strict,
        );
      }

      const removed = await removeOrphans(options.cwd, orphans);
      let committed: Awaited<ReturnType<typeof commitFiles>>;
      try {
        committed = await commitFiles(options.cwd, planned, options.commitOperations ?? {});
      } catch (error) {
        throw commitFailure(error, removed);
      }
      return assembleResult(
        prepared,
        recorded.lockfile,
        committed.statuses,
        removed.toSorted((a, b) => compareCodepoints(a.path, b.path)),
        adopted,
        false,
        strict,
      );
    });
  } finally {
    await context.cleanup();
  }
}

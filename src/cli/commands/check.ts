import { join } from 'node:path';
import type { ResolvedGuidance } from '../../compose/resolve.js';
import { loadConfig } from '../../config/load.js';
import {
  DRIFT_CODE,
  EXIT,
  guidanceNativePath,
  LOCK_PATH,
  MANAGED_FILE_MAX_BYTES,
  MODE_PROFILE,
  OUTSIDE_OWNERSHIP_CODE,
  type RenderMode,
  ROOT_DIR,
} from '../../core/constants.js';
import { FarnaError } from '../../core/errors.js';
import { decodeUtf8, readBoundedBytes } from '../../core/fs.js';
import { compareCodepoints } from '../../core/json.js';
import { assertRealDirectory, containedTarget, lstatOrUndefined } from '../../core/paths.js';
import {
  computeProfileTreeSha,
  type GuidanceInventoryIssue,
  inventoryGuidanceTree,
} from '../../guidance/inventory.js';
import {
  entryKey,
  type LockFileEntry,
  type Lockfile,
  type LockGuidance,
  type LockSource,
  type RenderedFile,
  readLockfile,
} from '../../lock/lockfile.js';
import { verifyRendererIdentity } from '../../render/identity.js';
import type { RenderTarget } from '../../render/port.js';
import { type PreparedRender, type PreparedTarget, prepareRender } from '../../render/prepare.js';
import {
  normaliseRegionBody,
  parseManagedRegionBytes,
  regionBody,
  regionIdOf,
} from '../../render/region.js';
import { findGuidanceTreeExtras, findSkillTreeExtras } from '../../render/root-cleanliness.js';
import {
  canonicalOwnedSubset,
  parseStructuredDocument,
  structuredOwnedKeys,
} from '../../render/structured.js';
import { type StrictOutcome, strictOutcome, type Warning } from '../../report/warnings.js';
import { resolveSourceContext, type SourceCommandOptions } from '../../source/remote.js';

export type DriftKind = 'missing' | 'modified' | 'unexpected';

export type DriftItem = {
  /** `F007_DRIFT` for our own byte, `W107_OUTSIDE_OWNERSHIP` for something we do not own. */
  code: typeof DRIFT_CODE | typeof OUTSIDE_OWNERSHIP_CODE;
  path: string;
  kind: DriftKind;
  detail: string;
};

export type CheckOptions = SourceCommandOptions & {
  /** The `--persona` override. It selects profile mode and wins over the config. */
  persona?: string;
  /** Exit 1 when the source produces any warning, even with no drift. */
  strict?: boolean;
};

/** One configured target's comparison. */
export type CheckTargetResult = {
  target: string;
  mode: RenderMode;
  activePersona: string | null;
  /** Personas resolved but not live. Empty in agent mode. */
  notLive: string[];
  checked: string[];
  drift: DriftItem[];
};

/**
 * A run-level path that was deliberately not compared. It is neither a match
 * nor drift: a version 1 lockfile is left alone until the next `generate`
 * upgrades it, so calling it "checked" would claim a comparison that never ran.
 */
export type PendingItem = {
  path: string;
  detail: string;
};

export type CheckResult = {
  ok: boolean;
  exitCode: 0 | typeof EXIT.drift;
  /** The source record used for this check. */
  source: LockSource;
  /** One entry per configured target, in target-id order. */
  targets: CheckTargetResult[];
  /**
   * Run-level managed paths outside any target (the lockfile) whose bytes were
   * actually compared and matched.
   */
  checked: string[];
  /** Run-level drift outside any target: the lockfile digest item. */
  drift: DriftItem[];
  /** Run-level paths deliberately not compared, with the reason. Never drift. */
  pending: PendingItem[];
  /**
   * Deterministic digest of the generated profile tree as it exists on disk. A
   * pipeline compares this against the tree a run observed. Present only when
   * the source declares guidance; never recorded in the lockfile.
   */
  profileTreeSha?: string;
  warnings: Warning[];
  /** The `--strict` outcome: any warning is a failure when strict was requested. */
  strict: StrictOutcome;
};

/** Every drift item, across every target and the run, in path order. */
export function allCheckDrift(result: CheckResult): DriftItem[] {
  return [...result.targets.flatMap((target) => target.drift), ...result.drift].sort((a, b) =>
    compareCodepoints(a.path, b.path),
  );
}

/** The detail `check` prints for a whole file whose bytes changed. */
const MODIFIED_DETAIL = 'content differs from a fresh render';
const MISSING_DETAIL = 'managed file is missing';
const NOT_A_FILE_DETAIL = 'managed path is not a regular file';
const REGION_MISSING_DETAIL = 'the managed region is missing';

/** One `F007` drift item for a managed path. */
function managedDrift(path: string, kind: DriftKind, detail: string): DriftItem {
  return { code: DRIFT_CODE, path, kind, detail };
}

/** Read a managed file's bytes with the shared `check` action. */
function readManagedBytes(absolute: string, path: string): Promise<Buffer> {
  return readBoundedBytes(absolute, path, {
    action: 'make the managed file readable and re-run check',
    maxBytes: MANAGED_FILE_MAX_BYTES,
  });
}

/** Compare a region file by the body between its own markers. */
async function compareRegionFile(
  file: RenderedFile,
  absolute: string,
  regionId: string,
): Promise<DriftItem | undefined> {
  const existing = await readManagedBytes(absolute, file.path);
  const parsed = parseManagedRegionBytes(existing, file.path, [regionId]);
  const body = regionBody(parsed, regionId);
  if (body === undefined) {
    return managedDrift(file.path, 'missing', REGION_MISSING_DETAIL);
  }
  if (body !== normaliseRegionBody(file.bytes)) {
    return managedDrift(file.path, 'modified', `region "${regionId}" differs from a fresh render`);
  }
  return undefined;
}

/** Compare a structured file by its owned keys only. */
async function compareStructuredFile(
  file: RenderedFile,
  absolute: string,
  ownedKeys: readonly string[],
): Promise<DriftItem | undefined> {
  const existing = await readManagedBytes(absolute, file.path);
  let existingOwned: string;
  try {
    existingOwned = canonicalOwnedSubset(
      parseStructuredDocument(decodeUtf8(existing, file.path), file.path),
      ownedKeys,
    );
  } catch (error) {
    if (!(error instanceof FarnaError)) {
      throw error;
    }
    return managedDrift(file.path, 'modified', 'structured file no longer parses as a JSON object');
  }
  const generated = parseStructuredDocument(file.bytes, file.path);
  if (existingOwned !== canonicalOwnedSubset(generated, ownedKeys)) {
    return managedDrift(
      file.path,
      'modified',
      `owned key(s) ${ownedKeys.join(', ')} differ from a fresh render`,
    );
  }
  return undefined;
}

/** Compare a whole file by bytes. */
async function compareWholeFile(
  file: RenderedFile,
  absolute: string,
): Promise<DriftItem | undefined> {
  const existing = await readManagedBytes(absolute, file.path);
  if (!existing.equals(Buffer.from(file.bytes, 'utf8'))) {
    return managedDrift(file.path, 'modified', MODIFIED_DETAIL);
  }
  return undefined;
}

/**
 * Compare one planned artefact against the working tree.
 *
 * A whole file is compared by bytes. A structured file is compared by its owned
 * keys only. A region file is read, decoded strictly, parsed and compared by the
 * body between its markers only: every byte outside the region is the user's, so
 * editing it is not drift, while a missing or changed region is. A malformed,
 * CRLF or non-UTF-8 region file is a typed F001 naming the line, because
 * ownership cannot be determined safely; it is never reported as ordinary drift
 * and never repaired.
 */
export async function compareManagedFile(
  repoRoot: string,
  file: RenderedFile,
): Promise<DriftItem | undefined> {
  const absolute = await containedTarget(repoRoot, file.path);
  const stats = await lstatOrUndefined(absolute, file.path);
  if (stats === undefined) {
    return { code: DRIFT_CODE, path: file.path, kind: 'missing', detail: MISSING_DETAIL };
  }
  if (!stats.isFile() || stats.isSymbolicLink()) {
    return {
      code: DRIFT_CODE,
      path: file.path,
      kind: 'modified',
      detail: NOT_A_FILE_DETAIL,
    };
  }

  const regionId = regionIdOf(file.path);
  if (regionId !== undefined) {
    return compareRegionFile(file, absolute, regionId);
  }
  const ownedKeys = structuredOwnedKeys(file.path);
  if (ownedKeys !== undefined) {
    return compareStructuredFile(file, absolute, ownedKeys);
  }
  return compareWholeFile(file, absolute);
}

/** One recorded entry the source no longer produces, and the target that recorded it. */
export type UnproducedEntry = { targetId: string; item: DriftItem };

/**
 * Every recorded entry the current source no longer produces, keyed by
 * `entryKey`: a recorded region whose own key is still produced is not drift
 * merely because another region of the same file was removed, and a recorded
 * region the source no longer produces is drift even when the file remains for
 * another region.
 */
export function unproducedEntryDrift(
  recorded: readonly { targetId: string; files: readonly LockFileEntry[] }[],
  expected: ReadonlySet<string>,
): UnproducedEntry[] {
  const drift: UnproducedEntry[] = [];
  for (const { targetId, files } of recorded) {
    for (const file of files) {
      if (expected.has(entryKey(file))) {
        continue;
      }
      const detail =
        file.shape === 'region' && file.regionId !== undefined
          ? `region "${file.regionId}" is recorded in the lockfile but no longer produced by this source`
          : 'path is recorded in the lockfile but no longer produced by this source';
      drift.push({
        targetId,
        item: { code: DRIFT_CODE, path: file.path, kind: 'unexpected', detail },
      });
    }
  }
  return drift;
}

/** Whether a planned output other than the lockfile already exists on disk. */
async function plannedOutputExists(repoRoot: string, path: string): Promise<boolean> {
  const absolute = await containedTarget(repoRoot, path);
  return (await lstatOrUndefined(absolute, path)) !== undefined;
}

/** Every planned output other than the lockfile that is already on disk. */
async function existingPlannedOutputs(
  repoRoot: string,
  files: readonly RenderedFile[],
): Promise<string[]> {
  const existing: string[] = [];
  for (const file of files) {
    if (file.path === LOCK_PATH) {
      continue;
    }
    const exists = await plannedOutputExists(repoRoot, file.path); // NOSONAR typescript:S9382 — plan order keeps the refusal's path list and error deterministic
    if (exists) {
      existing.push(file.path);
    }
  }
  return existing;
}

/**
 * With no record, an existing planned output could be this tool's earlier render
 * or the user's file. `check` cannot tell, so it refuses and asks for the
 * explicit adoption `generate --adopt` performs.
 */
async function assertNoUnrecordedOutputs(
  repoRoot: string,
  files: readonly RenderedFile[],
): Promise<void> {
  const existing = await existingPlannedOutputs(repoRoot, files);
  if (existing.length === 0) {
    return;
  }
  existing.sort(compareCodepoints);
  throw new FarnaError(
    DRIFT_CODE,
    `refusing to check: ${LOCK_PATH} is missing but ${existing.length} managed output(s) from this plan already exist (${existing.join(', ')})`,
    {
      ...(existing[0] === undefined ? {} : { subject: existing[0] }),
      action:
        'run generate --adopt to take ownership of every existing managed output; check never adopts',
    },
  );
}

/** The guidance projection a lockfile records, in the order it is compared. */
type GuidanceRecord = {
  id: string;
  load: string;
  emit: string;
  directory: string | null;
  scope: string[];
  safety: boolean;
  fromPersona: string;
  digest: string;
};

function guidanceRecord(
  unit: {
    id: string;
    load: string;
    directory?: string | undefined;
    scope: readonly string[];
    safety: boolean;
    fromPersona: string;
    digest: string;
  },
  emit: string,
): GuidanceRecord {
  return {
    id: unit.id,
    load: unit.load,
    emit,
    directory: unit.directory ?? null,
    scope: [...unit.scope].sort(compareCodepoints),
    safety: unit.safety,
    fromPersona: unit.fromPersona,
    digest: unit.digest,
  };
}

function expectedGuidanceRecord(unit: ResolvedGuidance): GuidanceRecord {
  return guidanceRecord(unit, unit.emit);
}

/** A record written before native guidance existed is the router shape. */
function recordedGuidanceRecord(unit: LockGuidance): GuidanceRecord {
  return guidanceRecord(unit, unit.emit ?? 'router');
}

/** The lockfile's recorded guidance metadata against a fresh resolve. */
function guidanceMetadataDrift(
  target: PreparedTarget,
  lockfile: Lockfile | undefined,
): DriftItem | undefined {
  const recordedGuidance = lockfile?.targets[target.source.target]?.guidance ?? [];
  const expected = target.source.guidance.map(expectedGuidanceRecord);
  const recorded = recordedGuidance.map(recordedGuidanceRecord);
  if (JSON.stringify(recorded) === JSON.stringify(expected)) {
    return undefined;
  }
  return managedDrift(
    LOCK_PATH,
    'modified',
    'the recorded guidance metadata differs from a fresh resolve; re-run generate',
  );
}

/**
 * The unrecorded files inside the skill and guidance trees this build owns. A
 * file neither the fresh plan nor the lockfile names was not produced by a
 * generate; it is drift and is never deleted.
 */
async function treeExtrasDrift(
  repoRoot: string,
  planned: ReadonlySet<string>,
  recordedEntries: readonly LockFileEntry[],
): Promise<DriftItem[]> {
  const drift: DriftItem[] = [];
  const skillExtras = await findSkillTreeExtras(repoRoot, planned, recordedEntries);
  for (const extra of skillExtras) {
    drift.push({
      code: OUTSIDE_OWNERSHIP_CODE,
      path: extra.path,
      kind: 'unexpected',
      detail: extra.symbolicLink
        ? 'an unrecorded symbolic link is inside a managed skill directory'
        : 'an unrecorded file is inside a managed skill directory',
    });
  }
  const guidanceExtras = await findGuidanceTreeExtras(repoRoot, planned, recordedEntries);
  for (const extra of guidanceExtras) {
    drift.push({
      code: OUTSIDE_OWNERSHIP_CODE,
      path: extra.path,
      kind: 'unexpected',
      detail: extra.symbolicLink
        ? 'an unrecorded symbolic link is inside the managed guidance directory'
        : 'an unrecorded file is inside the managed guidance directory',
    });
  }
  return drift;
}

/**
 * Compare every artefact of one configured target. Its own artefacts, its own
 * skill-tree scan and its own mode stay together, so a mixed run never has to be
 * untangled by the reader.
 */
async function checkTarget(
  repoRoot: string,
  target: PreparedTarget,
  lockfile: Lockfile | undefined,
  digestChanged: boolean,
): Promise<CheckTargetResult> {
  const drift: DriftItem[] = [];
  for (const file of target.files) {
    const item = await compareManagedFile(repoRoot, file); // NOSONAR typescript:S9382 — compared in plan order so a filesystem error names the same path on every run
    if (item !== undefined) {
      drift.push(item);
    }
  }
  const planned = new Set(target.files.map((file) => file.path));
  const recordedEntries = lockfile?.targets[target.source.target]?.files ?? [];
  if (target.source.mode === MODE_PROFILE) {
    drift.push(...(await treeExtrasDrift(repoRoot, planned, recordedEntries)));
  }
  // The lockfile records the resolved guidance metadata so a scope change is
  // visible even when it happens not to change the rendered bytes. The source
  // digest already catches every source edit; this check catches a hand-edited
  // lockfile or a record written before guidance existed.
  if (!digestChanged) {
    const item = guidanceMetadataDrift(target, lockfile);
    if (item !== undefined) {
      drift.push(item);
    }
  }
  return {
    target: target.source.target,
    mode: target.source.mode,
    activePersona: target.source.active,
    notLive: target.source.notLive,
    checked: target.files.map((file) => file.path),
    drift,
  };
}

/** Merge inventory issues into their target's drift, deduplicated by path. */
function addInventoryIssues(
  targets: CheckTargetResult[],
  targetId: string,
  issues: readonly GuidanceInventoryIssue[],
): void {
  const bucket = targets.find((target) => target.target === targetId);
  if (bucket === undefined) {
    return;
  }
  const already = new Set(bucket.drift.map((item) => item.path));
  for (const issue of issues) {
    if (already.has(issue.path)) {
      continue;
    }
    bucket.drift.push({
      code: issue.code,
      path: issue.path,
      kind: issue.kind,
      detail: `inventory: ${issue.detail}`,
    });
    already.add(issue.path);
  }
  bucket.drift.sort((a, b) => compareCodepoints(a.path, b.path));
}

/**
 * The guidance inventory applies only when the source declares guidance: a
 * repository with no guidance is never failed for an unrelated AGENTS.md. It
 * walks the profile root without following symlinks and classifies every
 * AGENTS.md it finds, so a file outside the plan cannot shadow or contradict a
 * native one unnoticed. The profile tree digest is computed over the same
 * checked tree so a pipeline can compare it with the tree a run observed.
 */
async function guidanceInventorySha(
  repoRoot: string,
  sourceRoot: string,
  prepared: PreparedRender,
  lockfile: Lockfile | undefined,
  targets: CheckTargetResult[],
): Promise<string | undefined> {
  const guidanceTarget = prepared.targets.find((target) => target.source.guidance.length > 0);
  if (guidanceTarget === undefined) {
    return undefined;
  }
  const config = await loadConfig(sourceRoot);
  const recordedGuidance = lockfile?.targets[guidanceTarget.source.target]?.guidance ?? [];
  const nativeDirectories = new Set<string>();
  for (const unit of guidanceTarget.source.guidance) {
    if (unit.emit === 'native' && unit.directory !== undefined) {
      nativeDirectories.add(unit.directory);
    }
  }
  for (const record of recordedGuidance) {
    if ((record.emit ?? 'router') === 'native' && record.directory !== undefined) {
      nativeDirectories.add(record.directory);
    }
  }
  const nativePaths = [...nativeDirectories].map(guidanceNativePath);
  const inventory = await inventoryGuidanceTree(repoRoot, {
    lockfile,
    nativeDirectories: [...nativeDirectories],
    nativePaths,
    userOwned: config.guidance?.userOwned ?? [],
  });
  addInventoryIssues(targets, guidanceTarget.source.target, inventory.issues);
  return computeProfileTreeSha(repoRoot, {
    nativePaths,
    activePersona: guidanceTarget.source.active,
  });
}

/** The run-level outcome for the lockfile, which belongs to no single target. */
type LockfileOutcome = {
  checked: string[];
  drift: DriftItem[];
  pending: PendingItem[];
};

/**
 * The lockfile belongs to the run, not to one target. Its bytes are compared
 * once, and the report must say exactly what happened: a path is "checked" only
 * when its bytes were compared and matched, "pending" only when a deliberate
 * decision skipped the comparison, and drift otherwise.
 */
async function lockfileOutcome(
  repoRoot: string,
  lockfile: Lockfile | undefined,
  freshLockfile: RenderedFile | undefined,
  digestChanged: boolean,
  remoteSource: boolean,
): Promise<LockfileOutcome> {
  if (digestChanged) {
    // The digest names the cause, so the bytes are not compared. The lockfile
    // is drift, never also "checked" or "pending".
    return {
      checked: [],
      pending: [],
      drift: [
        managedDrift(
          LOCK_PATH,
          'modified',
          'the source or config changed since the lockfile was written; re-run generate',
        ),
      ],
    };
  }
  if (lockfile !== undefined && lockfile.readVersion < 3) {
    if (remoteSource) {
      return {
        checked: [],
        pending: [],
        drift: [
          managedDrift(
            LOCK_PATH,
            'modified',
            'the recorded lockfile predates the farna-control source; re-run generate',
          ),
        ],
      };
    }
    // The migration case: a legacy local document keeps checking clean until
    // the next `generate` rewrites it as version 3, so the format upgrade is
    // neither drift nor a comparison that ran.
    return {
      checked: [],
      drift: [],
      pending: [
        {
          path: LOCK_PATH,
          detail: `version ${lockfile.readVersion} record; run generate to upgrade it to version 3`,
        },
      ],
    };
  }
  if (freshLockfile === undefined) {
    return { checked: [], drift: [], pending: [] };
  }
  const item = await compareManagedFile(repoRoot, freshLockfile);
  return item === undefined
    ? { checked: [LOCK_PATH], drift: [], pending: [] }
    : { checked: [], drift: [item], pending: [] };
}

/**
 * A recorded entry the current source no longer produces is drift whether or
 * not it is still on disk: removing the last declaration must not leave a live
 * config that `check` calls clean. Only the lockfile can name it; the on-disk
 * scan is deliberately gone, because an unrecorded path is not ours. The
 * comparison is against the keyed union of recorded entries, so a region another
 * entry still produces is not drift; the item is reported under the target that
 * recorded it.
 */
function attachUnproducedDrift(
  lockfile: Lockfile | undefined,
  prepared: PreparedRender,
  targets: CheckTargetResult[],
  runDrift: DriftItem[],
): void {
  const expected = new Set(prepared.files.map((file) => entryKey(file)));
  const recordedTargets = Object.entries(lockfile?.targets ?? {}).map(([targetId, entry]) => ({
    targetId,
    files: entry.files,
  }));
  for (const { targetId, item } of unproducedEntryDrift(recordedTargets, expected)) {
    const bucket = targets.find((target) => target.target === targetId);
    if (bucket === undefined) {
      runDrift.push(item);
    } else {
      bucket.drift.push(item);
    }
  }
}

/**
 * Regenerate into a disposable stage and compare the result with the working
 * tree. Never writes. Exit 0 when identical, 1 when anything drifted.
 *
 * Ownership is explicit, never inferred from a file name. When `.farna/lock.json`
 * is absent and a planned managed output already exists, there is no record of
 * what this tool wrote, so `check` refuses with the same `F007` and the action
 * `run generate --adopt`. `check` never adopts.
 *
 * Drift is scoped to what this tool owns: every path in the fresh plan (a
 * missing or changed managed file) and every path the committed lockfile
 * records (an output the source no longer produces). An unrecorded file in a
 * managed directory or at the repository root belongs to the user and is not
 * reported, so a repository may legitimately keep its own `opencode.jsonc` or
 * its own `.opencode/commands/custom.md`.
 *
 * A `structured` file (`opencode.jsonc`) is compared by its owned keys only: a
 * user's `theme`, `$schema` or comment is theirs, so editing it is not drift;
 * editing the `mcp` value this tool wrote is. A `region` file is compared by the
 * body between its markers for the same reason: prose outside the region is the
 * user's, and a malformed or non-LF file is a typed refusal rather than drift.
 *
 * The one unrecorded path `check` does report is an extra file inside a skill
 * directory this tool owns (recorded or planned), as `W107_OUTSIDE_OWNERSHIP`.
 * It is reported and never deleted.
 *
 * The source root is validated before the lockfile is read, so a broken source
 * tree is reported as itself rather than after a lockfile read. The renderer
 * identity recorded in the lockfile is checked next: a renderer that is not the
 * one that produced the committed bytes fails F010 (exit 5) before any byte
 * comparison, so drift is never blamed on the wrong cause.
 */
export async function runCheck(
  repoRoot: string,
  renderer: RenderTarget,
  options: CheckOptions = {},
): Promise<CheckResult> {
  const context = await resolveSourceContext(options);
  try {
    return await executeCheck(repoRoot, renderer, options, context);
  } finally {
    await context.cleanup();
  }
}

async function executeCheck(
  repoRoot: string,
  renderer: RenderTarget,
  options: CheckOptions,
  context: Awaited<ReturnType<typeof resolveSourceContext>>,
): Promise<CheckResult> {
  await assertRealDirectory(join(repoRoot, ROOT_DIR), ROOT_DIR);
  const sourceRoot = context.sourceRoot ?? repoRoot;

  const lockfile = await readLockfile(repoRoot);
  if (lockfile !== undefined) {
    verifyRendererIdentity(lockfile.renderer, renderer.identity(), LOCK_PATH);
  }

  const prepared = await prepareRender(repoRoot, renderer, {
    ...(options.persona === undefined ? {} : { persona: options.persona }),
    ...(context.sourceRoot === undefined ? {} : { sourceRoot: context.sourceRoot }),
    ...(context.bundle === undefined ? {} : { expectedBundle: context.bundle }),
    source: context.source,
  });
  if (lockfile === undefined) {
    await assertNoUnrecordedOutputs(repoRoot, prepared.files);
  }
  // A source change that renders no different byte — an edit to a persona that
  // is not live, a rule only that persona declares — is still a change to the
  // committed record. Comparing the digest is what makes it visible.
  const digestChanged =
    lockfile?.configDigest !== undefined && lockfile.configDigest !== prepared.configDigest;

  const targets: CheckTargetResult[] = [];
  for (const target of prepared.targets) {
    targets.push(await checkTarget(repoRoot, target, lockfile, digestChanged)); // NOSONAR typescript:S9382 — target order keeps a filesystem error deterministic across runs
  }

  const profileTreeSha = await guidanceInventorySha(
    repoRoot,
    sourceRoot,
    prepared,
    lockfile,
    targets,
  );

  const runOutcome = await lockfileOutcome(
    repoRoot,
    lockfile,
    prepared.files.find((file) => file.path === LOCK_PATH),
    digestChanged,
    context.source.kind === 'farna-control',
  );
  const runDrift = runOutcome.drift;
  attachUnproducedDrift(lockfile, prepared, targets, runDrift);

  for (const target of targets) {
    target.drift.sort((a, b) => compareCodepoints(a.path, b.path));
  }
  runDrift.sort((a, b) => compareCodepoints(a.path, b.path));
  const allDrift = [...targets.flatMap((target) => target.drift), ...runDrift];
  const strict = strictOutcome(options.strict === true, prepared.warnings);
  const failed = allDrift.length > 0 || strict.failed;

  return {
    ok: !failed,
    exitCode: failed ? EXIT.drift : EXIT.ok,
    source: prepared.source,
    targets,
    checked: runOutcome.checked,
    drift: runDrift,
    pending: runOutcome.pending,
    ...(profileTreeSha === undefined ? {} : { profileTreeSha }),
    warnings: prepared.warnings,
    strict,
  };
}

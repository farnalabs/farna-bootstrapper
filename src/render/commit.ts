import type { Stats } from 'node:fs';
import { chmod, mkdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix } from 'node:path';
import { MANAGED_FILE_MAX_BYTES, OUTPUT_DIR_MODE, OUTPUT_FILE_MODE } from '../core/constants.js';
import { pathUnsafe, writeFailed } from '../core/errors.js';
import { describeFsError, readBoundedBytes } from '../core/fs.js';
import { containedTarget, lstatOrUndefined } from '../core/paths.js';
import { hasControlCharacters } from '../core/text.js';
import { stagingName, sweepStaging } from './staging.js';

/**
 * A managed path is relative, POSIX-spelled, control-character-free, and cannot
 * escape the root. The control-character refusal is not cosmetic: the path is
 * printed on a human line and reaches a filesystem call, so a carriage return
 * or an escape introducer must never pass through.
 */
export function assertSafeRelativePath(path: string): void {
  if (path === '' || path.includes('\\') || isAbsolute(path)) {
    throw pathUnsafe('managed path is not relative', { subject: path });
  }
  if (hasControlCharacters(path)) {
    throw pathUnsafe('managed path contains a control character', { subject: path });
  }
  const normalised = posix.normalize(path);
  if (
    normalised !== path ||
    normalised.startsWith('../') ||
    normalised === '..' ||
    normalised === '.'
  ) {
    throw pathUnsafe('managed path escapes the repository root', { subject: path });
  }
}

export type FileStatus = 'written' | 'unchanged';

export type CommitResult = {
  statuses: Array<{ path: string; status: FileStatus }>;
};

/**
 * The filesystem calls a commit makes. The seam exists so the rename-failure
 * and partial-mkdir paths can be tested deterministically; production always
 * uses the defaults.
 */
export type CommitOperations = {
  mkdir: (path: string) => Promise<void>;
  writeFile: (path: string, data: string | Uint8Array) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  remove: (path: string) => Promise<void>;
  removeDirectory: (path: string) => Promise<void>;
};

const defaultOperations: CommitOperations = {
  // One level at a time. A recursive mkdir can create ancestors and then throw,
  // leaving directories the rollback has no record of; the caller records each
  // successful level instead. The mode is set explicitly and then re-asserted:
  // `mkdir`'s mode is masked by the process umask, so a umask of 000 would
  // otherwise leave a world-writable managed directory.
  mkdir: async (path) => {
    await mkdir(path, { mode: OUTPUT_DIR_MODE });
    await chmod(path, OUTPUT_DIR_MODE);
  },
  writeFile: async (path, data) => {
    // The raw bytes are written as-is: a restore must not round-trip a
    // repository file through a lossy text encoding. The mode is explicit for
    // the same reason as `mkdir`: a generated file is always 0644, never 0666.
    await writeFile(path, data, { mode: OUTPUT_FILE_MODE });
    await chmod(path, OUTPUT_FILE_MODE);
  },
  rename: async (from, to) => {
    await rename(from, to);
  },
  remove: async (path) => {
    await rm(path, { force: true });
  },
  removeDirectory: async (path) => {
    await rmdir(path);
  },
};

export type ManagedTarget = {
  path: string;
  target: string;
  /** The exact bytes on disk, or `undefined` when the path does not exist. */
  existing: Buffer | undefined;
};

/**
 * Resolve one managed path and read its current bytes, refusing a symlinked
 * ancestor, a symlink at the target, a directory in the way, or any other
 * non-regular file. Shared by the write path and by `--dry-run`, so the plan
 * cannot report a state the write path would refuse.
 *
 * The read returns bytes, never decoded text: a managed file holding an invalid
 * byte decodes to U+FFFD, which can equal a rule that legitimately contains
 * U+FFFD. Comparing the text would call such a file clean and never repair it.
 */
export async function inspectManagedTarget(repoRoot: string, path: string): Promise<ManagedTarget> {
  assertSafeRelativePath(path);
  const target = await containedTarget(repoRoot, path);
  const stats = await lstatOrUndefined(target, path);
  if (stats?.isSymbolicLink()) {
    throw pathUnsafe(`refusing to write through a symbolic link: ${path}`, {
      subject: path,
      action: 'replace the symbolic link with a real file',
    });
  }
  if (stats?.isDirectory()) {
    throw writeFailed(`cannot write ${path}: a directory is in the way`, {
      subject: path,
      action: 'remove the directory and re-run generate',
    });
  }
  if (stats !== undefined && !stats.isFile()) {
    throw writeFailed(`cannot write ${path}: the path is not a regular file`, {
      subject: path,
    });
  }
  return {
    path,
    target,
    existing:
      stats === undefined
        ? undefined
        : await readBoundedBytes(target, path, {
            action: 'make the managed file readable and re-run generate',
            maxBytes: MANAGED_FILE_MAX_BYTES,
          }),
  };
}

type PlannedFile = ManagedTarget & { bytes: string };
type StagedFile = PlannedFile & { temporary: string };
type CreatedDirectory = { path: string; subject: string };

async function removeTemporaryFiles(
  staged: readonly StagedFile[],
  operations: CommitOperations,
): Promise<void> {
  // The removals are independent: their order does not affect the final state,
  // and a leftover temp file is harmless and never a managed path, so one failed
  // removal must never stop the rest.
  await Promise.all(staged.map((item) => operations.remove(item.temporary).catch(() => undefined)));
}

/**
 * Write the verified managed set atomically. Callers must have verified first;
 * this function never renders and never decides whether the output is correct.
 *
 * The whole set is preflighted (no symlinked ancestor, no directory in the way)
 * and the tool's own staging namespace is swept before anything is staged, so a
 * killed earlier run cannot leave a permanent red `check`. A failure while
 * staging removes the temporaries and the directories this call created; the
 * diagnostic names any directory it could not remove rather than claiming a
 * clean tree. A rename failure restores the files this call already replaced and
 * reports any file it could not restore by name.
 */
async function planFiles(
  repoRoot: string,
  files: ReadonlyArray<{ path: string; bytes: string }>,
): Promise<PlannedFile[]> {
  // The preflight reads are independent, and `Promise.all` preserves the input
  // order, so the plan is identical to a sequential pass.
  return Promise.all(
    files.map(async (file) => ({
      ...(await inspectManagedTarget(repoRoot, file.path)),
      bytes: file.bytes,
    })),
  );
}

/**
 * Sweep this tool's staging namespace in every managed directory. Only
 * directories the plan already validated are touched, and only names matching
 * the staging shape, so the sweep never reaches a path the plan did not own.
 */
async function sweepStagingDirectories(planned: readonly PlannedFile[]): Promise<void> {
  const directories = new Set<string>();
  for (const item of planned) {
    directories.add(dirname(item.target));
  }
  await Promise.all([...directories].map((directory) => sweepStaging(directory)));
}

function statusesFor(planned: readonly PlannedFile[]): CommitResult['statuses'] {
  return planned.map((item) => ({
    path: item.path,
    status:
      item.existing?.equals(Buffer.from(item.bytes, 'utf8')) === true ? 'unchanged' : 'written',
  }));
}

function isWrite(item: PlannedFile): boolean {
  return item.existing === undefined || !item.existing.equals(Buffer.from(item.bytes, 'utf8'));
}

/** The two closures that create and later unwind the directories a commit made. */
type RollbackTracker = {
  ensureDirectory: (directory: string, subject: string) => Promise<void>;
  removeCreatedDirectories: () => Promise<string[]>;
};

function createRollbackTracker(operations: CommitOperations): RollbackTracker {
  const createdDirectories: CreatedDirectory[] = [];

  const ensureDirectory = async (directory: string, subject: string): Promise<void> => {
    const missing: string[] = [];
    let current = directory;
    for (;;) {
      if ((await lstatOrUndefined(current, subject)) !== undefined) {
        break;
      }
      missing.push(current);
      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
    // Parent first, recording each level the moment it is created: a failure on
    // a deeper level leaves the earlier levels known to the rollback. A
    // concurrent process may create one of these levels first; `EEXIST` for a
    // directory that is now present is success, never a failure to roll back.
    for (const level of [...missing].reverse()) {
      try {
        await operations.mkdir(level); // NOSONAR typescript:S9382 — levels are created parent-first and each success is recorded for reverse-order rollback
      } catch (error) {
        let stats: Stats | undefined;
        if (describeFsError(error) === 'EEXIST') {
          stats = await lstatOrUndefined(level, subject); // NOSONAR typescript:S9382 — an EEXIST must be re-checked in the same ordered pass before it counts as success
        }
        if (stats?.isDirectory() !== true) {
          throw error;
        }
        continue;
      }
      createdDirectories.push({ path: level, subject });
    }
  };

  const removeCreatedDirectories = async (): Promise<string[]> => {
    const failed: string[] = [];
    for (const directory of [...createdDirectories].sort((a, b) => b.path.length - a.path.length)) {
      try {
        await operations.removeDirectory(directory.path); // NOSONAR typescript:S9382 — directories are removed deepest-first because a parent cannot be removed while a child exists
      } catch {
        // A non-empty directory means something other than generate wrote to
        // it; name it rather than claiming the tree is clean.
        failed.push(directory.subject);
      }
    }
    return failed;
  };

  return { ensureDirectory, removeCreatedDirectories };
}

function stageOutcome(leftBehind: readonly string[]): string {
  return leftBehind.length === 0
    ? 'nothing was written'
    : `no managed file was written, but these directories could not be removed: ${leftBehind.join(', ')}`;
}

function stageAction(leftBehind: readonly string[]): string {
  return leftBehind.length === 0
    ? 'fix the filesystem and re-run generate'
    : 'remove the named directories and re-run generate';
}

async function stageWrites(
  writes: readonly PlannedFile[],
  operations: CommitOperations,
  tracker: RollbackTracker,
): Promise<StagedFile[]> {
  const staged: StagedFile[] = [];
  let stagingPath = writes[0]?.path ?? '';
  try {
    for (const item of writes) {
      stagingPath = item.path;
      await tracker.ensureDirectory(dirname(item.target), posix.dirname(item.path)); // NOSONAR typescript:S9382 — staged in plan order so a failure names a deterministic path and every temporary is tracked for rollback
      const temporary = join(dirname(item.target), stagingName(item.target));
      // Record before writing, so a write that creates then fails is still
      // removed by the catch below.
      staged.push({ ...item, temporary });
      await operations.writeFile(temporary, item.bytes); // NOSONAR typescript:S9382 — staged in plan order for deterministic output and rollback
    }
  } catch (error) {
    await removeTemporaryFiles(staged, operations);
    const leftBehind = await tracker.removeCreatedDirectories();
    throw writeFailed(`cannot stage ${stagingPath}; ${stageOutcome(leftBehind)}`, {
      subject: stagingPath,
      action: stageAction(leftBehind),
      cause: error,
    });
  }
  return staged;
}

function renameOutcome(
  restoreFailures: readonly string[],
  changedByAnotherWriter: readonly string[],
  replaced: readonly StagedFile[],
): string {
  if (restoreFailures.length > 0) {
    return `${restoreFailures.length} earlier file(s) could NOT be restored: ${restoreFailures.join(', ')}`;
  }
  if (changedByAnotherWriter.length > 0) {
    return `earlier files were left as another writer left them: ${changedByAnotherWriter.join(', ')}`;
  }
  if (replaced.length > 0) {
    return 'earlier files were restored';
  }
  return 'no earlier file was replaced';
}

function renameAction(restoreFailures: readonly string[]): string {
  return restoreFailures.length > 0
    ? `inspect and re-run generate; restore failed for ${restoreFailures.join(', ')}`
    : 're-run generate after fixing the filesystem';
}

function directoriesSuffix(leftBehind: readonly string[]): string {
  return leftBehind.length === 0
    ? ''
    : `; these directories could not be removed: ${leftBehind.join(', ')}`;
}

async function restoreReplaced(
  replaced: readonly StagedFile[],
  operations: CommitOperations,
  restoreFailures: string[],
  changedByAnotherWriter: string[],
): Promise<void> {
  const readOptions = {
    action: 'make the managed file readable and re-run generate',
    maxBytes: MANAGED_FILE_MAX_BYTES,
  };
  for (const item of [...replaced].reverse()) {
    try {
      // Re-check the target before restoring it. Another process may have
      // written its own (newer) bytes since this call renamed: overwriting
      // them would undo a concurrent winner. Only restore a file that still
      // holds exactly the bytes this call put there; a missing target needs
      // no restore.
      const stats = await lstatOrUndefined(item.target, item.path); // NOSONAR typescript:S9382 — files are restored in reverse order so the replaced set unwinds exactly as it was applied
      if (stats === undefined) {
        continue;
      }
      const current = await readBoundedBytes(item.target, item.path, readOptions); // NOSONAR typescript:S9382 — the reverse-order restore must read each target before deciding whether to restore it
      if (!current.equals(Buffer.from(item.bytes, 'utf8'))) {
        changedByAnotherWriter.push(item.path);
        continue;
      }
      if (item.existing === undefined) {
        await operations.remove(item.target); // NOSONAR typescript:S9382 — the reverse-order restore unwinds the replaced set one file at a time
      } else {
        await operations.writeFile(item.target, item.existing); // NOSONAR typescript:S9382 — the reverse-order restore unwinds the replaced set one file at a time
      }
    } catch (restoreError) {
      restoreFailures.push(`${item.path} (${describeFsError(restoreError)})`);
    }
  }
}

async function commitStaged(
  staged: readonly StagedFile[],
  operations: CommitOperations,
  tracker: RollbackTracker,
): Promise<void> {
  const replaced: StagedFile[] = [];
  const restoreFailures: string[] = [];
  const changedByAnotherWriter: string[] = [];
  let renamePath = staged[0]?.path ?? '';
  try {
    for (const item of staged) {
      renamePath = item.path;
      await operations.rename(item.temporary, item.target); // NOSONAR typescript:S9382 — renames are applied in plan order; a partial failure restores exactly the files already replaced, in reverse
      replaced.push(item);
    }
  } catch (error) {
    await removeTemporaryFiles(
      staged.filter((item) => !replaced.includes(item)),
      operations,
    );
    await restoreReplaced(replaced, operations, restoreFailures, changedByAnotherWriter);
    const leftBehind = await tracker.removeCreatedDirectories();
    throw writeFailed(
      `cannot write ${renamePath}; ${renameOutcome(restoreFailures, changedByAnotherWriter, replaced)}${directoriesSuffix(leftBehind)}`,
      {
        subject: renamePath,
        action: renameAction(restoreFailures),
        cause: error,
      },
    );
  }
}

export async function commitFiles(
  repoRoot: string,
  files: Array<{ path: string; bytes: string }>,
  overrides: Partial<CommitOperations> = {},
): Promise<CommitResult> {
  const operations: CommitOperations = { ...defaultOperations, ...overrides };
  const planned = await planFiles(repoRoot, files);
  await sweepStagingDirectories(planned);
  const statuses = statusesFor(planned);
  const writes = planned.filter(isWrite);
  const tracker = createRollbackTracker(operations);
  const staged = await stageWrites(writes, operations, tracker);
  await commitStaged(staged, operations, tracker);
  return { statuses };
}

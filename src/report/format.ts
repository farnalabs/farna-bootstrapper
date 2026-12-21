import type { CheckResult } from '../cli/commands/check.js';
import type { DoctorResult } from '../cli/commands/doctor.js';
import type { GenerateResult } from '../cli/commands/generate.js';
import type { InitResult } from '../cli/commands/init.js';
import type { RenderMode } from '../core/constants.js';
import { escapeControlCharacters } from '../core/text.js';
import type { LockSource } from '../lock/lockfile.js';
import type { Warning } from './warnings.js';

/**
 * One column width for every status word the reports print. Two widths made the
 * columns misalign whenever a generate listed both a file and a removal.
 */
const STATUS_WIDTH = 12;

/**
 * The mode line names the active persona only in profile mode: in agent mode
 * every persona is live, and there is no selection to report.
 */
function modeLabel(mode: RenderMode, activePersona: string | null): string {
  return mode === 'profile' ? `profile mode, active ${activePersona ?? '<none>'}` : 'agent mode';
}

/**
 * Profile mode makes exactly one persona live. The others are resolved and
 * validated but not emitted; saying so is the difference between a deliberate
 * selection and a silent deactivation.
 */
function notLiveLine(mode: RenderMode, notLive: readonly string[]): string | undefined {
  if (mode !== 'profile' || notLive.length === 0) {
    return undefined;
  }
  return `  not live ${notLive.map(escapeControlCharacters).join(', ')}`;
}

function sourceNoticeLines(source: LockSource): string[] {
  if (source.kind !== 'farna-control') {
    return [];
  }
  return [
    `  remote    farna-control agent version ${escapeControlCharacters(source.agentVersionId)} bundle ${source.bundleDigest}; remote source used the network`,
  ];
}

function warningLines(warnings: readonly Warning[]): string[] {
  if (warnings.length === 0) {
    return [];
  }
  const lines = [`  warnings ${warnings.length}`];
  for (const entry of warnings) {
    lines.push(
      `  ${entry.code} ${entry.severity.padEnd(6)} ${escapeControlCharacters(entry.persona)}: ${escapeControlCharacters(entry.message)}`,
    );
  }
  return lines;
}

export function formatInit(result: InitResult): string {
  const lines = ['farna-bootstrapper init', `  created ${result.configPath}`];
  for (const path of result.created) {
    lines.push(`  + ${path}`);
  }
  for (const path of result.updated) {
    lines.push(`  ~ ${path}`);
  }
  lines.push('', result.nextStep);
  return `${lines.join('\n')}\n`;
}

/**
 * The run-level paths (the lockfile, and any orphan whose recording target is no
 * longer configured) belong to no target, so they follow the target sections
 * under their own heading rather than being attributed to one of them.
 */
function runLevelLines(
  files: readonly { path: string; status: string }[],
  removed: readonly { path: string; status: string }[],
): string[] {
  if (files.length === 0 && removed.length === 0) {
    return [];
  }
  const lines = ['  run-level'];
  for (const file of files) {
    lines.push(`  ${file.status.padEnd(STATUS_WIDTH)} ${escapeControlCharacters(file.path)}`);
  }
  for (const orphan of removed) {
    lines.push(`  ${orphan.status.padEnd(STATUS_WIDTH)} ${escapeControlCharacters(orphan.path)}`);
  }
  return lines;
}

/**
 * A target's one-line summary. Each target's counts cover only that target's
 * files, so the line is computed per target. A strict refusal wrote nothing, so
 * it reports the plan as refused rather than managed. A dry-run says how many
 * files it WOULD write, never the size of the plan: "would write 3 file(s)" when
 * every file already matches is a false claim.
 */
function summariseTarget(
  target: GenerateResult['targets'][number],
  dryRun: boolean,
  refused: boolean,
): string {
  const pending = target.files.filter(
    (file) => file.status === 'would-write' || file.status === 'written',
  ).length;
  const unchanged = target.files.length - pending;
  const removals = target.removed.filter(
    (entry) => entry.status === 'removed' || entry.status === 'would-remove',
  ).length;
  const updates = target.removed.filter(
    (entry) => entry.status === 'updated' || entry.status === 'would-update',
  ).length;
  const updatedWord = dryRun ? ' would be' : '';
  const updated = updates === 0 ? '' : `, ${updates}${updatedWord} updated`;
  if (refused) {
    return `refused ${target.files.length} file(s); nothing written (--strict)`;
  }
  if (dryRun) {
    return `would write ${pending} file(s), ${unchanged} unchanged, ${removals} would be removed${updated}`;
  }
  return `managed ${pending} file(s), ${unchanged} unchanged, ${removals} removed${updated}`;
}

export function formatGenerate(result: GenerateResult): string {
  const lines = ['farna-bootstrapper generate', ...sourceNoticeLines(result.source)];
  const refused = result.strict.failed;
  for (const target of result.targets) {
    const summary = summariseTarget(target, result.dryRun, refused);
    lines.push(
      `  target ${target.target} (${modeLabel(target.mode, target.activePersona)})`,
      `  personas ${target.personas.map(escapeControlCharacters).join(', ')}`,
    );
    const notLive = notLiveLine(target.mode, target.notLive);
    if (notLive !== undefined) {
      lines.push(notLive);
    }
    lines.push(`  ${summary}`);
    for (const file of target.files) {
      lines.push(`  ${file.status.padEnd(STATUS_WIDTH)} ${escapeControlCharacters(file.path)}`);
    }
    for (const orphan of target.removed) {
      lines.push(`  ${orphan.status.padEnd(STATUS_WIDTH)} ${escapeControlCharacters(orphan.path)}`);
    }
  }
  lines.push(...runLevelLines(result.files, result.removed), ...warningLines(result.warnings));
  if (refused) {
    lines.push('', 'generate: refused by --strict, no file written');
  }
  return `${lines.join('\n')}\n`;
}

/** One target's comparison section in the `check` report. */
function checkTargetLines(target: CheckResult['targets'][number]): string[] {
  const lines = [`  target ${target.target} (${modeLabel(target.mode, target.activePersona)})`];
  const notLive = notLiveLine(target.mode, target.notLive);
  if (notLive !== undefined) {
    lines.push(notLive);
  }
  if (target.drift.length === 0) {
    lines.push(`  ${target.checked.length} managed file(s) match a fresh render`);
    return lines;
  }
  lines.push(`  ${target.drift.length} drifted path(s)`);
  for (const item of target.drift) {
    lines.push(
      `  ${item.kind.padEnd(STATUS_WIDTH)} ${escapeControlCharacters(item.path)} (${item.detail})`,
    );
  }
  return lines;
}

/**
 * The run-level paths of a `check`. A path is printed only under the status it
 * actually has: a matched comparison, a drift finding, or a deliberate skip. A
 * pending version 1 lockfile never appears as "checked".
 */
function runLevelCheckLines(result: CheckResult): string[] {
  if (result.checked.length === 0 && result.drift.length === 0 && result.pending.length === 0) {
    return [];
  }
  const lines = ['  run-level'];
  if (result.checked.length > 0) {
    lines.push(`  ${result.checked.length} managed file(s) match a fresh render`);
  }
  if (result.drift.length > 0) {
    lines.push(`  ${result.drift.length} drifted path(s)`);
    for (const item of result.drift) {
      lines.push(
        `  ${item.kind.padEnd(STATUS_WIDTH)} ${escapeControlCharacters(item.path)} (${item.detail})`,
      );
    }
  }
  for (const item of result.pending) {
    lines.push(
      `  ${'pending'.padEnd(STATUS_WIDTH)} ${escapeControlCharacters(item.path)} (${item.detail})`,
    );
  }
  return lines;
}

function checkVerdict(result: CheckResult): string {
  const drifted =
    result.targets.some((target) => target.drift.length > 0) || result.drift.length > 0;
  if (drifted) {
    return 'check: drift';
  }
  if (result.strict.failed) {
    return `check: ${result.strict.warningCount} warning(s) under --strict`;
  }
  return 'check: clean';
}

export function formatCheck(result: CheckResult): string {
  const lines = ['farna-bootstrapper check', ...sourceNoticeLines(result.source)];
  for (const target of result.targets) {
    lines.push(...checkTargetLines(target));
  }
  lines.push(...runLevelCheckLines(result));
  if (result.profileTreeSha !== undefined) {
    lines.push('', `profile_tree_sha: ${result.profileTreeSha}`);
  }
  lines.push(...warningLines(result.warnings), '', checkVerdict(result));
  return `${lines.join('\n')}\n`;
}

/** The header of the `doctor` report: source, each target's mode and counts. */
function doctorHeaderLines(result: DoctorResult): string[] {
  const lines = [
    'farna-bootstrapper doctor',
    `  source    ${escapeControlCharacters(result.configPath)}`,
    ...sourceNoticeLines(result.source),
  ];
  for (const target of result.targets) {
    lines.push(
      `  target    ${escapeControlCharacters(target.target)} (${modeLabel(target.mode, target.activePersona)})`,
      `  personas  ${target.counts.personas} in source, ${target.counts.live} live`,
    );
    const notLive = notLiveLine(target.mode, target.notLive);
    if (notLive !== undefined) {
      lines.push(`    ${notLive.trimStart()}`);
    }
    lines.push(`  checks    ${target.checks.length} ok`);
  }
  lines.push(`  warnings  ${result.warnings.length}`);
  return lines;
}

/** The `checks` section: every validation that ran to completion. */
function doctorChecksLines(result: DoctorResult): string[] {
  const lines = ['', 'checks'];
  for (const target of result.targets) {
    lines.push(`  ${escapeControlCharacters(target.target)}`);
    for (const check of target.checks) {
      lines.push(`    ok  ${check.name.padEnd(36)}${escapeControlCharacters(check.detail)}`);
    }
  }
  return lines;
}

/** The `personas` section: each live persona's chain, mode, model and resources. */
function doctorPersonasLines(result: DoctorResult): string[] {
  const lines = ['', 'personas'];
  for (const target of result.targets) {
    lines.push(`  ${escapeControlCharacters(target.target)}`);
    for (const persona of target.personas) {
      lines.push(
        `    ${escapeControlCharacters(persona.id)}`,
        `      chain      ${persona.chain.map(escapeControlCharacters).join(' -> ')}`,
        `      mode       ${persona.mode ?? 'subagent (default)'}`,
        `      model      ${persona.model === null ? '<none>' : escapeControlCharacters(persona.model)}`,
      );
      for (const resource of persona.resources) {
        const from =
          resource.fromPersona === persona.id
            ? ''
            : ` (from ${escapeControlCharacters(resource.fromPersona)}, rank ${resource.rank})`;
        const pair = `${resource.kind}/${resource.id}`;
        lines.push(
          `      resource   ${pair.padEnd(28)}${escapeControlCharacters(resource.path)}${from}`,
        );
      }
    }
  }
  return lines;
}

/** The `guidance` section, present only when any target resolved guidance. */
function doctorGuidanceLines(result: DoctorResult): string[] {
  if (!result.targets.some((target) => target.guidance.length > 0)) {
    return [];
  }
  const lines = ['', 'guidance'];
  for (const target of result.targets) {
    if (target.guidance.length === 0) {
      continue;
    }
    lines.push(`  ${escapeControlCharacters(target.target)}`);
    for (const unit of target.guidance) {
      const scope = unit.scope.length === 0 ? 'always' : unit.scope.join(', ');
      const safety = unit.safety ? ' (safety)' : '';
      lines.push(
        `    ${escapeControlCharacters(unit.id)}  ${unit.load}${safety}  ${escapeControlCharacters(scope)}  -> ${escapeControlCharacters(unit.output)}`,
      );
    }
  }
  return lines;
}

type ExplainUnit = NonNullable<DoctorResult['explain']>['targets'][number]['units'][number];
type ExplainScope = ExplainUnit['scopes'][number];

function describeScopeMatch(scope: ExplainScope): string {
  if (!scope.matched) {
    return 'no match';
  }
  return `matches ${scope.matchedSuffix ?? ''}`;
}

/** One explained unit: its load/skip verdict, then each scope's match result. */
function explainUnitLines(unit: ExplainUnit): string[] {
  const lines = [
    `    ${unit.selected ? 'load' : 'skip'}  ${escapeControlCharacters(unit.id)}  ${escapeControlCharacters(unit.output)}`,
  ];
  for (const scope of unit.scopes) {
    lines.push(
      `      scope  ${escapeControlCharacters(scope.scope)}  ${escapeControlCharacters(describeScopeMatch(scope))}`,
    );
  }
  return lines;
}

/** The `explain` section, present only when `--explain <path>` was passed. */
function doctorExplainLines(result: DoctorResult): string[] {
  if (result.explain === undefined) {
    return [];
  }
  const lines = ['', `explain ${escapeControlCharacters(result.explain.path)}`];
  for (const target of result.explain.targets) {
    lines.push(
      `  ${escapeControlCharacters(target.target)} (${modeLabel(target.mode, target.activePersona)})`,
    );
    if (target.units.length === 0) {
      lines.push('    no guidance resolved');
    }
    for (const unit of target.units) {
      lines.push(...explainUnitLines(unit));
    }
  }
  return lines;
}

/** The `warnings` section, present only when the run recorded a warning. */
function doctorWarningsLines(result: DoctorResult): string[] {
  if (result.warnings.length === 0) {
    return [];
  }
  const lines = ['', 'warnings'];
  for (const entry of result.warnings) {
    lines.push(
      `  ${entry.code} ${entry.severity.padEnd(6)} ${escapeControlCharacters(entry.persona)}: ${escapeControlCharacters(entry.message)}`,
    );
  }
  return lines;
}

function doctorVerdict(result: DoctorResult): string {
  if (result.strict.failed) {
    return `doctor: ${result.strict.warningCount} warning(s) under --strict`;
  }
  return 'doctor: ok';
}

/**
 * The validation report. Every check listed here ran to completion: `doctor`
 * fails at the first error and never prints a partial success, so a check name
 * in this section is evidence the check did not fail. Each target has its own
 * section, because its mode, live persona and counts are properties of that
 * target rather than of the run.
 */
export function formatDoctor(result: DoctorResult): string {
  const lines = [
    ...doctorHeaderLines(result),
    ...doctorChecksLines(result),
    ...doctorPersonasLines(result),
    ...doctorGuidanceLines(result),
    ...doctorExplainLines(result),
    ...doctorWarningsLines(result),
    '',
    doctorVerdict(result),
  ];
  return `${lines.join('\n')}\n`;
}

export function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

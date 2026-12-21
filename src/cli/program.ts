import { Command } from 'commander';
import {
  CLI_SCHEMA_VERSION,
  CONFIG_PATH,
  DRIFT_CODE,
  EXIT,
  OPENCODE_SUPPORTED_MAJOR,
  OPENCODE_V1_SUPPORTED_MAJOR,
  PRODUCT_NAME,
  PRODUCT_VERSION,
} from '../core/constants.js';
import { FarnaError } from '../core/errors.js';
import type { RenderTarget } from '../render/port.js';
import { RENDERER_PIN } from '../render/upstream.js';
import { formatCapabilityReport } from '../report/capability.js';
import {
  formatCheck,
  formatDoctor,
  formatGenerate,
  formatInit,
  formatJson,
} from '../report/format.js';
import type { SourceCommandOptions } from '../source/remote.js';
import { allCheckDrift, runCheck } from './commands/check.js';
import { runDoctor } from './commands/doctor.js';
import { runGenerate } from './commands/generate.js';
import { runInit } from './commands/init.js';
import { runReport } from './commands/report.js';

export type CliContext = {
  cwd: string;
  renderer: RenderTarget;
  stdout: (text: string) => void;
  /** The process argv, so a pre-command `--json` can still be honoured. */
  argv: readonly string[];
};

type CommandName = 'init' | 'doctor' | 'report' | 'generate' | 'check';

type CommandOutcome = {
  payload: Record<string, unknown>;
  text: string;
  exitCode: number;
};

type SourceCliOptions = {
  source?: string;
  agentVersionId?: string;
  expectDigest?: string;
  controlUrl?: string;
  allowInsecureHttp?: boolean;
};

function sourceCommandOptions(options: SourceCliOptions): SourceCommandOptions {
  return {
    ...(options.source === undefined ? {} : { source: options.source }),
    ...(options.agentVersionId === undefined ? {} : { agentVersionId: options.agentVersionId }),
    ...(options.expectDigest === undefined ? {} : { expectDigest: options.expectDigest }),
    ...(options.controlUrl === undefined ? {} : { controlUrl: options.controlUrl }),
    ...(options.allowInsecureHttp === undefined
      ? {}
      : { allowInsecureHttp: options.allowInsecureHttp }),
  };
}

/** The one machine-readable failure object: the same keys for every command. */
export function failureObject(command: string | null, error: FarnaError): Record<string, unknown> {
  return {
    schemaVersion: CLI_SCHEMA_VERSION,
    command,
    ok: false,
    exitCode: error.exitCode,
    code: error.code,
    subject: error.subject ?? null,
    message: error.message,
    detail: error.detail ?? null,
  };
}

/** The same failure object for a throw that carries no diagnostic code. */
export function unexpectedFailureObject(
  command: string | null,
  message: string,
): Record<string, unknown> {
  return {
    schemaVersion: CLI_SCHEMA_VERSION,
    command,
    ok: false,
    exitCode: EXIT.invalidConfig,
    code: null,
    subject: null,
    message,
    detail: null,
  };
}

/**
 * Strip the repository root from a message that escaped as an untyped error, so
 * the one failure with no diagnostic code still names a repository-relative
 * subject rather than leaking an absolute path. Both separators are handled:
 * the message may come from a platform library or from a tool.
 */
export function redactRoot(message: string, root: string): string {
  const withoutTrailing = root.endsWith('/') || root.endsWith('\\') ? root.slice(0, -1) : root;
  return message
    .replaceAll(`${withoutTrailing}/`, '')
    .replaceAll(`${withoutTrailing}\\`, '')
    .replaceAll(withoutTrailing, '.');
}

/**
 * Run one command and marshal its result. `--json` emits an object on stdout
 * for a typed failure as well as for success; the human line always goes to
 * stderr, and the exit code is always the diagnostic's own code.
 */
async function emit(
  command: CommandName,
  json: boolean,
  context: CliContext,
  run: () => Promise<CommandOutcome>,
): Promise<void> {
  try {
    const outcome = await run();
    context.stdout(json ? formatJson(outcome.payload) : outcome.text);
    if (outcome.exitCode !== 0) {
      process.exitCode = outcome.exitCode;
    }
  } catch (error) {
    if (!(error instanceof FarnaError)) {
      throw error;
    }
    if (json) {
      context.stdout(formatJson(failureObject(command, error)));
    }
    process.stderr.write(`${error.format()}\n`);
    process.exitCode = error.exitCode;
  }
}

/** Commander wiring for the five commands this slice implements. */
export function buildProgram(context: CliContext): Command {
  const program = new Command();
  program
    .name(PRODUCT_NAME)
    .description(
      'Compile named agent personas and resources into harness configuration, prove the output still matches the source, and report what each target carries.',
    )
    .addHelpText(
      'after',
      `\nFive commands: init, doctor, report, generate and check. doctor validates a source without
rendering or writing; report prints the measured capability matrix for every supported target.

Two OpenCode targets are supported, one per run: "opencode" for OpenCode ${OPENCODE_SUPPORTED_MAJOR}.x
(@opencode/cli) and "opencodev1" for OpenCode ${OPENCODE_V1_SUPPORTED_MAJOR}.x (opencode-ai). They write the same
paths in each major's own shapes; configuring both at once is refused.
\nProfile mode: pass --persona <id> to generate or check, or set "active" under a target
in .farna/config.jsonc. Exactly one persona is live and owns the workspace: its
opencode.jsonc is written at the repository root, and its skills, commands and hooks
under .opencode/. Profile mode is supported for both OpenCode targets; agent mode
remains the default.`,
    )
    .version(
      // The compiled-in pin, never the installed renderer: `--version` and
      // `init` must work when the renderer is missing or broken.
      `${PRODUCT_NAME} ${PRODUCT_VERSION} (renderer ${RENDERER_PIN.name} ${RENDERER_PIN.version})`,
      '-v, --version',
    )
    .showSuggestionAfterError()
    .showHelpAfterError()
    // Throw instead of calling process.exit, so main can emit the same JSON
    // failure object for a usage error (an unknown option, a missing value).
    .exitOverride();

  program
    .command('init')
    .exitOverride()
    .description(`create ${CONFIG_PATH} and the empty source directories`)
    .option('--json', 'print one JSON object')
    .action(async (options: { json?: boolean }) => {
      await emit('init', options.json === true, context, async () => {
        const result = await runInit(context.cwd);
        return {
          payload: {
            schemaVersion: CLI_SCHEMA_VERSION,
            command: 'init',
            ...result,
            exitCode: EXIT.ok,
          },
          text: formatInit(result),
          exitCode: EXIT.ok,
        };
      });
    });

  program
    .command('doctor')
    .exitOverride()
    .description('validate the source without rendering or writing anything')
    .option('--explain <path>', 'print the resolved guidance set and selector chain for a path')
    .option('--strict', 'exit 1 when the source produces any warning')
    .option('--source <source>', 'source mode: local (default) or farna-control', 'local')
    .option('--agent-version-id <id>', 'exact published agent version id (farna-control source)')
    .option('--expect-digest <sha256>', 'pinned bundle_digest (farna-control source)')
    .option('--control-url <url>', 'Farna Control base URL (or FARNA_CONTROL_URL)')
    .option('--allow-insecure-http', 'allow plain HTTP only for a loopback or private control host')
    .option('--json', 'print one JSON object')
    .action(
      async (
        options: {
          explain?: string;
          strict?: boolean;
          json?: boolean;
        } & SourceCliOptions,
      ) => {
        await emit('doctor', options.json === true, context, async () => {
          const result = await runDoctor(context.cwd, {
            ...(options.explain === undefined ? {} : { explain: options.explain }),
            ...sourceCommandOptions(options),
            strict: options.strict === true,
          });
          return {
            payload: {
              schemaVersion: CLI_SCHEMA_VERSION,
              command: 'doctor',
              ...result,
              exitCode: result.ok ? EXIT.ok : EXIT.invalidConfig,
            },
            text: formatDoctor(result),
            exitCode: result.ok ? EXIT.ok : EXIT.invalidConfig,
          };
        });
      },
    );

  program
    .command('report')
    .exitOverride()
    .description('print the measured capability matrix for every supported target')
    .option('--json', 'print one JSON object')
    .action(async (options: { json?: boolean }) => {
      await emit('report', options.json === true, context, async () => {
        const result = runReport();
        return {
          payload: result,
          text: formatCapabilityReport(result),
          exitCode: EXIT.ok,
        };
      });
    });

  program
    .command('generate')
    .exitOverride()
    .description('render every live persona and write the verified files into the repository')
    .option('--dry-run', 'print the plan without writing anything')
    .option(
      '--adopt',
      'take ownership of every existing planned managed output (required when the lockfile is missing)',
    )
    .option('--persona <id>', 'run profile mode as this persona (overrides the configured active)')
    .option('--strict', 'write nothing and exit 1 when the source produces any warning')
    .option('--source <source>', 'source mode: local (default) or farna-control', 'local')
    .option('--agent-version-id <id>', 'exact published agent version id (farna-control source)')
    .option('--expect-digest <sha256>', 'pinned bundle_digest (farna-control source)')
    .option('--control-url <url>', 'Farna Control base URL (or FARNA_CONTROL_URL)')
    .option('--allow-insecure-http', 'allow plain HTTP only for a loopback or private control host')
    .option('--json', 'print one JSON object')
    .action(
      async (
        options: {
          adopt?: boolean;
          dryRun?: boolean;
          json?: boolean;
          persona?: string;
          strict?: boolean;
        } & SourceCliOptions,
      ) => {
        await emit('generate', options.json === true, context, async () => {
          const result = await runGenerate(
            {
              cwd: context.cwd,
              dryRun: options.dryRun === true,
              ...(options.adopt === true ? { adopt: true } : {}),
              ...(options.persona === undefined ? {} : { persona: options.persona }),
              ...sourceCommandOptions(options),
              strict: options.strict === true,
            },
            context.renderer,
          );
          return {
            payload: {
              schemaVersion: CLI_SCHEMA_VERSION,
              command: 'generate',
              ...result,
              exitCode: result.ok ? EXIT.ok : EXIT.invalidConfig,
            },
            text: formatGenerate(result),
            exitCode: result.ok ? EXIT.ok : EXIT.invalidConfig,
          };
        });
      },
    );

  program
    .command('check')
    .exitOverride()
    .description('regenerate into a temporary directory and compare with the repository')
    .option('--persona <id>', 'run profile mode as this persona (overrides the configured active)')
    .option('--strict', 'exit 1 when the source produces any warning')
    .option('--source <source>', 'source mode: local (default) or farna-control', 'local')
    .option('--agent-version-id <id>', 'exact published agent version id (farna-control source)')
    .option('--expect-digest <sha256>', 'pinned bundle_digest (farna-control source)')
    .option('--control-url <url>', 'Farna Control base URL (or FARNA_CONTROL_URL)')
    .option('--allow-insecure-http', 'allow plain HTTP only for a loopback or private control host')
    .option('--json', 'print one JSON object')
    .action(
      async (
        options: { json?: boolean; persona?: string; strict?: boolean } & SourceCliOptions,
      ) => {
        await emit('check', options.json === true, context, async () => {
          const result = await runCheck(context.cwd, context.renderer, {
            ...(options.persona === undefined ? {} : { persona: options.persona }),
            ...sourceCommandOptions(options),
            strict: options.strict === true,
          });
          const payload: Record<string, unknown> = {
            schemaVersion: CLI_SCHEMA_VERSION,
            command: 'check',
            ...result,
          };
          if (!result.ok) {
            // The same failure keys the typed-error path carries, so a consumer
            // never has to special-case drift to learn it failed. The top-level
            // code is always the drift code; an item's own code (`W107` for
            // content outside ownership) stays in the `drift` array, because a
            // path that sorts first must not decide what kind of failure the run
            // is. A `--strict` failure with no drift has no drift code to carry.
            const drift = allCheckDrift(result);
            if (drift.length > 0) {
              payload['code'] = DRIFT_CODE;
              payload['subject'] = drift[0]?.path ?? null;
              payload['message'] = 'managed output drifted from a fresh render';
            } else {
              payload['code'] = null;
              payload['subject'] = null;
              payload['message'] = `--strict failed: ${result.strict.warningCount} warning(s)`;
            }
          }
          return { payload, text: formatCheck(result), exitCode: result.exitCode };
        });
      },
    );

  // A listener here replaces Commander's default "unknown command" error and
  // process exit, so the same machine-readable object can be emitted.
  program.on('command:*', (operands: string[]) => {
    const attempted = operands[0] ?? '';
    const message = `unknown command "${attempted}"`;
    if (context.argv.includes('--json')) {
      context.stdout(
        formatJson(unexpectedFailureObject(attempted === '' ? null : attempted, message)),
      );
    }
    process.stderr.write(`${PRODUCT_NAME}: ${message}\n`);
    process.exitCode = EXIT.invalidConfig;
  });

  return program;
}

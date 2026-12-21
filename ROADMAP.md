# Roadmap

`farna-bootstrapper` compiles named agent personas and their resources into the configuration a
coding harness reads, and proves that the committed output still matches the source. The latest
published release is **0.5.1** (2026-12-09).

This is a pre-1.0 project. Everything below describes what exists today and what is intended next;
it is not a promise of dates or a claim of production readiness.

## Shipped

What the published 0.5.1 release does. All of it is covered by the test suite and by CI.

- **Five commands.** `init`, `doctor`, `report`, `generate` and `check`. `doctor` validates a source
  without rendering or writing; `report` prints the measured capability matrix and reads no source;
  `generate` renders, verifies and writes; `check` re-renders into a temporary directory and exits
  `1` on any drift without writing.
- **Three targets.** `claudecode`; `opencode` for OpenCode 2.x (`@opencode/cli`); and `opencodev1`
  for OpenCode 1.x (`opencode-ai`). Agent mode works on all three. Profile mode works on all three.
- **Six resource kinds plus a model class.** `rule`, `permission`, `mcp`, `skill`, `command` and
  `hook`, with the persona's model declared as a class in the persona file.
- **Single-parent composition.** `extends` names at most one base persona. Rules and permissions are
  unioned, the stricter permission value wins, and two different concrete models in one composed set
  are refused rather than silently overridden.
- **Recorded ownership.** `.farna/lock.json` records every managed file with its ownership shape: a
  whole file's size and SHA-256, an owned set of top-level JSON keys, or a region body with its id,
  size and SHA-256. It also records each persona's composition and digests, the source warnings, and
  the pinned renderer identity. It contains no timestamps, hostnames or absolute paths.
- **A pinned renderer.** `rulesync` is pinned to an exact version and a tarball integrity. A
  different version, or an integrity npm recorded differently, is refused; when no integrity can be
  found the version check still applies and `W114_RENDERER_INTEGRITY_UNVERIFIED` names the gap.
- **Fail-closed generation.** Every gate runs before the first byte is written, managed files are
  staged and renamed, and one `generate` runs at a time through a local single-writer lock.
- **`--strict` on `doctor`, `generate` and `check`.** Any warning still prints, but the command exits
  `1`. `generate --strict` fails closed before the first byte, so a warning leaves no file written
  and no partial tree; `doctor` and `check` report and exit `1`. The warning set, the rendered bytes
  and every severity are unchanged, and `--json` carries the warnings with the strict outcome. CI
  runs `check --strict` on the committed configuration.
- **Reproducible checking.** Two clean runs of the same source on one machine produce identical bytes
  and an identical lockfile, and `check` reports drift instead of repairing it silently. The same
  rules are machine-independent: the lockfile records no timestamp, hostname, absolute path, user
  name or process id, and `.gitattributes` pins generated line endings to LF. `init` merges those
  pins, including a `**/AGENTS.md` line, so a nested native per-directory `AGENTS.md` at any depth is
  pinned to LF too and a CRLF checkout cannot make `check` report drift the source never declared.
- **Multi-target rendering in one run.** A single `generate` or `check` resolves, renders and
  verifies every configured target, with a per-target lockfile entry and mode plan. `claudecode`
  combines with one OpenCode target; configuring both OpenCode majors is `F005_CONFLICT` (exit 2)
  because they would own the same locations. A mixed config can run one target in agent mode and
  another in profile mode, and `--persona` applies to each target that supports it.
- **Region ownership.** A managed text file may carry marked regions. `check` compares only the body
  between the `<!-- farna:begin <id> -->` and `<!-- farna:end <id> -->` marker lines, so bytes
  outside a region are the user's and are never drift. `generate` creates the file when absent and
  replaces a recorded body in place; `--adopt` appends the block to an existing unmarked file. A
  malformed marker, a duplicate id, a nested region, a CRLF file or a non-UTF-8 file is refused with
  `F001` naming the line, and a BOM is preserved. A recorded region the source no longer produces is
  stripped from the file, which is removed only when nothing else remains.
- **Claude Code profile mode.** `claudecode` supports profile mode. The live persona owns its whole
  agent file under `.claude/agents/`, `.mcp.json` with the owned key `mcpServers`,
  `.claude/settings.json` with the owned key `hooks`, and its instruction text in the
  `claude-instructions` region of `CLAUDE.md`. `mcp` and `hook` are refused in agent mode and
  carried in profile mode; `skill` and `command` are refused in every mode.
- **A generated capability page.** [`docs/capability-matrix.md`](docs/capability-matrix.md) is
  generated by `scripts/capability-page.mjs` from the `report` output, with a CI staleness gate.
  Every capability cell and every permission-key cell names the test that observes it.
- **Self-dogfood.** This repository's own `.claude/agents/maintainer.md` and
  `.opencode/agents/maintainer.md` are both generated from the same `.farna/` source, as the
  `claudecode` and `opencode` targets in agent mode. `check` runs in CI so an unregenerated source
  change or a hand-edited generated file fails the build.
- **A coverage gate.** The Linux CI test step runs `npm run test:coverage` with V8 coverage over
  `src/**`, a text summary and `coverage/lcov.info`, floored at statements 89, branches 80, functions
  95 and lines 89. The macOS job stays on plain `npm test`, and the test-count gate is unchanged.
- **The same CI steps on macOS.** A second CI job runs on macOS with every step identical to the
  Linux job apart from the test step, which stays on plain `npm test` while Linux runs the suite
  through the coverage gate; the job passed on its first run, including the full test suite and the
  `check` gate, so the tool is verified on macOS as well as on Linux.
- **A renderer-upgrade routine.** A weekly scheduled workflow (`.github/workflows/renderer-pin.yml`)
  detects when the pinned renderer is behind the published npm version, opens one tracking issue
  while it is behind, and closes it when the pin catches up. Absorbing an upgrade stays a documented
  manual procedure ([CONTRIBUTING.md](CONTRIBUTING.md#absorbing-a-renderer-upgrade)), because every
  emitted byte change needs a human explanation.

## Next

The ordered near-term work. Each item is a concrete outcome, not a theme.

1. **Remote source mode (in main, unreleased).** `doctor`, `generate` and `check` accept an explicit
   `--source farna-control` fetch of a pinned, digest-verified canonical agent bundle from the
   operator's own Farna Control instance. Local `.farna/` source remains the zero-network default;
   remote failure never falls back to local source, and the lockfile records the source kind,
   exact version/digest and remote network-use warning. `init` and `report` never fetch.
2. **Exercise the tracking issue's full lifecycle.** The renderer-pin workflow has run only on the
   path where the pin matches the published version. When the next renderer version is published,
   confirm that it opens one issue, comments weekly while the pin stays behind, and closes that
   issue when the pin catches up.

The work under Later is ordered by intent, not committed; an item moves here when it is chosen next.

## Later

The larger work, deliberately not next, with the reason each one waits.

- **More harnesses in the measured capability matrix.** The generated
  [`docs/capability-matrix.md`](docs/capability-matrix.md) page is shipped for the three supported
  targets; growing the measured matrix to more of the renderer's target ids waits for recorded
  demand. Each one follows the
  [Adding a verified target](CONTRIBUTING.md#adding-a-verified-target) checklist.
- **The remaining declared-but-not-implemented source features** named in the README: per-target
  `exclude` and target filters, `patch`/`replaceWith`, `--accept-config` gating,
  `.farna/local.jsonc` overrides, model resources, and workspace resource kinds in agent mode.
- **A starter library of example personas.** The `examples/` trees show complete source trees, but
  there is no curated set of personas to start from.
- **Compiled standalone binaries and release checksums.** The package is published as an npm tarball
  with provenance today.

## Not planned

These are absent by design, restated here so a reader does not have to ask:

- An agent runtime, launcher or framework. The tool writes configuration and never runs an agent,
  proxies a model, or manages a session.
- A Farna-operated model gateway or hosted service. This package hosts no server and has no
  account.
- Telemetry or phone-home. There is no analytics package, usage ping or crash reporter.
- An implicit or Farna-operated control-plane dependency. Local `.farna/` source generation and
  checking make no network request; explicit `--source farna-control` makes one bounded fetch to
  the operator's own Farna Control instance.
- A prebuilt Windows binary in this line. The tool is distributed as a Node package rather than a
  native executable, and CI runs on Linux and macOS, not Windows.
- A GUI. The interface is the CLI.
- A caching render root. The profile is the repository root, never a cache directory or a
  subdirectory below another config.

## How this roadmap is kept true

A change that moves a capability updates this file and the README in the same pull request, so the
two cannot drift apart. The CHANGELOG records what shipped in each release, and `check` keeps this
repository's own generated configuration honest against its source.

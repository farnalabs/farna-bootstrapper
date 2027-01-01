# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0, a minor
release may contain a breaking change; every change of that kind is listed under **Changed**.

## [Unreleased]

### Added

- **Explicit remote source mode.** `doctor`, `generate` and `check` accept
  `--source farna-control --agent-version-id <id> --expect-digest <sha256>` with the control base
  URL from `--control-url` or `FARNA_CONTROL_URL` and the bearer token only from
  `FARNA_CONTROL_AGENT_BUNDLE_TOKEN`. One bounded fetch (2 MiB, 512 files, 15 s timeout) of the
  canonical digest-verified bundle runs before the existing offline deterministic compiler; local
  `.farna/` source remains the zero-network default, `init` and `report` never fetch, and remote
  failure never falls back to local source. HTTPS is the default with `NODE_EXTRA_CA_CERTS` trust;
  plain HTTP requires `--allow-insecure-http` and a loopback/private host.
- **Canonical bundle response contract.** Strict schemaVersion 1 canonical JSON bytes
  (`agentId`, `agentVersionId`, `harness`, `personaId`, `modelId`, sorted relative `.farna` source
  files), strict UTF-8 text, duplicate-key/canonical-byte rejection, path/symlink/executable/schema
  validation, no secret references or credentials. Raw response bytes are SHA-256 hashed against
  `--expect-digest` before parsing or writing.
- **New remote source diagnostics and exit code 6.** `F013_SOURCE_CONFIG`,
  `F014_SOURCE_AUTH_FAILED`, `F015_SOURCE_UNREACHABLE`, `F016_SOURCE_DIGEST_MISMATCH`,
  `F017_SOURCE_INVALID_BUNDLE`, `F018_SOURCE_TOO_LARGE`, `F019_SOURCE_PATH_UNSAFE` and
  `F020_SOURCE_UNSUPPORTED_SCHEMA` are documented in the README and design reference.
- **Shared golden bundle fixture and loopback tests.** The canonical golden bytes are pinned under
  `tests/fixtures/remote-bundle/`, with unit, loopback HTTP integration and built-CLI tests covering
  success, digest mismatch, auth/URL/TLS/HTTP config, invalid/oversize/path/schema bundles, token
  non-disclosure and local zero-network behaviour.

### Changed

- **Lockfile schema version 3.** `.farna/lock.json` records the `source` record (`kind: "local"` or
  `kind: "farna-control"` with `agentId`, `agentVersionId`, `bundleDigest` and `networkAccess: true`
  as the remote-source network warning) alongside the bootstrapper (`product`) and renderer pins.
  It records no URL, host, token or fetch time. Version 1 and 2 lockfiles remain readable and are
  normalised as local source; `check` reports them pending until the next `generate` writes
  version 3. The committed self-dogfood lockfile is regenerated.
- **Documentation claims.** README, design reference, roadmap and security policy now state that
  local source generation/checking is zero-network and that explicit remote source performs one
  bounded fetch; no hosted service or telemetry is claimed.
- **Renderer pin moved to `rulesync` 53.0.0** (from `43.20.1`). No emitted artefact changes: every
  golden (the Claude Code agent, instructions, MCP and settings files, the V1 and V2 OpenCode agent
  files, the V1 `opencode.jsonc` and hooks plugin, and the composed persona) is byte-identical, and
  the committed dogfood output is unchanged. `.farna/lock.json` changes only in its recorded renderer
  version and integrity; its schema stays version 3. `report` and `report --json` emit the same
  shapes and cells, so the matrix and containment matchers are unchanged. The generated capability
  page moves in its renderer-version line and its not-measured list, because the renderer now accepts
  90 target ids (up from 81): it adds `aiderdesk`, `codexcli-plugin`, `commandcode-plugin`,
  `copilotcli-plugin`, `freehand`, `fx`, `gitlabduo-plugin`, `rovo`, `traecn` and `warpfactory`,
  and drops `firebender`. The renderer also gains the `models` and `workflows` features. None of
  the new targets or features is adopted; each needs recorded demand first.
- **Renderer pin moved to `rulesync` 60.0.1** (from `53.0.0`). No emitted artefact bytes change:
  every golden (the Claude Code agent, instructions, MCP and settings files, the V1 and V2 OpenCode
  agent files, the V1 `opencode.jsonc` and hooks plugin, and the composed persona) and the committed
  `.claude/agents/maintainer.md` and `.opencode/agents/maintainer.md` stay byte-identical.
  `.farna/lock.json` changes only in its recorded renderer version and integrity; its schema stays
  version 3. `report` and `report --json` emit the same shapes and cells, so the matrix and
  containment matchers are unchanged apart from updated measurement comments. The generated
  capability page moves in its renderer-version line and its not-measured list: the renderer still
  accepts 90 target ids, dropping `tabnine` and adding `kimchi`. `rulesync` 60.0.1 pins
  the vulnerable `js-yaml-v4` alias at 4.3.2, so `package.json` overrides it to `js-yaml` 4.3.3
  (GHSA-2xrw-5p2q-h55j); the installed renderer itself is unchanged.

### Fixed

- **Symlinked source, config and managed files are refused on Windows.** The shared reader relied
  on `O_NOFOLLOW` too, so it read through the link.
- **A symlinked npm lock record is refused on Windows.** Windows has no `O_NOFOLLOW`, so the
  link was followed and its integrity value trusted. It is now `F010` on every platform.

## [0.5.1] - 2026-12-09

### Added

- **`--strict` on `doctor`, `generate` and `check`.** When the source produces any warning, the
  command still prints the warnings and its report but exits `1`. `generate --strict` fails closed
  before the first byte, so a warning leaves no file written and no partial tree; `doctor` and
  `check` report and exit `1`. The warning set, the rendered bytes and every severity are unchanged,
  and `--json` carries the warnings with the strict outcome (`enabled`, `failed`, `warningCount`).
- **A coverage gate.** The Linux CI test step now runs `npm run test:coverage`
  (`vitest run --coverage`) with V8 coverage over `src/**`, a text summary and `coverage/lcov.info`,
  and floors at statements 89, branches 80, functions 95 and lines 89 — the measured figures rounded
  down to whole percent. The macOS job stays on plain `npm test`, and the test-count gate is
  unchanged.

### Fixed

- **Nested native `AGENTS.md` pinned to LF.** `init` now merges `**/AGENTS.md text eol=lf` into the
  consumer's `.gitattributes` alongside the root `/AGENTS.md` line. A native guidance unit is a
  per-directory `AGENTS.md` at an arbitrary depth, which the root pin did not cover, so a CRLF
  checkout could change its bytes and make `check` report drift the source never declared.

## [0.5.0] - 2026-12-06

### Added

- **Per-directory native guidance.** A guidance unit may now declare `emit: native` (the default
  remains `emit: router`). A native unit must be `load: scoped` and name a repo-relative
  `directory`; the build writes `<directory>/AGENTS.md` as a generated whole file instead of a
  `.farna-guidance/<id>.md` router file. The `scope` stays the selector the router and
  `doctor --explain` use; the `directory` is where the file is written. The root `AGENTS.md` router
  lists each native file with its directory and scope beside the router-emitted scoped files.
  `directory` is repo-relative and root-confined, may not be `.` or `.farna-guidance` (or a
  descendant), and may not nest with another native directory; the refusal is
  `F001_INVALID_CONFIG`. Two native units writing one file are refused too.
- **`check` inventories every `AGENTS.md`.** When the source declares guidance, `check` walks the
  profile root without following symbolic links (excluding `.git` and `node_modules`) and
  classifies each `AGENTS.md`: recorded and byte-equal passes; recorded and drifted is drift;
  unrecorded fails closed naming the path; a user-owned file passes only when declared in
  `guidance.userOwned: [{path, sha256}]` with a matching digest; a symlinked file or a symlinked
  ancestor fails; nesting with a native directory fails. A repository with no guidance is not
  failed for an unrelated `AGENTS.md`.
- **Profile tree SHA.** `check` computes a deterministic digest of the generated profile tree (the
  root and native `AGENTS.md`, every `.farna-guidance/**` file, the generated
  `.opencode/agents/<persona>.md` and `.farna/lock.json`) and prints `profile_tree_sha: <hex>` with
  the JSON field `profileTreeSha`, so a pipeline can compare the checked tree with the tree a run
  observed. The digest is an observed value and is never written to the lockfile.
- **Guidance capability row.** `report` and the generated capability page now carry a `guidance`
  capability per target. The workspace axis is `emulated`, not `native`: the compiler emits the
  files but hierarchical loading by a harness is not measured in this release; a harness presence
  probe is the next change.

### Changed

- **The safety spine remains always-on.** A `safety: true` unit must be `always` and router-emitted;
  a native per-directory file can never be the sole carrier of a safety control.
- **`guidance` is now a measured capability** in `report` and `docs/capability-matrix.md` (eight
  columns instead of seven).

## [0.4.0] - 2026-12-06

### Added

- **Scoped guidance for profile mode.** A new `guidance` resource kind stores one Markdown unit per
  file under `.farna/resources/guidance/<id>.md`, with `load: always` (the default) or `load:
  scoped` plus one or more repo-relative glob scopes. A persona opts in with
  `resources: [guidance/<id>]`. The resolver unions units across the single-parent `extends` chain,
  dedupes by id, refuses two bodies for one id, and sorts canonically. A `safety: true` unit is the
  non-scopable spine: it must be always-on and cannot declare a scope. Guidance is refused in agent
  mode exactly like `mcp` and `hook`; it is a workspace/profile-only surface.
- **Generated guidance files.** In profile mode the build writes the root `AGENTS.md` whole file with
  the always-on units and a deterministic router of the scoped set, plus one file per scoped unit
  under `.farna-guidance/<id>.md`, outside the harness auto-load set. The root `AGENTS.md` is a
  whole-file lockfile record and must stay within a hard **20 KiB (20,480-byte)** always-on ceiling;
  `generate`, `check` and `doctor` refuse a larger surface. Scoped selection uses the workspace
  Context Router rules verbatim: repo-relative globs, any `/-normalised` suffix, case-insensitive,
  every match loads. `.farna/lock.json` records each file as a whole-file entry and records the
  resolved guidance metadata (`id`, `load`, `scope`, `safety`, winning persona, digest). No
  `guidance/manifest.json` is written.
- **`check` and `doctor` cover guidance.** `check` compares the expected guidance set byte for byte,
  reports a missing or extra file as drift, and reports a scope change even when the rendered bytes
  are identical. `doctor` validates the scope grammar and root confinement, orphan guidance, load /
  scope consistency, the safety spine and a 20 KiB always-on ceiling, and `doctor --explain <path>`
  prints the resolved set and the selector chain for a path using the same matcher as a run.
- **A runnable guidance example.** [`examples/guidance/`](examples/guidance/) is a profile-mode
  source tree with one always-on safety spine and two scoped units, and its own README walks through
  what each scope selects and how `doctor --explain` reports it.

### Changed

- **Renderer pin moved to `rulesync` 43.20.0** (from `43.14.0`). One emitted artefact changes: the
  V1 OpenCode hooks plugin (`.opencode/plugins/rulesync-hooks.js`). Its command runner now carries a
  `postToolUse` command's `echo: "stdout"` output: a hook that declares `echo: "stdout"` has its
  stdout written through to the host and its stderr written to the host when it times out, and its
  `stdout`/`stderr` streams are read only when the declared `echo` asks for them. This follows
  rulesync's `postToolUse` output plumbing; the `preToolUse`, `sessionStart` and blocking paths keep
  their previous shapes. The V2 OpenCode plugin carries the same command-runner change but is not
  byte-pinned by a golden; every other emitted artefact (the V1 and V2 agent files, the V1
  `opencode.jsonc`, the commands, the skills and the `claudecode` golden) is byte-identical. The
  committed dogfood output is regenerated, and `.farna/lock.json` changes only in its recorded
  renderer version and integrity; its schema stays version 2. The generated capability page is
  regenerated because the renderer now accepts 81 target ids (up from 71); the new ids are listed as
  not measured and none is adopted.
- **Renderer pin moved to `rulesync` 43.20.1** (from `43.20.0`). No emitted artefact changes. The
  patch is a security fix to rulesync's OpenCode *import* path (which this project's `generate` flow
  does not use), warning-only fixes for the Antigravity and Codex CLI targets, additions to
  rulesync's own test suite and dependency bumps. Every golden (the V1 and V2 agent files, the V1
  `opencode.jsonc`, the V1 hooks plugin, the commands, the skills and the `claudecode` golden) is
  byte-identical, the generated capability page moves only in its renderer-version line, and the
  committed dogfood output is unchanged. `.farna/lock.json` changes only in its recorded renderer
  version and integrity; its schema stays version 2.
- **`init` pins the guidance outputs to LF.** It adds `/AGENTS.md` and `/.farna-guidance/**` to
  `.gitattributes`, so a CRLF checkout cannot make a generated guidance file look like drift.

### Removed

- **`W118_PERSONA_FLAG_NOT_APPLIED` was removed.** It could never be emitted, because every supported
  target supports profile mode, and no released lockfile can contain it: it was published as dormant
  in 0.3.0 and is invocation-level, never written to the lockfile.

### Security

- **The transitive `cross-spawn` dependency moved to 7.1.2.** The previous 7.0.6 lockfile entry was
  in the window covered by the critical command-injection advisories (GHSA-ghv9-86vm-4v8m,
  GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f). No manifest range changed; the lockfile now records
  the patched version.

## [0.3.0] - 2026-11-25

### Added

- **Region ownership.** A managed text file may carry one or more marked regions. A region is
  delimited by `<!-- farna:begin <id> -->` and `<!-- farna:end <id> -->`, and the lockfile records a
  `region` entry with the region id and the digest and size of the body between the markers. `check`
  compares only the body, so bytes outside a region are the user's and are never drift. `generate`
  creates the file when it is absent, replaces a recorded body in place, and refuses an existing
  unmarked file with `F007` unless `--adopt` appends the block at the end. A malformed marker, a
  duplicate id, a nested region, a CRLF file or a non-UTF-8 file is refused with `F001` naming the
  line, and a BOM is preserved. A recorded region the source no longer produces is stripped from the
  file, which is removed only when nothing else remains.
- **Claude Code profile mode.** `claudecode` now supports profile mode. The live persona produces
  its whole file `.claude/agents/<id>.md`, `.mcp.json` with the owned key `mcpServers`,
  `.claude/settings.json` with the owned key `hooks`, and its instruction text in the
  `claude-instructions` region of `CLAUDE.md`. `mcp` and `hook` are refused on `claudecode` in agent
  mode and accepted in profile mode; `skill` and `command` remain refused in every mode. The
  `permissions` key of `.claude/settings.json` is not authored or owned, because the live persona's
  permission is already carried in the agent frontmatter.
- **A generated capability page.** [`docs/capability-matrix.md`](docs/capability-matrix.md) is
  generated by `scripts/capability-page.mjs` from `report`, and CI runs
  `node scripts/capability-page.mjs --check` so a stale page cannot merge. Every capability cell and
  every permission-key cell names the test that observes it.
- **A structured diagnostic `detail`.** A diagnostic may carry a `detail` block, printed as an
  indented block on the human surface. The failure JSON carries `detail`, `null` when absent. The
  region `--adopt` refusal uses it for the exact block to add.

### Changed

- **`--persona` now covers Claude Code.** The flag applies to every configured target that supports
  profile mode, now including `claudecode`, so on a mixed config Claude Code runs in profile mode
  instead of staying in agent mode.
- **`W118_PERSONA_FLAG_NOT_APPLIED` is dormant for the supported targets.** No currently supported
  target emits it, because all three support profile mode. The code is retained because a lockfile
  may record it and the reader validates the warning code, and a future target without profile mode
  would need it. It is invocation-level and is never written to the lockfile.
- **`init` merges three more `.gitattributes` lines.** `/.mcp.json`, `/.claude/settings.json` and
  `/CLAUDE.md` are pinned to LF. A repository created before this change should re-run `init`, or
  add the lines itself, so the new managed files are compared byte for byte across platforms.
- **The lockfile accepts a `region` entry.** A region entry carries `regionId` and the digest and
  size of the body between its markers; `schemaVersion` stays 2.

### Fixed

- **`report` refuses an unsupported target row.** A capability snapshot row whose id is not a
  supported target is refused instead of accepted.
- **A `region` lockfile entry with no region id is refused.** It was previously treated as a whole
  file; the reader now refuses it.

## [0.2.0] - 2026-11-25

### Added

- **Multi-target rendering in one run.** A config may name more than one target, at most one per
  output-path family: `claudecode` together with one of `opencode` or `opencodev1`. A single
  `generate` or `check` resolves, renders and verifies every configured target, with a per-target
  lockfile entry and mode plan. A mixed config can run one target in agent mode and another in
  profile mode.
- **A static location-collision guard.** Two targets that would write the same managed location are
  refused before any render or write, with `F005_CONFLICT` and exit `2`. This is the one existing
  diagnostic that changes: a config naming both OpenCode targets used to fail as
  `F001_INVALID_CONFIG` with exit `1`, and now fails as `F005_CONFLICT` with exit `2`.
- **Per-target modes and `--persona`.** `--persona` applies to every configured target that
  supports profile mode; a target that does not (Claude Code) stays in agent mode and reports
  `W118_PERSONA_FLAG_NOT_APPLIED`. That warning is invocation-level and is never written to the
  lockfile.
- **The self-dogfood covers both targets.** This repository's `.farna/` configures `claudecode` and
  `opencode` in agent mode, and `generate` writes `.claude/agents/maintainer.md` and
  `.opencode/agents/maintainer.md` plus the version 2 lockfile; CI's `check` proves both.

### Changed

- **Lockfile schema version 2.** `.farna/lock.json` now records a `targets` map keyed by target id,
  each entry carrying that target's `mode`, `activePersona`, `notLive`, `personas` and `files`;
  `product`, `renderer`, `configDigest` and `warnings` stay at the top level. A version 1 lockfile is
  still read and normalised to the version 2 in-memory shape.
- **A per-target CLI payload.** `generate`, `check` and `doctor` now return a `targets` array (and
  human output one section per target) instead of the single-target `target`, `mode`,
  `activePersona` and `notLive` fields. `check` also gained a run-level `pending` list. This is a
  breaking change to the `--json` payload.
- **Renderer pin moved to `rulesync` 43.14.0** (from `43.13.0`). One emitted artefact changes: the
  V1 OpenCode hooks plugin (`.opencode/plugins/rulesync-hooks.js`). Its `preToolUse` stdout-result
  parser now returns early when stdout does not parse to an object, reads
  `hookSpecificOutput.permissionDecision` when that field is present, and otherwise falls back to
  the legacy `decision: "block"` and `reason` fields, so a hook that reports its block in the older
  shape is still honoured. The V2 OpenCode plugin carries the same parser change but is not
  byte-pinned by a golden. Every other emitted artefact is byte-identical: the V1 and V2 agent
  files, the V1 `opencode.jsonc`, the commands, the skills and the `claudecode` golden are
  unchanged. The committed dogfood output is regenerated, and `.farna/lock.json` changes only in
  its recorded renderer version and integrity; its schema stays version 2.

**Migration.**

- **One `generate` upgrades an existing lockfile.** After upgrading, `check` reports the version 1
  lockfile as `pending` and still exits `0`. The first `generate` then rewrites `.farna/lock.json`
  to schema version 2, so run it once and commit the result.
- **A JSON consumer reads a `targets` array.** A script that parsed the `--json` payload of
  `generate`, `check` or `doctor` must now read the `targets` array instead of the single-target
  `target`, `mode`, `activePersona` and `notLive` fields.
- **Both OpenCode targets now fail differently.** A config that named both now exits `2` with
  `F005_CONFLICT` instead of `1` with `F001_INVALID_CONFIG`; configure at most one of the two
  OpenCode majors.

## [0.1.3] - 2026-11-24

### Added

- **Self-dogfood.** This repository now generates its own configuration from `.farna/`:
  `.claude/agents/maintainer.md` and `.farna/lock.json` are generated and committed, and CI runs
  `check`, so a source change that was not regenerated, or a generated file edited by hand, fails
  the build. The dogfood covers the `claudecode` target in agent mode only.
- **A macOS CI job.** CI runs a second job on macOS with every step identical to the Linux job, so
  the same install, build, test, audit and `check` steps are proven on both platforms.
- **Weekly renderer-pin tracking.** `.github/workflows/renderer-pin.yml` compares the pinned
  renderer with the published npm version once a week, opens one tracking issue when the pin is
  behind, comments on that issue weekly while it stays behind, and closes it when the pin catches
  up. It never bumps anything. A new `## Absorbing a renderer upgrade` runbook in
  [CONTRIBUTING.md](CONTRIBUTING.md#absorbing-a-renderer-upgrade) documents the manual absorb
  procedure.
- **A roadmap.** [ROADMAP.md](ROADMAP.md) records what is shipped, what is next and what is
  deliberately out of scope, and the README status section links to it.

### Changed

- **Renderer pin moved to `rulesync` 43.13.0** (from `43.11.0`), absorbed in two explained steps.
  An OpenCode agent file whose description contains a comma now writes it as a plain YAML scalar
  instead of a single-quoted one: the renderer replaced its frontmatter serialiser (`gray-matter`'s
  YAML 1.1 writer) with YAML 1.2, where a comma is plain-safe. The pin also carried the 43.12.0
  change: a `session-start` hook runs with `context: true`, so its stdout is captured as session
  context while its stderr streams to the host, and the plugin's run helper returns its result on
  success. The `claudecode` golden is byte-identical. Because the agent files and the plugin are
  managed output, `check` reports drift on an existing project until the next `generate`.

### Fixed

- **An emitted OpenCode hook matcher now fires.** The generated hooks plugin writes the tool ids the
  harness reports, lowercased and anchored, instead of the canonical names: `Edit|Write` is written
  as `^(?:edit|write)$`, and `Bash` as `^(?:bash)$` on V1 and `^(?:shell)$` on V2. OpenCode reports
  those lowercase ids, so a declared matcher matches a tool call instead of silently never
  matching. The containment gate applies the same translation before comparing.

## [0.1.2] - 2026-11-23

### Added

- **`doctor`.** Validates a `.farna` source without rendering or writing: the config schema, persona
  and resource references, `extends` cycles, the model map, target support, permission categories
  and patterns, secret references, path and symlink safety, and the profile-mode invariants. It
  reuses the same config loader, source loader and resolver as `generate` and `check`, so it cannot
  accept a source they refuse. A failure carries the same typed code and exit status; `--json`
  emits one object, and the human report lists every check that ran, every resolved persona and
  resource with its source path, and every warning.
- **`report`.** Prints the measured capability matrix for all three supported targets, with two
  emissions per capability (per persona and workspace level) and a per-key permission table. The
  vocabulary is `native`, `emulated`, `dropped` and `unknown`; `unknown` renders as `[?] not
  measured` and is never a tick. `--json` emits the same claim as data. The command reads no source
  tree and writes nothing.
- **A structural matrix guard.** `verifySnapshot` refuses (F010) a snapshot measured against a
  different renderer, a missing supported-target row, or an `unknown` cell on a promised target.

### Changed

- The README, `CONTRIBUTING.md` and `--help` describe the five-command surface and the capability
  report.

### Fixed

- The `CONTRIBUTING.md` release example used `v0.1.0` as its tag; it now uses the current release
  version.

## [0.1.1] - 2026-11-22

### Added

- **Persona `mode`.** A persona may declare `mode: primary`, `subagent` or `all`, which both
  OpenCode targets emit as the per-agent `mode`. The default when the key is absent is `subagent`,
  so an existing source renders byte for byte as before. The value composes with `extends`: a
  derived persona inherits its base's mode and may override it.
- **`W117_PERSONA_MODE_IGNORED`.** Claude Code has no primary/subagent mode, so a persona that
  declares `mode` on the `claudecode` target is reported at info severity, naming the persona and
  the target, and the emitted Claude Code file carries no `mode` key.

Both OpenCode examples now declare `mode: primary` on their live persona, and the README documents
the field, its composition and the Claude Code warning.

## [0.1.0] - 2026-11-22

The first public release. `farna-bootstrapper` compiles named agent personas and their resources
into the configuration a coding harness reads, records what it wrote, and proves the committed
output still matches the source.

### Added

- **Three commands.** `init` creates the `.farna/` source root, the empty resource directories, and
  the `.gitignore` and `.gitattributes` lines the generated files need. `generate` renders,
  verifies and writes the managed files plus `.farna/lock.json`; `--dry-run`, `--adopt` and
  `--json` are supported. `check` re-renders into a temporary directory and exits `1` on any drift.
- **Three targets.** `claudecode` writes `.claude/agents/<id>.md`; `opencode` (OpenCode V2, package
  `@opencode/cli`) and `opencodev1` (OpenCode V1, package `opencode-ai`) both write
  `.opencode/agents/<id>.md` in each major's own shapes. Exactly one target is configured per run.
- **OpenCode V1 support (`opencodev1`).** The V1 target writes OpenCode 1.x shapes: V1 agent
  frontmatter with `name` and the per-tool `permission` map, the flat `mcp.<name>` map with
  `enabled: true`, V1 command frontmatter and the `RulesyncHooksPlugin` module. Profile mode works
  for both OpenCode targets, and a target switch rewrites the recorded paths in place rather than
  orphaning them. Configuring both OpenCode targets in one run is `F001`. `examples/opencode-v1/`
  is the V1 profile-mode example; `examples/opencode-v2/` is the V2 profile-mode example and uses
  `@opencode/cli`.
- **Agent and profile modes.** Agent mode is the default and carries every persona per agent.
  Profile mode, supported for both OpenCode targets, makes exactly one persona live so it can own
  the workspace: `opencode.jsonc` at the repository root, plus its skills, commands and hooks under
  `.opencode/`. `targets.opencode.active` selects the persona, and `--persona` overrides it for one
  run. Every resolved-but-not-live persona is reported (`notLive`).
- **Persona composition.** A persona may extend one base persona. Rules and permissions are unioned
  by `(kind, id)`, the stricter permission value wins, and two different concrete models in one
  composed set are refused.
- **Six resource kinds plus a model class.** `rule`, `permission`, `mcp`, `skill`, `command` and
  `hook` are strict sources; a persona names its model class in the persona file. MCP credentials
  are environment references only.
- **Permission mapping.** Canonical categories map to each target's own byte form: Claude Code's
  `Read`/`Write`/`Edit`/`Bash`/`Agent` entries and per-agent `tools`/`disallowedTools`; OpenCode's
  ordered `{ action, resource, effect }` records. A category neither target can carry is refused rather
  than emitted as an inert string. An opt-in Claude Code `tools` allow-list is reported when it
  narrows the tool set.
- **Ownership with an explicit record.** `.farna/lock.json` records every managed path with its
  size and SHA-256, each persona's composition and digests, the source warnings, and the pinned
  renderer identity. It contains no timestamps, hostnames or absolute paths. `generate` removes a
  recorded orphan only when it is in a managed location, is still a regular file, still has the
  recorded bytes, and is recorded. `opencode.jsonc` is owned by its `mcp` key only, edited in
  place so the user's own keys and comments survive.
- **Renderer pin.** `rulesync` is pinned to exactly `43.11.0` with a tarball integrity, imported by
  one module behind a port. A different version is refused; a different npm-recorded integrity is
  refused; when no integrity can be found the version check still applies and
  `W114_RENDERER_INTEGRITY_UNVERIFIED` names the gap.
- **Fail-closed generation.** Every gate runs before the first byte is written. Managed files are
  staged and renamed; a caught write failure restores what it replaced and names anything it could
  not restore. One `generate` runs at a time through a local lock.
- **Release packaging.** The package publishes the ESM library types entry, the CLI `bin`, the
  README, CHANGELOG, LICENSE, NOTICE and SECURITY.md. Publishing uses npm provenance.
- **No telemetry, no phone-home, no Farna Control dependency.** Generation and checking make no
  network request of their own, and a hook, MCP server or command the tool writes is never executed
  by it.

### Known limitations

- **One target per run.** More than one configured target is refused; the lockfile and mode plan
  are per-target.
- **No `doctor` command.** `--dry-run` prints the plan, but there is no capability-report command.
- **`claudecode` profile mode is not implemented**, and the workspace resource kinds (`mcp`,
  `skill`, `command`, `hook`) are not carried by `claudecode` at all in this release.
- **Both OpenCode targets carry the workspace resource kinds in profile mode only.** Agent mode
  refuses a reference with `F001` rather than emitting it workspace-wide. A hook OpenCode cannot
  represent (`session-end`, or a matcher on a non-tool event) is reported (`W101`) and not emitted.
- **No cross-target single run, no `patch`/`replaceWith`, no per-target filters, no `--strict`, no
  `.farna/local.jsonc` override, no region ownership (`CLAUDE.md`/`AGENTS.md`).** `opencode.jsonc`
  is the only structured file, and the only key it owns is `mcp`.
- **TOCTOU and crash windows remain.** A symlink swapped in between the `lstat` preflight and the
  write is not detected; a process kill between two renames can leave a mixed tree that `check`
  reports and a re-run repairs.
- **The renderer pin is provenance, not a sandbox.** A renderer patched in place with the same
  version and tarball integrity is not detected.
- **No coverage threshold.** CI enforces lint, type-check, tests (with a minimum count and
  real-renderer suite assertions), a dependency audit at `moderate`, and the published-tarball
  contents.
- **Windows test skips.** The symlink regression suites (creating a symlink needs a privilege the
  runner does not grant), the POSIX mode assertions, the FIFO cases and the install-layout suite are
  skipped on Windows; CI runs them on Linux.

[Unreleased]: https://github.com/farnalabs/farna-bootstrapper/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/farnalabs/farna-bootstrapper/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/farnalabs/farna-bootstrapper/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/farnalabs/farna-bootstrapper/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/farnalabs/farna-bootstrapper/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/farnalabs/farna-bootstrapper/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/farnalabs/farna-bootstrapper/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/farnalabs/farna-bootstrapper/releases/tag/v0.1.2
[0.1.1]: https://github.com/farnalabs/farna-bootstrapper/releases/tag/v0.1.1
[0.1.0]: https://github.com/farnalabs/farna-bootstrapper/releases/tag/v0.1.0

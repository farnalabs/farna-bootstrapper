# farna-bootstrapper

[![CI](https://github.com/farnalabs/farna-bootstrapper/actions/workflows/ci.yml/badge.svg)](https://github.com/farnalabs/farna-bootstrapper/actions/workflows/ci.yml)

Compile named agent personas and their resources into the configuration a coding harness
actually reads, and prove that the committed output still matches the source.

## What it is

`farna-bootstrapper` is a build-time compiler for coding-agent configuration. You declare personas
and their resources once, under `.farna/`, and it renders the files a harness reads:

- **`generate`** renders every live persona for every configured target, verifies the bytes
  the renderer produced, and only then writes them. In profile mode it also writes the guidance
  surface: the root `AGENTS.md`, one `.farna-guidance/<id>.md` per router-emitted scoped unit, and
  one `<directory>/AGENTS.md` per native per-directory unit. It also writes `.farna/lock.json`,
  which records what it owns.
- **`check`** renders the same source into a temporary directory and compares it with the
  repository. Exit `0` when identical, `1` when anything drifted. It never writes.
- **`init`** creates the source root and the ignore/attribute lines generated output needs.
- **`doctor`** validates the source without rendering or writing: schema, references, `extends`
  cycles, the model map, target support, permissions, secret references, paths, profile-mode
  invariants and the guidance surface (scope grammar, root confinement, duplicate ids, orphan
  guidance, load/scope consistency, the safety spine and the 20 KiB always-on ceiling). `doctor
  --explain <path>` prints the resolved guidance set and the selector chain for a path, using the
  same matcher a run uses. It exits `0` when the source is valid; when it is not, it reports the
  loader's own typed code and exits non-zero.
- **`report`** prints the measured capability matrix for every supported target, in a human table
  or as one JSON object. It reads no source and writes nothing.

It is a compiler in the useful sense, not a loader:

- the output is **verified, not trusted**. Containment means equality: a renderer that drops a field,
  weakens a permission, mixes two personas or invents a directive is refused before the first byte is
  written. File existence is never accepted as proof.
- a capability a target cannot carry is **reported, never dropped silently**. Every permission
  category is validated before anything is materialised; one the target cannot map refuses the run.
- the output is **reproducible**: no timestamps, hostnames or absolute paths in the lockfile, and the
  same source produces the same bytes and the same lockfile on every machine.
- it works **offline**. Generation and checking make no network request of their own.

## What it is not

- **Not an agent runtime, launcher or framework.** It writes configuration; it does not run an agent,
  proxy a model, or manage a session. A hook, MCP server or command it writes is data that the
  harness may execute later; this tool never executes it.
- **Not a model gateway or a hosted service.** There is no server, no account and no phone-home.
- **Not a telemetry collector.** There is no analytics package, no usage ping and no crash reporter,
  and no dependency on Farna Control at build time or run time.
- **Not a multi-target orchestrator across harness families.** A run renders every configured
  target, but at most one per output-path family: `claudecode` combines with one OpenCode target,
  and the two OpenCode majors together are refused (`F005_CONFLICT`, exit 2). A config that resolves
  guidance is the one exception: `generate` and `check` require exactly one target, because the root
  `AGENTS.md` has one owning profile.
- **Not a replacement for the harness.** It does not claim runtime behaviour. The README's
  capability matrix states what each target carries; the harness remains the authority on what it
  does with it.

## Status

The latest published release is 0.4.0 (2026-12-06). This document describes the current code on
`main`; changes after 0.4.0 are listed in [CHANGELOG.md](CHANGELOG.md). It implements five commands
(`init`, `doctor`, `report`, `generate` and `check`), three targets
(`claudecode`, `opencode` for OpenCode 2.x and `opencodev1` for OpenCode 1.x), agent mode plus
profile mode on all three targets, seven resource kinds (`rule`, `permission`, `mcp`, `skill`,
`command`, `hook` and `guidance`) with a model class, and composition with one base persona per
composed persona. A run renders every configured target, at most one per output-path family.
Guidance is profile-only, and `generate` and `check` require exactly one configured target; see
[Guidance](#guidance).
Everything else is deliberately deferred; see
[What this slice does not do](#what-this-slice-does-not-do) and
[Residual risks and known gaps](#residual-risks-and-known-gaps).
See [ROADMAP.md](ROADMAP.md) for what is shipped, what is next and what is deliberately out of scope.

## Quickstart

Requires **Node.js 22.22.0 or newer** and npm. Nothing needs to be installed globally.

```sh
mkdir my-agents && cd my-agents
git init
npx farna-bootstrapper init
```

`init` creates `.farna/config.jsonc`, the empty persona and resource directories, and the
`.gitignore` and `.gitattributes` lines generated output needs. Add one YAML file per persona and
one file per resource; [Use](#use) has a complete pair. Then:

```sh
npx farna-bootstrapper doctor     # validate the source; write nothing
npx farna-bootstrapper generate   # render the configured targets and write .farna/lock.json
npx farna-bootstrapper check      # exit 0 when the tree matches a fresh render
npx farna-bootstrapper report     # print the measured capability matrix
```

Commit `.farna/` and the generated files. Running `check` in CI is the drift gate: a hand edit, a
stale render, or a source change that was never regenerated exits `1` and names the path.

## The loop

1. You declare personas and their resources under `.farna/`, and select the target or targets in
   the config. `farna-bootstrapper doctor` validates that declaration without rendering it.
2. `farna-bootstrapper generate` renders each configured target's artefacts and records what it
   wrote in `.farna/lock.json`. In agent mode each target gets one whole file per persona, under
   `.claude/agents/` or `.opencode/agents/`, and no workspace file; OpenCode in profile mode gets
   the active persona's agent file, its `opencode.jsonc` at the repository root, and its skill,
   command and hook output under `.opencode/`; Claude Code in profile mode gets the live persona's
   agent file, `.mcp.json`, `.claude/settings.json` and its instruction text in a region of
   `CLAUDE.md`. A profile source that declares guidance also writes the root `AGENTS.md` (the
   always-on units plus the router), one `.farna-guidance/<id>.md` per router-emitted scoped unit,
   and one `<directory>/AGENTS.md` per native per-directory unit.
3. `farna-bootstrapper check` renders the same input into a temporary directory and compares it
   with the repository, including the guidance tree. Exit `0` when identical, `1` when anything
   drifted.

`generate` never writes until every gate has passed. Containment means equality, not substring
presence: each persona's artefact must be a non-empty markdown file whose emitted frontmatter has
exactly the keys that target writes, with matching values. Claude Code writes `name`, `description`
and `model`, plus `disallowedTools` and, only when a permission resource opts in, `tools`;
OpenCode 2.x writes `description`, `mode`, `model` and the ordered `permissions` records; OpenCode
1.x writes `name`, `description`, `mode`, `model` and the per-tool `permission` map. The body is
exactly that persona's composed body, with one trailing newline normalised. An absent field must be absent, and an extra
field is refused: a renderer that adds a harness directive such as `permissionMode` or `hooks` is
adding a capability the persona never declared. A renderer that drops content, weakens or invents a
permission, mixes personas, prepends or appends anything of its own is refused before the first byte
reaches the repository. Every permission category is validated before anything is materialised: a
category the target cannot carry refuses the run (F011) rather than being emitted as an inert
string.

## Requirements

- Node.js **22.22.0 or newer**
- npm
- For the `opencode` target, OpenCode **2.x** (package `@opencode/cli`, current 2.3.2, installed
  from <https://opencode.ai/v2/install>). Its emitted per-agent file is the V2 shape (`description`,
  `mode`, `model`, ordered `permissions` records, no `name`), its config nests servers under
  `mcp.servers`, and its plugin is the `{ id, setup }` module.
- For the `opencodev1` target, OpenCode **1.x** (package `opencode-ai`, current 1.19.6). Its
  emitted per-agent file is the V1 shape (`name`, `description`, `mode`, `model`, the per-tool
  `permission` map), its config is the flat `mcp.<name>` map, its command frontmatter spells
  `subtask`/`variant` (this product authors only `description`, which both majors share) and its
  plugin is the `RulesyncHooksPlugin` module.
- The tool does not shell out to OpenCode, so a version is documented rather than probed.
- Profile mode is supported on all three targets. Agent mode works on all three targets.

## Install

```sh
npx farna-bootstrapper --version        # run it once, without installing
npm install --save-dev farna-bootstrapper
npm install -g farna-bootstrapper
```

The package has no `postinstall` script and makes no network request after install. `prepare` builds
`dist/` for a git install and `prepack` builds it for the published tarball; a source checkout
therefore produces a working `bin` without a manual build.

The renderer's integrity is read from exactly two npm lock records at the **install root**,
the nearest ancestor of the product package that owns a `node_modules` directory: the hidden
`<installRoot>/node_modules/.package-lock.json` and `<installRoot>/package-lock.json`. In a hoisted
npm workspace the renderer sits at `<ws>/node_modules/rulesync`, so that workspace root *is* the
install root and its record at `<ws>/package-lock.json` (and its hidden record) is read. In those
records the `packages` map is searched for the renderer's entry under a key ending in
`node_modules/<renderer>`; a nested install (`npm install --install-strategy=nested`), which
records `node_modules/farna-bootstrapper/node_modules/rulesync`, is read from those same two
records. A workspace root *above* the install root, a parent monorepo and a sibling package are not
read and may yield `W114`. Those two records are the only supported source of integrity; every
other npm layout is not promised. When more than one renderer entry matches — for example another
global package's nested copy in a shared global record — its integrity must still equal the pin: a
different tarball is refused (F010), so a stranger's entry cannot stand in for the pinned renderer.

The guarantee is exact: **the installed renderer version is enforced; the integrity is best effort
and is checked only in those two records; if no renderer entry is found there, the tool emits
`W114_RENDERER_INTEGRITY_UNVERIFIED` and does not claim a clean integrity pass.** A different
version is refused (F010, exit 5). A different npm-recorded integrity is refused the same way. When
no renderer entry exists in those records — a global or linked install that wrote no npm lockfile,
or a layout the tool does not read — or the entry has no string integrity, the version check still
applies, the run continues, and the warning says which of the two happened. That warning appears in
the human report and the `--json` warnings array, so a run never claims a clean integrity pass it
could not make. It is deliberately **not** written into `.farna/lock.json`: the lockfile records
source-derived state only (the pin, resolved resources, source-derived warnings, file hashes), and a
runtime verification result must not change the byte-compared artefact. A record that is present
but cannot be read, is a symlink or is not a regular file, or is above the 64 MiB npm-record bound,
is refused (F010) rather than treated as absent: an integrity that exists but cannot be read must
fail exactly like one that differs. The pin is provenance, not a sandbox — it does not make an
unverifiable install verified. That bound is separate from the 4 MiB bound on this product's own
derived `.farna/lock.json`, because npm's record scales with the dependency tree.

### Supported targets

| Target id | Harness | Version | Package | Agent mode | Profile mode |
|---|---|---|---|---|---|
| `claudecode` | Claude Code | not version-probed | — | yes | yes |
| `opencode` | OpenCode | 2.x | `@opencode/cli` | yes | yes |
| `opencodev1` | OpenCode | 1.x | `opencode-ai` | yes | yes |

A config names at most one target per output-path family: `claudecode` combines with one OpenCode
target, and configuring `opencode` and `opencodev1` together is `F005_CONFLICT` (exit 2) because the
two write the same locations. All three targets write different shapes for the same source;
switching target is one config edit (see [Targets](#targets)). The two OpenCode targets write the
**same paths** in each major's own shapes, so a switch rewrites the recorded output in place rather
than orphaning it. The tool never shells out to a harness, so a version is documented rather than
detected.

### The library entry

The package also exports its TypeScript types (`.`, `types: ./dist/index.d.ts`). In this release
that entry is types-only: the CLI is the product surface, and there is no runtime library API to
depend on. The `./package.json` subpath is exported for tooling.

## Use

```sh
mkdir my-agents && cd my-agents
farna-bootstrapper init
```

`init` creates (it accepts `--json` after the command name, like `generate` and `check`, emitting
one object on stdout):

```text
.farna/
  config.jsonc
  personas/
  resources/
    rules/
    permissions/
    mcp/
    skills/
    commands/
    hooks/
.gitignore        # .farna/local.jsonc, the journal, the generate lock, the staging namespace and OS metadata
.gitattributes    # .farna/** and every generated path, for every target, pinned to LF
```

The `--json` object is `schemaVersion`, `command` (`init`), `ok`, `exitCode`, `root`,
`configPath`, `created` and `updated` (the array of existing shared files this run appended to),
and `nextStep`. It reports the shared files as `created` or `updated`, and `created` names only the
directories this run actually created (a pre-existing directory is omitted); it never claims a path
it did not touch. `init` preserves the existing bytes and mode of `.gitignore` and `.gitattributes`,
appends only the missing lines, and restores both byte for byte if a later step fails.

Add one YAML file per persona under `.farna/personas/`, one Markdown file per rule under
`.farna/resources/rules/`, and one JSONC file per permission under
`.farna/resources/permissions/`. The workspace resource kinds live in their own directories:
`mcp/<id>.jsonc`, `skills/<id>/SKILL.md` (plus any extra files), `commands/<id>.md`,
`hooks/<id>.jsonc` and `guidance/<id>.md`. They are read and validated in this build. OpenCode
carries these workspace kinds only in profile mode; `claudecode` carries `mcp` and `hook` in
profile mode and refuses `skill` and `command` in every mode. Guidance is profile-only on every
target and is covered in [Guidance](#guidance). Agent mode refuses a persona that references one
of these kinds (F001):

```yaml
# .farna/personas/builder.yaml
kind: persona
id: builder
displayName: Builder
purpose: Writes code, runs the tests, and follows the house conventions.
model: standard
resources:
  - rule/house-style
  - permission/builder-default
```

```yaml
# .farna/personas/builder-python.yaml
kind: persona
id: builder-python
displayName: Python Builder
purpose: Writes Python and runs the Python checks.
extends: builder
resources:
  - rule/python-style
  - permission/python-tools
```

A persona may also declare **`mode`**, which selects its OpenCode agent mode: `primary` makes the
agent selectable as the main agent, `subagent` makes it callable only by another agent, and `all`
makes it both. `subagent` is the default when the key is absent. The value is source-derived and
composes with `extends`: a derived persona inherits its base's `mode`, and a child declaration
overrides it. Both OpenCode targets emit it; Claude Code has no primary/subagent distinction, so a
declared `mode` there is reported as `W117_PERSONA_MODE_IGNORED` (info) and no `mode` key is
written.

```yaml
# .farna/personas/builder.yaml — a primary agent on an OpenCode target
kind: persona
id: builder
displayName: Builder
purpose: Writes code, runs the tests, and follows the house conventions.
mode: primary
resources:
  - rule/house-style
  - permission/builder-default
```

```markdown
---
kind: rule
id: house-style
displayName: House style
---

Write the smallest change that satisfies the ticket.
```

```jsonc
// .farna/resources/permissions/builder-default.jsonc
{
  "kind": "permission",
  "id": "builder-default",
  "tools": {
    "read": "allow",
    "write": "allow",
    "edit": "allow",
    "shell": "allow",
    "task": "deny"
  }
}
```

```jsonc
// .farna/config.jsonc
{
  "schemaVersion": 1,
  "targets": { "claudecode": {} },
  "models": {
    "standard": { "claudecode": "claude-sonnet-4-5" }
  }
}
```

Then run:

```sh
farna-bootstrapper doctor            # validate the source; render and write nothing
farna-bootstrapper report            # print the measured capability matrix
farna-bootstrapper generate          # write the agent files and the lockfile
farna-bootstrapper generate --dry-run # print the plan, write nothing
farna-bootstrapper generate --adopt  # take ownership of existing outputs (see below)
farna-bootstrapper check             # prove the tree matches a fresh render
farna-bootstrapper generate --persona <id>  # profile mode, overriding the config
farna-bootstrapper check --persona <id>      # check the same selection
```

The complete flag surface:

| Command | Flag | Behaviour |
|---|---|---|
| all | `--json` | emit one JSON object on stdout and suppress the human report; a typed failure also writes its human diagnostic to stderr |
| all | `-v, --version`, `-h, --help` | print the compiled-in version or usage; neither needs the renderer |
| `init` | `--json` | the created/updated paths and the next step |
| `doctor` | `--json` | every validation that ran, every resolved persona and resource, and the warnings |
| `report` | `--json` | the measured capability matrix for every supported target |
| `generate` | `--dry-run` | print the plan and write nothing; `would-write` and `unchanged` are counted separately |
| `generate` | `--adopt` | take ownership of every existing planned managed output; required when the lockfile is missing |
| `generate` | `--persona <id>` | run profile mode as that persona on every configured target that supports it; wins over `targets.<target>.active` and is not written back |
| `check` | `--persona <id>` | check the same selection |

`--persona` is the one CLI selection override. It selects profile mode on every configured target
that supports it and wins over `targets.<target>.active`; see [Profile mode](#profile-mode).

`--json` is a per-command flag: place it after the command
(`farna-bootstrapper generate --json`), not before it. Every command then emits one machine-readable
object on stdout and no human report: a success is one object on stdout and nothing on stderr; a
typed failure is one object on stdout and its human diagnostic on stderr. The diagnostic is the
code and subject line, the message line and the action line; a failure that carries structured
guidance adds it as an indented block under the action, so it may span several lines. Every object
carries `schemaVersion`, `command`, `ok` and `exitCode`; a success object also carries the
command's own fields (`init` adds `root`, `configPath`, `created`, `updated` and `nextStep`), and a
typed failure also carries `code`, `subject`, `message` and `detail` — `detail` is `null` when the
failure has none; when present it holds the same lines the human diagnostic prints as an indented
block, except that the human surface omits one trailing newline and the JSON field keeps the block
exactly. `--dry-run` compares each managed path with the
working tree, so `unchanged` and
`would-write` are distinguished rather than every path being reported as a write. Its summary
counts the `would-write` files, not the size of the plan: a tree that already matches reports
`would write 0 file(s), N unchanged`.

`doctor` adds `configPath`, `targets[]` and `warnings`; each target entry carries `target`, `mode`,
`activePersona`, `notLive`, `counts`, `checks` and `personas`, and each persona carries its `chain`,
`mode`, `model` and every resolved resource with its `path`, `fromPersona` and `rank`. `report` adds
`renderer` and `targets[]`, where each target carries `id`, `status`, `agentReach`, `capabilities`
(the seven cells, each with `agent`, `workspace`, `basis`, `testId` and `consequence`) and
`permissionKeys` (each with `emission`, `code` and `consequence`).

A persona's rule text is joined into the body of its subagent, in canonical rule-id order, under a
`## displayName` heading. The rule body itself is never re-wrapped or re-indented. There is no
shared root rules file: the per-agent body is the only rule surface, so one persona's rules never
reach another persona's artefact.

## Targets

A run renders every configured target, at most one per output-path family. Switching target is one
config edit:

```jsonc
// .farna/config.jsonc — the OpenCode 2.x target
{
  "schemaVersion": 1,
  "targets": { "opencode": {} },
  "models": {
    "standard": { "opencode": "anthropic/claude-sonnet-4-5" }
  }
}
```

```jsonc
// .farna/config.jsonc — the OpenCode 1.x target
{
  "schemaVersion": 1,
  "targets": { "opencodev1": { "active": "builder" } },
  "models": {
    "standard": { "opencodev1": "anthropic/claude-sonnet-4-5" }
  }
}
```

A model class maps per target, so a class used on `opencodev1` needs an `opencodev1` mapping (and
one used on `opencode` needs an `opencode` mapping); a class used by a target you add needs that
target's mapping too. `claudecode` may be combined with one OpenCode target in one config:

```jsonc
// .farna/config.jsonc — Claude Code plus the OpenCode 2.x target
{
  "schemaVersion": 1,
  "targets": { "claudecode": {}, "opencode": {} },
  "models": {
    "standard": {
      "claudecode": "claude-sonnet-4-5",
      "opencode": "anthropic/claude-sonnet-4-5"
    }
  }
}
```

Configuring both OpenCode targets at once is `F005_CONFLICT` (exit 2): the two write the same
locations, so one run could not record which target owned them.

All targets are rendered by the pinned rulesync renderer; the product derives the feature set from
the materialised source instead of passing `*`, and verifies the bytes the renderer produced before
writing any of them.

### Capability matrix

What this build actually carries, as measured by the tests that pin the emitted bytes and the
refusals. A cell has one of four values, and each has exactly one rendering in the `report` command:

| Value | Meaning | Glyph | Never |
|---|---|---|---|
| **native** | written into the emitted artefact | `[x]` | a claim that the harness obeys it at runtime |
| **emulated** | carried under a different category whose effect differs | `[~]` | counted as carried for a boundary capability |
| **dropped** | the target receives nothing; a declared reference is refused (`F001`) or reported (`W101`) | `[ ]` | silent |
| **unknown** | not measured in this build | `[?] not measured` | rendered as a tick |

`farna-bootstrapper report` prints this matrix for all three supported targets, as a human table or
as one JSON object with `--json`. It reads no source and writes nothing; the same data is what this
section documents.

| Capability | claudecode, agent | claudecode, workspace | opencode, agent | opencode, workspace | opencodev1, agent | opencodev1, workspace |
|---|---|---|---|---|---|---|
| `rule` | native | native | native | native | native | native |
| `model` | native | dropped | native | native | native | native |
| `permission` | native | dropped | native | native | native | native |
| `skill` | dropped | dropped | dropped | native | dropped | native |
| `command` | dropped | dropped | dropped | native | dropped | native |
| `mcp` | dropped | native | dropped | native | dropped | native |
| `hook` | dropped | native | dropped | native | dropped | native |

On `claudecode` the workspace `rule` is the `claude-instructions` region of `CLAUDE.md`; `mcp` and
`hook` are the `mcpServers` key of `.mcp.json` and the `hooks` key of `.claude/settings.json`.
`model` and `permission` stay per agent: the live persona's model and permission are carried in its
agent frontmatter and `.claude/settings.json` does not author the `permissions` key. `skill` and
`command` are refused in every mode because they are whole trees, not a structured file or an
instruction region.

The `permission` capability is one cell but a per-key measurement. `report` prints the key table
too, because the cell alone would hide where a key widens or refuses:

| Permission key | claudecode | opencode | opencodev1 |
|---|---|---|---|
| `read`, `edit`, `shell`, `task` | native | native | native |
| `write` | native | emulated (`W112`) | emulated (`W112`) |
| `network` | dropped (`F011`) | dropped (`F011`) | dropped (`F011`) |
| `mcp` (bare category) | dropped (`F011`) | not measured, refused (`F011`) | not measured, refused (`F011`) |

`write` on OpenCode is emulated, not native: OpenCode has no write category, so the rule lands as
`edit`, and an `allow` then also permits modifying existing files. `W112_PERMISSION_LOSSY` at high
severity names the widening, and a declaration is never silently weakened. A bare `network` or
`mcp` category has no mapping on any target, so it is refused (`F011`) rather than written as an
inert rule; the bare `mcp` category on OpenCode is recorded as **not measured** and is never claimed
as carried.

The OpenCode V1 columns record these differences from V2, each verified against rulesync 43.20.1
output in this repository's golden tests:

- **Agent frontmatter** — V1 keeps `name` and writes the per-tool `permission` map; V2 drops `name`
  and writes the ordered `permissions` array. A file carrying a V2 field is read as V2 by OpenCode
  2.x, which is why a V2 agent must not carry `name`.
- **MCP config** — V1 writes the flat `mcp.<name>` map with an explicit `enabled: true`; V2 nests
  servers under `mcp.servers` and omits an enabled server's toggle.
- **Commands** — V1's command frontmatter spells `subtask` and a separate `variant`; V2 spells
  `subagent` and joins the variant onto `model`. This product authors only `description`, so the
  emitted command frontmatter is the same on both; a `subtask`/`variant` field is refused at the
  source boundary rather than being silently written in the wrong spelling.
- **Hooks plugin** — V1 writes the `RulesyncHooksPlugin` module, which OpenCode 2.x does not run;
  V2 writes the `{ id, setup }` plugin, which OpenCode 1.x does not run.

Two details matter more than the table:

- **OpenCode's workspace kinds are not an agent-mode loss warning.** A workspace emission would give
  every persona the declaring persona's MCP server, skill, command or hook, with no per-recipient
  record and no opt-out. That is not a capability the author declared for those personas, so agent
  mode refuses the reference and points at profile mode instead of emitting it. Profile mode carries
  the live persona's kinds; a hook OpenCode cannot represent (`session-end`, or a matcher on a
  non-tool event) is reported as `W101_CAPABILITY_DROPPED` at high severity and is not emitted.
- **Claude Code's workspace kinds require profile mode.** `claudecode` carries `mcp` and `hook` at
  the workspace level in profile mode; a reference in agent mode is refused rather than emitted to
  every persona. `skill` and `command` stay refused in every mode.

A persona `mode` is documented separately from these seven capabilities: it is native on both
OpenCode targets and has no Claude Code field (`W117_PERSONA_MODE_IGNORED`). The opt-in Claude Code
`tools` allow-list has no OpenCode equivalent and is refused there; see [Permissions](#permissions).

The measured matrix is also published as a generated page,
[`docs/capability-matrix.md`](docs/capability-matrix.md). It is built from `report` and the pinned
renderer by `scripts/capability-page.mjs`, so it cannot state a claim `report` does not print, and
CI runs `node scripts/capability-page.mjs --check` so a stale page cannot merge. It carries the
three measured rows with the test that observes every capability cell and every permission-key
cell, plus a separate list of the renderer target ids this build has not measured, which makes no
capability claim. The full 81-target matrix is still later work; see
[What this slice does not do](#what-this-slice-does-not-do).

### Output layout

```text
claudecode, agent mode:
  .claude/agents/<id>.md            one whole file per persona

claudecode, profile mode (active: <id>):
  .claude/agents/<id>.md            only the live persona
  .mcp.json                         the live persona's MCP servers (owned key mcpServers)
  .claude/settings.json             the live persona's hooks (owned key hooks)
  CLAUDE.md                         the live persona's instruction text in a managed region

opencode or opencodev1, agent mode:
  .opencode/agents/<id>.md          one whole file per persona

opencode or opencodev1, profile mode (active: <id>):
  opencode.jsonc                    the active persona's MCP servers, merged into the user's own keys
  .opencode/agents/<id>.md          only the active persona
  .opencode/skills/<skill-id>/**    the active persona's skills and their extra files
  .opencode/commands/<id>.md        the active persona's commands
  .opencode/plugins/rulesync-hooks.js   the active persona's carried hooks
                                      (skills, commands and hooks are under .opencode/, not the root)

guidance, profile mode (any target; `generate`/`check` require exactly one configured target):
  AGENTS.md                         the always-on units and the router (whole file)
  .farna-guidance/<id>.md           one whole file per router-emitted scoped unit, outside the harness auto-load set
  <directory>/AGENTS.md             one whole file per native per-directory unit (whole file)

all targets:
  .farna/lock.json                  the manifest and the source-derived warnings
```

The guidance surface is written directly from the resolved source, not by the renderer, and only
when the live persona declares a guidance unit. `generate` and `check` require exactly one
configured target when this surface is present; see [Guidance](#guidance).

Every path is conditional on a declaration: a persona with no MCP server emits no
`opencode.jsonc` or `.mcp.json`, one with no hooks emits no plugin and no `hooks` key, and one with
no skills has no skill tree. Agent mode writes none of the workspace paths. `check` computes the
expected set independently of what the renderer reports, so a dropped or invented file is refused
rather than written.

A `CLAUDE.md` written by a Claude Code profile run carries the marker pair and the live persona's
instruction text, and nothing else of the user's is touched:

```markdown
<!-- farna:begin claude-instructions -->
## House style

Write the smallest change that satisfies the ticket.
<!-- farna:end claude-instructions -->
```

`generate` creates the file when it is absent, replaces only the body between the markers when the
region is recorded, and refuses an unmarked existing file unless `--adopt` appends the block at the
end. Every byte outside the markers, and a leading BOM, is preserved. `check` compares only the
body, so a user edit outside the region is not drift.

`init` pins `.mcp.json`, `.claude/settings.json` and `CLAUDE.md` to LF in `.gitattributes`. A
repository created before those lines existed should re-run `init`, or add the lines itself, so the
three files are compared byte for byte across platforms.

### Ownership: whole files, owned keys and regions

The lockfile is the proof of what this tool wrote, and there are three ownership shapes:

- **A whole file** (the default). `generate` writes it and `check` compares it byte for byte. The
  lockfile records its SHA-256 and byte size, with no `shape` key. An agent file is this shape.
- **A whole file with an owned set of top-level keys** (`structured`). The tool edits only those
  keys in place, preserving the user's other keys, comments and whitespace, and records the digest
  and size of the owned subset rather than of the whole file. `opencode.jsonc` owns `mcp`,
  `.mcp.json` owns `mcpServers`, and `.claude/settings.json` owns `hooks`.
- **A managed region of a text file** (`region`). The tool owns only the body between two marker
  lines and records the digest and size of that body plus the `regionId` it owns. `CLAUDE.md` owns
  the `claude-instructions` region.

The guidance surface uses the whole-file shape: the root `AGENTS.md`, every
`.farna-guidance/<id>.md`, and every native `<directory>/AGENTS.md` are whole-file entries. The
root file holds the always-on units and the router; each router file holds one unit's body; each
native file holds the generated header and one unit's body. There is no region and no
`guidance/manifest.json`. `check` compares them byte for byte; an extra file in `.farna-guidance/`
is `W107_OUTSIDE_OWNERSHIP` drift and is never deleted.

A repository may also keep a hand-authored `AGENTS.md`, for example one it had before adopting
native guidance. That file is not this tool's output, so the guidance inventory would fail it as
unrecorded. Declare it once in the config as `guidance.userOwned: [{ "path": "<path>/AGENTS.md",
"sha256": "<digest>" }]`; the inventory then passes it only while the bytes still match the digest.
See [the guidance inventory](#the-guidance-inventory-and-the-profile-tree-sha).

A region's marker lines are complete lines with exactly this syntax:

```text
<!-- farna:begin <region-id> -->
...the owned body, replaced as bytes and never parsed or re-wrapped...
<!-- farna:end <region-id> -->
```

A `region-id` matches `^[a-z0-9]+(?:-[a-z0-9]+)*$` and is at most 64 characters. A line that
contains `<!-- farna:` but is not exactly a marker is `F001_INVALID_CONFIG` naming the 1-based
line. The same refusal covers a begin without an end, an end without a begin, a duplicate id, a
nested region and an id the plan does not know. The file must be UTF-8; a CRLF file or a non-UTF-8
file is refused with `F001` rather than rewritten, because a rewrite would change bytes outside the
region. A leading BOM is preserved.

`generate` creates an absent region file with the marker pair and the body. It replaces a recorded
body in place and keeps every byte outside the markers. It refuses an existing unmarked file with
`F007_DRIFT`, prints the exact block to add as the diagnostic `detail`, and names
`generate --adopt`; `--adopt` appends one blank line, the marker pair and the body, and keeps every
existing byte. A file with a well-formed region but no lockfile entry is adopted only with
`--adopt`, because a marker is not proof that this tool wrote it. `check` never adopts; it reports a
missing region as `F007_DRIFT` with kind `missing`, and a changed body as drift.

A recorded region the source no longer produces is stripped from the file: the marker pair and the
body are removed, the file stays when it still carries other content, and it is removed only when
nothing else remains.

### Profile mode

Both families carry some resources at the **workspace** level, not per agent. OpenCode carries MCP
servers, skills, commands and hooks there; Claude Code carries MCP servers and hooks there, and
refuses skills and commands in every mode. In agent mode a workspace emission would give every
persona the declaring persona's resource, with no per-recipient record and no opt-out. That is not a
capability the author declared for those personas, so those kinds require profile mode: exactly one
persona is live, and it owns the workspace. Agent mode still refuses such a reference with
`F001_INVALID_CONFIG`, naming the resource, the declaring persona and "requires profile mode";
nothing is written.

Select profile mode in the config:

```jsonc
// .farna/config.jsonc
{
  "schemaVersion": 1,
  "targets": {
    "opencode": { "active": "builder" }
  }
}
```

Or override the committed selection for one run:

```sh
farna-bootstrapper generate --persona reviewer
farna-bootstrapper check    --persona reviewer
```

`--persona` wins over `targets.<target>.active` on every configured target that supports profile
mode, and every currently supported target does. A persona that does not exist is
`F001_INVALID_CONFIG` naming the target, the id and the config field or `--persona`; the tool never
picks a persona for you. Agent mode is the default when no active persona is set.

**The invariant is one persona per workspace.** In profile mode only the active persona is
materialised and verified: no other persona's agent file, MCP server, skill, command or hook is
emitted, and the containment gate accepts only the active set. Every persona is still resolved, so
a broken declaration anywhere in the source is still refused; only emission is scoped to the live
persona. That target's lockfile entry records one `personas[]` entry, `mode: "profile"`,
`activePersona: "<id>"` and `notLive: [<every other persona>]`; in agent mode `mode` is `"agent"`,
`activePersona` is `null` and `notLive` is empty. `generate` and `check` print the not-live set, and
`--json` carries it as `notLive`, so a deactivated persona is never silent.

Selecting profile mode with `active` or `--persona` when the live persona declares no capability
that *requires* it (an MCP server or a hook, which a target carries only at the workspace level) is
a choice, and it is reported as `W109_PROFILE_BY_CHOICE` at info severity. A skill or command is
content the target could in principle drop, so it does not force the mode.

**The profile is the repository root.** It is never a cache directory and never a subdirectory
below another config. The exact paths are in [Output layout](#output-layout).

Profile mode is supported on all three targets. On `claudecode`, exactly one persona is live and its
output is its whole agent file under `.claude/agents/`, `.mcp.json` with the owned key
`mcpServers`, `.claude/settings.json` with the owned key `hooks`, and its instruction text in the
`claude-instructions` region of `CLAUDE.md`. The `permissions` key of `.claude/settings.json` is
not authored or owned: the live persona's permission is already carried in the agent frontmatter.
`skill` and `command` are refused on `claudecode` in every mode.

On a mixed config, `--persona` applies to every configured target, so a `claudecode` plus one
OpenCode target run puts both in profile mode as the named persona.

A hook a target cannot represent (OpenCode's `session-end`, a matcher on a non-tool event there, or
a matcher on the stop event on `claudecode`) is reported as `W101_CAPABILITY_DROPPED` at `high`
severity and is not emitted; it is never silently omitted.

#### Orphan handling

A persona switch, a removed resource or a target edit leaves output the committed lockfile records
but the current source no longer produces. `check` reports every such recorded path as
`F007_DRIFT` drift with kind `unexpected`. An unrecorded file is ordinarily ignored, because it
belongs to the user.

`check` also compares a `configDigest` recorded in the lockfile: a change to the config or to **any**
persona or resource file is drift even when the live persona renders no different byte, so an edit
to a non-live persona's declaration cannot hide. The digest covers the **raw** `config.jsonc`
bytes as well as the parsed value, so a comment or whitespace edit in the config is drift exactly
like a comment edit in a persona file.

`generate` may remove a recorded orphan, under four guards:

1. it must exist and be a relative, escape-free path in a managed location — one of
   `.claude/agents/`, `.opencode/agents/`, `.opencode/commands/`, `.opencode/skills/`,
   `.opencode/plugins/`, or a target's whole root config file (`opencode.jsonc`), structured file
   (`.mcp.json`, `.claude/settings.json`) or region file (`CLAUDE.md`). A recorded path that is
   already **absent** is simply dropped from the new lockfile; the managed-location guard applies
   only to a path that exists, so the action it prints can always be carried out;
2. it must still be a **regular file**; a symbolic link is refused (`F003`) and never followed;
3. its bytes must still equal the SHA-256 the lockfile recorded. The check is repeated immediately
   before the `rm`, so a file changed between the preflight and the removal is refused rather than
   deleted. A file edited since the last generate is refused with `F007_DRIFT`: ownership can no
   longer be proven, so it is not deleted;
4. it must be recorded. An unrecorded file is the user's and is never removed.

A structured entry owns only its declared key. When the source no longer produces it, `generate`
deletes only that key in place: a file that still carries the user's own keys is kept, with its
comments, and the record is dropped; a file that holds nothing but the owned key is removed. Once
the user has removed the owned key itself the record is dropped and the file left alone.

A region entry owns the body between its markers. When the source no longer produces the region,
`generate` strips the marker pair and the body from the file and keeps every other byte: the file
stays when it still carries user content and is removed only when nothing else remains. If the
recorded region's body no longer matches the lockfile, the file is refused rather than edited,
because the ownership cannot be proven.

The whole orphan set is preflighted before anything is written, so a refusal leaves the tree
untouched. Removals happen before the new managed set is committed: a commit that then fails names
the removals it already made, so the error never claims "nothing was written" for a tree that is
partially updated. An empty directory left after removing a skill's last file is not removed: the
contract is to remove recorded regular files, not directories.

### A missing lockfile: refuse, then adopt

The lockfile is the only proof that a path is this tool's output. When it is absent, a file at a
planned path could be this tool's earlier render or the user's own file, and the tool has no way to
tell. It therefore **refuses** rather than guessing from a file name: if `.farna/lock.json` is
missing and any planned managed output already exists, `generate` and `check` fail with
`F007_DRIFT` naming those outputs and the action `run generate --adopt`.

`generate --adopt` is the explicit adoption. It takes ownership of every existing planned managed
output: a structured file (`opencode.jsonc`, `.mcp.json`, `.claude/settings.json`) is merged in
place so only the owned keys change and the user's keys and comments survive, a region file
(`CLAUDE.md`) has the block appended at the end or its recorded body replaced, every other planned
file is overwritten with the fresh render, and the lockfile records the result. A file **not in the
plan** is neither adopted nor removed. `check` never adopts; it only tells the user to run
`generate --adopt`.

The trade-off is deliberate: with no lockfile the tool does not scan for stale renders by path. A
stale output that is not recorded and not in the plan is the user's responsibility; naming a file
is not proof that this tool wrote it.

The one unrecorded path `check` still reports is an extra file inside a **skill directory** this
tool owns (recorded or planned at `W107_OUTSIDE_OWNERSHIP`, never deleted), which is a recorded-path
question rather than a name guess. A file under a name no declaration would emit
(`.opencode/commands/custom.md`, `.opencode/skills/custom/`) is genuinely the user's and is not
reported.

MCP `env` and `headers` values are references only. A resource declares
`{ "fromEnv": "EXAMPLE_TOKEN" }`; the materialiser writes rulesync's canonical `${EXAMPLE_TOKEN}`.
A literal value in a credential position is `F002_SECRET_LITERAL` and is never echoed. An MCP
`http` URL may not carry userinfo (`F002`, never echoed); a credential-shaped query parameter
(`token`, `api_key`, `apikey`, `access_token`, `secret`, `password`) is reported as
`W115_CREDENTIAL_IN_URL` and never echoed either. A stdio `command` is the program only: whitespace
and control characters are refused (F001) with a message to put the arguments in `args`.

`args` accepts literals, because a command genuinely needs them (`-y`, `serve`, a path). A literal
that *looks like a credential* (`sk-`, `ghp_`, `glpat-`, `npm_`, `AKIA`, a JWT, or a long token-shaped
string with letters and digits) is reported as `W116_SECRET_IN_ARGS` at high severity, naming the
argument's position and never echoing the value: it would otherwise be written verbatim into
`opencode.jsonc`. A `{ "fromEnv": "NAME" }` reference inside `args` cannot be expressed — rulesync
43.20.1 accepts only string arguments and copies them into the emitted command verbatim, so the
reference would reach the server as the unexpanded text `${NAME}` — and is refused (F001) with the
supported alternative: put the credential in `env` or `headers`.

On `claudecode`, `skill` and `command` are refused in every mode, and `mcp` and `hook` are refused
in agent mode and carried in profile mode, exactly as on OpenCode. A persona that references a kind
the target cannot carry in the current mode is refused (F001) rather than silently losing it.

## Composition

`extends` names at most one base persona. Resolution is:

1. Resolve `extends` recursively, depth at most 32; a cycle, a self-extension or a missing base
   is refused (F001) and the cycle message names the whole path.
2. The base persona's rules and permissions are unioned into the child, by `(kind, id)`.
3. The child's own `resources` are added in declaration order. Rule bodies are deduplicated by
   id; permissions are merged by category, and the stricter value wins.
4. The model is inherited from the base or set on the persona. Two different concrete models in
   one composed set are a conflict (F005), never a silent override.
5. The composed persona's body is both rule sets, and its permission entries are the union. In
   the example above `builder-python` carries both rule markers and not the reviewer's, because
   the reviewer's rules were never in its chain.

`resources` may be empty. A persona with no rules has an empty composed body: its artefact carries
only its frontmatter, so a permission-only persona (a locked-down reviewer with no prose) is valid
and generates cleanly.

A composed persona is one new name. There are no multi-parent unions and no per-target branches
in the source.

## Guidance

Guidance carries instruction text into a harness without putting it in a persona's prompt. A
guidance unit is one Markdown file under `.farna/resources/guidance/`. There are two load modes:

- **`always`** (the default) is the always-on surface. Every always-on unit is rendered into the
  root `AGENTS.md`, so every session pays for it.
- **`scoped`** is a separate file. By default (`emit: router`) it is written under
  `.farna-guidance/`; a unit may instead set `emit: native` to write `<directory>/AGENTS.md`. Either
  shape is read only when the work touches a path that matches one of its repo-relative globs.

A persona opts in with `resources: [guidance/<id>]`. Guidance is a workspace surface, so it is
**profile mode only**: exactly one persona is live and owns the root `AGENTS.md`. Agent mode
refuses a guidance reference with `F001_INVALID_CONFIG`, naming the unit and "requires profile
mode". A config that resolves guidance must also name **exactly one target** for `generate` and
`check`, because one root `AGENTS.md` has one owning profile; more than one configured target is
refused with `F001_INVALID_CONFIG` and the action to remove the other targets or the guidance
references. `doctor` validates each configured target separately, so it reports the guidance set
per target without rendering; the one-target refusal is the render/check gate.

The compiler emits the scope into the root `AGENTS.md` router and records it in `.farna/lock.json`.
The compiler cannot make a harness read a file, so the router is the instruction, and
`doctor --explain` is how you check what a run would select. A router-emitted scoped file lives
under `.farna-guidance/`, which no harness auto-loads. A native per-directory unit is written to
`<directory>/AGENTS.md` instead, and the router lists that directory and scope; whether a harness
auto-loads a per-directory `AGENTS.md` is not measured in this release, so the guidance capability
is reported as `emulated`, never `native` (see [Capability](#capability-matrix)).

### Source shape

```text
.farna/resources/guidance/<id>.md
```

The file name is the unit's id. Frontmatter is YAML; the body is Markdown. The schema reference is
[below](#guidance-schema-reference).

### A complete example

[`examples/guidance/`](examples/guidance/) is a runnable source tree. The important parts:

```yaml
# .farna/personas/builder.yaml
kind: persona
id: builder
displayName: Builder
purpose: Writes the change, runs the tests, and follows the repository guidance.
resources:
  - guidance/safety-spine
  - guidance/house-rules
  - guidance/backend-rules
  - permission/builder-default
```

```markdown
---
kind: guidance
id: safety-spine
displayName: Safety spine
load: always
safety: true
---

Never run a destructive command without an explicit request.

Keep secrets out of committed files.
```

```markdown
---
kind: guidance
id: house-rules
displayName: House rules
---

Write the smallest change that satisfies the ticket.
```

```markdown
---
kind: guidance
id: backend-rules
displayName: Backend rules
load: scoped
scope:
  - src/**
  - "**/src/**"
---

Keep database access behind the repository layer.
```

```jsonc
// .farna/resources/permissions/builder-default.jsonc
{
  "kind": "permission",
  "id": "builder-default",
  "tools": { "read": "allow", "write": "allow", "edit": "allow", "shell": "allow" }
}
```

```jsonc
// .farna/config.jsonc
{
  "schemaVersion": 1,
  "targets": { "opencode": { "active": "builder" } }
}
```

`generate` writes:

```text
AGENTS.md
.farna-guidance/backend-rules.md
.opencode/agents/builder.md
.farna/lock.json
```

The runnable example also declares a `command/run-tests` and a native per-directory unit, so its
`generate` writes `.opencode/commands/run-tests.md` and `src/AGENTS.md` as well; the worked example
above is the minimal guidance set.

The root `AGENTS.md` is a whole file:

```markdown
# Builder guidance

This file is generated by farna-bootstrapper. Edit `.farna/resources/guidance/` and re-run generate; do not edit this file.

## Safety spine

Never run a destructive command without an explicit request.

Keep secrets out of committed files.

## House rules

Write the smallest change that satisfies the ticket.

## Scoped guidance

Read a scoped file when your work touches one of its paths.

- `backend-rules` -> read `.farna-guidance/backend-rules.md` when working on `**/src/**`, `src/**`. Backend rules.
```

The safety spine is rendered first. The other always-on units follow in id order. The scoped
files are under `.farna-guidance/`, not a path a harness auto-loads, so they are read only when
the router tells the agent to read them.

`doctor --explain` answers the selector question with the same matcher a run uses:

```text
$ farna-bootstrapper doctor --explain src/db/index.ts
...
explain src/db/index.ts
  opencode (profile mode, active builder)
    load  backend-rules  .farna-guidance/backend-rules.md
      scope  **/src/**  matches src/db/index.ts
      scope  src/**  matches src/db/index.ts
    load  house-rules  AGENTS.md
    load  safety-spine  AGENTS.md

doctor: ok
```

A path that matches nothing skips the scoped unit:

```text
$ farna-bootstrapper doctor --explain docs/guide.md
...
explain docs/guide.md
  opencode (profile mode, active builder)
    skip  backend-rules  .farna-guidance/backend-rules.md
      scope  **/src/**  no match
      scope  src/**  no match
    load  house-rules  AGENTS.md
    load  safety-spine  AGENTS.md

doctor: ok
```

### Loading protocol

A scope entry is a repo-relative glob. Matching follows the workspace Context Router rules:

1. **Repository confinement.** The path must belong to the repository: an absolute path equals the
   repository root or starts with the root plus a separator. A sibling prefix (`repo-other/...`
   against `repo/`) never matches.
2. **Suffix match.** The repo-relative path is normalised to `/`, and the glob is tested against
   every suffix of it. `src/**` matches `src/a.ts` and also `packages/api/src/a.ts`.
3. **Case-insensitive.** `SRC/**` and `src/**` match the same paths.
4. **Every match loads.** If several scoped units match, all of them load. If none matches, no
   scoped unit loads.
5. **Glob grammar.** `*` matches within one segment, `**` crosses segments, and `?` matches one
   non-separator character. A trailing `/**` also matches the directory's own files, so `src/**`
   matches `src/a.ts`.

Scope entries are canonicalised: the loader sorts them, so the router and the lockfile do not
depend on the order they were written in. A scope entry that is absolute, contains `..`, names a
drive letter, is a UNC path, uses a backslash or contains an empty segment is refused with
`F001_INVALID_CONFIG`. `doctor --explain` additionally refuses a symlinked target or a symlinked
ancestor with `F003_PATH_UNSAFE`: the profile describes the repository it reads, so it never
follows a link outside it.

### Per-directory native guidance

A scoped unit normally emits a router file under `.farna-guidance/` (`emit: router`, the default).
It may instead declare `emit: native`, which writes the unit's body to `<directory>/AGENTS.md` as a
whole-file managed output. This is the shape a harness that reads per-directory `AGENTS.md` files
expects.

```markdown
---
kind: guidance
id: api-rules
displayName: API rules
load: scoped
emit: native
directory: packages/api
scope:
  - "**/src/**"
---

Keep the API handlers thin.
```

A native unit has four more rules than a router unit:

- it must be `load: scoped`; the always-on surface is the root `AGENTS.md`. `load: always` with
  `emit: native` is `F001_INVALID_CONFIG`.
- it must declare a repo-relative `directory`. A router unit may not declare one, and a native unit
  may not omit it; either is `F001_INVALID_CONFIG`.
- the `scope` stays the selector the router and `doctor --explain` use. The `directory` is only
  where the file is written. For a native unit to be selected, the explained path must be **inside
  the directory** *and* match a scope; a path outside the directory never selects it.
- `safety: true` may not be native. The safety spine is always-on and router-emitted, so a native
  per-directory file can never be its sole carrier.

The root `AGENTS.md` router lists every scoped unit whatever its emit shape. A native line names
the file the directory holds and the scope that tells the agent when to read it:

```markdown
- `api-rules` -> read `packages/api/AGENTS.md` for work under `packages/api` when it touches `**/src/**`. API rules.
```

The emitted native file is the generated header, a blank line, then the body:

```markdown
This file is generated by farna-bootstrapper. Edit `.farna/resources/guidance/` and re-run generate; do not edit this file.

Keep the API handlers thin.
```

A native file is a whole-file lockfile entry: it carries a SHA-256 and size and no `shape`, and
`check` compares it byte for byte. The lockfile's resolved guidance record for the unit also names
`emit: native`, the `directory` and the emitted `path`, so a change of directory is drift even
before the bytes move.

#### Directory refusals

`directory` is validated with the same grammar as a scope entry, plus three native-only rules. The
following are `F001_INVALID_CONFIG`:

- `.` — the repository root is the always-on router file, not a native directory.
- `.farna-guidance` and any descendant — that name is the compiler-owned router output.
- an absolute path, a `..` segment, a drive letter, a UNC path or a backslash.
- a directory containing a `.git` or `node_modules` segment, because the inventory excludes those
  directories and the emitted file would never be checked.
- a duplicate directory, or two native directories on one ancestor chain. Two units writing the
  same file are refused, and a directory nested under or containing another native directory is
  refused. Nested per-directory guidance is refused in this slice rather than assuming a harness
  precedence order between a parent and a child `AGENTS.md`.

Valid units are checked first at the source loader and again in the resolver, so a hand-built
source cannot bypass the overlap rule.

#### The guidance inventory and the profile tree SHA

When the source declares guidance, `check` does more than compare the files the current plan
produces. An `AGENTS.md` anywhere else in the repository could shadow, duplicate or contradict a
native one, so `check` walks the profile root without following symbolic links (excluding `.git`
and `node_modules`) and classifies every `AGENTS.md` it finds:

- **recorded and byte-equal** passes;
- **recorded and drifted** is drift (`F007_DRIFT`, kind `modified`);
- **unrecorded and not declared user-owned** fails closed (`W107_OUTSIDE_OWNERSHIP`, kind
  `unexpected`) naming the path;
- **declared user-owned and digest-matched** passes;
- **declared user-owned and mismatched** fails;
- a **symlinked `AGENTS.md`**, or a native file behind a **symlinked ancestor**, fails;
- a file that **nests** with a native directory fails.

The gate runs only when the source declares guidance, so a repository with no guidance is never
failed for an unrelated `AGENTS.md`.

`check` also computes the **profile tree SHA**, an observed digest of the generated tree as it
exists on disk. It is computed over the sorted set of the root `AGENTS.md`, every native
`<directory>/AGENTS.md`, every file under `.farna-guidance/`, the generated
`.opencode/agents/<persona>.md` (in profile mode) and `.farna/lock.json`; for each path in sorted
order it folds the relative POSIX path, a NUL byte, the file's SHA-256 hex digest and a newline
into one SHA-256. `check` prints `profile_tree_sha: <hex>` and the `--json` payload carries it as
`profileTreeSha`. The digest is an observed value: a pipeline is expected to compare it with the
tree a run observed, and it is **never recorded in the lockfile**.

#### User-owned `AGENTS.md`

A hand-authored `AGENTS.md` that this tool did not write is not drift if the source declares it.
The declaration is a list in the config:

```jsonc
// .farna/config.jsonc
{
  "schemaVersion": 1,
  "targets": { "opencode": { "active": "builder" } },
  "guidance": {
    "userOwned": [{ "path": "notes/AGENTS.md", "sha256": "<64 lower-case hex characters>" }]
  }
}
```

Each entry names a `path` and a `sha256`. The path must be named `AGENTS.md`, must be repo-relative
and root-confined, and may not sit inside an excluded directory. The digest is the whole file's
SHA-256. The inventory passes the file only while its bytes still match that digest; an edited file
fails, because the declaration no longer describes it. Recompute the digest and re-run `generate`
after an intentional edit.

`doctor` validates the native directory declarations and their disjointness, the user-owned
declaration path shape and digest format, the safety spine and the 20 KiB always-on ceiling. It does
not render or walk the tree: the inventory walk is a `check` gate.

#### Capability

The capability page reports the workspace `guidance` axis as **`emulated`** (basis `emitted`), not
`native`, on every measured target. The compiler emits the root router and the per-directory
`AGENTS.md` files, but it does not prove that a harness loads a per-directory file, and this
release has no harness presence probe. `emulated` means the capability is carried by a mechanism
that is not measured as native, so do not read the emitted native file as a promise of harness
loading. A harness presence probe is the next change that could move the cell to `native`.

### The safety spine

A unit with `safety: true` is the non-scopable spine. It must be `load: always` and must not
declare a scope; either violation is `F001_INVALID_CONFIG`. It is rendered before every other
always-on unit, so a reader meets it first. The safety spine is still part of the 20 KiB always-on
surface; it is not exempt from the ceiling.

### The 20 KiB ceiling

The root `AGENTS.md` is the always-on surface, and it is paid for on every session. It must be at
most **20 KiB (20,480 bytes)**. `generate`, `check` and `doctor` measure the rendered root file and
refuse a larger one with `F001_INVALID_CONFIG`, naming the byte count and the ceiling. The action is
to move path-specific text into a scoped unit, shorten the always-on units, or split a unit. The
router files under `.farna-guidance/` and the native `<directory>/AGENTS.md` files are not part of
this ceiling.

### Composition

Guidance unions across the single-parent `extends` chain. A derived persona may reference a unit
its base already references; identical content is deduplicated by id and attributed to the most
derived persona. Two guidance units with one id and different bodies are `F005_CONFLICT`, naming
both paths. There is no multi-parent composition and no per-target guidance.

### Check and the lockfile

`generate` records the root `AGENTS.md`, every `.farna-guidance/<id>.md` and every native
`<directory>/AGENTS.md` as whole-file entries in `.farna/lock.json`, plus the resolved guidance
metadata for the live persona (`id`, `load`, `emit`, the `directory` of a native unit, the emitted
`path` of a scoped unit, `scope`, `safety`, the contributing persona and the content digest). It
does not write a `guidance/manifest.json`.

`check` compares the guidance tree with a fresh render:

- a missing root `AGENTS.md`, router file or native file is drift (`F007_DRIFT`, kind `missing`);
- a changed file is drift (`F007_DRIFT`, kind `modified`);
- an extra file inside `.farna-guidance/` is drift (`W107_OUTSIDE_OWNERSHIP`, kind `unexpected`)
  and is never deleted;
- a scope or directory change is drift even when the rendered bytes are identical, because the
  source digest changes; when the source digest is unchanged, the recorded guidance metadata is
  compared too, so a hand-edited lockfile or a record written before guidance existed is drift as
  well;
- the [guidance inventory](#the-guidance-inventory-and-the-profile-tree-sha) classifies every
  other `AGENTS.md` in the profile root, including a user-owned file declared in
  `guidance.userOwned`.

`generate` may remove a recorded guidance file the source no longer produces, under the same
ownership guards as every other whole file: it must be a recorded regular file in the managed
location and its bytes must still match the lockfile. An unrecorded file in `.farna-guidance/` is
reported by `check` and never removed.

### Guidance schema reference

Every field is validated against a strict schema: an unknown key is `F001_INVALID_CONFIG`, not
ignored. The repository publishes no `$schema` URL, so there is none to add; the guidance
frontmatter has no `$schema` key.

| Field | Required | Type and values | Default | Refusal |
|---|---|---|---|---|
| `kind` | yes | the literal `guidance` | none | any other value is `F001_INVALID_CONFIG` |
| `id` | yes | lower-case kebab-case, 1 to 64 characters; must equal the file name stem | none | a bad shape, or an id that does not match the file name, is `F001_INVALID_CONFIG` |
| `displayName` | yes | string, 1 to 80 characters | none | missing, empty or too long is `F001_INVALID_CONFIG` |
| `load` | no | `always` or `scoped` | `always` | any other value is `F001_INVALID_CONFIG` |
| `emit` | no | `router` or `native` | `router` | any other value is `F001_INVALID_CONFIG`; `native` with `load: always` is refused |
| `directory` | required for `native`; forbidden for `router` | one repo-relative directory, 1 to 512 characters | none | a native unit with no directory, a router unit with one, or an invalid directory (see [Directory refusals](#directory-refusals)) is `F001_INVALID_CONFIG` |
| `scope` | required for `scoped`; forbidden for `always` | array of 1 to 64 repo-relative globs, each 1 to 512 characters; no duplicates | none | a scoped unit with no scope, an always unit with a scope, or an invalid glob is `F001_INVALID_CONFIG` |
| `safety` | no | boolean | `false` | `true` with `load: scoped`, with a scope, or with `emit: native` is `F001_INVALID_CONFIG` |
| body | yes | Markdown after the closing `---`; non-empty | none | an empty body is `F001_INVALID_CONFIG`; a credential-shaped literal is `F002_SECRET_LITERAL`, never echoed |

The top-level `guidance` config object carries one field:

| Field | Required | Type and values | Refusal |
|---|---|---|---|
| `guidance.userOwned` | no | array of at most 256 `{ path, sha256 }` entries; `path` is a repo-relative `AGENTS.md`, `sha256` is 64 lower-case hex characters | a path not named `AGENTS.md`, not root-confined or inside an excluded directory, a bad digest, or a duplicate path is `F001_INVALID_CONFIG` |

A unit is one `.md` file directly under `.farna/resources/guidance/`. A directory, a symlink or a
file with another extension is refused. The file must be UTF-8 without a BOM. The body is
normalised to LF line endings and one trailing newline, so a CRLF checkout does not change the
emitted bytes. The frontmatter itself is YAML; duplicate keys are refused.

### What is not in this slice

The following are deliberately not shipped:

- a harness presence probe; the compiler emits the per-directory files but does not measure that a
  harness loads them, so the capability stays `emulated`
- nested per-directory guidance (a native directory under or containing another); the overlap is
  refused rather than resolved by an assumed harness precedence
- task tags
- multi-parent composition
- a `plugin` resource kind
- persona knowledge or retrieval
- multi-target guidance; `generate` and `check` require exactly one target when guidance is
  resolved

## Permissions

The canonical categories are `read`, `write`, `edit`, `shell`, `network`, `mcp`, `task` and `*`.
They are validated at plan time and mapped to the target's own form before anything is written:

| Category | Claude Code entry | OpenCode 2.x record | OpenCode 1.x map |
|---|---|---|---|
| `read` | `Read` / `Read(P)` | `{action: read}` | `read` |
| `write` | `Write` / `Write(P)` | `{action: edit}` (folds into `edit`, W112) | `edit` (folds into `edit`, W112) |
| `edit` | `Edit` / `Edit(P)` | `{action: edit}` | `edit` |
| `shell` | `Bash` / `Bash(P)` | `{action: shell}` | `bash` |
| `task` | `Agent` / `Agent(P)` | `{action: subagent}` | `task` |
| `network` | none | none | none — refused (F011, exit 3) |
| `mcp` (bare) | none | none | none — refused (F011, exit 3) |
| `*` | expands to every category | same | same — refused (F011), because it covers `network` |

On OpenCode 2.x the records are an ordered array of `{ action, resource, effect }`. `bash` is
emitted as `shell` and `task` as `subagent`. OpenCode documents last-match-wins, so order is
semantic: the catch-all is emitted first, and pattern resources keep their source declaration
order. Sorting by codepoint could put an earlier allow after a later deny and silently turn a deny
into an allow. The permission digest is order-sensitive for the same reason.

On OpenCode 1.x the same resolved map is written as the per-tool `permission` object, with
`shell` under OpenCode's own key `bash` and `task` under `task`; both OpenCode targets fold `write` into
`edit` and refuse `network` and a bare `mcp` before anything is materialised. `write` has no
OpenCode category on either target: every write-derived `allow` that no edit declaration covers is
reported as `W112_PERMISSION_LOSSY` (HIGH), including when an unrelated edit allow exists. A record
whose emitted effect is deny is never reported: it narrows, and a stricter rule must never be
presented as a loss. `ask` is emitted as `deny` on all targets and reported as
`W111_ASK_DOWNGRADED`, because none of them has a measured ask surface.

### Allow-list vs deny-list

Claude Code's per-agent `tools` field is an **allow-list**: naming three tools removes every tool
it does not name, including `Glob`, `Grep`, `WebFetch`, `TodoWrite`, `NotebookEdit` and any tool
this product does not model. The default is therefore a **deny-list**: `allow` entries emit
nothing (the tool is available unless denied), while `deny` and an `ask` downgraded to `deny` are
emitted into `disallowedTools`. A partial allow set can never silently narrow a persona.

A permission resource may opt in with `"allowlist": true`. The resolved persona then emits the
ordered `tools` allow-list and a `W113_ALLOW_LIST_NARROWS` warning names examples of the unmodelled
tools the narrowing removes (the product does not enumerate every harness tool). The mode is persona-scoped: if any contributing resource opts in, the union of
its resolved `allow` entries becomes the allow-list. `check` applies the same rule, so a renderer
that invents or drops `tools` is refused either way. If the opt-in resolves to no `allow` entry
(every category is denied, or a deny removed the only allow), `tools` is omitted and W113 reports
that the opt-in had no effect, naming the categories that removed it; emitting `tools: []` would
remove every tool. The persona's permission digest records that same effective value.

A pattern is resolved against its category before it is emitted: if the category's winning value is
`deny` (including an `ask` downgraded to `deny`), an `allow` pattern under it is not emitted and the
drop is reported (W106) naming the pattern. Emitting both would leave the harness, not this tool,
deciding which of two contradictory entries wins. Every other category is native and maps 1:1 onto a
distinct tool, so there is no W112 on Claude Code. When two permission resources disagree on a
category, the stricter value wins and the disagreement is reported (W106). On Claude Code both
arrays are sorted alphabetically and every entry starts with the harness's capitalised tool name.

A pattern key that is a canonical array index (`"0"`, `"1"`, `"10"`, ...) is refused at the source
boundary (F001). JavaScript enumerates an object's array-index keys first, in ascending numeric
order, before every other key in declaration order, so a numeric pattern would silently move ahead
of the patterns declared before it. Order is semantic (OpenCode is last-match-wins) and the digest
would be identical for both spellings, so the tool refuses the key instead of emitting an order the
source did not declare. Spell the resource as a non-numeric pattern such as `"**/10/**"`, or choose
another key that is not a bare integer.

An OpenCode persona may not opt into the Claude Code `tools` allow-list. OpenCode's records are a
deny-list and cannot name every unmodelled tool, so `"allowlist": true` is refused (F001) on that
target rather than silently ignored.

Only harness-specific category names reach the renderer source tree; a product category name is
never written there, and a test asserts it.

Warnings are printed by `generate` and `check`. The warning set covers every resolved persona, not
only the live one: each source-derived warning names its persona, so a declaration an inactive
persona makes is still visible in profile mode. Source-derived warnings are recorded in `.farna/lock.json`.
`W107_OUTSIDE_OWNERSHIP` is reported by `check` as a drift item rather than a source warning: it
describes the working tree (an extra skill file), not the source. `W114_RENDERER_INTEGRITY_UNVERIFIED`
is a runtime verification result about the machine, so it is printed but deliberately not recorded;
recording it would make two machines with identical sources produce different lockfile bytes.

## Warnings and exit codes

### Warnings

A warning is a report, not a failure: it never changes what is rendered. A run that emits one still
exits `0` unless the warning records a refusal (which is a typed error, not a warning). The severity
is part of the code's definition, never set by a flag.

| Code | Default severity | What it reports |
|---|---|---|
| `W101_CAPABILITY_DROPPED` | high for a boundary capability, medium for content | A resolved capability the target cannot carry was not emitted. In profile mode this is a hook the target cannot represent: OpenCode's `session-end` or a matcher on a non-tool event, or a matcher on the stop event on `claudecode`. Never a silent omission. |
| `W106_DENY_WINS` | medium when the losing value is `allow`, otherwise info | Two permission resources disagreed on a category; the stricter value won, and the disagreement (and what it removed) is named. |
| `W107_OUTSIDE_OWNERSHIP` | low | An unrecorded file is inside a skill directory this tool owns. `check` reports it as drift; `generate` never deletes it. |
| `W109_PROFILE_BY_CHOICE` | info | Profile mode was selected although the live persona declares no capability that requires it (an MCP server or a hook). Agent mode is the default. |
| `W111_ASK_DOWNGRADED` | medium | An `ask` permission was emitted as `deny`, because no target has a measured ask surface. |
| `W112_PERMISSION_LOSSY` | high | On OpenCode, `write` folds into `edit`; a write-derived `allow` that no edit declaration covers is lost. A deny is never reported, because a stricter rule is not a loss. |
| `W113_ALLOW_LIST_NARROWS` | medium | A permission resource opted into the Claude Code `tools` allow-list, which removes every tool the product does not model. Examples of the removed tools are named; an opt-in that resolves to nothing is reported as having no effect. |
| `W114_RENDERER_INTEGRITY_UNVERIFIED` | medium | No npm lock record at the install root supplied the renderer's tarball integrity. The pinned version is still enforced; this is a provenance gap, never a clean pass. |
| `W115_CREDENTIAL_IN_URL` | high | An MCP `http` URL carries a credential-shaped query parameter (`token`, `api_key`, `apikey`, `access_token`, `secret`, `password`). The value is never echoed. |
| `W116_SECRET_IN_ARGS` | high | An MCP `args` literal looks like a credential (`sk-`, `ghp_`, `glpat-`, `npm_`, `AKIA`, a JWT, or a long token-shaped string). The value is never echoed; put the credential in `env` or `headers` instead. |
| `W117_PERSONA_MODE_IGNORED` | info | A persona declares `mode`, which Claude Code cannot carry: it has no primary/subagent mode. The persona and target are named and no `mode` key is written; the agent file is otherwise emitted in full. |

### Exit codes

| Exit | Meaning | Codes |
|---|---|---|
| `0` | success; warnings are allowed | — |
| `1` | invalid input, an unsafe path, or drift | `F001_INVALID_CONFIG`, `F002_SECRET_LITERAL`, `F003_PATH_UNSAFE`, `F007_DRIFT` |
| `2` | a conflict between declarations | `F005_CONFLICT` |
| `3` | a requested capability is refused | `F011_PERMISSION_UNMAPPED` |
| `4` | the renderer lost or invented declared content | `F008_DECLARED_NOT_EMITTED` |
| `5` | the render or the write failed | `F009_RENDER_FAILED`, `F010_RENDERER_MISMATCH`, `F012_WRITE_FAILED` |

`check` uses exit `1` for drift and carries `F007_DRIFT` in its payload with the first drifted path
as `subject`; drift is a result, not an exception, so it is absent from the exception table. A
usage error (an unknown command or option) exits `1`. Under `--json` the human report is
suppressed: a success is one object on stdout and nothing on stderr; a typed failure is one object
on stdout and its human diagnostic on stderr (a failure that carries a `detail` block prints it
across multiple indented lines under the action).

## Layout

```text
src/
  cli/            Commander wiring, the five commands, and the error boundary
  config/         strict JSONC config schema and loader, and the cross-target
                  location-collision guard
  source/         YAML personas; markdown rules, skills and commands; JSONC permissions,
                  MCP servers and hooks; strict frontmatter and reference-only secrets
  compose/        mode resolution, extends resolution, resource union, deny-wins merge, digests
  guidance/       the scope grammar and matcher, the root and scoped emission, the
                  always-on ceiling and the selector used by `doctor --explain`
  permissions/    the canonical vocabulary and the Claude Code and OpenCode mappings
  matrix/         the measured capability snapshot and its F010 integrity guard
  materialise/    persona and workspace resources -> rulesync source tree
  render/         port.ts (the seam), upstream.ts (the only rulesync import),
                  identity.ts (installed vs pinned renderer), prepare.ts (the pipeline),
                  stage.ts (the disposable stage), commit.ts (the write), staging.ts,
                  orphans.ts (recorded-orphan preflight and removal), generate-lock.ts
                  (the atomic lock directory), structured.ts (in-place, key-level
                  ownership of a structured file), region.ts (the marker grammar, the
                  body range and the merge), root-cleanliness.ts (skill-tree extras)
  verify/         containment and cross-persona isolation gates
  lock/           lockfile construction and validated reading
  core/           constants, typed errors, paths, strict UTF-8 reads, canonical JSON
  report/         text and JSON output, warning records, the capability report
tests/
  fixtures/demo/      the demo fixture: two personas, two rules, no permissions
  fixtures/composed/  builder, builder-python (extends builder) and reviewer, with permissions
  fixtures/opencode/     the OpenCode 2.x fixture: rules, permissions and the files for the refused kinds
  fixtures/opencode-v1/  the OpenCode 1.x fixture, same shape on the V1 target
  fixtures/profile/      OpenCode 2.x profile mode: two personas with distinct MCP, skill, command and hook
  fixtures/profile-v1/   OpenCode 1.x profile mode, same source on the V1 target
  fixtures/claudecode-profile/  Claude Code profile mode: the live persona's agent file, .mcp.json,
                        .claude/settings.json and the CLAUDE.md instruction region
  fixtures/guidance/     the guidance fixture: an always-on safety spine, an always-on unit,
                        two scoped units, permissions and an MCP server
  golden/                every target's pinned emitted bytes, both OpenCode majors included
  unit/               composition, permissions, fake and mutating renderer gates, loader, init,
                      check, paths, profile mode and orphan removal
  integration/        the real pinned renderer
  cli/                the built CLI: exit codes, JSON envelopes and drift output
scripts/              CI gates: the minimum test count, real-renderer suites and tarball contents
```

`.farna/lock.json` is the version 2 document. At the top level it records `schemaVersion` (2),
`product` (name and version), the `renderer` identity, `configDigest` and every source-derived
warning. A `targets` map is keyed by target id; each entry records its `mode` (`agent` or
`profile`), `activePersona` (the persona id in profile mode, `null` in agent mode), `notLive` (the
resolved-but-not-live personas), each **live** persona's composition base and resolved resource ids
(each with the persona that contributed it, across every loaded kind), a persona digest, an
order-sensitive permission digest, and every managed file that target produced with its ownership
shape. A target that resolves guidance also records the resolved guidance metadata: `id`, `load`,
`scope`, `safety`, the contributing persona, the content digest and, for a scoped unit, its emitted
path. A whole-file entry carries its path, size and SHA-256 and no `shape`. A `structured` entry
names the `ownedKeys` it owns and records the digest and size of that subset. A `region` entry names
its `regionId` and records the digest and size of the body between the marker lines. `configDigest`
and `warnings` stay run-level because every target shares the config and
every warning record already names its target. It does **not** list itself: the lockfile is built
from every target's managed files before its own record is appended, so its own bytes are
deliberately absent from every target's `files`. It contains no timestamps, hostnames or absolute
paths. A lockfile written by an earlier version that recorded `W114` in `warnings[]` is repaired by
one `generate`, which drops the runtime record and rewrites the same source-derived document.

The `renderer` record is the build's **pin** (`RENDERER_PIN`), not the integrity the local package
manager wrote, and it is what `check` compares the installed package against. Two machines that
both verified their install, and a machine that could not verify its own, therefore produce
byte-identical lockfiles for the same source: `W114_RENDERER_INTEGRITY_UNVERIFIED` is reported in
the command output, never recorded in this artefact. A lockfile that recorded it made a runtime
verification result part of the byte comparison, so `check` reported `F007_DRIFT` on
`.farna/lock.json` between a verified and an unverified machine even though no source had changed.

## Determinism

The generated bytes are the product, so they must not depend on where or when the command ran.

- **The lockfile is source-derived.** It records the product version, the renderer pin, the config
  digest and the source warnings once, then a per-target entry with that target's mode, live persona
  (and the not-live set), each live persona's composition and digests, and the path, size and
  SHA-256 of every managed file it produced. It records no timestamp, hostname, absolute path, user
  name or process id.
- **Ordering is canonical.** Personas and resources are sorted by kind and codepoint id before
  hashing or writing. Permission records are the one deliberate exception: they keep source order
  because OpenCode is last-match-wins, so the digest is order-sensitive there too.
- **Guidance bytes are source-derived.** The root `AGENTS.md` and every scoped file contain no
  timestamp, host or absolute path. Always-on units sort safety first then by id, and scoped units
  sort by id, so two runs over one source produce identical guidance bytes.
- **The renderer is pinned.** `rulesync` is pinned to exactly `43.20.1` with a tarball integrity (see
  [The renderer boundary](#the-renderer-boundary)). The lockfile records the pin, not the integrity
  the local package manager happened to write, so two machines that both verified their install -
  and one that could not verify its own - produce the same lockfile bytes for the same source.
- **Line endings are pinned.** `init` adds `/.farna/**` and every generated path to `.gitattributes`
  with `text eol=lf`, so a Windows checkout does not change a source byte (and therefore
  `configDigest`) or make `check` report drift the source never declared. This repository pins its
  own `.farna/**` tree the same way.
- **`check` is a byte comparison.** It re-renders into a temporary directory and compares the exact
  bytes (or, for a structured file, the owned keys' values, and for a region file, the body between
  the markers). A file that exists is not a file that matches.

The repository's own suites include golden byte comparisons and a two-root determinism test. Two
clean runs of the same source on one machine produce identical bytes and an identical lockfile;
cross-machine determinism follows from the same rules, and CI runs on Linux and macOS.

## The renderer boundary

`src/render/port.ts` defines `RenderTarget`. `src/render/upstream.ts` is the only module that
imports `rulesync`, and `src/cli/main.ts` is the only place that binds the real implementation.
Unit tests use an independent fake renderer, so the failure modes the port exists to catch can be
exercised without the network or the real renderer.

Guidance is not a renderer artefact: `prepareTarget` writes `AGENTS.md` and `.farna-guidance/`
directly from the resolved source, then verifies the renderer's artefacts separately. A guidance
path that collides with a renderer artefact is refused.

`rulesync` is pinned to exactly `43.20.1` with a tarball integrity. The lockfile records that pin,
and `check` compares it with the installed package before any byte comparison. The renderer
identity policy has three parts:

1. **Version — enforced.** A different name or version fails `F010` with exit `5`. This runs first,
   so a missing integrity can never let a substituted renderer pass.
2. **Integrity — best effort, from two records.** The installed integrity is read from exactly two
   npm records at the install root (the nearest ancestor of the product package that owns a
   `node_modules` directory): `node_modules/.package-lock.json` and `package-lock.json`. The
   `packages` map is searched for the renderer's entry under any key ending in
   `node_modules/<renderer>` (a scoped name keeps its scope in the key). A nested install records
   it as `node_modules/farna-bootstrapper/node_modules/rulesync`. When more than one entry matches,
   the one nested under farna-bootstrapper's own package wins, then the shallowest, then the
   earlier record. In a hoisted workspace the renderer is at the workspace root, so that root is
   the install root and its record is read; the search never leaves the install root beyond that,
   so a workspace root above it, a parent monorepo or a sibling package records a different copy
   and is never read, and cannot refuse a healthy install with a foreign integrity or verify one
   it did not examine. A string integrity that was found is compared exactly with the pin; a
   different one is `F010`, including when a shared record's matching entry belongs to another
   package: only the pinned tarball passes.
3. **Unverifiable — named, never silently passed.** A record that exists but cannot be read, is a
   symlink or is not a regular file, or is above the 64 MiB npm-record bound, is refused `F010`
   naming the record, even when the other supported record is usable. Only a genuinely absent
   entry in the two supported records, or an entry with no string integrity, is
   `W114_RENDERER_INTEGRITY_UNVERIFIED`: the version check still applies, the run continues, and
   the warning names whether no record was found or the record had no integrity. The pin is **not**
   substituted for a missing integrity and the tool never claims a clean integrity pass it could
   not make.

The 64 MiB npm-record bound is deliberately separate from the 4 MiB bound on `.farna/lock.json`:
npm's record scales with the dependency tree, so a legitimate monorepo lockfile is several
megabytes. The check never degrades a known integrity to a version-only comparison. Because the
lockfile records source-derived state only, a machine that could not verify its install does not
change its bytes: `W114` is reported by the command, and verified and unverified machines produce
the same lockfile for the same source, so `check` agrees across them.

The renderer is imported **in-process**. The pin is provenance, not a sandbox: it ties the
committed bytes to a published tarball when the integrity is verifiable, but a package patched in
place with the same `package.json` and integrity is not detected, and an unverifiable install is
reported rather than blocked (see the residual list). The product never uses rulesync's `--delete`;
cleanup is ownership-scoped, and this slice never deletes a user file.

The renderer call is hermetic: its working directory is the disposable stage and its `configPath`
is a file inside that stage, so an ambient `rulesync.jsonc` (or `rulesync.local.jsonc`) in the
caller's directory cannot flip `dryRun`, `delete` or `check`. Those three options are also pinned
explicitly.

Every source directory and output path used by `generate`, `generate --dry-run` and `check` is
checked with `lstat` before use. The write and dry-run paths refuse a symbolic link wherever it
appears: `.farna`, its subdirectories, `config.jsonc`, any ancestor of a managed output path
(including `.claude` symlinked inside the repository), and a managed file itself. `check` reports
a symlinked managed file as drift instead of following it. The dry-run plan goes through the same
guard as the write path, so it cannot report a plan the real command would refuse.

`generate` preflights the whole set, sweeps its own staging namespace, stages each file as a hidden
`.<target>.farna-tmp-<pid>-<uuid>` sibling on the same filesystem, and renames only after every
write has succeeded. A caught failure before the first rename removes the staging files and the
directories this run created; if a directory cannot be removed, the diagnostic names it rather than
claiming a clean tree. A failure between renames restores the files already replaced and names any
file it could not restore. A crash or kill between renames can still leave a mixed tree; see
[Residual risks and known gaps](#residual-risks-and-known-gaps). `init` preflights `.gitignore`
before creating anything, preserves its line ending, writes the new file with `O_EXCL` under an
unpredictable name and proves it is a regular file before renaming it over `.gitignore`, and removes
what it created if it subsequently fails.

## Examples

Four complete source trees live in [`examples/`](examples/). All are exercised by the test suite:
the built CLI generates each one in a temporary copy and `check` must exit `0`. The guidance
example also runs `doctor` and `doctor --explain` in its test.

- [`examples/claude-code/`](examples/claude-code/) - two personas (`builder`, `reviewer`) in agent
  mode on the `claudecode` target, with two rules and a real read-only reviewer restriction. Run it
  with `node ../../dist/cli/main.js generate` then `check` from that directory.
- [`examples/opencode-v2/`](examples/opencode-v2/) - profile mode on the `opencode` target (OpenCode
  2.x, `@opencode/cli`): one live persona (`builder`) that owns the workspace, with a rule, a
  permission set, one MCP server, one skill, one command and one hook, plus a second persona that is
  resolved but not live. The MCP credential is an environment reference, not a literal.
- [`examples/opencode-v1/`](examples/opencode-v1/) - the same source tree on the `opencodev1` target
  (OpenCode 1.x, `opencode-ai`): the V1 agent frontmatter, the flat `mcp` map, the V1 command
  frontmatter and the `RulesyncHooksPlugin`. It writes the same paths as the V2 example.
- [`examples/guidance/`](examples/guidance/) - profile mode on the `opencode` target with a scoped
  guidance surface: one always-on safety spine, one ordinary always-on unit, one router-emitted
  scoped unit, one native per-directory unit (`directory: src`) and one permission. It writes the
  root `AGENTS.md`, `.farna-guidance/backend-rules.md` and the native `src/AGENTS.md`, and its
  README shows the `doctor --explain` output for a matching and a non-matching path.

Each example has its own README with the exact commands and the files it writes. None commits
generated output; the example is the source tree.

## Where to look for a decision

This README is the user-facing contract and the record of the behaviour it covers. Each target's
section, the [Capability matrix](#capability-matrix), [Warnings](#warnings) and
[Residual risks and known gaps](#residual-risks-and-known-gaps) answer the questions a separate
design note would otherwise answer. If a behaviour is not explained anywhere here, open an issue
rather than inferring it from a generated file. See also [CONTRIBUTING.md](CONTRIBUTING.md) for
where a change belongs and which gates it must pass.

## What this slice does not do

Deliberately out of scope:

- `agent with loss` and `refuse` as plan outcomes; every target other than `claudecode`, `opencode`
  and `opencodev1`; a second target within one output-path family; the full 81-target capability
  matrix (the generated [`docs/capability-matrix.md`](docs/capability-matrix.md) page carries the
  three measured rows and lists the unmeasured renderer ids without a capability claim for them)
- model resources (a model is the persona's `model` class in this slice)
- carrying `mcp` or `hook` on any target in **agent** mode; `skill` and `command` on `claudecode` in
  any mode; the `permissions` key of `.claude/settings.json` is not authored or owned, because the
  live persona's permission is already carried in the agent frontmatter
- `patch` and `replaceWith` on a persona resource reference; `targets` filters on personas and
  resources; `--strict`; `--accept-config` gating; `.farna/local.jsonc`
- removing a recorded orphan that is not in a managed location: a path outside `.claude/agents/`,
  `.opencode/`, `opencode.jsonc`, `.mcp.json`, `.claude/settings.json`, `CLAUDE.md`, `AGENTS.md` or
  `.farna-guidance/` is refused rather than deleted, because ownership cannot be proven; an empty
  directory left after a skill's last file is removed is not swept
- `AGENTS.md` as a managed **region**: `CLAUDE.md` is the only instruction file this build owns a
  region of. `AGENTS.md` is now a whole-file guidance output in profile mode (see
  [Guidance](#guidance)); it is not a region. Nested regions and two targets owning two regions of
  one file are also not supported; a region exists only in a path the plan claims and records
- a **harness presence probe**. The compiler emits per-directory `AGENTS.md` files, but whether a
  harness loads them is not measured, so the guidance capability stays `emulated`, never `native`
- **run-tree precondition wiring**. `check` exposes the profile tree SHA, but this repository does
  not itself compare it against a run tree; a consuming pipeline does that
- **nested per-directory precedence**. A native directory under or containing another is refused,
  because the loaded text would otherwise depend on a harness precedence order this tool does not
  assume
- task tags, multi-parent composition, a `plugin` resource kind, persona knowledge or retrieval,
  and multi-target guidance; `generate`/`check` require exactly one target when guidance is
  resolved

Recursive deletion is limited to directories the tool created. There are three sites:
`src/render/stage.ts` removes the disposable `mkdtemp` stage, and `src/render/generate-lock.ts`
removes the lock directory renamed aside on reclaim and again on release. Each deletes only a
directory this tool created; no user content is recursively deleted.

## Residual risks and known gaps

These are deliberate limits of the current controls, stated rather than implied away:

- **TOCTOU between preflight and write.** Every ancestor is `lstat`'ed before the write, but a
  symlink swapped in between that check and the `mkdir`/`rename` is not detected. Node exposes no
  `openat`/`O_NOFOLLOW` equivalent, so closing this needs a separate seam.
- **Crash between renames.** A caught rename failure restores the files already replaced and names
  any it could not restore. A process kill or power loss between two renames can leave a mixed tree
  (some new artefact files, a stale lockfile). Re-running `generate` replaces the managed set and
  rewrites the record; `check` reports the drift.
- **Renderer file-content tampering.** The renderer is imported in-process and the identity check
  reads the installed package's version and the npm-recorded tarball integrity. A renderer patched
  in place with the same `package.json` and the same tarball integrity is not detected. The pin is
  provenance, not a sandbox.
- **Stage cleanup.** The stage lives under the canonical temporary root; the containment check uses
  `path.relative`, so a Windows checkout recognises its own stage (a hardcoded `/` used to refuse it
  and leak the directory), and creation failures after `mkdtemp` still reach the cleanup. If the
  stage cannot be removed (for example a renderer left an unreadable subdirectory in it), the
  cleanup failure is a warning naming the leftover path and never replaces the renderer's own error.
- **Lockfile read.** `.farna` must be a real directory and `.farna/lock.json` a real regular file of
  at most 4 MiB, opened with `O_NOFOLLOW`. A symlink, FIFO or oversized file is a typed refusal
  rather than a follow or a hang. A lockfile that is **present but malformed or of an incompatible
  version** is a typed F001 naming `.farna/lock.json` with the delete-and-regenerate recovery; it is
  never treated as "no records". A lockfile written before profile mode existed (no `mode`, no
  `activePersona`) is still accepted and normalised to agent mode, so its recorded paths are not
  silently forgotten.
- **One `generate` at a time.** `.farna/.generate.lock` is a **directory** created with `mkdir`
  (atomic on every supported filesystem), its owner recorded in `pid`, around the whole read →
  plan → remove → commit sequence, and released in a `finally`. A second live run is a typed F001
  ("lock held"). A lock whose owner pid is dead, or that is older than the age bound, is reclaimed
  by renaming it aside (only one reclaimer can win) and retrying the `mkdir`. A non-directory at the
  lock path is a typed error, never "another generate is running".
- **Generated modes are explicit.** Managed files are created `0644` and managed directories
  `0755`, then re-asserted with `chmod`; the process umask no longer decides whether generated
  output is group- or world-writable.
- **Staging leftovers.** A killed `generate` can leave `.<target>.farna-tmp-*` siblings. They are
  ignored by `check` and swept at the start of the next `generate`; a leftover in a directory the
  next plan does not touch (an unplanned directory) is not swept and is left on disk. Removal is
  best-effort and a leftover is never a managed path.
- **Orphan removal is preflighted, not transactional.** The whole orphan set is checked before the
  first write, and removals run before the new set is committed. A filesystem failure while
  removing, or a commit failure after a removal, leaves a mixed tree: the failure message names the
  paths already removed, `check` reports them, and re-running `generate` completes the switch. A
  recorded orphan replaced by a directory, a symlink or edited bytes is refused rather than guessed
  at, and must be removed deliberately. The bytes are re-read and re-hashed immediately before each
  `rm`: a file changed between the preflight and the removal is refused rather than deleted.
- **An empty directory is left after a skill's last file is removed.** Only recorded regular files
  are removed; the now-empty `<skill>/` (or `scripts/`) directory is harmless and carries no
  declaration.
- **The per-agent `mode` is source-derived, not implied by the render mode.** A persona's declared
  `mode` (default `subagent`) is emitted on both OpenCode targets; profile mode does not promote the
  live persona implicitly. Claude Code has no primary/subagent mode, so a declaration there is
  reported (`W117`) and no `mode` key is written.
- **No coverage gate.** There is no coverage provider or threshold in this slice. CI runs lint,
  type-check, tests (with a minimum count and real-renderer suite assertions), a dependency audit at
  `moderate`, and a published-tarball check.
- **Windows-specific test skips.** Four classes of test cannot run on Windows: the symlink
  regression suites (creating a symbolic link needs a privilege the runner does not grant), the
  POSIX file- and directory-mode assertions (mode bits are not meaningful on NTFS), the FIFO cases
  (Windows has no `mkfifo`-equivalent endpoint to create one), and the install-layout suite (its
  fixtures model a hoisted or nested install with symlinks). CI runs all of them on Linux and
  macOS; the guard code itself is platform-independent.
- **Unrecorded files are not drift.** With a lockfile present, `check` compares the paths in the
  fresh plan (missing or changed) and the paths the committed lockfile records (an output the source
  no longer produces). A file the user keeps in a managed directory is not this tool's output, so it
  is   neither reported nor followed; a repository may keep its own commands and its own skill
  directories. The exceptions are an extra file inside a recorded or planned skill directory
  (`W107`), an extra file inside the managed `.farna-guidance/` directory (`W107`), and a missing
  lockfile, which refuses rather than guessing (see *A missing lockfile*). A symlink at a *managed*
  path is still drift, and a symlinked ancestor is still refused.
- **The hooks plugin is verified by structure, with one provenance gap.** Containment compares the
  commands, events and matchers the plugin registers. rulesync escapes a hook command for a template
  literal (backslashes doubled, backticks and `${` prefixed with a backslash); the gate undoes that
  escaping in the inverse order before comparing, because it is the renderer's representation of the
  same command. Each command's matcher is read from the slice between the previous command and this
  one, so a matcher-less hook cannot inherit a neighbour's guard and a dropped matcher cannot be
  replaced by an earlier identical one. rulesync translates a canonical tool name in a matcher to the
  target's lowercase id and anchors a pure name list (`Edit|Write` becomes `^(?:edit|write)$`), so the
  gate applies the same translation before comparing. The parser matches rulesync 43.20.1's two
  registration shapes and cannot recognise a registration emitted as a template literal under a
  future renderer, so a plugin that keeps the same commands but changes its registration shape is
  caught only by `check` against a fresh render of the pinned renderer. A change to rulesync's
  generated helper code that keeps the same registrations is likewise caught only by `check`, not by
  a committed plugin golden.
- **Skill extra files must be UTF-8.** The managed-output pipeline compares and writes text, so a
  binary asset inside a skill directory is refused (F001) rather than carried; decoding and
  re-encoding a valid UTF-8 file is byte-identical.
- **The harness must honour the router.** The compiler emits the router and records the scope, but
  it cannot make a harness read a scoped file. A harness that does not implement the Context Router
  rules would not load the same set; the compiler's matcher and `doctor --explain` are the contract
  this tool can prove.
- **Guidance is single-target in this slice.** `generate` and `check` require exactly one target when
  guidance is resolved, because the root `AGENTS.md` has one owning profile. Multi-target guidance
  is deferred.
- **The 20 KiB ceiling is on the root file only.** The scoped files under `.farna-guidance/` are
  separate and are not counted; each scoped source file is bounded by the 4 MiB source read bound,
  not by the ceiling.
- **`doctor --explain` is a static answer.** It resolves the path you give it against the
  repository; it does not watch a harness or a run.

## Behaviour notes

These are the deliberate choices a reader of the harness documentation may not expect. Each is
rendered by the pinned renderer and verified before a byte is written.

- **Personas are YAML; config and permission resources are JSONC.** Config and permission files
  reject duplicate keys. Persona files are `.farna/personas/*.yaml`.
- **A permission resource may declare `patterns`.** A resource can carry
  `patterns: { "<category>": { "<pattern>": "allow" | "ask" | "deny" } }` in addition to its bare
  category values, which emits the harness's `Bash(P)` / `Edit(P)` byte form. A numeric pattern key
  is refused because JavaScript would reorder it.
- **A permission resource's identity is its declared `id`, not its file name.** Two permission
  files may declare the same id: identical content is deduplicated, different content is
  `F005_CONFLICT` naming both paths. A rule's identity is its file name.
- **A model conflict is detected on the resolved concrete model id.** Two model classes that map to
  the same id do not conflict; two classes that resolve to different ids do.
- **The OpenCode per-agent `task` category is authored as `task`.** The V2 raise path translates
  `task` to `subagent`; authoring `agent` would emit a record OpenCode does not read.
- **An unrepresentable OpenCode hook is a reported loss, not an omission.** `session-end`, or a
  matcher on a non-tool event, is reported as `W101_CAPABILITY_DROPPED` and is not emitted.
- **`"allowlist": true` is refused on OpenCode.** OpenCode's records are a deny-list and cannot
  name every unmodelled tool, so the Claude Code allow-list opt-in has no faithful representation.
- **Profile mode is supported on all three targets.** On `claudecode` it carries the live persona's
  `.mcp.json`, `.claude/settings.json` and `CLAUDE.md` region; `skill` and `command` stay refused
  there in every mode.
- **Each lockfile target entry records `activePersona`, `mode` and `notLive`.** `mode` is `agent` or
  `profile`; `notLive` records the resolved-but-not-live personas. Both the mode and the selection
  are optional on a version 1 read, so a lockfile written before profile mode existed still parses
  and is normalised to agent mode.
- **Three files are structured, not whole-file.** `opencode.jsonc` owns `mcp`, `.mcp.json` owns
  `mcpServers`, and `.claude/settings.json` owns `hooks`; each is edited in place, preserving the
  user's own keys and comments.
- **A region is owned by its body, not the file.** `CLAUDE.md` is compared and written only between
  the marker lines, so prose outside them is the user's and is never drift.
- **Orphan removal is limited to recorded regular files in managed locations.** A symlink, a
  directory, an edited file or an unrecorded user file is never removed.
- **Guidance is profile-only and single-target.** A guidance reference in agent mode is `F001`
  ("requires profile mode"); `generate` and `check` refuse a config with more than one target that
  resolves guidance (`F001`, "guidance requires exactly one configured target in this slice"). The
  root `AGENTS.md` has one owning profile.
- **The root `AGENTS.md`, the router files and the native files are all generated.** Edit
  `.farna/resources/guidance/` and re-run `generate`; each generated file's own header says the
  same. A router-emitted file under `.farna-guidance/` is not auto-loaded by a harness. A native
  file is written to `<directory>/AGENTS.md`, where a per-directory-aware harness might load it,
  but that loading is not measured in this release.
- **The router is prose; the compiler emits and records the scope.** The compiler cannot make a
  harness read a scoped file. `doctor --explain <path>` answers what a run would select with the
  same matcher, including the native file path for a path inside a native directory.
- **A native file is checked twice.** The whole-file comparison catches a changed native file, and
  the guidance inventory catches an `AGENTS.md` that was never recorded, a mismatched user-owned
  file, and a symlinked or nested one. A repository with no guidance is not walked.
- **The profile tree SHA is observed, not recorded.** `check` prints it and `--json` carries
  `profileTreeSha`; it is never written to `.farna/lock.json`, because it describes the tree on
  disk, not the source.
- **Scope order is canonical.** The loader sorts scope entries, so the router and the lockfile do
  not depend on the order they were written in. A scope edit is drift even when the rendered bytes
  are identical.
- **The always-on surface has a hard 20 KiB ceiling.** The ceiling is the rendered root `AGENTS.md`;
  a scoped file is not part of it.
- **A credential-shaped literal in a guidance body is refused.** `F002_SECRET_LITERAL` names the
  unit and line, never the value.
- **Guidance is not a renderer artefact.** The build writes `AGENTS.md` and `.farna-guidance/`
  directly from the resolved source, then verifies the renderer's artefacts separately. A guidance
  path that collides with a renderer artefact is refused.

## Develop

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
node dist/cli/main.js check      # the committed agent config matches .farna/
npm audit --audit-level=moderate
node scripts/assert-pack.mjs     # the tarball is dist/ plus the legal files, with no source map
npm pack --dry-run               # the exact package npm would publish
npm publish --dry-run            # the publish path, without publishing
```

`npm run build` compiles `src/` to `dist/`. After a build, run the CLI with
`node dist/cli/main.js`, or link it with `npm link` to get the `farna-bootstrapper` binary.

The golden tests in `tests/golden/`, the real-renderer tests in `tests/integration/` and the
example tests in `tests/integration/examples.test.ts` drive the real, pinned renderer. They always
run: a missing or broken `rulesync` fails collection loudly rather than skipping. CI compares the
test files on disk with the committed `scripts/expected-test-files.json` manifest, requires every
manifest file to have run, and fails on either difference — so a deleted suite cannot hide behind
the total, and a new suite is a deliberate, visible manifest edit. It also enforces a minimum total
test count (not an exact one), that no test is pending or `todo`, that `numPassedTests` accounts for
the whole run, and that the real-renderer suites ran. CI also type-checks `tests/`, audits
dependencies at `moderate`, and proves that `npm pack` from a tree with `dist/` moved aside still
contains the entry points, which can only happen if `prepack` builds them, and that every path in
the tarball is on the allowlist with no source map.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full gate list and the pull-request expectations.
Maintainers publish a release by pushing a `v*` tag; `.github/workflows/release.yml` verifies the
tag is on `main`, runs the gates, publishes the packed tarball to npm with provenance, and creates
the GitHub Release. The publish job waits for approval on the `release` environment, whose
`NPM_TOKEN` secret carries the npm token. See [Releasing](CONTRIBUTING.md#releasing).

## This repository dogfoods itself

The source of this repository's own agent configuration is `.farna/`: one persona, `maintainer`,
built from a rule distilled from [CONTRIBUTING.md](CONTRIBUTING.md) and a permission resource.
`generate` renders it to a committed `.claude/agents/maintainer.md` and
`.opencode/agents/maintainer.md`, and records the manifest in `.farna/lock.json`.

```sh
node dist/cli/main.js generate   # after any change under .farna/
node dist/cli/main.js check      # re-render and compare; drift exits 1
```

`check` runs in CI, so a change to `.farna/` that was not regenerated, or a hand-edited generated
file, fails the build rather than merging quietly.

Both supported targets are configured in agent mode, so every persona gets one whole file per
target and `check` proves both.

## Licence

MIT, Copyright (c) 2026 Farnalabs Ltd. See `LICENSE` and `NOTICE`. Security reports are handled
under [SECURITY.md](SECURITY.md). This project depends on
[rulesync](https://github.com/dyoshikawa/rulesync) (MIT, Copyright (c) 2024 dyoshikawa), used
unmodified as a library; the third-party licence text is reproduced in `NOTICE`.

# Design and reference

This is the reference for `farna-bootstrapper`: what its source model contains, how it maps that
source onto each supported target, what it guarantees, and where the deliberate limits are. The
[README](../README.md) is the shopfront and quickstart; this document is the detail behind it.

## The compiler model

`farna-bootstrapper` is a build-time compiler. You declare personas and resources under `.farna/`,
and it renders the configuration a coding harness reads. Five commands cover the loop:

- `init` creates the source root and the ignore and attribute lines generated output needs.
- `doctor` validates the source without rendering or writing.
- `report` prints the measured capability matrix; it reads no source and writes nothing.
- `generate` resolves and renders every configured target, verifies the bytes, then writes the
  output and `.farna/lock.json`.
- `check` renders the same source into a temporary directory and compares it with the repository.
  It never writes; exit `0` means identical, `1` means drift.

The design principle is that the output is verified, not trusted. Containment means equality: an
emitted artefact must carry exactly the keys, values and body the source declared. A renderer that
drops a field, weakens a permission, mixes two personas or invents a directive is refused before the
first byte reaches the repository. A capability a target cannot carry is reported or refused, never
silently dropped.

## Source model

### config.jsonc

The config lives at `.farna/config.jsonc` and is parsed as JSONC (comments allowed, duplicate keys
refused). Its shape:

```jsonc
{
  "schemaVersion": 1,
  "targets": { "claudecode": {}, "opencode": { "active": "builder" } },
  "models": {
    "standard": {
      "claudecode": "claude-sonnet-4-5",
      "opencode": "anthropic/claude-sonnet-4-5"
    }
  },
  "guidance": {
    "userOwned": [{ "path": "notes/AGENTS.md", "sha256": "<64 lower-case hex characters>" }]
  }
}
```

- `schemaVersion` is `1`.
- `targets` names at least one target and at most one per output-path family. A target entry may
  carry `active` to select profile mode as that persona.
- `models` maps a model class to a concrete model id per target. A class used by a target needs that
  target's mapping.
- `guidance.userOwned` (optional) declares a hand-authored `AGENTS.md` that the guidance inventory
  should accept while its bytes match the recorded digest.

### Persona fields

One YAML file per persona under `.farna/personas/<id>.yaml`.

| Field | Required | Notes |
|---|---|---|
| `kind` | yes | the literal `persona` |
| `id` | yes | lower-case kebab-case; must match the file name stem |
| `displayName` | yes | human-readable name |
| `purpose` | yes | one-line description, emitted as the agent `description` |
| `model` | no | a model class resolved through `models`; inherited from the base when composed |
| `mode` | no | `primary`, `subagent` or `all`; default `subagent`. OpenCode targets only |
| `extends` | no | at most one base persona; composition is single-parent |
| `resources` | no | ordered list of `kind/id` references; may be empty |

Composition (`extends`) unions the base persona's rules and permissions into the child by
`(kind, id)`, adds the child's own resources in declaration order, deduplicates rule bodies by id,
merges permissions with the stricter value winning, and inherits the base's `mode` unless the child
overrides it. Depth is bounded at 32; a cycle, a self-extension or a missing base is refused. Two
different concrete models in one composed set are a conflict, never a silent override. There is no
multi-parent union and no per-target branching in the source.

A persona with no rules has an empty composed body and its artefact carries only frontmatter, so a
permission-only persona (a locked-down reviewer with no prose) is valid.

### Resource kinds

Each resource kind has its own directory and file shape. Strict frontmatter rejects an unknown key.

| Kind | Path | Shape |
|---|---|---|
| `rule` | `.farna/resources/rules/<id>.md` | YAML frontmatter (`kind`, `id`, `displayName`) and a Markdown body |
| `permission` | `.farna/resources/permissions/<id>.jsonc` | `{ "kind": "permission", "id", "tools": { ... }, "patterns"?, "allowlist"? }` |
| `mcp` | `.farna/resources/mcp/<id>.jsonc` | a JSONC MCP server definition; credentials are references only |
| `skill` | `.farna/resources/skills/<id>/SKILL.md` | `SKILL.md` plus any extra files in the same directory |
| `command` | `.farna/resources/commands/<id>.md` | YAML frontmatter and a Markdown body |
| `hook` | `.farna/resources/hooks/<id>.jsonc` | a JSONC hook definition |
| `guidance` | `.farna/resources/guidance/<id>.md` | YAML frontmatter (`kind`, `id`, `displayName`, `load`, `emit`, `directory`, `scope`, `safety`) and a Markdown body |

A rule's identity is its file name. A permission resource's identity is its declared `id`: two
permission files may share an id when their content is identical (deduplicated), and different
content under one id is a conflict. A permission may carry `patterns` (`{ "<category>": { "<pattern>":
"allow" | "ask" | "deny" } }`) in addition to bare category values, which emits the harness's
`Bash(P)` and `Edit(P)` form; a numeric pattern key is refused because JavaScript would reorder it.
MCP `env` and `headers` values are references only (`{ "fromEnv": "NAME" }`); a literal credential
is refused and never echoed.

## Targets and modes

### Supported targets

| Target id | Harness | Version | Package |
|---|---|---|---|
| `claudecode` | Claude Code | not version-probed | - |
| `opencode` | OpenCode | 2.x | `@opencode/cli` |
| `opencodev1` | OpenCode | 1.x | `opencode-ai` |

A run renders every configured target, at most one per output-path family. `claudecode` combines
with one OpenCode target; configuring `opencode` and `opencodev1` together is `F005_CONFLICT` (exit
`2`) because the two write the same locations. The tool never shells out to a harness, so a harness
version is documented rather than probed.

### Agent mode and profile mode

Both families carry some resources at the workspace level rather than per agent. OpenCode carries MCP
servers, skills, commands and hooks there. Claude Code carries MCP servers and hooks there, and
refuses skills and commands in every mode.

- **Agent mode** (the default) writes one whole file per persona, and no workspace file.
- **Profile mode** makes exactly one persona live and gives it the workspace. Select it with
  `targets.<target>.active` or `--persona <id>`. Only the live persona is emitted; every other
  persona is still resolved, so a broken declaration anywhere is still refused, but its output is not
  written. `generate` and `check` print the resolved-but-not-live set, and `--json` carries it as
  `notLive`.

Agent mode refuses a workspace-kind reference with `F001_INVALID_CONFIG` ("requires profile mode")
rather than emitting it to every persona, because that would give every persona a resource the author
declared for one. A persona that selects profile mode without a capability that requires it is
reported as `W109_PROFILE_BY_CHOICE` (info).

### Guidance is single-target

Guidance writes a root `AGENTS.md`, which has one owning profile. A config that resolves guidance
must therefore name exactly one target for `generate` and `check`; more targets are refused with
`F001_INVALID_CONFIG`. `doctor` validates each configured target separately.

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
  opencode.jsonc                    the active persona's MCP servers, merged into the user's keys
  .opencode/agents/<id>.md          only the active persona
  .opencode/skills/<skill-id>/**    the active persona's skills and their extra files
  .opencode/commands/<id>.md        the active persona's commands
  .opencode/plugins/rulesync-hooks.js   the active persona's carried hooks

guidance, profile mode (any target, exactly one configured target):
  AGENTS.md                         the always-on units and the router (whole file)
  .farna-guidance/<id>.md           one file per router-emitted scoped unit
  <directory>/AGENTS.md             one file per native per-directory unit

all targets:
  .farna/lock.json                  the manifest and the source-derived warnings
```

Every path is conditional on a declaration: a persona with no MCP server emits no `opencode.jsonc`
or `.mcp.json`, one with no hooks emits no plugin, and one with no skills has no skill tree. The two
OpenCode targets write the same paths in each major's own shapes, so switching rewrites the recorded
output in place rather than orphaning it.

## Capability matrix

The capability matrix records what the build actually carries, as measured by the tests that pin the
emitted bytes and the refusals. Each cell is one of four values:

| Value | Meaning |
|---|---|
| **native** | written into the emitted artefact in the target's own form |
| **emulated** | carried under a different category or mechanism, so the effect differs |
| **dropped** | the target receives nothing; a declared reference is refused or reported |
| **unknown** | not measured in this build, so never presented as a tick |

`report` prints the matrix for all three supported targets, as a human table or with `--json`. The
same data is published as the generated page
[`capability-matrix.md`](capability-matrix.md), which is built from `report` and CI-gated so a stale
page cannot merge.

Two permission-key gotchas matter more than the cells:

- **`write` folds into `edit` on both OpenCode targets.** OpenCode has no write category, so a
  write-derived `allow` that no edit declaration covers is widened, reported as
  `W112_PERMISSION_LOSSY` (high). A deny is never reported, because narrowing is not a loss.
- **`network` and a bare `mcp` category have no mapping on any target.** They are refused with
  `F011` rather than written as an inert rule.

## Permissions

The canonical categories are `read`, `write`, `edit`, `shell`, `network`, `mcp`, `task` and `*`. They
are validated at plan time and mapped to each target's own form before anything is written.

| Category | Claude Code entry | OpenCode 2.x record | OpenCode 1.x map |
|---|---|---|---|
| `read` | `Read` / `Read(P)` | `{action: read}` | `read` |
| `write` | `Write` / `Write(P)` | `{action: edit}` (folds, W112) | `edit` (folds, W112) |
| `edit` | `Edit` / `Edit(P)` | `{action: edit}` | `edit` |
| `shell` | `Bash` / `Bash(P)` | `{action: shell}` | `bash` |
| `task` | `Agent` / `Agent(P)` | `{action: subagent}` | `task` |
| `network` | none | none | refused (`F011`, exit `3`) |
| `mcp` (bare) | none | none | refused (`F011`, exit `3`) |
| `*` | expands to every category | same | refused (`F011`), because it covers `network` |

On OpenCode 2.x the records are an ordered array of `{ action, resource, effect }`; `bash` is emitted
as `shell` and `task` as `subagent`. OpenCode is last-match-wins, so order is semantic and the
permission digest is order-sensitive; sorting by codepoint could turn an earlier allow into a later
deny. On OpenCode 1.x the same resolved map is written as the per-tool `permission` object, with
`shell` under `bash`. On every target, `ask` is emitted as `deny` and reported as
`W111_ASK_DOWNGRADED`, because none has a measured ask surface.

### Allow-list versus deny-list

Claude Code's per-agent `tools` field is an allow-list: naming three tools removes every tool it does
not name, including tools this product does not model. The default is therefore a deny-list: `allow`
entries emit nothing (the tool is available unless denied), while `deny`, and an `ask` downgraded to
`deny`, are emitted into `disallowedTools`. A partial allow set can never silently narrow a persona.

A permission resource may opt in with `"allowlist": true`. The resolved persona then emits the ordered
`tools` allow-list, and `W113_ALLOW_LIST_NARROWS` names examples of the unmodelled tools the narrowing
removes. If the opt-in resolves to no `allow` entry, `tools` is omitted and `W113` reports that it had
no effect, rather than emitting `tools: []` and removing every tool. The opt-in is persona-scoped, and
it is refused on OpenCode, whose records are a deny-list and cannot name every unmodelled tool.

A pattern is resolved against its category before it is emitted: if the category's winning value is
`deny`, an `allow` pattern under it is not emitted and the drop is reported (`W106`), so the harness
is never left deciding between two contradictory entries. When two permission resources disagree on a
category, the stricter value wins and the disagreement is reported. On Claude Code both arrays are
sorted alphabetically and every entry starts with the harness's capitalised tool name.

## Guidance

Guidance carries instruction text into a harness without putting it in a persona's prompt. A guidance
unit is one Markdown file under `.farna/resources/guidance/`. A persona opts in with
`resources: [guidance/<id>]`. Guidance is a workspace surface, so it is profile-only: agent mode
refuses a guidance reference ("requires profile mode").

### Always-on and scoped

- **`always`** (the default) is the always-on surface. Every always-on unit is rendered into the root
  `AGENTS.md`, so every session pays for it.
- **`scoped`** is a separate file, read only when the work touches a path that matches one of its
  repo-relative globs. By default (`emit: router`) it is written under `.farna-guidance/`; a unit may
  set `emit: native` to write `<directory>/AGENTS.md`.

The compiler emits a router into the root `AGENTS.md` and records the scope in the lockfile. It
cannot make a harness read a file, so the router is the instruction and `doctor --explain <path>` is
how you check what a run would select, using the same matcher a run uses. A router-emitted scoped
file lives under `.farna-guidance/`, which no harness auto-loads. Whether a harness auto-loads a
native per-directory `AGENTS.md` is not measured in this release, so the `guidance` capability is
reported as `emulated`, never `native`.

A native unit has extra rules: it must be `load: scoped`, must declare a repo-relative `directory`,
and may not set `safety: true`. It is selected only when the explained path is inside its directory
and matches a scope. Nested native directories are refused rather than resolved by an assumed harness
precedence order.

### The safety spine

A unit with `safety: true` is the non-scopable spine. It must be `load: always` and must not declare a
scope; either violation is `F001_INVALID_CONFIG`. It is rendered before every other always-on unit, so
a reader meets it first. It is still part of the always-on ceiling; it is not exempt.

### The 20 KiB ceiling

The root `AGENTS.md` is the always-on surface and is paid for on every session, so it must be at most
**20 KiB (20,480 bytes)**. `generate`, `check` and `doctor` measure the rendered root file and refuse
a larger one with `F001_INVALID_CONFIG`, naming the byte count and the ceiling. The action is to move
path-specific text into a scoped unit, shorten the always-on units, or split a unit. Router files and
native per-directory files are not part of this ceiling; each scoped source file is bounded only by
the 4 MiB source read bound.

### Scope grammar

A scope entry is a repo-relative glob. Matching follows these rules:

1. **Repository confinement.** The path must belong to the repository: it equals the repository root
   or starts with the root plus a separator. A sibling prefix never matches.
2. **Suffix match.** The repo-relative path is normalised to `/`, and the glob is tested against every
   suffix of it. `src/**` matches `src/a.ts` and also `packages/api/src/a.ts`.
3. **Case-insensitive.** `SRC/**` and `src/**` match the same paths.
4. **Every match loads.** If several scoped units match, all of them load; if none matches, no scoped
   unit loads.
5. **Glob grammar.** `*` matches within one segment, `**` crosses segments, and `?` matches one
   non-separator character. A trailing `/**` also matches the directory's own files.

Scope entries are canonicalised (sorted), so the router and the lockfile do not depend on the order
they were written in. An absolute entry, one with `..`, a drive letter, a UNC path, a backslash or an
empty segment is refused. `doctor --explain` also refuses a symlinked target or ancestor.

### Schema reference

Every field is validated against a strict schema; an unknown key is refused, not ignored. The
frontmatter has no `$schema` key.

| Field | Required | Values | Default |
|---|---|---|---|
| `kind` | yes | the literal `guidance` | none |
| `id` | yes | lower-case kebab-case, 1 to 64 chars; must equal the file name stem | none |
| `displayName` | yes | string, 1 to 80 chars | none |
| `load` | no | `always` or `scoped` | `always` |
| `emit` | no | `router` or `native` | `router` |
| `directory` | required for `native`, forbidden for `router` | one repo-relative directory | none |
| `scope` | required for `scoped`, forbidden for `always` | array of 1 to 64 repo-relative globs | none |
| `safety` | no | boolean; only with `load: always` and no scope | `false` |
| body | yes | non-empty Markdown after the frontmatter | none |

A unit is one `.md` file directly under `.farna/resources/guidance/`, UTF-8 without a BOM. The body
is normalised to LF and one trailing newline, so a CRLF checkout does not change the emitted bytes.
A credential-shaped literal in the body is refused (`F002_SECRET_LITERAL`) and never echoed.

## Ownership and the lockfile

The lockfile is the proof of what this tool wrote. There are three ownership shapes:

- **A whole file** (the default). `generate` writes it and `check` compares it byte for byte. The
  lockfile records its SHA-256 and byte size, with no `shape` key. Agent files and every guidance
  file are this shape.
- **A whole file with an owned set of top-level keys** (`structured`). The tool edits only those keys
  in place, preserving the user's other keys, comments and whitespace, and records the digest and
  size of the owned subset. `opencode.jsonc` owns `mcp`, `.mcp.json` owns `mcpServers`, and
  `.claude/settings.json` owns `hooks`.
- **A managed region of a text file** (`region`). The tool owns only the body between two marker
  lines and records the digest and size of that body plus the `regionId`. `CLAUDE.md` owns the
  `claude-instructions` region. Bytes outside the markers are the user's and are never drift.

Region markers are complete lines with the syntax `<!-- farna:begin <region-id> -->` and
`<!-- farna:end <region-id> -->`. A malformed, nested, duplicated or unknown marker is a typed
refusal. A region file must be UTF-8 with LF line endings, because rewriting it in another line
ending would change bytes outside the region.

### Orphan handling

A persona switch, a removed resource or a target edit leaves output the committed lockfile records
but the source no longer produces. `check` reports every such recorded path as drift. `generate` may
remove a recorded orphan, under four guards: it must be a relative, escape-free path in a managed
location; it must still be a regular file (a symlink is refused and never followed); its bytes must
still equal the recorded SHA-256 (re-checked immediately before the removal); and it must be
recorded, because an unrecorded file is the user's.

When the lockfile is missing and any planned output already exists, `generate` and `check` refuse
rather than guessing from a file name. `generate --adopt` is the explicit adoption: it takes
ownership of every existing planned output, merging structured files in place and appending or
replacing a region, then records the result. `check` never adopts.

### The lockfile

`.farna/lock.json` is a version 2 document. At the top level it records `schemaVersion`, `product`,
the `renderer` identity, `configDigest` and every source-derived warning. A `targets` map is keyed by
target id; each entry records its `mode` (`agent` or `profile`), `activePersona`, `notLive`, each live
persona's composition and digests, and every managed file it produced with its ownership shape.

The lockfile records **source-derived state only**. It contains no timestamp, hostname, absolute path,
user name or process id. A runtime verification result such as `W114_RENDERER_INTEGRITY_UNVERIFIED` is
printed by the command and deliberately not recorded, so two machines with identical sources produce
byte-identical lockfiles whether or not each could verify its install. The lockfile does not list
itself: its own bytes are absent from every target's file set.

## Determinism and the renderer pin

### Determinism

The generated bytes are the product, so they must not depend on where or when the command ran.

- Personas and resources are sorted by kind and codepoint id before hashing or writing. Permission
  records are the one deliberate exception: they keep source order because OpenCode is
  last-match-wins, so the digest is order-sensitive.
- Guidance bytes are source-derived: no timestamp, host or absolute path. Always-on units sort safety
  first then by id; scoped units sort by id.
- `init` pins `.farna/**` and every generated path to LF in `.gitattributes`, so a Windows checkout
  does not change a source byte (and therefore `configDigest`) or make `check` report drift.
- `check` is a byte comparison. It re-renders into a temporary directory and compares exact bytes,
  or for a structured file the owned keys' values, or for a region file the body between the markers.
  A file that exists is not a file that matches.

### The renderer boundary

`rulesync` is pinned to exactly **43.20.1** with a tarball integrity. It is imported in-process behind
a small port, so unit tests can substitute an independent fake renderer and exercise the failure
modes the port exists to catch. The renderer call is hermetic: its working directory and config path
are inside a disposable stage, so an ambient config in the caller's directory cannot change the
result.

The identity policy has three parts:

1. **Version: enforced.** A different name or version fails `F010` (exit `5`). This runs first, so a
   missing integrity can never let a substituted renderer pass.
2. **Integrity: best effort, from two records.** The installed integrity is read from exactly two npm
   records at the install root (the nearest ancestor owning a `node_modules` directory):
   `node_modules/.package-lock.json` and `package-lock.json`. A found string integrity is compared
   exactly with the pin; a different one is `F010`.
3. **Unverifiable: named, never silently passed.** When no renderer entry exists in those records, or
   the entry has no string integrity, the version check still applies, the run continues, and
   `W114_RENDERER_INTEGRITY_UNVERIFIED` says which happened. The tool never claims a clean integrity
   pass it could not make. A record that is present but cannot be read, is a symlink or is not a
   regular file, or is oversized, is refused `F010` rather than treated as absent.

The pin is provenance, not a sandbox. It ties the committed bytes to a published tarball when the
integrity is verifiable, but it does not make an unverifiable install verified, and it does not detect
a renderer patched in place behind the same package metadata.

## Warnings

A warning is a report, not a failure: it never changes what is rendered, and a run that emits one
still exits `0` unless it records a refusal (a typed error, not a warning). The severity is part of
the code's definition, never set by a flag.

| Code | What it reports |
|---|---|
| `W101_CAPABILITY_DROPPED` | A resolved capability the target cannot carry was not emitted. In profile mode this is a hook the target cannot represent (OpenCode's `session-end` or a matcher on a non-tool event, or a stop matcher on `claudecode`). Never a silent omission. |
| `W106_DENY_WINS` | Two permission resources disagreed on a category; the stricter value won, and the removal is named. |
| `W107_OUTSIDE_OWNERSHIP` | An unrecorded file sits inside a managed skill directory or `.farna-guidance/`. `check` reports it as drift; `generate` never deletes it. |
| `W109_PROFILE_BY_CHOICE` | Profile mode was selected although the live persona declares no capability that requires it (an MCP server or a hook). Agent mode is the default. |
| `W111_ASK_DOWNGRADED` | An `ask` permission was emitted as `deny`, because no target has a measured ask surface. |
| `W112_PERMISSION_LOSSY` | On OpenCode `write` folds into `edit`; a write-derived `allow` that no edit declaration covers is widened, and the widening is named. A deny is never reported. |
| `W113_ALLOW_LIST_NARROWS` | A permission resource opted into the Claude Code `tools` allow-list, which removes every tool the product does not model. Examples of the removed tools are named. |
| `W114_RENDERER_INTEGRITY_UNVERIFIED` | No npm lock record at the install root supplied the renderer's tarball integrity. The pinned version is still enforced; this is a provenance gap, never a clean pass. |
| `W115_CREDENTIAL_IN_URL` | An MCP `http` URL carries a credential-shaped query parameter (`token`, `api_key`, `apikey`, `access_token`, `secret`, `password`). The value is never echoed. |
| `W116_SECRET_IN_ARGS` | An MCP `args` literal looks like a credential (`sk-`, `ghp_`, `glpat-`, `npm_`, `AKIA`, a JWT, or a long token-shaped string). The value is never echoed; put the credential in `env` or `headers`. |
| `W117_PERSONA_MODE_IGNORED` | A persona declares `mode`, which Claude Code cannot carry. The persona and target are named and no `mode` key is written. |

## Known limits

These are the deliberate limits of the current controls, stated rather than implied away.

- **Renderer file-content tampering is not detected.** A renderer patched in place with the same
  `package.json` and the same tarball integrity passes the identity check.
- **An unverifiable install is reported, not blocked.** With no npm record to compare, the run
  continues with `W114`; the version pin still applies.
- **TOCTOU between preflight and write.** Every ancestor is `lstat`-checked before the write, but a
  symlink swapped in between that check and the write is not detected.
- **A crash between renames can leave a mixed tree.** A caught rename failure restores the files
  already replaced; a process kill between two renames can leave some new artefacts with a stale
  lockfile. Re-running `generate` completes the switch and `check` reports the drift.
- **One `generate` at a time.** A lock directory around the whole read, plan, remove and commit
  sequence refuses a second live run; a lock whose owner is dead is reclaimed.
- **Staging leftovers are swept best effort.** A killed `generate` can leave temporary siblings; they
  are ignored by `check` and swept at the start of the next run.
- **An empty directory is left after a skill's last file is removed.** Only recorded regular files
  are removed, never directories.
- **Generated modes are explicit.** Managed files are created `0644` and directories `0755`, so the
  process umask does not decide whether output is group- or world-writable.
- **Skill extra files must be UTF-8.** A binary asset inside a skill directory is refused rather than
  carried.
- **The harness must honour the router.** The compiler emits the router and records the scope, but it
  cannot make a harness read a scoped file. `doctor --explain` is a static answer about the source; it
  never watches a harness or a run.
- **Windows-specific test skips.** The symlink, POSIX file-mode, FIFO and install-layout suites run on
  Linux and macOS only; the guard code itself is platform-independent.

## Out of scope

Deliberately not shipped in this release:

- multi-parent composition (a persona extends at most one base);
- a `plugin` resource kind;
- `AGENTS.md` as a managed region, and nested per-directory guidance;
- multi-target guidance; `generate` and `check` require exactly one configured target when guidance
  is resolved;
- the full 81-target capability matrix (the generated page carries the three measured rows and lists
  the unmeasured renderer ids without a capability claim);
- model resources (a model is the persona's `model` class);
- task tags, persona knowledge or retrieval;
- `patch` and `replaceWith` on a resource reference, `--strict`, `--accept-config` gating, and
  `.farna/local.jsonc`.

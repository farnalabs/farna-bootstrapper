# Design and reference

This is the reference for `farna-bootstrapper`: its source model, target mapping, guarantees and
limits. The [README](../README.md) is the shopfront and quickstart; this is the detail.

## The compiler model

`farna-bootstrapper` is a build-time compiler: you declare personas and resources under `.farna/`, and
it renders the configuration a coding harness reads. The [README CLI reference](../README.md) owns the
commands and flags. Output is verified, not trusted: an emitted artefact must carry exactly the keys, values and body the
source declared, so a renderer that drops a field, weakens a permission, mixes two personas or invents
a directive is refused before any byte is written. A capability a target cannot carry is reported or
refused, never silently dropped.

## Source model

The config lives at `.farna/config.jsonc`, parsed as JSONC (comments allowed, duplicate keys refused):

```jsonc
{
  "schemaVersion": 1,
  "targets": { "claudecode": {}, "opencode": { "active": "builder" } },
  "models": {
    "standard": { "claudecode": "claude-sonnet-4-5", "opencode": "anthropic/claude-sonnet-4-5" }
  }
}
```

- `schemaVersion` is `1`.
- `targets` names one or more targets, at most one per output-path family; `active` selects profile mode.
- `models` maps a class to a concrete id per target. Optional `guidance.userOwned` accepts a
  hand-authored `AGENTS.md` while its bytes match the digest.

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

Composition (`extends`) unions the base's rules and permissions by `(kind, id)`, adds the child's
resources in order, deduplicates rule bodies, merges permissions with the stricter value winning, and
inherits `mode` unless overridden. Depth is bounded at 32; a cycle, self-extension or missing base is
refused, and two different models conflict. There is no multi-parent union, and a rule-less persona has
an empty body, so a permission-only persona is valid.

### Resource kinds

Each kind has its own directory and file shape; strict frontmatter rejects an unknown key.

| Kind | Path | Shape |
|---|---|---|
| `rule` | `.farna/resources/rules/<id>.md` | YAML frontmatter (`kind`, `id`, `displayName`) and a Markdown body |
| `permission` | `.farna/resources/permissions/<id>.jsonc` | `{ "kind": "permission", "id", "tools": { ... }, "patterns"?, "allowlist"? }` |
| `mcp` | `.farna/resources/mcp/<id>.jsonc` | a JSONC MCP server definition; credentials are references only |
| `skill` | `.farna/resources/skills/<id>/SKILL.md` | `SKILL.md` plus any extra files in the same directory |
| `command` | `.farna/resources/commands/<id>.md` | YAML frontmatter and a Markdown body |
| `hook` | `.farna/resources/hooks/<id>.jsonc` | a JSONC hook definition |
| `guidance` | `.farna/resources/guidance/<id>.md` | YAML frontmatter (`kind`, `id`, `displayName`, `load`, `emit`, `directory`, `scope`, `safety`) and a Markdown body |

A rule's identity is its file name; a permission's is its declared `id`, so identical content
deduplicates and different content conflicts. `patterns` (`allow`/`ask`/`deny`) emit the
`Bash(P)`/`Edit(P)` form, and a numeric key is refused because JavaScript reorders it. MCP
`env`/`headers` are references only (`{ "fromEnv": "NAME" }`); a literal credential is refused and never
echoed.

## Remote source mode

The compiler has two declared source modes. There is no implicit network access and no silent
switch between them:

| Source | Behaviour |
|---|---|
| `local` (default) | Reads `.farna/` from the working directory. Makes no network request. |
| `farna-control` | Explicit `--source farna-control` on `doctor`, `generate` or `check`: performs one bounded fetch of a pinned bundle from the operator's Farna Control instance, then runs the same offline compiler. |

`init` and `report` accept no source options and never fetch. Remote source requires an exact
`--agent-version-id` and `--expect-digest`; no `latest` version is resolved. The bundle request is
`GET <control-url>/api/v1/agent-versions/<agentVersionId>/bundle`. The base URL comes from
`--control-url` or `FARNA_CONTROL_URL`; the bearer token comes only from the
`FARNA_CONTROL_AGENT_BUNDLE_TOKEN` process environment variable. A token is never accepted on
argv, read from a file, or written to logs, errors, generated config or the lockfile.

The control URL is pinned to its origin: credentials, query strings and fragments are refused,
redirects and cross-origin responses are rejected, and there is no proxy override. HTTPS with
Node's trust store is required by default; a private CA is trusted through `NODE_EXTRA_CA_CERTS`.
Plain HTTP is refused unless `--allow-insecure-http` is passed and the host is loopback or a
private address (`localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`,
`169.254.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`).

### Bundle response contract

The response body is the canonical bundle bytes, shared with Farna Control:

- **Canonical JSON.** UTF-8 without BOM; object keys sorted by codepoint at every depth; no
  insignificant whitespace; no trailing newline; array order preserved (files sorted by path);
  duplicate keys, comments, trailing commas and `__proto__` are refused. The canonical serialisation
  is compact `JSON.stringify` with recursively sorted keys, pinned by
  `tests/fixtures/remote-bundle/demo.bundle.json`.
- **Schema version 1.** Strict top-level keys: `schemaVersion` (`1`), `agentId`,
  `agentVersionId`, `harness` (one supported target), `personaId`, `modelId`, and `files`. Unknown or
  missing keys, an unknown schema version and a bundle whose `agentVersionId` differs from the
  requested version are refused.
- **Files.** Each entry is strictly `{ path, content }`: `path` is a normalised, relative POSIX
  path inside the `.farna` source root (`config.jsonc`, `personas/<id>.yaml`, or
  `resources/<kind>/...`); no absolute paths, drive letters, backslashes, `.`/`..`, empty segments,
  hidden segments, duplicates or unsorted paths. `content` is strict UTF-8 text without NUL bytes
  or unpaired surrogates. Structured fields for symlinks, hardlinks, modes or executable bits are
  refused, and materialised files are written `0644` with no execute bits.
- **No secrets.** The bundle carries no secret references, vault key names, secret values or
  credentials. `secretref://` and the provided bearer token are refused in file content, and MCP
  credentials use environment-variable names only; literal credentials are rejected by the source
  loader before any render or write.
- **Bounds.** At most 2 MiB of response bytes, at most 512 files, and a 15-second fetch timeout.
  An over-size body or file count fails `F018_SOURCE_TOO_LARGE`; an unreachable or timed-out fetch
  fails `F015_SOURCE_UNREACHABLE`.

The raw response bytes are SHA-256 hashed **before** UTF-8 decoding, JSON parsing, materialisation,
rendering or any output write. The digest must equal `--expect-digest`; a mismatch fails
`F016_SOURCE_DIGEST_MISMATCH` before anything is parsed or written. A validated bundle is
materialised into a disposable `.farna` source directory; the compiler then resolves, renders and
verifies it through the existing deterministic pipeline. Remote failure never falls back to a local
`.farna/` source or a cache. There is no cache in this slice.

### Remote source errors

All remote source failures are typed and exit `6`:

| Code | Meaning |
|---|---|
| `F013_SOURCE_CONFIG` | Invalid source mode/options, missing or invalid control URL, credentials/query/fragment in URL, or disallowed plain HTTP configuration. |
| `F014_SOURCE_AUTH_FAILED` | Missing/invalid bundle token environment variable, or the endpoint refused the token (HTTP 401/403). |
| `F015_SOURCE_UNREACHABLE` | DNS/connection/TLS failure, fetch timeout, stream failure, or non-200 endpoint status other than auth refusal. |
| `F016_SOURCE_DIGEST_MISMATCH` | Raw response bytes did not hash to `--expect-digest`; stopped before parse or write. |
| `F017_SOURCE_INVALID_BUNDLE` | Invalid UTF-8/JSON/canonical bytes, duplicate keys, schema violation, extra field, redirect/cross-origin response, wrong content type, unsafe content, secret reference or mismatched agent version. |
| `F018_SOURCE_TOO_LARGE` | Response body or file count exceeded the bounded cap. |
| `F019_SOURCE_PATH_UNSAFE` | Bundle file path is absolute, escaping, malformed, hidden or outside the supported `.farna` source layout. |
| `F020_SOURCE_UNSUPPORTED_SCHEMA` | Bundle `schemaVersion` is not supported by this build. |

## Targets and modes

| Target id | Harness | Version | Package |
|---|---|---|---|
| `claudecode` | Claude Code | not version-probed | - |
| `opencode` | OpenCode | 2.x | `@opencode/cli` |
| `opencodev1` | OpenCode | 1.x | `opencode-ai` |

A run renders every configured target, at most one per output-path family: `claudecode` with one
OpenCode target, while `opencode` and `opencodev1` together is `F005_CONFLICT` (exit `2`) because they
write the same locations. No harness is shelled out to, so a version is documented, not probed.

Both families carry some resources at the workspace level: OpenCode MCP servers, skills, commands and
hooks; Claude Code MCP servers and hooks, refusing skills and commands in every mode.

- **Agent mode** (the default) writes one whole file per persona, and no workspace file.
- **Profile mode** makes one persona live via `targets.<target>.active` or `--persona <id>`; only it is
  emitted, though every persona is still resolved (`notLive` in `--json` names the rest).

Agent mode refuses a workspace-kind reference with `F001_INVALID_CONFIG` ("requires profile mode")
rather than give every persona a resource declared for one; profile mode without a requiring capability
is `W109_PROFILE_BY_CHOICE` (info). Guidance writes a root `AGENTS.md` with one owning profile, so a
config that resolves guidance must name exactly one target for `generate` and `check`; more is
`F001_INVALID_CONFIG`, and `doctor` validates each target separately.

### Output layout

```text
claudecode, agent mode:       .claude/agents/<id>.md          one whole file per persona
claudecode, profile mode:     .claude/agents/<id>.md          only the live persona
                              .mcp.json                       live persona's MCP servers (owned key mcpServers)
                              .claude/settings.json           live persona's hooks (owned key hooks)
                              CLAUDE.md                       live persona's instructions in a managed region
opencode/opencodev1, agent:   .opencode/agents/<id>.md        one whole file per persona
opencode/opencodev1, profile: opencode.jsonc                  active persona's MCP servers, merged into user keys
                              .opencode/agents/<id>.md        only the active persona
                              .opencode/skills/<skill-id>/**  active persona's skills and extra files
                              .opencode/commands/<id>.md      active persona's commands
                              .opencode/plugins/rulesync-hooks.js  active persona's carried hooks
guidance, profile mode:       AGENTS.md                       always-on units and the router (whole file)
                              .farna-guidance/<id>.md         one file per router-emitted scoped unit
                              <directory>/AGENTS.md           one file per native per-directory unit
all targets:                  .farna/lock.json                the manifest and source-derived warnings
```

Every path is conditional: no MCP server, hooks or skills means none of those files. The two OpenCode
targets write the same paths in each major's shapes, so switching rewrites output in place.

## Capability matrix

The capability matrix records what the build actually carries, measured by the tests that pin the
emitted bytes and refusals. Each cell is one of four values:

| Value | Meaning |
|---|---|
| **native** | written into the emitted artefact in the target's own form |
| **emulated** | carried under a different category or mechanism, so the effect differs |
| **dropped** | the target receives nothing; a declared reference is refused or reported |
| **unknown** | not measured in this build, so never presented as a tick |

`report` prints it for all three targets (table or `--json`); the same data is the CI-gated, generated
[`capability-matrix.md`](capability-matrix.md), so a stale page cannot merge. Two permission-key
gotchas matter more than the cells:

- **`write` folds into `edit` on both OpenCode targets.** A write-derived `allow` no edit declaration
  covers is widened (`W112_PERMISSION_LOSSY`, high). A deny is never reported, because narrowing is not
  a loss.
- **`network` and a bare `mcp` category have no mapping on any target.** They are refused with `F011`
  rather than written as an inert rule.

## Permissions

The canonical categories are `read`, `write`, `edit`, `shell`, `network`, `mcp`, `task` and `*`,
validated at plan time and mapped per target before any write.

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

On OpenCode 2.x records are an ordered `{ action, resource, effect }` array (`bash` as `shell`, `task`
as `subagent`); last-match-wins makes order semantic and the digest order-sensitive. OpenCode 1.x writes
the same map as the per-tool `permission` object with `shell` under `bash`. Everywhere `ask` emits as
`deny` (`W111_ASK_DOWNGRADED`), and a pattern under a `deny`-winning category is dropped (`W106`).
Claude Code's per-agent `tools` is an allow-list that removes every unnamed tool, so the default is a
deny-list: `allow` emits nothing and `deny` (or downgraded `ask`) goes to `disallowedTools`. A resource
may opt in with `"allowlist": true`, emitting the ordered `tools` list (`W113_ALLOW_LIST_NARROWS`); an
opt-in with no `allow` entry omits `tools`, and it is refused on OpenCode, whose records are a deny-list.

## Guidance

Guidance carries instruction text into a harness outside a persona's prompt. A unit is one Markdown
file under `.farna/resources/guidance/`, opted into with `resources: [guidance/<id>]`. It is a
workspace surface, so it is profile-only; agent mode refuses a guidance reference. **`always`**
(default) units render into the root `AGENTS.md` and are paid for every session.
**`scoped`** units are separate files read only when the work matches a repo-relative glob;
`emit: router` (default) writes them under `.farna-guidance/`, and `emit: native` writes
`<directory>/AGENTS.md`. The compiler emits a router into the root `AGENTS.md` and records the scope in the lockfile but cannot
make a harness read a file; `doctor --explain <path>` shows what a run would select with the same
matcher. A router file under `.farna-guidance/` is not auto-loaded, and native `AGENTS.md` auto-loading
is unmeasured, so `guidance` is `emulated`, never `native`. A native unit must be `load: scoped`,
declare a repo-relative `directory` and not set `safety: true`; nested native directories are refused.

### The safety spine

A `safety: true` unit is the non-scopable spine: it must be `load: always` with no scope (else
`F001_INVALID_CONFIG`), renders before every other always-on unit, and still counts against the
always-on ceiling.

**The 20 KiB ceiling.** The root `AGENTS.md` must be at most **20 KiB (20,480 bytes)**; `generate`,
`check` and `doctor` refuse a larger rendered root with `F001_INVALID_CONFIG`, naming the byte count.
Move path-specific text into a scoped unit, shorten the always-on units, or split a unit. Router and
native per-directory files are outside the ceiling; each scoped source file is bounded only by the 4
MiB read bound.

**Scope grammar.** Scope entries are repo-relative globs, canonicalised (sorted) so output does not
depend on declaration order. A path must be inside the repository (a sibling prefix never matches) and
is tested case-insensitively against every suffix, so `src/**` also matches `packages/api/src/a.ts`;
`*` stays within a segment, `**` crosses segments, and a trailing `/**` includes the directory's own
files. Every matching scoped unit loads. An absolute entry, `..`, a drive letter, a UNC path, a
backslash, an empty segment or a symlinked target or ancestor is refused.

### Schema reference

Every field is validated against a strict schema; an unknown key is refused, not ignored, and the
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

A unit is one `.md` file directly under `.farna/resources/guidance/`, UTF-8 without a BOM, with its
body normalised to LF and one trailing newline so a CRLF checkout does not change the bytes; a
credential-shaped body literal is refused (`F002_SECRET_LITERAL`) and never echoed.

## Ownership and the lockfile

The lockfile is the proof of what this tool wrote. There are three ownership shapes:

- **A whole file** (the default). `generate` writes it and `check` compares byte for byte; the lockfile
  records its SHA-256 and size with no `shape` key. Agent files and every guidance file are this shape.
- **A whole file with an owned set of top-level keys** (`structured`). The tool edits only those keys,
  preserving the user's other keys, comments and whitespace, and records the owned subset's digest and
  size. `opencode.jsonc` owns `mcp`, `.mcp.json` owns `mcpServers`, `.claude/settings.json` owns `hooks`.
- **A managed region of a text file** (`region`). The tool owns only the body between two markers and
  records its digest, size and `regionId`; `CLAUDE.md` owns `claude-instructions`, and bytes outside the
  markers are the user's and never drift.

Markers are complete lines `<!-- farna:begin <region-id> -->` and `<!-- farna:end <region-id> -->`; a
malformed, nested, duplicated or unknown marker is a typed refusal, and a region file must be UTF-8 LF
because another line ending would change bytes outside it. A persona switch, removed resource or target
edit leaves recorded output the source no longer produces;
`check` reports each as drift. `generate` may remove a recorded orphan only under four guards: a
relative, escape-free path in a managed location; still a regular file (a symlink is refused, never
followed); bytes still equal to the recorded SHA-256, re-checked before removal; and recorded, because
an unrecorded file is the user's. With no lockfile and any planned output existing, `generate` and
`check` refuse rather than guess; `generate --adopt` takes ownership of every existing planned output,
merging structured files and appending or replacing a region, then records it. `check` never adopts.

`.farna/lock.json` is a version 3 document recording `schemaVersion`, `product` (the bootstrapper
name and version pin), the `renderer` identity and its integrity pin, `source`, `configDigest` and
every source-derived warning, with a `targets` map keying each target's `mode`, `activePersona`,
`notLive` set, live composition and digests, and every managed file with its ownership shape. The
`source` record is `{ "kind": "local" }` or, for remote source,
`{ "kind": "farna-control", "agentId", "agentVersionId", "bundleDigest", "networkAccess": true }`;
`networkAccess: true` is the durable warning that remote source used the network. A version 1 or 2
lockfile remains readable and is normalised in memory to version 3 as local source; `check` reports
a legacy document pending until the next `generate` writes version 3 (and reports a legacy lockfile
as drift when checking remote source). Writing always produces version 3. It holds no timestamp,
hostname, URL, host, token, credential, user, pid or absolute path, so identical sources or bundle
bytes produce byte-identical lockfiles; a runtime verification such as `W114` is printed but not
recorded, and the lockfile does not list itself.

## Determinism and the renderer pin

### Determinism

The generated bytes are the product, so they must not depend on where or when the command ran.
Local source rendering is zero-network. Explicit remote source fetches the pinned bundle bytes
once, verifies their digest, and then compiles them through this same deterministic pipeline, so the
same bundle bytes produce the same generated files and lockfile bytes on every machine. The remote
`source` record carries only ids, the bundle digest and the network-use flag — never a fetch time,
URL, host or token.

- Personas and resources sort by kind and codepoint id before hashing or writing; permission records
  keep source order because OpenCode is last-match-wins.
- Guidance bytes are source-derived: no timestamp, host or absolute path; always-on units sort safety
  first then by id, scoped units by id.
- `init` pins `.farna/**` and every generated path to LF in `.gitattributes`, so a Windows checkout does
  not change a source byte (and therefore `configDigest`) or make `check` report drift.
- `check` re-renders into a temporary directory and compares exact bytes, or a structured file's owned
  keys, or a region file's body. A file that exists is not a file that matches.

### The renderer boundary

`rulesync` is pinned to exactly **43.20.1** with a tarball integrity. It is imported in-process behind
a small port, so unit tests can substitute an independent fake renderer and exercise the failure modes
the port exists to catch. The call is hermetic: its working directory and config path sit inside a disposable stage, so an
ambient config cannot change the result.

- **Version: enforced first.** A different name or version is `F010` (exit `5`), so missing integrity
  cannot let a substitute pass.
- **Integrity: best effort, from two records.** Read from `node_modules/.package-lock.json` and
  `package-lock.json` at the install root (the nearest ancestor with a `node_modules`); a found string
  must equal the pin or is `F010`.
- **Unverifiable: named, never silently passed.** No entry or no string integrity still enforces the
  version, continues, and reports `W114_RENDERER_INTEGRITY_UNVERIFIED`; never a clean pass.
- **A bad record is refused, not absent.** An unreadable, symlinked, non-regular or oversized record is
  `F010`.
- **The pin is provenance, not a sandbox.** It ties bytes to a published tarball when verifiable, but it
  does not verify an unverifiable install nor detect an in-place patch.

## Warnings

A warning is a report, not a failure: it never changes what is rendered, and a run that emits one still
exits `0` unless it records a refusal (a typed error, not a warning). The severity is part of the
code's definition, never set by a flag. Passing `--strict` to `doctor`, `generate` or `check` makes
any warning a failure: the command still prints the warnings and the report, exits `1`, and
`generate --strict` writes nothing (fail closed before the first byte, so no partial tree is left
behind). The rendered bytes never change.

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

The deliberate limits of the current controls, stated rather than implied away.

- **Renderer file-content tampering is not detected.** Same `package.json` and integrity still passes.
- **An unverifiable install is reported, not blocked.** No npm record means `W114`; the version pin holds.
- **TOCTOU between preflight and write.** A symlink swapped in after the `lstat` check is not detected.
- **A crash between renames can leave a mixed tree.** Re-running `generate` completes it; `check` shows drift.
- **One `generate` at a time.** A lock around read, plan, remove and commit refuses a second live run.
- **The harness must honour the router.** The compiler cannot force a harness to read a scoped file.
- **Incidental internals.** Staging leftovers, emptied skill dirs, `0644`/`0755` modes, UTF-8 skill
  files and Windows-only test skips.
- **Remote source is a client contract only.** This package fetches and verifies the bundle; the
  Farna Control endpoint, per-run bundle grant and server-side refusal of other credentials are
  server work outside this MIT package.
- **No remote bundle cache.** Each remote `doctor`, `generate` or `check` performs one bounded
  fetch; a cache is deliberately later work without changing semantics.
- **TLS trust is Node's.** Private CAs are configured through `NODE_EXTRA_CA_CERTS`; the package
  does not add a custom trust store or bypass certificate verification.

## Out of scope

Deliberately not shipped in this release:

- multi-parent composition and multi-target guidance (a config that resolves guidance must name one
  configured target);
- a `plugin` resource kind, and `AGENTS.md` as a managed region;
- the full 81-target capability matrix (the generated page carries the three measured rows and lists the
  unmeasured renderer ids without a capability claim);
- model resources, task tags, persona knowledge or retrieval;
- `patch` and `replaceWith` on a resource reference, `--accept-config` gating, and
  `.farna/local.jsonc`;
- a remote bundle cache or any implicit/scheduled fetch, and the Farna Control server endpoint
  implementation (this package is the bootstrapper client and contract).

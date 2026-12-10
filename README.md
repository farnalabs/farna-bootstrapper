# farna-bootstrapper

<p align="center">
  <img src="docs/assets/farna-bootstrapper-lockup-card-light.svg" width="470" alt="Farna Bootstrapper logo">
</p>

<p align="center">
  <a href="https://github.com/farnalabs/farna-bootstrapper/actions/workflows/ci.yml"><img src="https://github.com/farnalabs/farna-bootstrapper/actions/workflows/ci.yml/badge.svg" alt="CI"/></a>
  <a href="https://sonarcloud.io/dashboard?id=farnalabs_farna-bootstrapper"><img src="https://sonarcloud.io/api/project_badges/measure?project=farnalabs_farna-bootstrapper&amp;metric=coverage" alt="Coverage"/></a>
  <a href="https://sonarcloud.io/dashboard?id=farnalabs_farna-bootstrapper"><img src="https://sonarcloud.io/api/project_badges/measure?project=farnalabs_farna-bootstrapper&amp;metric=alert_status" alt="Quality Gate"/></a>
  <a href="https://sonarcloud.io/dashboard?id=farnalabs_farna-bootstrapper"><img src="https://sonarcloud.io/api/project_badges/measure?project=farnalabs_farna-bootstrapper&amp;metric=software_quality_reliability_issues" alt="Reliability Issues"/></a>
  <a href="https://sonarcloud.io/dashboard?id=farnalabs_farna-bootstrapper"><img src="https://sonarcloud.io/api/project_badges/measure?project=farnalabs_farna-bootstrapper&amp;metric=software_quality_security_issues" alt="Security Issues"/></a>
  <a href="https://sonarcloud.io/dashboard?id=farnalabs_farna-bootstrapper"><img src="https://sonarcloud.io/api/project_badges/measure?project=farnalabs_farna-bootstrapper&amp;metric=code_smells" alt="Code Smells"/></a>
  <a href="https://sonarcloud.io/dashboard?id=farnalabs_farna-bootstrapper"><img src="https://sonarcloud.io/api/project_badges/measure?project=farnalabs_farna-bootstrapper&amp;metric=sqale_rating" alt="Maintainability"/></a>
  <a href="https://sonarcloud.io/dashboard?id=farnalabs_farna-bootstrapper"><img src="https://sonarcloud.io/api/project_badges/measure?project=farnalabs_farna-bootstrapper&amp;metric=reliability_rating" alt="Reliability"/></a>
  <a href="https://sonarcloud.io/dashboard?id=farnalabs_farna-bootstrapper"><img src="https://sonarcloud.io/api/project_badges/measure?project=farnalabs_farna-bootstrapper&amp;metric=security_rating" alt="Security"/></a>
</p>

Compile named agent personas and their resources into the configuration a coding harness
actually reads, and prove that the committed output still matches the source.

## What it is

`farna-bootstrapper` is a build-time compiler for coding-agent configuration. You declare personas and
their resources once, under `.farna/`, and it renders the files a harness reads, today Claude Code and
OpenCode. It validates the source without rendering (`doctor`), renders and verifies before writing
anything (`generate`), proves a committed tree still matches its source (`check`), and prints the
measured capability matrix (`report`).

It is a compiler in the useful sense, not a loader: the output is **verified, not trusted**. Containment
means equality, so a renderer that drops a field, weakens a permission, mixes two personas or invents a
directive is refused before the first byte is written. File existence is never accepted as proof.

It writes configuration; it does not run an agent, proxy a model, or collect telemetry. There is no
server and no phone-home, and generation and checking make no network request of their own.

## Why use it

- **Output is verified, not trusted.** Containment means equality: a dropped field, a weakened
  permission or an invented directive is refused before the first byte is written.
- **A capability a target cannot carry is reported, never dropped silently.** A permission category
  the target cannot map refuses the run rather than being emitted as an inert string.
- **Reproducible and offline.** No timestamps, hostnames or absolute paths; the same source produces
  the same bytes and the same lockfile on every machine, with no network request.
- **It reports what each target actually carries**, measured against the emitted bytes rather than
  against a harness's documentation.

## Install

Requires **Node.js 22.22.0 or newer** and npm. Nothing needs to be installed globally.

```sh
npx farna-bootstrapper --version        # run it once, without installing
npm install --save-dev farna-bootstrapper
npm install -g farna-bootstrapper
```

The package has no `postinstall` script and makes no network request after install.

## Quickstart

The smallest end-to-end example: one persona, one rule, one permission, one target.

```sh
mkdir my-agents && cd my-agents
git init
npx farna-bootstrapper init
```

`init` creates `.farna/config.jsonc`, the empty persona and resource directories, and the
`.gitignore` and `.gitattributes` lines generated output needs. Add the source files:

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

Then run the loop and commit the source plus the generated output:

```sh
npx farna-bootstrapper doctor     # validate the source; write nothing
npx farna-bootstrapper generate   # render, verify, then write .claude/agents/builder.md and .farna/lock.json
npx farna-bootstrapper check      # exit 0 when the tree matches a fresh render
npx farna-bootstrapper report     # print the measured capability matrix
```

`check` in CI is the drift gate: a hand edit, a stale render, or a source change that was never
regenerated exits `1` and names the path. Switching target is one config edit, in
[the design reference](docs/design.md#targets-and-modes).

## Examples

Four complete, test-backed source trees live in [`examples/`](examples/). Each has its own README.

- [`examples/claude-code/`](examples/claude-code/) - two personas in agent mode on `claudecode`,
  with a read-only reviewer restriction.
- [`examples/opencode-v2/`](examples/opencode-v2/) - profile mode on `opencode` (OpenCode 2.x): one
  live persona owning the workspace, with MCP, skill, command and hook.
- [`examples/opencode-v1/`](examples/opencode-v1/) - the same source on `opencodev1` (OpenCode 1.x).
- [`examples/guidance/`](examples/guidance/) - profile mode with an always-on safety spine, a
  router-emitted scoped unit and a native per-directory unit.

## CLI reference

| Command | What it does |
|---|---|
| `init` | Create the source root and the ignore/attribute lines generated output needs. |
| `doctor` | Validate the source (schema, references, `extends` cycles, models, targets, permissions, secrets, paths, guidance) without rendering or writing. |
| `report` | Print the measured capability matrix for every supported target. Reads no source, writes nothing. |
| `generate` | Render every configured target, verify the bytes, then write the output and `.farna/lock.json`. |
| `check` | Render the same source into a temporary directory and compare it with the repository. Exits `0` when identical, `1` on drift. Never writes. |

| Flag | Commands | Behaviour |
|---|---|---|
| `--json` | all | Emit one machine-readable object on stdout and suppress the human report. |
| `-v, --version` | all | Print the compiled-in version; needs no renderer. |
| `-h, --help` | all | Print usage. |
| `--dry-run` | `generate` | Print the plan and write nothing; `would-write` and `unchanged` are counted separately. |
| `--adopt` | `generate` | Take ownership of existing planned output; required when the lockfile is missing. |
| `--persona <id>` | `generate`, `check` | Run profile mode as that persona on every configured target that supports it; wins over `targets.<target>.active`. |
| `--strict` | `doctor`, `generate`, `check` | Treat any warning as a failure: exit `1`, and `generate` writes nothing (fail closed before the first byte). Warnings are still printed, the rendered bytes are unchanged, and the `--json` object carries the warnings and the strict outcome. |

`--json` is placed after the command (`farna-bootstrapper generate --json`). A success is one object
on stdout and nothing on stderr; a typed failure is one object on stdout and its human diagnostic on
stderr. Every object carries `schemaVersion`, `command`, `ok` and `exitCode`.

| Exit | Meaning | Codes |
|---|---|---|
| `0` | success; warnings are allowed unless `--strict` is passed | — |
| `1` | invalid input, an unsafe path, or drift | `F001_INVALID_CONFIG`, `F002_SECRET_LITERAL`, `F003_PATH_UNSAFE`, `F007_DRIFT` |
| `2` | a conflict between declarations | `F005_CONFLICT` |
| `3` | a requested capability is refused | `F011_PERMISSION_UNMAPPED` |
| `4` | the renderer lost or invented declared content | `F008_DECLARED_NOT_EMITTED` |
| `5` | the render or the write failed | `F009_RENDER_FAILED`, `F010_RENDERER_MISMATCH`, `F012_WRITE_FAILED` |

## Learn more

- [`docs/design.md`](docs/design.md) - the full reference and design: source model, targets and
  modes, permission mapping, guidance, ownership, determinism and known limits.
- [`docs/capability-matrix.md`](docs/capability-matrix.md) - the generated capability matrix for
  every measured target.
- [`examples/`](examples/) - the four worked source trees.
- [`CONTRIBUTING.md`](CONTRIBUTING.md) - where a change belongs and which gates it must pass.
- [`CHANGELOG.md`](CHANGELOG.md) and [`ROADMAP.md`](ROADMAP.md) - what shipped and what is next.
- [`SECURITY.md`](SECURITY.md) - how to report a vulnerability.

## Licence

MIT, Copyright (c) 2026 Farnalabs Ltd. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). Security
reports are handled under [`SECURITY.md`](SECURITY.md). This project depends on
[rulesync](https://github.com/dyoshikawa/rulesync) (MIT, Copyright (c) 2024 dyoshikawa), used
unmodified as a library; the third-party licence text is reproduced in `NOTICE`.

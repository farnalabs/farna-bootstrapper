# Guidance example

One live persona in **profile mode** on the `opencode` target, with a scoped guidance
surface. Guidance is profile-only, and a root `AGENTS.md` has one owning profile, so
this example configures exactly one target and one live persona. The guidance
resource forces profile mode; `builder` owns the workspace.

```
examples/guidance/
  .farna/
    config.jsonc                       opencode, active: builder
    personas/
      builder.yaml                     the live persona
    resources/
      guidance/
        safety-spine.md                load: always, safety: true
        house-rules.md                 load: always
        backend-rules.md               load: scoped, scope: src/** and **/src/**
        source-rules.md                load: scoped, emit: native, directory: src
      permissions/
        builder-default.jsonc
      commands/
        run-tests.md
```

`generate` writes the always-on units and the router into the root
`AGENTS.md`, one file per router-emitted scoped unit under `.farna-guidance/`, one file per native
per-directory unit at `<directory>/AGENTS.md`, and the live persona's OpenCode 2.x artefacts:

```
AGENTS.md
.farna-guidance/backend-rules.md
src/AGENTS.md
.opencode/agents/builder.md
.opencode/commands/run-tests.md
.farna/lock.json
```

The root `AGENTS.md` is a whole-file lockfile record. The safety spine is rendered first, then the
other always-on units, then a router of the scoped set. A router-emitted scoped file is not
auto-loaded by the harness: the router tells the agent to read it when its work touches a matching
path. A native file is written to `src/AGENTS.md`, where a per-directory-aware harness might load
it, and the router lists that directory and scope too; whether a harness loads it is not measured
in this release.

## Run it

From the repository root:

```sh
npm ci
npm run build

cd examples/guidance
node ../../dist/cli/main.js generate
node ../../dist/cli/main.js check
node ../../dist/cli/main.js doctor
```

Or with the published CLI:

```sh
cd examples/guidance
npx farna-bootstrapper generate
npx farna-bootstrapper check
npx farna-bootstrapper doctor
```

`check` re-renders into a temporary directory and compares. A clean tree exits `0`;
editing one byte of `AGENTS.md` or `.farna-guidance/backend-rules.md`, or changing a
source without regenerating, makes it exit `1` and name the path.

## Ask what a path would load

`doctor --explain` resolves a path with the same matcher a run uses:

```sh
node ../../dist/cli/main.js doctor --explain src/db/index.ts
```

It prints the resolved set and the selector chain:

```text
explain src/db/index.ts
  opencode (profile mode, active builder)
    load  backend-rules  .farna-guidance/backend-rules.md
      scope  **/src/**  matches src/db/index.ts
      scope  src/**  matches src/db/index.ts
    load  house-rules  AGENTS.md
    load  safety-spine  AGENTS.md
    load  source-rules  src/AGENTS.md
      scope  src/**  matches src/db/index.ts
```

A path that matches no scope skips the scoped unit:

```sh
node ../../dist/cli/main.js doctor --explain docs/guide.md
```

```text
explain docs/guide.md
  opencode (profile mode, active builder)
    skip  backend-rules  .farna-guidance/backend-rules.md
      scope  **/src/**  no match
      scope  src/**  no match
    load  house-rules  AGENTS.md
    load  safety-spine  AGENTS.md
    skip  source-rules  src/AGENTS.md
      scope  src/**  no match
```

A scope glob matches any `/`-normalised suffix of the repository-relative path,
case-insensitively. Every matching scope loads; no match loads none. A native unit
is selected only when the path is also inside its directory, so `docs/guide.md`
skips `source-rules` even though a `src/**`-like glob could match another suffix.
The full protocol is in the root [design reference](../../docs/design.md#guidance).

## Inspect the plan without writing

```sh
node ../../dist/cli/main.js generate --dry-run
node ../../dist/cli/main.js generate --json
```

## Use it as a starting point

Copy the source tree into your repository, then edit the persona and its guidance:

```sh
cp -R .farna /path/to/your/repo/
cd /path/to/your/repo
npx farna-bootstrapper generate
npx farna-bootstrapper check
```

The generated output is ignored by this directory's `.gitignore` so the example
stays a source tree. In your own repository, commit `.farna/lock.json` and the
generated files.

The always-on surface (the root `AGENTS.md`) must stay within 20 KiB (20,480
bytes). Move path-specific text into a scoped unit rather than growing the
always-on units. A `safety: true` unit is the non-scopable spine: it must be
`load: always` and cannot declare a scope.

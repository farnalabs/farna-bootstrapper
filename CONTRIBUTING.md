# Contributing

Thanks for taking a look. This is a small, deliberately narrow project: one package, one command
surface, three targets. The fastest way to get a change accepted is to keep it inside that shape and
to bring a test with it.

## Requirements

- **Node.js 22.22.0 or newer** (the `rulesync` floor, and what `engines.node` promises). Older
  Node versions are not supported and CI does not test them.
- **npm**. The build uses npm, `tsc` and Vitest. Do not add a second package manager, a workspace
  or a bundler step.
- No Docker, no database, no service. The real-renderer suites run from an ordinary `npm ci`.

## Set up

```sh
git clone https://github.com/farnalabs/farna-bootstrapper.git
cd farna-bootstrapper
npm ci
npm run build
node dist/cli/main.js --version
```

`npm ci` runs the package's `prepare` script, which builds `dist/`. `dist/` is gitignored and is
never committed.

## The gates

Run every gate before opening a pull request. A change is not ready while any of these is red.

```sh
npm run lint
npm run typecheck
npm run test:coverage -- --reporter=default --reporter=json --outputFile=vitest-report.json
node scripts/assert-test-count.mjs vitest-report.json
npm run build
npm audit --audit-level=moderate
node scripts/assert-pack.mjs
npm pack --dry-run
npm publish --dry-run
```

What each gate is for:

| Gate | What it protects |
|---|---|
| `lint` | formatting and the repository's lint rules (Biome) |
| `typecheck` | `src/` **and** `tests/` under the full strict configuration |
| `test:coverage` | the suites, including the real pinned renderer and the golden bytes, plus the coverage floor |
| `assert-test-count` | no suite silently deleted, skipped, left as `todo`, or failing to collect |
| `build` | the published `dist/` entry points |
| `audit` | no known moderate-or-worse advisory in the dependency tree |
| `assert-pack` | `prepack` built the entry points, and every tarball path is on the allowlist (`dist/` plus the legal files), with no source map |
| `pack` / `publish-check` | the exact package npm will publish, without publishing it |

`test:coverage` runs the same `vitest run` with V8 coverage over `src/**` and publishes a text table
and `coverage/lcov.info`. It is the Linux CI test step; the macOS and Windows jobs run plain `npm test`. The
floors live in `vitest.config.ts` and are the measured figures rounded down to whole percent
(currently statements 89, branches 80, functions 95, lines 89). Raise a floor deliberately when
coverage improves; never lower one, skip a test, or delete one to make a red run pass.

Do not use `--no-verify`, lower the minimum test count, or delete or disable a test to get a green
run. If a test is genuinely wrong, fix it in place and explain why in the pull request.

### Adding a test file

The test-file set is pinned in `scripts/expected-test-files.json`, and
`tests/unit/repo-hygiene.test.ts` requires the manifest to equal the files on disk. Adding a suite
is therefore a deliberate edit to that manifest; a memory of having added a test is not enough.

## The renderer pin

`rulesync` is pinned to exactly `43.20.1` with a tarball integrity, and **the emitted bytes are the
product**. Two rules follow:

1. **One importer.** `src/render/upstream.ts` is the only module allowed to import `rulesync`
   (including a type-only `import('rulesync')` reference). Every other module talks to the
   `RenderTarget` port in `src/render/port.ts`; `src/cli/main.ts` is the only place that binds the
   real implementation. A fake renderer is what makes the negative gates testable.
2. **The pin moves only with a golden diff.** A version or integrity change re-renders
   `tests/golden/` and must show the byte difference in the pull request. Do not edit a golden file
   to make a test pass; change the source and regenerate it with the pinned renderer.

If you need a renderer behaviour the port does not expose, say so in the pull request before
threading a new field through. A silent widening of the seam is a design change, not a fix.

## Absorbing a renderer upgrade

This section is for maintainers. Detection is automated: the dependency-update bot opens a pull
request when a new `rulesync` version is published, and
`.github/workflows/renderer-pin.yml` opens one tracking issue titled "Renderer pin is behind the
published rulesync" when the pin stays behind. Absorbing the bump is not automated, because the
emitted bytes are the product and every byte change needs a human explanation. Do the whole
procedure as one change.

1. **Read what npm publishes.** `npm view rulesync version` names the published version, and
   `npm view rulesync dist.integrity` the tarball integrity it will install. Record both; they are
   what the pin will be compared against.
2. **Move the dependency exactly.** `npm install --save-exact rulesync@<version>`. No range is
   introduced, and the lockfile records the new version and integrity.
3. **Move both pins.** Update `RENDERER_PIN` in `src/render/upstream.ts` with the installed version
   and the integrity the install recorded (the `node_modules/rulesync` entry in
   `package-lock.json`), and update the `SNAPSHOT` renderer version in `src/matrix/snapshot.ts`.
   A version that disagrees with the installed package is `F010` with exit `5`, so the two move
   together.
4. **Capture the byte diff.** Build, then run the golden and integration suites. For every golden
   that fails, capture the exact byte difference of the regenerated file and explain each changed
   line-group in the pull request before updating that golden.
5. **Re-measure the capability matrix.** Run `report` and `report --json`. If an emitted shape
   changed, update the affected matrix cell and permission-key table in `src/matrix/snapshot.ts`,
   and the emitted-matcher translation in `src/verify/containment.ts`, in the same change, so the
   documented capability still describes the bytes the pinned renderer produces.
6. **Regenerate this repository's own managed output.** Run `generate`, then `check` and require it
   to be clean. `.claude/agents/maintainer.md` and `.farna/lock.json` are committed output, and a
   stale one fails CI.
7. **Update every current-pin claim.** The README (the quickstart), [The renderer
   boundary](docs/design.md#the-renderer-boundary) and [Determinism](docs/design.md#determinism), this file,
   the source comments that name the version, and a `CHANGELOG.md` entry that says which emitted
   artefacts changed. Then run the full gate list from [The gates](#the-gates).
8. **Commit, and say which bytes moved.** The commit message and the pull request both name the
   version change and the artefacts it altered. A version number alone is not a description of the
   change.

Two rules stated above bind here: **a golden is never edited to make a test pass**, and **the pin
moves only with a golden diff in the pull request**. If a bump produces no byte difference, say so
explicitly in the pull request and show the evidence for it; an empty diff is a claim like any
other. The 43.12.0 and 43.13.0 upgrades are the worked examples: each `CHANGELOG.md` entry names the
emitted artefacts that moved and why.

## Where a change belongs

This repository's README is the user-facing contract and the record of the behaviour it covers. If a
behaviour is not explained there, open an issue and ask rather than inferring it from a generated
file; a change that silently invents product behaviour will be declined.

## Pull request expectations

- One logical change per pull request. A refactor and a behaviour change are two pull requests.
- **A behaviour change carries its test in the same pull request.** New output, a new diagnostic, a
  new refusal or a changed exit code without a test is not ready.
- **A user-visible change updates the README in the same pull request.** The quickstart, the
  capability matrix, the warning and exit-code tables and the limitations are claims; keep them
  true. A docs-only edit is still a change: verify the statement against the code, do not assume it.
- **Keep `files` an allowlist.** `src/`, `tests/`, `scripts/`, `examples/`, `docs/` and `.github/`
  never reach the published package. `scripts/assert-pack.mjs` fails the build if one does.
- **No new subcommand without a design change.** The CLI surface is `init`, `doctor`, `report`,
  `generate` and `check`. `run`, `use`, `list`, `fetch` and the like are deliberately absent (see
  the design reference's [Out of scope](docs/design.md#out-of-scope)). Remote source is an explicit
  option on `doctor`, `generate` and `check`, not a sixth command.
- **At most one target per output-path family.** A run renders every configured target, so
  `claudecode` together with one OpenCode target renders both in one invocation; two targets that
  would own one location are refused (`F005_CONFLICT`, exit 2). A change that adds a new family, or
  a second target inside an existing one, needs a design change first.
- **No change to a golden byte without explaining which source change moved it.**
- **A change under `.farna/` re-runs `generate` and commits the regenerated files.** The
  repository's own `.claude/agents/maintainer.md`, `.opencode/agents/maintainer.md` and
  `.farna/lock.json` are committed output; `farna-bootstrapper check` runs in CI and fails on drift.
- Before opening the pull request, run the gates above from a clean `npm ci` once. A green run
  against a stale `node_modules` is not evidence.

## Adding a verified target

A target is added only when the demand evidence is recorded in the delivery issue: a named
practitioner request, attributable usage evidence, or repository usage that names the harness. A
target with no recorded evidence is not started, and a matrix row without a test that observes
every cell is not allowed. One target is one pull request, and the slice is not done while any item
below is missing.

1. **Record the demand evidence in the delivery issue.** A direct request from a named practitioner
   is the strongest evidence and the only kind that explains why. Install volume is aggregate and
   cannot be attributed to a harness, so it ranks timing across a wave but never selects a target.
   Repository usage (an issue, discussion, example, pull request or downstream repository naming the
   harness) is the third kind.
2. **Add the renderer target id** to `SupportedTarget` and `TARGET_ENUM` in
   `src/core/constants.ts`. The build then fails until the per-target table below is complete, which
   is the intended forcing function.
3. **Add the `TARGET_FACTS` entry** in `src/core/constants.ts`: `profile` (whether profile mode can
   select the target), `dirs` (managed directories), `files` (managed whole or structured files and
   region paths) and `regions` (managed path to owned region id, empty when the target owns none).
   `PROFILE_TARGETS`, `MANAGED_OUTPUT_DIRS`, `MANAGED_OUTPUT_FILES` and `REGION_OUTPUTS` are derived
   from this table, so do not restate a list beside it. A location another target already owns is
   refused at config time with `F005_CONFLICT`.
4. **Record every refusal in `assertSupportedRef`** (`src/compose/resolve.ts`) for every resource
   kind: which kinds the target refuses in every mode, and which it carries only in profile mode
   (`workspaceKindsOf`). A kind that is neither carried nor refused is a silent loss, not a decision.
5. **Teach `renderFeatures`** (`src/materialise/source-tree.ts`) the feature set the target's
   materialised source needs. It is derived from the source, never `*`.
6. **Add or extend the materialiser source** (`src/materialise/`) for any shape the renderer needs
   and the current translation does not produce.
7. **Extend `expectedPaths` and the verifiers** (`src/verify/containment.ts`: `expectedPaths`,
   `verifyRender` and the emitted-shape matcher) so the exact managed path set is derived from the
   plan, and both a missing artefact and an unexpected one are refused.
8. **Pin the behaviour with tests.** Golden tests pin the emitted bytes, or a real-renderer suite
   covers what a golden cannot; a planner or loader test proves every refusal the row claims. These
   supply the row's `testId` values, and each test file is added to
   `scripts/expected-test-files.json`.
9. **Add the matrix row** in `src/matrix/snapshot.ts`: `status: 'promised'`, `agentReach`, every
   capability cell with `basis`, `testId` and a `consequence` where the emission is not `native`,
   and a `PermissionKeyCell` for all seven permission categories with its code and `testId` where a
   diagnostic applies.
10. **Regenerate the capability page** with `node scripts/capability-page.mjs`, then confirm
    `node scripts/capability-page.mjs --check` exits `0`. CI fails on a stale page, and the new row
    moves that harness's ids out of the not-measured list.
11. **Update the user-facing documents**: the README supported-targets section and capability
    matrix, the `ROADMAP.md` bullet, and a `CHANGELOG.md` entry naming the target and its artefacts.
12. **Run the full gate list** from [The gates](#the-gates), including
    `node dist/cli/main.js check` for this repository's own committed output.

## Releasing

This section is for maintainers. A release is cut from `main` and published by pushing a tag; nobody
publishes from a laptop.

1. Update `version` in `package.json` and add the entry to `CHANGELOG.md` in a normal pull request.
   `PRODUCT_VERSION` in `src/core/constants.ts` must equal the manifest version (a test asserts it).
   If the release changes behaviour the README states, update the README in the same pull request.
2. Merge the pull request and wait for CI on `main` to pass.
3. Create and push an annotated tag whose name is `v` plus that exact version:

   ```sh
   git tag -a v0.1.1 -m "v0.1.1"
   git push origin v0.1.1
   ```

   `.github/workflows/release.yml` runs on `v*` tags. Its `verify` job checks out full history,
   refuses a tag that does not match `package.json` or whose commit is not an ancestor of
   `origin/main`, runs the full gate list, and uploads the exact tarball `npm pack` produced. Its
   `publish` job names the `release` environment, so it waits for the required reviewers before the
   npm token is available, then publishes that tarball with npm provenance and creates the GitHub
   Release.
4. Approve the `release` environment when the publish job asks.

The environment secret **`release.NPM_TOKEN`** is required (Settings > Environments > release >
Environment secrets). It is an npm automation token with publish rights for `farna-bootstrapper`.
The GitHub Release uses the workflow's own `GITHUB_TOKEN`. Provenance is generated from the
workflow's OIDC identity, so no additional signing secret is stored.

The dist-tag is derived by the workflow, never typed: `1.2.3` publishes to `latest` and
`1.2.3-beta.1` publishes to `next`; a version that is neither fails the run before publishing.
Re-running a partially failed release is safe: an npm version that already exists is skipped, and
the GitHub Release is created only when it is absent.

Before tagging, `npm run pack`, `npm run publish-check` and `npm run assert-pack` must all exit `0`
locally. After the first successful publish of a version, verify that the README quickstart
(`npx farna-bootstrapper --version`, then `init`, `generate` and `check`) works against the
published package. If a release must be withdrawn, unpublish or deprecate the npm version
deliberately and record why in the changelog; never re-tag a published version.

## No telemetry, no phone-home, no secrets

- **No telemetry and no phone-home.** Do not add an analytics package, an endpoint constant, a
  background request, a crash reporter or a "usage ping". There is no Farnalabs-operated service
  and no Farna Control SDK or runtime dependency. Local `.farna/` source is the zero-network
  default; remote source is explicit only through `--source farna-control`.
- **One explicit network client.** The only network client in `src/` is the remote-source bundle
  fetch in `src/source/remote.ts`, reached only by `--source farna-control`. It performs one bounded
  fetch to the operator-configured control origin before the existing offline compiler runs;
  `init`, `report` and local `doctor`/`generate`/`check` never fetch. A dependency that phones home
  or fetches implicitly is a release blocker, not a preference.
- **No secrets in the repository.** Never commit a token, key, credential or customer value, and do
  not paste one into an issue or a pull request. Source files declare credentials as environment
  references (`{ "fromEnv": "NAME" }`), never literals; a literal is refused (`F002`) and never
  echoed.
- Report a security issue privately, per [SECURITY.md](SECURITY.md). Do not open a public issue
  for it.

## Commits

Short imperative subject lines, for example `fix: refuse a symlinked output ancestor` or
`docs: describe the profile-mode invariant`. Include the reason in the body when the change is not
obvious. Do not mix formatting-only churn into a behavioural commit.

## Licence

By contributing you agree that your contribution is licensed under the MIT License in
[LICENSE](LICENSE). Third-party notices are in [NOTICE](NOTICE).

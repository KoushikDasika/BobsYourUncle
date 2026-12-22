# bbyu commands

The details behind the command table in [README](../README.md#commands):
what each command reports, its config and its JSON. `bbyu help <group>` and
`bbyu help --all` print every usage from the command line.

## The executable

`pnpm build` compiles bbyu and writes `dist/bbyu`: Node, bbyu and its own files
(the grammars, the ExUnit formatter, the probe scripts) in one file of about
150 MB, for the platform it is built on. Copy it anywhere on your PATH. On its
first run it unpacks those files, about 4 MB, into `~/.cache/bbyu/`
(`BBYU_OWN_DIR` names another place), because other programs read them by path.
The hooks `bbyu harness install` writes call `bbyu` when it is on the PATH, and
the executable's own path otherwise.

## Notes per command

- `bbyu triage` reports in five parts: what bbyu found (stacks, frameworks bbyu has a runner for and those it needs a command for, with their evidence, suites with test files and cases, how tests are started today, reports on disk, native linters and mutation tools); a run/ingest/rules/lint/mutation/flakes/ab matrix per suite; where the time and the risk probably are (the ledger headline from reports on disk, advice from stored runs, the recommended rules' findings); a ladder of commands with rough costs; and the gaps met. Every line about the suite is marked `static`, `measured` or `not measured`. It writes only `.bbyu/`; `--run` runs each suite once under `ab.max_load`; `--selftest` adds precision and recall per rule. See [PLAN 14.1](PLAN.md).
- `bbyu repo init` writes `bbyu.config.yaml` (or `.bbyu/config.yaml` with `--local`) with a suite per detected runner: ExUnit, GdUnit4, Playwright, pytest, Vitest, Jest, PHPUnit, `node --test` (the same detection as `triage`, five directories down, fixtures and templates left out). The project's own test commands (CI, `just`, `make`, npm scripts) are listed as comments; see [Your own test command](#your-own-test-command).
- `bbyu repo doctor` also lists open gaps by kind, and the container backend's engine, limits and image when it is on.
- `bbyu suite ingest` stores one run from a report, or from several (one per shard: results concatenated, a test in two reports kept as two attempts); `--commit` joins a CI report to the history of that commit's tree (see [`bbyu flake list`](#bbyu-flake-list)). Formats: `junit`, `jest-json` (`jest --json`, and Vitest's `json` reporter), `playwright-json` (files resolved against the report's `rootDir`, relative to the suite's `cwd`), `playwright-list` (each failure block's error kept), `shard-times`; `stryker` and `muex` store a mutant set with its kills.
- `bbyu suite run` records wall and CPU time, load, cores, commit and code tree, and samples the host's load while the suite runs (see [Load](#load)). `--profile` records the profile on the run and scales the timeout.
- `bbyu flake hunt` provokes each cause class (twice in one process, order, one core, CPU quota, stress, parallel copies, zone, clock, seed, sandbox) and keeps a command that reproduces the failure. See [docs/PROBES.md](PROBES.md#flake-hunt-name-the-cause-keep-a-repro).
- `bbyu gap list` is the gap record: what bbyu could not handle here (unsupported runners and languages, parse errors, lost report data, unmeasured axes, false positives, misses, crashes, slow hooks), one row per fingerprint with a count. Fingerprints and details hold nothing from the project. A suppression whose reason starts `fp:` records a `rule-false-positive` gap, as `bbyu finding ack --false-positive` does. See [PLAN 14.2](PLAN.md).
- `bbyu gap report` drafts a gap as a redacted GitHub issue with fixed sections, a `[<fingerprint>]` title and labels; `--send` files it with `gh`, or comments on the issue that already has its fingerprint. See [docs/FEEDBACK.md](FEEDBACK.md).
- `bbyu gap selftest` is bbyu's own evals. See [docs/EVALS.md](EVALS.md).
- `bbyu harness mcp` serves `bbyu_prime`, `bbyu_triage`, `bbyu_status`, `bbyu_findings`, `bbyu_explain`, `bbyu_ack` (with `false_positive`), the gap tools `bbyu_gaps`, `bbyu_gap_add` and `bbyu_report_draft` (which only drafts), `bbyu_ledger`, `bbyu_flakes`, the flake tools `bbyu_flake_hunt`, `bbyu_flake_repro`, `bbyu_flake_verify` and `bbyu_flake_nominate`, `bbyu_diff`, `bbyu_ab_last`, `bbyu_advise`, and the claim tools `bbyu_claims_pending`, `bbyu_claims_set`, `bbyu_claims_pairs`, `bbyu_claims_judge`, `bbyu_weak_oracle`. The tool names did not change with the groups.


## While it runs

`bbyu suite run` shows the tests' output on stdout as it comes. A copy stays in
`.bbyu/reports/<suite>/<run>/output.log`.

Every other command that runs tests says on stderr what it is doing: which run
of how many, how each ended, why it waits, and about how long is left:

```
bbyu 16:38:22 e2e: run 5 of 12, arm A, repetition 2; about 17 min left
bbyu 16:40:20 e2e: passed in 118 s, 526 results
bbyu 16:40:21 waiting: load 14.02 above ab.max_load 12 (3 of at most 60 waits)
bbyu 16:58:10 e2e: mutant 3 of 20, ../lib/chat.ex:238, 8 test files; about 25 min left
bbyu 16:59:40 ../lib/chat.ex:238 killed
```

On a terminal the tests' output is shown between these lines. In a log or an
agent's shell it is left out; `--verbose` puts it in. `--quiet` turns all of
it off. The report itself goes to stdout, so `bbyu ab > report.txt` and
`--json` hold nothing else. Ctrl-C stops the tests with bbyu, and runs the
suite's `stop` command.

## Your own test command

A suite names its test runner and, when the tests start some other way than
the runner's own default, the command:

```yaml
suites:
  unit:
    runner: exunit                                   # mix test
  web:
    runner: vitest
    run: "npm test"
  api:
    runner: pytest
    run: "just test"
  shop:
    runner: phpunit
    run: "docker compose run --rm app vendor/bin/phpunit"
    setup: "docker compose run --rm app composer install"
    stop: "docker compose down"
```

| `runner` | Default command | Through a recipe or a script (`just test`) |
|---|---|---|
| `exunit` | `mix test` | Works as it is |
| `pytest` | `pytest` | Works as it is |
| `vitest` | `npx vitest run` | The recipe passes its arguments on (`test *args:`) |
| `jest` | `npx jest` | The same |
| `phpunit` | `vendor/bin/phpunit` (Pest and `php artisan test` too) | The same |
| `node-test` | `node --test` | The same |
| `playwright` | `npx playwright test` | The same |
| `gdunit4` | none: set `run` and `report` | |

bbyu asks the runner for its report and reads it: there is no format to
choose. `npm test`, `pnpm test` and `yarn test` take the arguments as they are.
The static rules read Elixir, JavaScript, TypeScript and GDScript tests, not
Python or PHP. Time and flakes are measured for all. `bbyu ab` needs mutants to
reach a verdict: Elixir and TypeScript get them from Muex and Stryker reports;
for Python and PHP the suite needs a `mutants` list, or the verdict stays
`inconclusive`.

**Containers.** With `docker`, `podman` or `kubectl` in the command, the report
goes to `.bbyu/run/` under the suite's `cwd`, so mount the repository as the
container's working directory. Files the container names (`/app/tests/...`) are
matched to yours. An ExUnit suite in a container needs `runner: command`.

| Key | What it is for |
|---|---|
| `run` | The whole suite |
| `run_files` | Some test files only, when adding them at the end of `run` is not enough: `{files}` marks the place |
| `run_except` | Everything but some tests; the runners above know how, except `node-test` |
| `run_seed`, `run_repeat`, `run_copies` | Seed, repeat and parallel copies, for `bbyu flake hunt` |
| `setup` | Runs once in each worktree bbyu makes, before anything is timed. A worktree holds only what git tracks: install the rest here (`composer install`, `uv sync`, `mix deps.get`) |
| `stop` | Runs in `cwd` after a timeout, for at most 60 s. bbyu stops the processes under a run, but a container belongs to the Docker daemon and outlives them |

**Any other runner** is `runner: command`, with the report it writes. The
format most of them share is JUnit XML, whatever the language:

```yaml
  go:
    runner: command
    run: "gotestsum --junitfile {report_dir}/tests.xml"
    report: "{report_dir}/tests.xml"
```

`{report_dir}` is a new directory per run, as an absolute path on the host. A
relative `report` is read from the suite's `cwd`. A report the run did not
write is an error, never an old result.

`bbyu ab` and `bbyu quality mutate` run the command in worktrees of their own,
side by side with your checkout: fixed ports and fixed container names clash.
CPU seconds count the processes on the host, not those in a container.

To run every suite in an image with bbyu's own limits, see
[Container backend](#container-backend).

## `bbyu ab`

Arm A defaults to the merge-base with the default branch, arm B to the working
tree (HEAD plus uncommitted changes). `--b @slow` is the working tree run with
variant `slow`. Each arm runs in its own worktree under `.bbyu/worktrees/`: one
cold run each, reported apart, then `--reps` interleaved repetitions (A B B A …).
A repetition that would start above `ab.max_load` is skipped and retried, up to
`ab.max_retries`. The speed-up is `median(A) / median(B)` with a seeded 95%
bootstrap interval over paired repetitions; B is faster when the lower bound
clears `1 + ab.min_gain`. Arms whose non-test code differs are refused unless
`--allow-code-diff`.

**How often it is wrong.** A verdict on speed, and the F axis, need five
repetitions per arm (the default); with fewer the verdict is `inconclusive`.
The error rates are measured by simulation in `test/calibration.test.ts`, on
thousands of made-up experiments whose truth is known, under run-to-run noise
from 1% to 10%, load that drifts between pairs, and occasional slow runs:

| Paired repetitions | Identical arms called faster (5% bar) | The 95% interval holds the true ratio |
|---|---|---|
| 3 (refused) | up to 5.6% | about 75% |
| 5 (the default, and the least accepted) | at most 1.0% | 93 to 94% |
| 10 | at most 0.3% | 95 to 98% |

At five pairs the interval is a little narrower than its name says: use
`--reps 10` where the exact 95% matters. `ab.min_gain` is the smallest gain
worth claiming, not an allowance for noise: the interval carries the noise. A
flake both arms share is blamed on B in at most 0.5% of simulated experiments.

| Verdict | Meaning | Exit |
|---|---|---|
| `same-quality-faster` | Every required axis measured and held, and B is faster | 0 |
| `same-quality-not-faster` | Every required axis held; the speed-up did not clear the bar | 1 |
| `quality-lost` | An axis got worse; the report names each lost item | 1 |
| `inconclusive` | A required axis was not measured (K always, R once replay cases exist), fewer than five paired repetitions, a flake seen in B only that is not shown to be new, or noise | 1 |
| `speed-only` | `--speed-only`: speed report only, quality not assessed | 3 if B is faster, else 1 |

`--json` prints the whole record, which is also stored in `experiments` and
`experiment_reps`.

The K axis re-runs arm B on the mutants arm A killed (the frozen set for A's
code, or an imported Stryker or Muex set whose files still hash the same). A
kill lost in B is re-checked on A once; one that does not repeat is reported as
unstable and left out. With no mutants for the suite, K stays unmeasured and the
verdict is `inconclusive`.

A test is `file › name`, so a renamed test is one removed and one added. O
compares only the tests both arms have: deleting or renaming a test never fails
it. K and R judge that change: the mutants and past bugs A caught must still be
caught by whatever tests B has, under any name. Without mutants and replay
cases nothing judges a deletion, which is why the verdict is then
`inconclusive` and never a pass. A deleted test that caught no sampled mutant
and no replayed bug passes: that is the limit of the sample.

The R axis replays every recorded fix in arm A's worktree, then the cases A
caught in arm B's. A case B misses is replayed on A again; one A no longer
catches is reported as unstable and left out. A case A catches that no longer
applies to B, or a set of cases none of which applies to A, leaves R unmeasured.
The R line also gives APFD and the median time to first failure on the replay
cases for each arm, so a reordering shows up.

## `bbyu quality replay`

A replay case is a past fix kept as `git diff --no-renames <fix> <fix>^` over
the fix's non-test files (the suite's `code` globs, or anything that is not a
test). `replay run` makes a worktree of the current tree (HEAD plus uncommitted
changes), runs the suite once unpatched, then for each case applies the patch,
runs the tests mapped to the reverted files (`mutate.map`, the GDScript map, or
the whole suite), and puts the files back.

| Outcome | Meaning |
|---|---|
| `caught` | A test that passed without the patch fails with it, or the run times out |
| `missed` | No such test: the suite no longer protects against this bug |
| `stale` | The patch no longer applies; reported with its commit, never dropped |
| `error` | The patch applies but the suite gives no report (it no longer builds); not counted |

APFD over the caught cases is `1 - (TF1 + … + TFm) / (n·m) + 1/(2n)`, with the
tests in the unpatched run's report order and TFi the position of the first
test that catches case i. Time to first failure is the test time up to and
including that test.

## `bbyu quality mutate`

The set is frozen per code tree, seed and cap, so repeated runs reuse its
mutants and stored kills. GDScript mutants come from bbyu's own tree-sitter
mutator, extreme mutants (a body replaced by `pass` or the typed default)
first, sampled round-robin across files. Any suite can give an explicit list
with `mutants: <file>` (`[{file, start: {line, column}, end, replacement}]`,
1-based). A mutant whose file no longer parses is dropped as invalid. Each
mutant runs only the tests mapped to its file (`mutate.map`, then a static
GDScript map through `preload`, `load` and `class_name`), cheapest first, using
the suite's `run_files` command with `{files}` or `{files:<fmt>}`; a file with
no map runs the whole suite. A kill is a test that passed in the baseline run
and fails on the mutant; a timeout counts as killed. A mutant's run times out at three times
its files' recorded seconds plus the baseline's start-up (its wall time beyond
the span its tests ran over), and a timed-out run is stopped with every process
it started.

## `bbyu quality mutate --matrix`

The kill matrix runs each sampled mutant against all of its mapped test files
in one run, with no early stop, and stores a row per test that ran: killed or
not. `--sample N` takes N valid mutants from the frozen set with the same
stratified, seeded sampler (default: the whole set); mutants already in the
matrix for the same tree are not run again. From the matrix:

- **Subsuming mutants.** Killed mutants with the same set of killing tests form
  a class; a class is subsuming when no other class is killed by a strict
  subset of its tests. The score on subsuming mutants (classes over classes
  plus survivors) is printed next to the raw score, because redundant and
  easy mutants inflate the raw one. Kills with no test to credit (a timeout)
  count in the raw score only.
- **Per test:** kills, unique kills (mutants no other test kills), unique kills
  per second. Seconds are the median over the latest three suite and baseline
  runs.
- **Greedy order:** tests picked by most new kills per second; a tie goes to
  more new kills, then fewer seconds. `adds` is what a test adds when picked.
- **Budget curve:** the share of credited kills kept by the longest greedy
  prefix that fits in 25%, 50% and 75% of the matrix's test time.
- **Dead weight:** tests that add no kill once the greedy cover is done, and
  their seconds. This is advisory: the test adds no kill *in the sampled set*.
  It may still check something no mutant reaches, so look at what it asserts
  before changing it, and prefer merging it into a test with the same setup.

`bbyu suite ledger --value` adds kills, unique kills, unique kills per second and
`adds` to the slowest tests, then the curve and dead weight, from the newest
matrix for the suite. In `--json` the matrix report is under `value` (null when
there is no matrix yet).

## `bbyu lint`

The rules, their levels and an example per stack are in
[docs/RULES.md](RULES.md). Configure them in `bbyu.config.yaml`:

```yaml
preset: recommended          # or strict
rules:
  layer-reason: warn
  fs-outside-tmp: [warn, { tmp: [tmp_dir, ram_dir] }]   # names that hold a temp path
  global-state: [error, { allow: ["test/support/**"] }] # off for matching files
overrides:
  - files: ["e2e/**"]
    rules: { wall-clock: "off" }
```

Silence one diagnostic with a comment on its line or the line above, in the
file's own comment syntax: `# bbyu:allow sleep the debounce is real time`. A
suppression without a reason silences nothing.

A finding is one rule in one file; its value is the number of diagnostics.
`scan` records findings, `baseline` marks them known, and `check --new` fails
only on new or worse high and medium ones.

### The gate: `bbyu check --base <ref>`

```sh
bbyu check --base origin/main
```

It compares the working tree, uncommitted edits included, with the merge base
of `HEAD` and the ref, and exits 1 on the high or medium findings the branch
added or made worse on the test files it touched. Findings the base already
had are never the branch's, however many there are, and what the default
branch gained since the fork is not either.

- It reads git alone: no `.bbyu` store is read or written. The answer is the
  same in a fresh clone, a linked worktree, CI, and a sandbox with no network
  and a scratch home.
- Exit 2, never 0, when it cannot compare: the ref is not in the checkout, or a
  shallow clone hides the common ancestor (`git fetch --unshallow`, or
  `fetch-depth: 0` in CI).
- Weakened tests (the table under [`bbyu change diff`](#bbyu-change-diff)) are
  listed and do not fail it. `--weakened` makes the high and medium ones fail
  it too. It is opt-in because there is no way yet to accept a justified one:
  a test deliberately loosened would block the branch.
- `--json` prints `{ ok, base, commit, tests, findings, weakened, weakenedBlocks }`.
- A suppression (`# bbyu:allow <rule> <reason>`) in the test file is how a
  finding is accepted: an ack lives in the store, which a fresh checkout lacks.

`bbyu check --new` is new since the stored baseline (`bbyu finding baseline`).
The baseline lives in `.bbyu/`, which git ignores, so a fresh clone or worktree
has none: there `--new` compares with the default branch (`origin/HEAD`, else
`origin/main`, `origin/master`, `main`, `master`) the way `--base` does, and
says so. `bbyu check` with neither fails on every open high or medium finding.

### Native linters as sources

Where a project already runs Credo, ESLint or Biome, bbyu reads their JSON and
reports their diagnostics under bbyu rule ids, keeping the native name:

```yaml
lint_sources:
  - { tool: credo, run: "mix credo --format json", cwd: "." }
  - tool: eslint
    run: "npx eslint -f json {files}"     # {files}: only the files being checked
    map: { "playwright/no-conditional-in-test": no-assert }
  - { tool: biome, run: "npx biome lint --reporter=json e2e" }
  - { tool: prettier, kind: format, run: "npx prettier --check {file}" }
  - { tool: ruff, format: sarif, run: "ruff check --output-format sarif {files}" }
  - { tool: phpstan, format: gitlab, run: "vendor/bin/phpstan analyse --error-format=gitlab" }
  - { tool: lint, kind: check, run: "just lint" }
```

Any lint command works, in one of three kinds:

| `kind` | What bbyu reads | For |
|---|---|---|
| `lint` (default) | A report of diagnostics. Credo, ESLint and Biome by name; any other tool with `format: sarif` or `format: gitlab` (GitLab Code Quality JSON), which Ruff, PHPStan, Psalm, Semgrep and golangci-lint write | Diagnostics by file and rule |
| `format` | The exit code per file: 1 means not formatted | Formatters |
| `check` | The exit code alone: non-zero means it fails | A recipe or script (`just lint`, `npm run lint`) |

`bbyu repo init` lists the linters and lint recipes it finds as a commented
`lint_sources`, ready to uncomment.

- `bbyu lint --with-native` and `scan`, `findings`, `check` and `baseline` run
  each configured linter. `--lint-report <tool>=<file>` reads a report you
  already have instead, for a tool that is configured or not.
- Default maps cover the harness's Credo checks (`serial-only`, `global-state`,
  `sleep`, `fs-outside-tmp`, `weak-assert`), `eslint-plugin-playwright`
  (`no-wait-for-timeout` → `sleep`, `expect-expect` → `no-assert`,
  `no-skipped-test` and `no-focused-test` → `skipped`,
  `prefer-web-first-assertions`, `missing-playwright-await`, `no-networkidle`
  and `no-force-option` → `racy-assert`) and Biome's
  `noSkippedTests` and `noFocusedTests` (→ `skipped`). A source's own `map`
  adds to them or overrides them.
- A mapped native rule switches bbyu's rule for that id off in the files the
  tool covered: the files its report names, plus the project files its `files`
  globs select (by default every file in its language) under its `cwd`. Nothing
  is reported twice. When the native check is narrower than bbyu's, say
  `TestMapKeyAssertionCheck` for `weak-assert`, the narrower one is what you get.
  Map it to nothing by overriding it with another id, or drop the source.
- Unmapped diagnostics are not findings. The last line of the report counts them:
  `eslint: 2 diagnostics mapped to bbyu rules, 1 unmapped and dropped`.
- A source that fails to run, or prints what does not parse, is one warning
  naming the tool, and bbyu's own rules stay on.
- Biome's JSON reporter is experimental in Biome 2; bbyu reads the shape in
  Biome's source, `diagnostics[].{category, message, location.{path, start, end}}`.

In `bbyu ab` and `bbyu change diff`, the same sources, and each `kind: format`
check, give the L axis: they run on the test files that differ between the
two trees, and a diagnostic only the new tree has is a loss. A formatter
exiting 1 means "not formatted"; any other non-zero exit leaves L unmeasured.
A `check` that passes on the old tree and fails on the new one is a loss; one
that fails on both is not; one that cannot start leaves L unmeasured.
With no source configured, L reads `not measured` and stays out of the verdict.

## `bbyu change diff`

Compares the working tree, uncommitted edits included, with `ref`. It reads
each changed test file at both ends, because a removed assertion leaves no
trace in the final file. Weakened events:

| Kind | Severity | Fires when |
|---|---|---|
| `assert-removed` | high | a case lost an assertion and nothing replaced it: not moved to another case, not into an asserting helper, not replaced by a check at least as strict |
| `matcher-loosened` | high | an exact check became a pattern, range or truthiness check on the same value (`toEqual` to `toBeTruthy`, `is_equal` to `is_not_null`, `==` to a bare `assert`), or an `is_between` / `toBeCloseTo` range widened |
| `skip-added` | high | a case or file gained skip, fixme, only or expected-failure, a tag the run excludes, or the run gained an exclusion (`ExUnit.start(exclude:)`, `testIgnore`, `grepInvert`) |
| `test-deleted` | high | a case is gone, not renamed or moved, and every code file its test file maps to remains |
| `timeout-raised` | medium | a timeout or retry count rose, or one was set above the framework default |
| `expected-changed` | medium | a case now expects another literal, in the same change as the code it maps to |

A test file maps to the code it refers to: Elixir modules (aliases expanded),
GDScript `preload`, `load` and `class_name`, and relative JavaScript imports,
followed through test support files. Seconds come from the ledger: a new test
counts once it has run (`bbyu suite run` or `bbyu suite ingest`). A changed test counts
only when the ledger also has a run at the base commit. `diff` always exits 0;
blocking is `bbyu check`'s job.

`--json` prints this shape (JSON Schema; the tests validate against it):

```json
{
  "type": "object",
  "required": ["version", "base", "commit", "tests", "code", "seconds", "findings", "weakened", "kills", "lint", "flakes"],
  "additionalProperties": false,
  "properties": {
    "version": { "const": 1 },
    "base": { "type": "string", "description": "the ref as given, or merge-base" },
    "commit": { "type": "string", "pattern": "^[0-9a-f]{40}$" },
    "tests": { "type": "array", "items": { "type": "string" } },
    "code": { "type": "array", "items": { "type": "string" } },
    "seconds": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["suite", "seconds", "new", "changed", "deleted"],
        "additionalProperties": false,
        "properties": {
          "suite": { "type": "string" },
          "seconds": { "type": "number", "description": "added to one run of the suite" },
          "new": { "$ref": "#/$defs/count" },
          "changed": { "$ref": "#/$defs/count" },
          "deleted": { "$ref": "#/$defs/count" }
        }
      }
    },
    "findings": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["rule", "file", "line", "column", "level", "severity", "message", "fix"],
        "additionalProperties": false,
        "properties": {
          "rule": { "type": "string" },
          "file": { "type": "string" },
          "line": { "type": "integer", "minimum": 1 },
          "column": { "type": "integer", "minimum": 1 },
          "level": { "enum": ["warn", "error"] },
          "severity": { "enum": ["high", "medium", "low"] },
          "message": { "type": "string" },
          "fix": { "type": "string", "minLength": 1 }
        }
      }
    },
    "weakened": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["rule", "kind", "severity", "file", "line", "test", "message", "fix", "before", "after"],
        "additionalProperties": false,
        "properties": {
          "rule": { "const": "weakened" },
          "kind": { "enum": ["assert-removed", "matcher-loosened", "skip-added", "timeout-raised", "test-deleted", "expected-changed"] },
          "severity": { "enum": ["high", "medium"] },
          "file": { "type": "string" },
          "line": { "type": "integer", "minimum": 1 },
          "test": { "type": "string", "description": "empty for a file-wide change" },
          "message": { "type": "string" },
          "fix": { "type": "string", "minLength": 1 },
          "before": { "type": ["string", "null"] },
          "after": { "type": ["string", "null"] }
        }
      }
    },
    "kills": {
      "description": "null when no mutant set covers the changed code",
      "type": ["array", "null"],
      "items": {
        "type": "object",
        "required": ["suite", "file", "test", "kills", "unique"],
        "additionalProperties": false,
        "properties": {
          "suite": { "type": "string" },
          "file": { "type": "string" },
          "test": { "type": "string" },
          "kills": { "type": "integer", "minimum": 0, "description": "mutants on the changed lines it kills" },
          "unique": { "type": "integer", "minimum": 0, "description": "of those, the ones no other test kills" }
        }
      }
    },
    "lint": {
      "description": "the L axis: new diagnostics from lint_sources on the changed test files",
      "type": "object",
      "required": ["axis", "name", "required", "measured", "ok", "summary", "items"],
      "additionalProperties": false,
      "properties": {
        "axis": { "const": "L" },
        "name": { "const": "lint" },
        "required": { "type": "boolean", "description": "true once a lint source is configured" },
        "measured": { "type": "boolean" },
        "ok": { "type": "boolean", "description": "meaningful only when measured: no new diagnostic" },
        "summary": { "type": "string" },
        "items": { "type": "array", "items": { "type": "string" }, "description": "file:line source rule: message" },
        "data": {
          "type": "object",
          "properties": {
            "diagnostics": {
              "type": "array",
              "items": {
                "type": "object",
                "required": ["source", "rule", "file", "line", "message"],
                "additionalProperties": false,
                "properties": {
                  "source": { "type": "string" },
                  "rule": { "type": "string" },
                  "file": { "type": "string" },
                  "line": { "type": "integer", "minimum": 1 },
                  "message": { "type": "string" }
                }
              }
            }
          }
        }
      }
    },
    "flakes": {
      "description": "per new or changed test: the latest flake hunt of its file as it is now, or null when none ran (\"not hunted\")",
      "type": "array",
      "items": {
        "type": "object",
        "required": ["suite", "file", "test", "hunt"],
        "additionalProperties": false,
        "properties": {
          "suite": { "type": "string" },
          "file": { "type": "string" },
          "test": { "type": "string" },
          "hunt": {
            "type": ["object", "null"],
            "required": ["class", "finding", "provoked", "tally", "condition", "observations", "floor", "baseline"],
            "additionalProperties": false,
            "properties": {
              "class": { "type": "string", "description": "the cause class, or unknown when no perturbation separated" },
              "finding": { "type": "string", "description": "the flaky finding id: bbyu flake repro and verify take it" },
              "provoked": { "type": "boolean" },
              "tally": { "type": ["object", "null"], "description": "failures under the repro condition" },
              "condition": { "type": ["string", "null"] },
              "observations": { "type": "integer", "minimum": 0 },
              "floor": { "type": "number", "description": "the fail rate a clean hunt rules out" },
              "baseline": { "type": "object" }
            }
          }
        }
      }
    }
  },
  "$defs": {
    "count": {
      "type": "object",
      "required": ["tests", "measured", "seconds"],
      "additionalProperties": false,
      "properties": {
        "tests": { "type": "integer", "minimum": 0 },
        "measured": { "type": "integer", "minimum": 0 },
        "seconds": { "type": "number" }
      }
    }
  }
}
```

## Harnesses: hooks, install and MCP

bbyu runs where the agents run. `bbyu harness install <harness>` writes a thin adapter.
Every adapter calls the same contract,
`bbyu harness hook <session-start|post-tool|prompt-submit|turn-end> --harness <name>`:

| Event | What bbyu does |
|---|---|
| session-start | Snapshots the working tree as the baseline and gives the agent the `bbyu harness prime` brief |
| post-tool | When the edit touched a test or test-support file: new tier-0 findings and weakened tests against the baseline, at most three lines, each with its fix, never repeated. Past 2 s the guard finishes in the background and its notes come with the next prompt |
| prompt-submit | Delivers what the background guard and the turn-end hunt found |
| turn-end | Snapshots the working tree. When the turn changed test files of a suite that can run single files, starts one background `bbyu flake hunt` of them within `flake.hook_budget_s` (60 s); classed flakes come with the next prompt, at most three lines, each with the class, the repro id and the fix. Above `ab.max_load`, or while another bbyu process holds the suite, no hunt starts and the next prompt says why in one line |

The hook is report-only and always exits 0. Blocking belongs to `bbyu check --base <ref>` in a gate.

| Harness | `bbyu harness install …` writes |
|---|---|
| `claude` | `.claude/settings.local.json` hooks (exec form), a `.mcp.json` entry, `.claude/rules/bbyu.md`. Or install the plugin: `claude plugin marketplace add <bbyu dir>`, then `/plugin install bbyu@bobsyouruncle` |
| `codex` | `.codex/hooks.json`, the MCP server in `.codex/config.toml`, an `AGENTS.md` section. Trust the hooks once with `/hooks` |
| `opencode` | A plugin under `.opencode/plugins/bbyu/` |
| `grok` | `.grok/hooks/bbyu.json`, `.grok/rules/bbyu.md`, the MCP server in `.grok/config.toml`. Trust the folder with `/hooks-trust` |
| `hooray` | Nothing by default. It prints how to enable the Claude plugin in HoorayHarness and the gate line for `hooray.json` `verify.commands` (`bbyu check --base origin/main`, or the project's own default branch); `--write` adds that line, and replaces the old `bbyu check --new`, which called the whole backlog new in a work run's fresh worktree |

A local install (the default) adds its files to `.git/info/exclude` and never
edits a file git tracks. `--shared` writes the team files instead: for
example `.claude/settings.json` and a `CLAUDE.md` section. Installing twice
leaves the same files. `bbyu harness uninstall <harness>` takes out only what install
wrote, and a section two harnesses share stays until the last of them is
uninstalled. The payloads and envelopes, and the date each was checked against
the harness's documentation, are in `docs/HARNESSES.md`.

## `bbyu probe`

What each probe measures, what it cannot see, and how bbyu loads the ExUnit,
GdUnit4 and Playwright helpers without a change to the project are in
[docs/PROBES.md](PROBES.md). In short:

- `hermetic` needs `bwrap`; without it the command fails and says so.
- `order` reruns a changed test alone and bisects the files before it.
- `pollution` diffs `git status` stamps for files and asks the runner's helper
  for in-memory state; leftovers are credited to a test, not just a file.
- `display` only measures; gates keep running as they do.
- `memo` wraps the GDScript functions `probe.memo` names in a scratch worktree
  and reports cases that recompute one result (`repeated-setup`), with the
  seconds computing it once would save.

`bbyu suite ledger` also prints the latest run's parallel efficiency: summed test
time over wall time times `suites.<name>.workers`.

## `bbyu quality claims`

Two findings need meaning, not syntax: tests at different layers that prove
the same thing (`duplicate-claim`), and assertions that would not notice a bug
(`weak-oracle`). The host agent reads the tests over MCP and nominates; bbyu
holds no model key. A nomination is stored with the model, prompt version and
input hash, is never judged twice, stays hidden (`findings --unconfirmed`
shows it, at low severity) and cannot fail a gate. A run convicts or drops it:

1. `claims pending` lists tests with no claim for their current source; the
   agent writes one line each (given, when, observable, and the code files)
   and stores them with `claims set`.
2. `claims pairs [--cross-layer] [--threshold T]` ranks claims by similarity
   (embeddings from `embeddings.url`, else token overlap), dearer test first.
   The agent answers "same behaviour, yes or no" with `claims judge`.
3. `claims convict --id N | --all` runs the mutants on the claim's code files
   with the dearer test switched off. The same kill set confirms the finding,
   with the seconds the dearer test costs; a lost kill drops it and names the
   mutant.
4. `claims weak-oracle` takes a bug the agent proposes for one test (file,
   line, original and replacement text) and runs the test on it. Green
   confirms the finding.

A confirmed finding is `measured` and reaches `check` like any other. With
`inference: off` (the default) no claim command runs and nothing here changes
what `check` prints.

Switching a test off uses the runner's own filter: ExUnit `--exclude
test:<name>`, GdUnit4 `-i <file>:<test>`, Playwright `--grep-invert`. A
`command` suite sets `run_except`, with `{tests:<fmt>}` (`%t` file:name, `%f`
file, `%n` name):

```yaml
inference: on
claims: { threshold: 0.85, token_threshold: 0.5 }
suites:
  unit:
    runner: command
    run: "./run-tests --junit {report_dir}/junit.xml"
    run_except: "./run-tests --junit {report_dir}/junit.xml --skip {tests:%t}"
```

## `bbyu suite advise`

`bbyu suite advise` reads the ledger and the open findings and names the strategy
(PLAN 13) that fits each hot spot. It asks no model. Each item gives:

- the strategy id and its risk class;
- the tests, and the seconds at stake (the time in those tests);
- why it fired;
- one instruction in the suite's own idiom (`setup_all` for ExUnit,
  `before()` for GdUnit4, a worker-scoped fixture for Playwright);
- the `bbyu ab` command that would prove it, with the axes that command must
  measure.

Advice is a hypothesis. bbyu prints the seconds "at stake", never "saved",
and only `bbyu ab` decides whether a change kept quality.

| Detector | Fires on |
|---|---|
| `compute-once` | Several cases in one file over `budgets.medium_ms` whose times are within 20% of each other |
| `collapse-matrix` | A generated title family, or titles repeated across Playwright projects, holding at least `advise.matrix_share` of suite time |
| `push-down` | A file in the `unit` layer whose median case is over the medium limit |
| `isolate-parallel` | Open `serial-only` findings; a suite-wide setting puts the whole suite at stake |
| `no-wait` | Open `sleep` findings |
| `lean-process` | A GdUnit4 suite with no run of the `probe.headless_variant` variant (stake not measured) |
| `shard-by-time` | A timed run whose wall time is over `advise.shard_factor` × summed test time / workers |
| `drop-dead-weight` | Tests with no kill in the greedy cover of the last kill matrix. Only when a matrix exists, and as a proposal for a person: bbyu never removes a test |

Axes: class 1 needs O, F and P, and class 2 adds K and R (PLAN 13.1).
`bbyu ab` always requires K, and R once replay cases exist, so the item lists
those too. An item says which axis cannot be measured yet and how to make it
measurable: `bbyu quality mutate` for K, `bbyu quality replay add` for R. P has no `bbyu ab`
axis yet (run `bbyu probe pollution` on each arm).

```yaml
advise: { matrix_share: 0.1, shard_factor: 1.25 }   # the defaults
```

## `bbyu suite history`

What the suite cost over time, the time that saved, and what `bbyu ab` proved
could be cut:

```
bbyu history (kept in ~/.local/share/bbyu/history.jsonl; nothing in it is sent anywhere)

e2e
  runs of the whole suite: 8
    2026-12-07  7a7225b    621 tests    144.0 s wall    503.5 s of tests
    2026-12-23  dfbb3a7    428 tests    116.4 s wall    400.6 s of tests
    over 16 days: test time −102.9 s, −193 tests
  cuts bbyu ab proved (same quality): 1
    2026-12-21  19002d7  1.14× (1.13 to 1.17)  160.4 s → 140.3 s  20 s off a run, 96 tests removed
    together: 20 s off a run, if each of them landed
  impact (wall time of a run, by week, against the first week)
    week of 2026-12-07     3 runs  median   144.0 s
    week of 2026-12-14     2 runs  median   139.8 s   4.2 s less a run  8.4 s saved
    week of 2026-12-21     3 runs  median   116.4 s    28 s less a run  83 s saved
    now 28 s less a run than the first week (19%); 1 min 31 s saved over the 5 runs recorded since
    at 40 runs a day: 18 min saved a day, 2 h 9 min a week
```

- The history is one file in your data directory (`$XDG_DATA_HOME/bbyu`, by
  default `~/.local/share/bbyu/history.jsonl`), outside every repository, so it
  outlives a deleted checkout or worktree and holds all your repositories.
  `BBYU_HISTORY` names another file; `BBYU_HISTORY=off` keeps none. bbyu never
  sends it anywhere.
- A **run** is recorded by `bbyu suite run`, `bbyu triage --run` and
  `bbyu suite ingest` (a CI report: its tests' time, no wall time, and the date
  of its `--commit` when the checkout has that commit). Only whole
  runs of the suite as it stands count: an experiment's arms, a mutant's run, a
  probe, a subset of files and a reduced-hardware run are not recorded. A run of
  a tree with uncommitted changes is recorded and left out of the report, and so
  is a run with fewer than half the tests of the suite's largest (one shard's
  report, a filtered run): the report says how many.
- A **cut** is a `bbyu ab` that ended same-quality-faster. It says what the
  change would save, not that it was merged.
- **Impact** is measured, not claimed: each week's median run against the first
  week's, and that difference over the runs recorded. It is whatever changed the
  suite's time, cuts and new tests alike, and a suite that got slower shows as
  slower. bbyu counts only the runs it recorded: `--runs-per-day N` says what
  the latest week's difference is worth at your CI's rate, and reading CI
  reports in with `bbyu suite ingest` makes the count real. Until the runs span
  two weeks it compares days.
- `--import` brings in the whole-suite runs and finished experiments this
  repository's `.bbyu` store already holds, for a repository bbyu measured
  before it kept this history. Running it twice adds nothing twice.
- A repository is named by its `origin` (a clone of a local checkout counts as
  that checkout's repository), so every clone and worktree of it adds to one
  history. `--all` shows every repository; `--json` prints the report.

## `bbyu suite ledger --json`

With `--suite`, one object; without it, an array with one object per suite.
Times are seconds. A test's time is the median over the last `--last N` runs
(default 1) it appears in, attempts summed within a run. Skipped tests count
only in `skipped`.

```jsonc
{
  "suite": "od-unit",
  "runs": [1],                       // run ids read
  "tests": 895,                      // tests that ran (not skipped)
  "skipped": 0,
  "failed": 0,                       // failed or errored
  "seconds": 1865.2,                 // total test time
  "mean": 2.084,
  "concentration": {
    "n50": 22,                       // slowest tests that make 50% of the time
    "n80": 61,
    "top1": { "tests": 9, "seconds": 502.5, "share": 0.2694 },   // slowest 1% of tests
    "top5": { "tests": 45, "seconds": 1328.5, "share": 0.7123 }
  },
  "slowest": [{ "file": "…", "case": "…", "project": "", "seconds": 81.5, "layer": "unit" }],
  "slowestFiles": [{ "file": "tests/unit/backup_test.gd", "tests": 27, "seconds": 335.5 }],
  "layers": [{ "layer": "unit", "tests": 658, "seconds": 1575.9, "mean": 2.395 }],  // from the suite's `layers` globs; "(none)" when unmatched
  "sizes": {
    "limits": { "small_ms": 100, "medium_ms": 2000 },
    "small":  { "tests": 610, "seconds": 9.9, "share": 0.0053 },  // ≤ small_ms
    "medium": { "tests": 160, "seconds": 93.7, "share": 0.0502 }, // ≤ medium_ms
    "large":  { "tests": 125, "seconds": 1761.6, "share": 0.9445 }
  },
  "groups": {
    // tests in one file whose titles differ in one or two tokens (a describe segment is one token)
    "titles": [{ "file": "tests/pages/theme.spec.js", "pattern": "* * passes color contrast", "titles": 240, "tests": 240, "seconds": 184.4 }],
    // titles repeated across Playwright projects, per file
    "projects": [{ "file": "tests/layout/pages.spec.js", "projects": ["iphone18promax", "…"], "titles": 15, "tests": 72, "seconds": 26.7 }]
  },
  // misfiled-size candidates: declared layer `unit`, measured above medium_ms
  "misfiled": [{ "file": "…", "case": "…", "project": "", "seconds": 81.5, "layer": "unit" }],
  // the flake record in one line (see bbyu flake list)
  "flakes": "flakes: none seen; 12 runs of 895 tests, 8 on trees run more than once: …"
}
```

## `bbyu flake list`

The flake record, built from runs already in the store (docs/FLAKINESS.md
sections 3, 5 and 9). Nothing is run.

- **Same code.** Every run carries `tree_hash`: HEAD's git tree, plus a hash of
  the working diff and untracked files when the tree is dirty (`.bbyu` left
  out). `bbyu suite ingest --commit <sha>` gives a CI report the tree of that commit,
  or `commit:<sha>` when this clone lacks it, so reports of one commit meet.
- **Flaky.** A test is flaky on a (variant, tree) that saw it both fail and
  pass, across runs or as a pass on a retry inside one run. A test that only
  ever failed on a tree is broken there, not flaky. Mutant, probe and replay
  runs change the code or the conditions, so they are left out; A/B
  repetitions count, each on the tree its arm checked out.
- **Flip rate.** Failed first attempts over runs on trees where the test passed,
  with a 95% Wilson interval.
- **Seconds lost.** A failed run whose every failing test flipped counts its
  whole wall time; otherwise the flipping tests' failed attempts and retries.
- **Fingerprint.** Each failure's message, with numbers, hex, pids, uuids,
  paths, ports and durations replaced by placeholders, plus the first stack
  frame outside the test framework, hashed at ingest. Reports keep the stack
  for this: Playwright's `error.stack`, the JUnit failure body, and the ExUnit
  shim's stacktrace.
- **Clusters.** Tests whose sets of failing runs are within a Jaccard distance
  of `flake.cluster_distance` (single linkage) form a cluster; the rest are
  grouped by fingerprint.
- **Conditions.** Cores, variant, and cold or warm start, reported only when
  they separate a test's failing runs from its passing ones without overlap,
  over at least two of each, and worded as an association. Load is tested
  with an AUC instead (see [Load](#load)); an association found there is
  listed with the conditions.
- **Detection floor.** Every report says how strong a clean result is: over `n`
  runs on trees run more than once, a flip rate above `1 − 0.05^(1/n)` would
  have shown with 95% probability.

Each run of `bbyu flake list` records measured findings: `flaky` per test (value:
its flip rate) and `flaky-cluster` per cluster. They close when the record no
longer shows them. `bbyu suite ledger` prints the record in one line.

```yaml
flake: { cluster_distance: 0.5 }   # the default
```

### Load

docs/FLAKINESS.md section 14. While a suite runs (`bbyu suite run`, each A/B
repetition, each hunt run), bbyu samples the host every `load.sample_ms`: CPU
busy, CPU, memory and IO pressure, the run queue, available memory, and GPU
utilisation, memory and temperature from `nvidia-smi`. The run's own process
tree is measured apart; foreign load is the total minus it. A metric the host
cannot give is `not measured`, never zero; `bbyu repo doctor` lists which it can.

Each test's load is the mean of the samples in its own window, from the start
times in its report (Playwright's `startTime`, the ExUnit shim, a JUnit
`timestamp` plus the case times before). `bbyu flake list --load` then gives, per
flaky test and per cluster: the AUC of failing against passing observations
with a bootstrap interval, a Holm correction over the metrics, the fail rate
by load tercile, and a verdict: `cpu-associated`, `gpu-associated`,
`memory-associated`, `not associated` or `not measured`. A verdict rests on
foreign load only, and every one is an association that prints the command
that would confirm it. It records the measured finding `load-sensitive`.

`bbyu ab` skips a repetition that starts above `ab.max_gpu_util` (off by
default), records each repetition's foreign load, and calls the speed result
noisy when the arms' foreign load differs by more than `load.arm_gap`.

```yaml
load: { sample_ms: 1000, keep_runs: 200, min_effect: 0.15, min_obs: 3, arm_gap: 0.2 }   # the defaults
ab: { max_gpu_util: 80 }   # percent; off when left out
```

### Container backend

docs/FLAKINESS.md 14.5. Off by default. With `hardware.backend: container`,
every run goes into one image under Docker limits: `cpus` and `cpu_quota` as a
quota, `cpuset` as a core set, `memory` with swap off, `io` bandwidth and
IOPS on the worktree's disk, `shm`, `pids`, `network` and `gpu`. Each run
records the engine, the image id, the limits and its start-up time, apart from
its wall time. From the run's own cgroup it records the throttled share (the
share of CPU periods its quota throttled), its peak memory and memory kills; a
run killed for memory is `out-of-memory`, and the tests it never reached are
not run. The `quota-vs-cores` hunt perturbation tells `oversubscribed` (a pool
sized from the host's cores, throttled under a quota) from `async-wait`. bbyu
adds no privileged flag and mounts no engine socket, but access to the
engine's socket is equal to root on the host.

```yaml
hardware:
  backend: container
  container: { image: "ghcr.io/acme/ci:2026-12", env: [MIX_ENV], network: none }   # or build: { context: ci }
profiles:
  ci-runner: { cpus: 4, memory: 16G, shm: 1G, io: { write_bps: 200M } }
```

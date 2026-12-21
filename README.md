# BobsYourUncle (`bbyu`)

A test-suite evaluator for codebases where agents write most of the code and
the tests. It measures what each test costs and what only it catches, runs A/B
experiments that show a faster suite kept the same quality, and gives coding
agents guards against slow, shared or weakened tests. It pairs with
[BobsMyUncle](https://github.com/johnkabler/BobsMyUncle).

- **Measure.** Wall and CPU time per suite and per test, with the host's load
  recorded, so a slow run is told from a busy machine.
- **Prove.** `bbyu ab` says a faster suite kept the same quality only when it
  measured that: the bugs it still catches (mutants), past fixes it still
  catches, outcomes, flakiness and lint. Anything unmeasured makes the verdict
  inconclusive, never a pass.
- **Guard.** Static rules for ExUnit, GdUnit4 and Playwright tests, run in an
  agent's hooks and in CI gates.
- **Explain flakes.** Provoke each cause class, keep a command that reproduces
  the failure, and verify the fix.

It runs ExUnit, GdUnit4 and Playwright suites, and stores runs from any runner
that writes JUnit XML (`bbyu suite ingest`).

## Quick start

Node 22.5 or later (for `node:sqlite`) and pnpm.

```sh
pnpm install                                  # also builds dist/
alias bbyu="node $PWD/bin/bbyu.js"

cd ~/code/your-repo
bbyu triage                                   # first look: suites, cost, risk, what to run next
bbyu repo init                                # write bbyu.config.yaml from what triage found
bbyu suite run unit                           # measure a suite
bbyu lint                                     # findings in the test code
bbyu ab --suite unit --a HEAD --b WORKTREE    # is my change faster at the same quality?
bbyu check --new                              # the gate: exit 1 on new high or medium findings
```

`bbyu triage` needs no config and starts no test. State lives in `.bbyu/`
(git-ignored; `bbyu repo init` and `bbyu triage` add it to `.git/info/exclude`).

## Docs

| Doc | What is in it |
|---|---|
| [PLAN](docs/PLAN.md) | Research, design, decisions and phases |
| [RULES](docs/RULES.md) | Every static rule: what it flags, why, and the native fix per stack |
| [FLAKINESS](docs/FLAKINESS.md) | Finding, reproducing and removing flaky tests |
| [PROBES](docs/PROBES.md) | Runtime probes: hermeticity, order, pollution, display, hardware |
| [HARNESSES](docs/HARNESSES.md) | Hook payloads and envelopes for each agent harness |
| [EVALS](docs/EVALS.md) | How bbyu measures its own precision and recall |
| [FEEDBACK](docs/FEEDBACK.md) | Gaps, `bbyu gap report` and what is sent (nothing, unless you send it) |
| [PILOT](docs/PILOT.md), [PILOT-FLAKES](docs/PILOT-FLAKES.md) | The first runs on two real repositories: ledgers, findings read by hand, false positives, experiments |
| [READING](docs/READING.md) | The reading list behind the design |

## Commands

Nine groups, each answering one question, and four shortcuts for the commands
typed every day. `bbyu help` prints the groups, `bbyu help <group>` one group
with its usage, `bbyu help --all` everything. (Generated from
`src/cli/commands.ts` by `bbyu help --markdown`.)

<!-- bbyu:commands:begin -->
| Group | Subcommands | Answers |
|---|---|---|
| **repo** | triage, init, doctor, status | What is here, and is bbyu set up? |
| **change** | check, diff, ab | Is this change good? |
| **suite** | run, ingest, sample, ledger, advise | What does the suite cost, and what next? |
| **quality** | mutate, replay, claims | What do the tests catch? |
| **flake** | list, hunt, repro, verify, nominate | Which tests flip, and why? |
| **probe** | hardware, hermetic, order, pollution, display, memo | What does the suite depend on? |
| **finding** | lint, scan, list, explain, ack, baseline | What is wrong in the test code? |
| **gap** | list, add, dismiss, report, selftest | Where does bbyu fall short here? |
| **harness** | prime, hook, install, uninstall, mcp | How do agents reach bbyu? |

Shortcuts: `bbyu triage`, `bbyu check`, `bbyu ab`, `bbyu lint`.

| Command | What it does |
|---|---|
| **repo** | What is here, and is bbyu set up? |
| `bbyu repo triage [--run] [--selftest] [--json] [--out <file>]` (shortcut `bbyu triage`) | first contact: what bbyu finds here, what it can do, what to run next |
| `bbyu repo init [--local] [--force]` | write a starter config and exclude .bbyu/ from git |
| `bbyu repo doctor` | check Node, config, store, each suite's cwd and the installed files |
| `bbyu repo status` | one-line summary, with the open gap count |
| **change** | Is this change good? |
| `bbyu change check [--new] [--json]` (shortcut `bbyu check`) | exit 1 on (new) high or medium findings: the command for a gate |
| `bbyu change diff [ref] [--json]` | verdict on a change: seconds added, new findings, weakened tests |
| `bbyu change ab --suite S [--a ref[@variant]] [--b ref[@variant]] [--reps N] [--flake-reps N] [--seed N] [--speed-only] [--allow-code-diff] [--keep] [--timeout S] [--profile P] [--image I] [--json]` (shortcut `bbyu ab`) | A/B experiment: speed-up with a 95% CI and the quality axes |
| **suite** | What does the suite cost, and what next? |
| `bbyu suite run <suite> [--variant V] [--reps N] [--timeout S] [--profile P]` | run a suite, record its conditions and ingest its report |
| `bbyu suite ingest <report>... --suite S --format junit\|playwright-json\|playwright-list\|shard-times [--variant V] [--commit SHA] [--samples FILE]` | store a report as a run, or import a mutation report |
| `bbyu suite sample --out <file> [--every MS] -- <command> [args...]` | sample the host's load around any command, for CI |
| `bbyu suite ledger [--suite S] [--top N] [--last N] [--value] [--json]` | measured cost: concentration, slowest tests and files, layers |
| `bbyu suite advise [--suite S] [--top N] [--last N] [--json]` | hot spots mapped to strategies, slowest stake first |
| **quality** | What do the tests catch? |
| `bbyu quality mutate [--suite S] [--since ref] [--cap N] [--json]` | the frozen mutant set and its kills; --matrix for the kill matrix |
| `bbyu quality replay add <fix-commit> [--suite S] [--paths p ...]` | past fixes reverted: does the suite catch each bug again? |
| `bbyu quality claims pending\|set\|pairs\|judge\|convict\|weak-oracle\|nominations [--suite S] [--json]` | semantic nominations the agent writes and bbyu convicts |
| **flake** | Which tests flip, and why? |
| `bbyu flake list [--suite S] [--load] [--json]` | the flake record: flip rates, seconds lost, clusters, conditions |
| `bbyu flake hunt [--suite S] [--tests <file[:name]>...] [--changed] [--budget SECONDS] [--reps N] [--json]` | rerun flaky tests under the conditions that provoke each cause class |
| `bbyu flake repro <id> [--reps N] [--json]` | rerun a hunt's repro condition and print its shell command |
| `bbyu flake verify <id> [--json]` | after a fix: rerun the repro until it rules out the recorded fail rate |
| `bbyu flake nominate <id> --class C --model M [--critique TEXT] [--json]` | nominate a cause class for a flake no hunt classed |
| **probe** | What does the suite depend on? |
| `bbyu probe hardware [--suite S] [--profiles a,b,c] [--reps N] [--json]` | the whole suite under each hardware profile, most hardware first |
| `bbyu probe hermetic [--suite S] [--json]` | the tests that need the network or disk outside the suite |
| `bbyu probe order [--suite S] [--seeds K] [--json]` | shuffled order: order-dependent tests with victim and polluter |
| `bbyu probe pollution [--suite S] [--json]` | the state each test leaves behind |
| `bbyu probe display [--suite S] [--alone] [--json]` | which suites pass headless |
| `bbyu probe memo [--suite S] [--json]` | results the cases recompute |
| **finding** | What is wrong in the test code? |
| `bbyu finding lint [paths] [--changed] [--stdin --stdin-filename F] [--format text\|json\|sarif\|github] [--with-native] [--lint-report <tool>=<file> ...]` (shortcut `bbyu lint`) | static rules on test files; no store, no prior run |
| `bbyu finding scan [--lint-report <tool>=<file> ...]` | lint with every configured lint source and record findings |
| `bbyu finding list [--new] [--unconfirmed] [--json]` | open findings (scans first); --new for new or worse since the baseline |
| `bbyu finding explain <id>` | a finding, its rule, its idiom and each place it occurs |
| `bbyu finding ack <id> [--false-positive] <reason>` | hide a finding until it gets worse |
| `bbyu finding baseline` | record every open finding as known |
| **gap** | Where does bbyu fall short here? |
| `bbyu gap list [--all] [--json]` | what bbyu could not handle here, by kind |
| `bbyu gap add <kind> [--rule R] [--lang L] <text>` | record a gap by hand |
| `bbyu gap dismiss <fingerprint> <reason>` | close a gap for this repository |
| `bbyu gap report [<fingerprint>...] [--all] [--print \| --open \| --send] [--yes] [--include-snippet <finding id>...] [--note <text>] [--json]` | a gap as a redacted GitHub issue; sends nothing unless you send it |
| `bbyu gap selftest --target <repo> [--rules a,b] [--max-files N] [--json]` | bbyu's own precision and recall on a repository's tests |
| **harness** | How do agents reach bbyu? |
| `bbyu harness prime [--files a b ...]` | start-of-task brief: suite cost, budgets, rules, top findings |
| `bbyu harness hook <session-start\|post-tool\|prompt-submit\|turn-end> --harness claude\|codex\|opencode\|grok\|hooray` | read a harness's hook JSON on stdin and print its envelope |
| `bbyu harness install <harness> [--shared] [--write]` | wire bbyu into a harness |
| `bbyu harness uninstall <harness>` | take out what install wrote |
| `bbyu harness mcp` | MCP server over stdio |
<!-- bbyu:commands:end -->

More on some of them:

- `bbyu triage` reports in five parts: what bbyu found (stacks, frameworks bbyu runs and cannot run with their evidence, suites with test files and cases, how tests are started today, reports on disk, native linters and mutation tools); a run/ingest/rules/lint/mutation/flakes/ab matrix per suite; where the time and the risk probably are (the ledger headline from reports on disk, advice from stored runs, the recommended rules' findings); a ladder of commands with rough costs; and the gaps met. Every line about the suite is marked `static`, `measured` or `not measured`. It writes only `.bbyu/`; `--run` runs each suite once under `ab.max_load`; `--selftest` adds precision and recall per rule. See [PLAN 14.1](docs/PLAN.md).
- `bbyu repo init` writes `bbyu.config.yaml` (or `.bbyu/config.yaml` with `--local`) with the detected ExUnit, GdUnit4 and Playwright suites (the same detection as `triage`, five directories down, fixtures and templates left out).
- `bbyu repo doctor` also lists open gaps by kind, and the container backend's engine, limits and image when it is on.
- `bbyu suite ingest` stores one run from a report, or from several (one per shard: results concatenated, a test in two reports kept as two attempts); `--commit` joins a CI report to the history of that commit's tree (see [`bbyu flake list`](#bbyu-flake-list)). Formats: `junit`, `playwright-json` (files resolved against the report's `rootDir`, relative to the suite's `cwd`), `playwright-list` (each failure block's error kept), `shard-times`; `stryker` and `muex` store a mutant set with its kills.
- `bbyu suite run` records wall and CPU time, load, cores, commit and code tree, and samples the host's load while the suite runs (see [Load](#load)). `--profile` records the profile on the run and scales the timeout.
- `bbyu flake hunt` provokes each cause class (twice in one process, order, one core, CPU quota, stress, parallel copies, zone, clock, seed, sandbox) and keeps a command that reproduces the failure. See [docs/PROBES.md](docs/PROBES.md#flake-hunt-name-the-cause-keep-a-repro).
- `bbyu gap list` is the gap record: what bbyu could not handle here (unsupported runners and languages, parse errors, lost report data, unmeasured axes, false positives, misses, crashes, slow hooks), one row per fingerprint with a count. Fingerprints and details hold nothing from the project. A suppression whose reason starts `fp:` records a `rule-false-positive` gap, as `bbyu finding ack --false-positive` does. See [PLAN 14.2](docs/PLAN.md).
- `bbyu gap report` drafts a gap as a redacted GitHub issue with fixed sections, a `[<fingerprint>]` title and labels; `--send` files it with `gh`, or comments on the issue that already has its fingerprint. See [docs/FEEDBACK.md](docs/FEEDBACK.md).
- `bbyu gap selftest` is bbyu's own evals. See [docs/EVALS.md](docs/EVALS.md).
- `bbyu harness mcp` serves `bbyu_prime`, `bbyu_triage`, `bbyu_status`, `bbyu_findings`, `bbyu_explain`, `bbyu_ack` (with `false_positive`), the gap tools `bbyu_gaps`, `bbyu_gap_add` and `bbyu_report_draft` (which only drafts), `bbyu_ledger`, `bbyu_flakes`, the flake tools `bbyu_flake_hunt`, `bbyu_flake_repro`, `bbyu_flake_verify` and `bbyu_flake_nominate`, `bbyu_diff`, `bbyu_ab_last`, `bbyu_advise`, and the claim tools `bbyu_claims_pending`, `bbyu_claims_set`, `bbyu_claims_pairs`, `bbyu_claims_judge`, `bbyu_weak_oracle`. The tool names did not change with the groups.

**No telemetry.** bbyu sends nothing on its own. No hook, gate or MCP tool sends anything, and the only commands that send anything are `bbyu gap report --open`, which opens a link in your browser, and `bbyu gap report --send`, which files an issue with `gh`. Both show you the redacted issue and ask first. A report holds no source, paths, test names, repository, branch, user or host names; see [docs/FEEDBACK.md](docs/FEEDBACK.md).

Exit codes: 0 ok, 1 a check or gate failed, 2 usage error.

### `bbyu ab`

Arm A defaults to the merge-base with the default branch, arm B to the working
tree (HEAD plus uncommitted changes). `--b @slow` is the working tree run with
variant `slow`. Each arm runs in its own worktree under `.bbyu/worktrees/`: one
cold run each, reported apart, then `--reps` interleaved repetitions (A B B A …).
A repetition that would start above `ab.max_load` is skipped and retried, up to
`ab.max_retries`. The speed-up is `median(A) / median(B)` with a seeded 95%
bootstrap interval over paired repetitions; B is faster when the lower bound
clears `1 + ab.min_gain`. Arms whose non-test code differs are refused unless
`--allow-code-diff`.

| Verdict | Meaning | Exit |
|---|---|---|
| `same-quality-faster` | Every required axis measured and held, and B is faster | 0 |
| `same-quality-not-faster` | Every required axis held; the speed-up did not clear the bar | 1 |
| `quality-lost` | An axis got worse; the report names each lost item | 1 |
| `inconclusive` | A required axis was not measured (K always, R once replay cases exist), or noise | 1 |
| `speed-only` | `--speed-only`: speed report only, quality not assessed | 3 if B is faster, else 1 |

`--json` prints the whole record, which is also stored in `experiments` and
`experiment_reps`.

The K axis re-runs arm B on the mutants arm A killed (the frozen set for A's
code, or an imported Stryker or Muex set whose files still hash the same). A
kill lost in B is re-checked on A once; one that does not repeat is reported as
unstable and left out. With no mutants for the suite, K stays unmeasured and the
verdict is `inconclusive`.

The R axis replays every recorded fix in arm A's worktree, then the cases A
caught in arm B's. A case B misses is replayed on A again; one A no longer
catches is reported as unstable and left out. A case A catches that no longer
applies to B, or a set of cases none of which applies to A, leaves R unmeasured.
The R line also gives APFD and the median time to first failure on the replay
cases for each arm, so a reordering shows up.

### `bbyu quality replay`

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

### `bbyu quality mutate`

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
and fails on the mutant; a timeout counts as killed.

### `bbyu quality mutate --matrix`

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

### `bbyu lint`

The rules, their levels and an example per stack are in
[docs/RULES.md](docs/RULES.md). Configure them in `bbyu.config.yaml`:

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

#### Native linters as sources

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
```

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
With no source configured, L reads `not measured` and stays out of the verdict.

### `bbyu change diff`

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

### Harnesses: hooks, install and MCP

bbyu runs where the agents run. `bbyu harness install <harness>` writes a thin adapter.
Every adapter calls the same contract,
`bbyu harness hook <session-start|post-tool|prompt-submit|turn-end> --harness <name>`:

| Event | What bbyu does |
|---|---|
| session-start | Snapshots the working tree as the baseline and gives the agent the `bbyu harness prime` brief |
| post-tool | When the edit touched a test or test-support file: new tier-0 findings and weakened tests against the baseline, at most three lines, each with its fix, never repeated. Past 2 s the guard finishes in the background and its notes come with the next prompt |
| prompt-submit | Delivers what the background guard and the turn-end hunt found |
| turn-end | Snapshots the working tree. When the turn changed test files of a suite that can run single files, starts one background `bbyu flake hunt` of them within `flake.hook_budget_s` (60 s); classed flakes come with the next prompt, at most three lines, each with the class, the repro id and the fix. Above `ab.max_load`, or while another bbyu process holds the suite, no hunt starts and the next prompt says why in one line |

The hook is report-only and always exits 0. Blocking belongs to `bbyu check --new` in a gate.

| Harness | `bbyu harness install …` writes |
|---|---|
| `claude` | `.claude/settings.local.json` hooks (exec form), a `.mcp.json` entry, `.claude/rules/bbyu.md`. Or install the plugin: `claude plugin marketplace add <bbyu dir>`, then `/plugin install bbyu@bobsyouruncle` |
| `codex` | `.codex/hooks.json`, the MCP server in `.codex/config.toml`, an `AGENTS.md` section. Trust the hooks once with `/hooks` |
| `opencode` | A plugin under `.opencode/plugins/bbyu/` |
| `grok` | `.grok/hooks/bbyu.json`, `.grok/rules/bbyu.md`, the MCP server in `.grok/config.toml`. Trust the folder with `/hooks-trust` |
| `hooray` | Nothing by default. It prints how to enable the Claude plugin in HoorayHarness and the `bbyu check --new` line for `hooray.json` `verify.commands`; `--write` adds that line |

A local install (the default) adds its files to `.git/info/exclude` and never
edits a file git tracks. `--shared` writes the team files instead: for
example `.claude/settings.json` and a `CLAUDE.md` section. Installing twice
leaves the same files. `bbyu harness uninstall <harness>` takes out only what install
wrote, and a section two harnesses share stays until the last of them is
uninstalled. The payloads and envelopes, and the date each was checked against
the harness's documentation, are in `docs/HARNESSES.md`.

### `bbyu probe`

What each probe measures, what it cannot see, and how bbyu loads the ExUnit,
GdUnit4 and Playwright helpers without a change to the project are in
[docs/PROBES.md](docs/PROBES.md). In short:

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

### `bbyu quality claims`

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

### `bbyu suite advise`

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

### `bbyu suite ledger --json`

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

### `bbyu flake list`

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

#### Load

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

#### Container backend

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

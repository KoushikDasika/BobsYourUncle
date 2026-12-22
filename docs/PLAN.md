# BobsYourUncle (`bbyu`): research and plan (rev 1, 2026-12-20)

A test-suite evaluator for codebases where agents write most of the code and
most of the tests. It pairs with BobsMyUncle (`bmu`): bmu reports what an edit
did to the code, bbyu reports what it did to the tests.

Status: plan only. Nothing is implemented. Tickets are in beadwork (`bw ready`).
Reading list: [READING.md](READING.md).

## 1. Goal

CI time is the limit on how much agent-written code can land. The goal is test
suites that **run much faster at measurably the same quality**, and a tool that
proves both halves of that sentence for any change to a suite.

Three things follow:

1. **A quality fingerprint.** A set of measurements that stands for "what this
   suite catches". Two suites with the same fingerprint are the same quality.
2. **An A/B experiment.** Run suite A and suite B on the same code under the
   same conditions. Report the speed difference with a confidence interval and
   the fingerprint difference item by item.
3. **Guards.** Checks that run in the agent's loop so new tests arrive cheap,
   isolated and able to fail, and so nobody weakens a test to get green.

Non-goals for v0: generating tests, deleting tests automatically, a hosted
service, a web viewer.

Target users: Claude Code, Codex, OpenCode, Grok Build and HoorayHarness
sessions, plus CI. The tool must work in all of them (§8).

## 2. Pilot measurements (2026-12-20)

First taken by hand from existing logs; the table below is bbyu's own
measurement from the pilot (`byu-2ef.14`, [PILOT.md](PILOT.md)), which also
lists the hand-read numbers it replaces and why they differ.

| Suite | Size | Time | Where the time goes |
|---|---|---|---|
| hooray-harness, ExUnit | 5,040 tests (13 doctests) in 570 files, 75 excluded, every module `async: true` | 62.2 s wall on 20 cores (44 to 56 s in gate logs), 0 s sync; 1,228 s summed | Near the floor: 183 tests make half the summed time |
| hooray-harness, Playwright | 542 tests, 60 skipped per screen | 746 s of test time, 3.6 to 3.9 min wall on 4 workers | `theme.spec.js` is 337 tests and 524 s (70%). Its contrast family is 312 tests and 392 s (53%). Layout specs repeated on 5 screens are 32 titles and 121 s (16%) |
| Overdrive, GdUnit4 | 1,296 cases in 125 files | 2,577 s of case time on 8 Xvfb shards of 286 to 350 s, against 267 s planned | 41 cases (3%) take 50%, 131 (10%) take 80%, 779 (60%) finish within 0.1 s and total 12 s |
| Overdrive, web journeys | 3 journeys, one spec | 1.6 to 1.8, 2.3 to 2.4 and 2.5 to 2.9 min, run side by side | Journey two replays an attract demo, a resume and two full stages that GdUnit4 already asserts natively |

Other facts that shaped the plan:

- The harness already enforces most static guards as Credo checks:
  `TestAsyncCheck`, `NoGlobalStateInTests`, `NoApplicationPutEnvInTests`,
  `RamDirCheck`, `RamWriteCheck`, `LiteralSessionIdCheck`,
  `TestMapKeyAssertionCheck`, `TestsMirrorLibCheck`, `TestHelperAtBottomCheck`,
  plus stock `PassAsyncInTestCases` and LexCredo `NoProcessSleepInTests`. Its
  `test_helper.exs` refuses to start if any table holds a row no test wrote.
- The harness's Playwright tests each run in their own database transaction
  through `/sandbox`, against a fake LLM, on ports and a database claimed per
  run. `fullyParallel`, no retries, no `waitForTimeout`.
- Overdrive's `tests/unit` averages 2.24 s a case and `tests/integration`
  1.30 s. `tests/unit/backup_test.gd` is 27 cases and 279 s: each case replays
  whole boss fights, then repeats them for every gun.
- Overdrive needs one Xvfb and one XDG data directory per shard because
  `user://` saves would collide.
- Four of five games run Playwright with `workers: 1`. pixel-fill's spec has 8
  `waitForTimeout` calls and test timeouts of 600 and 900 s.
- Harness residue, as bbyu counts it: 47 test files read the wall clock (84
  calls), 40 shell out (107), 4 tests assert only a shape such as `{:ok, _}`
  (the hand count of 116 matches counted every such line, bbyu counts a test
  whose every assertion is one), none builds data in `setup_all`.

Conclusion: the harness is the clean baseline for guards. The time is in
repetition and misfiled tests, which only a ledger of measured cost can see.

Sample report files from both pilots are in `test/fixtures/pilot/`.

## 3. Terms

- **Suite**: one command that runs tests and writes a report (`unit`, `e2e`).
- **Variant**: a named alternative way to run a suite (other shard count, no
  display server, another isolation mode). Same tests, different runner.
- **Layer**: where a test is filed (`unit`, `integration`, `e2e`). Declared.
- **Size**: what a test was observed to need. Measured. Small: one process, no
  I/O, no display, within 100 ms. Medium: localhost only, sandboxed database,
  tmpfs, within 2 s. Large: a browser, a GPU, an export or a real service.
- **Mutant**: one small deliberate bug in non-test code.
- **Kill**: a test fails on a mutant. **Unique kill**: no cheaper test kills it.
- **Replay case**: a past bug fix. Reverting it must make the suite fail.
- **Claim**: one normalised line saying what behaviour a test protects.
- **Resource**: anything outside the test that it reads or writes: a table, a
  path, an env key, a named process, an autoload, a localStorage key, a host.
- **Arm**: one side of an A/B experiment: a git ref plus a suite variant.

## 4. The quality fingerprint and the A/B experiment

This is the centre of the tool. Everything else feeds it.

### 4.1 Fingerprint

For a suite on a fixed code tree:

| Axis | What it is | Kind |
|---|---|---|
| **K, kills** | The set of mutants the suite kills, from a frozen, seeded mutant set | Required |
| **R, replay** | The set of replay cases the suite fails on | Required once any case is recorded |
| **O, outcomes** | Pass, fail or skip for every test present in both arms | Required |
| **F, flakes** | Tests flaky in one arm: mixed outcomes across repetitions, a pass on a retry, or the flake record for the arm's tree | Required |
| **P, pollution** | Tests that leave state behind or depend on order | When probes are available |
| **L, lint** | Diagnostics from the project's own linter and formatter on test files | When a native source is configured |
| **C, claims** | Claims held by at least one test | Advisory, never decides a verdict |

Why K: mutant detection tracks real-fault detection independently of coverage
(Just et al. 2014), and coverage alone does not (Inozemtseva and Holmes 2014).
Score on subsuming mutants only, since redundant mutants inflate the number
(Papadakis et al. 2016). Why R as well: reduced suites missed up to 52% of real
failed builds, more than mutant metrics predicted (Shi et al. 2018).

### 4.2 Non-inferiority rule

Arm B has the same quality as arm A when all of these hold:

- `K_B ⊇ K_A`, apart from mutants a person waived with a reason;
- `R_B ⊇ R_A`. A case is caught when a test that passed on the unpatched
  tree fails with the fix reverted, or the run times out; a case whose patch
  no longer applies is `stale`, and one that applies but leaves the suite
  without a report is `error`. Neither counts, and both are listed. A loss
  is re-checked on A once, as for K;
- no test present in both arms changed outcome;
- `F_B ⊆ F_A`: B has no flaky test that A lacks (the old count `F_B ≤ F_A` passed a swap of one flaky test for another). A test both arms run, seen flaky in B only, is a loss when B fails it significantly more often than A, and leaves the verdict inconclusive otherwise (docs/FLAKINESS.md 10). F needs five repetitions per arm, and its line prints the detection floor for the repetitions run. `P_B ≤ P_A` where measured;
- arm B's test files add no diagnostic from the project's own linter or
  formatter, where one is configured. A faster suite that stopped being
  idiomatic is not the same quality.

A missing required axis makes the verdict `inconclusive`. bbyu never prints
"same quality" on outcomes alone.

### 4.3 Speed

- Each arm runs in its own clean git worktree.
- Repetitions are interleaved (A B B A …), at least 5 per arm.
- Record 1-minute load average, core count and commit for every repetition.
  Skip and retry a repetition that starts above `ab.max_load`.
- Report cold time (first run in a fresh worktree) apart from warm time. CI
  pays the cold one.
- Metrics per arm: median wall time, sum of per-test time, and CPU seconds
  where the platform gives them.
- Speed-up is `median(A) / median(B)` with a 95% bootstrap interval over
  paired repetitions. B is faster when the interval's lower bound clears
  `1 + ab.min_gain` (default 0.05).
- Also report time to first failure and APFD on the replay cases, so ordering
  changes are visible (Shopify's Test Budget work uses both). APFD follows
  Rothermel et al. 2001 over the cases each arm catches, with tests in report
  order; time to first failure is the summed test time up to the first catcher.

### 4.4 Verdict

`same-quality-faster`, `same-quality-not-faster`, `quality-lost` (with each
lost mutant and the arm-A test that killed it) or `inconclusive` (with the
missing axis or the noise that caused it). Exit code 0 only for the first.

### 4.5 What may differ between arms

Test files, test support, runner configuration and isolation strategy. Non-test
code must be identical, or the experiment is restricted to files that are.

### 4.6 Mutant cost

- A mutant set is frozen for a code tree hash and a seed. Default cap 200 per
  suite, stratified by file.
- A mutant runs only the tests mapped to its file, cheapest first, stopping at
  the first kill. That is enough for K.
- The full kill matrix (every test against every mutant) is a separate,
  sampled, nightly job. It feeds unique kills and the budget curve.
  `bbyu quality mutate --matrix [--sample N]` runs each mutant's mapped test files in
  one run with no early stop and stores a row per test that ran, under a
  `matrix:<tree>@<variant>` context kept apart from early-stop kills.
  Subsuming mutants are found by dynamic subsumption (classes of equal kill
  sets, minimal under strict subset); kills with no test to credit stay out of
  the classes. The greedy cover picks by marginal kills per second (ties: more
  new kills, then fewer seconds); the budget curve is the greedy prefix that
  fits each budget.
- Extreme mutants first: empty a function body or return a default
  (Niedermayr et al. 2016, Vera-Pérez et al. 2019).

## 5. Evals

Numbers computed from runs. Each test gets a ledger row; each suite a card.

| Eval | How | Kind |
|---|---|---|
| Cost | Wall p50 and p95, setup against body, rows inserted, processes and browsers started | Deterministic |
| Measured size | Observed I/O and time against the size limits in §3 | Deterministic |
| Isolation | State snapshot before and after; shuffled seeds; alone against in-suite; serial against parallel | Deterministic |
| Strength | Mutants killed in the code the test reaches; functions run without any kill | Deterministic |
| Uniqueness | Kills no cheaper test makes (greedy set cover by kills per second) | Deterministic |
| Cross-layer duplication | Same claim at two layers, confirmed by switching one off and re-running that claim's mutants | Semantic, then deterministic |
| Stability | Outcome variance across repetitions | Deterministic |
| Refactor tolerance | Behaviour-preserving edits must leave the test green | Deterministic |
| Fidelity | The test names what only its layer can see | Semantic |

Suite card: wall time per gate, parallel efficiency, share of time by measured
size, time concentration (share in the slowest 1% and 5%), generated-test
groups, mutation score on changed lines, dead-weight seconds (time in tests
that add no kill to the greedy cover; advisory, §4.6), confirmed duplicates,
polluters, flake count, and the budget curve (kill score kept at 25%, 50% and 75% of the time).

Verdict on a change (`bbyu change diff <ref>`): seconds added per gate; whether each
new test kills a mutant in the changed code that no existing test kills;
changed lines whose mutants all survive; weakened tests; new shared state or
real I/O; new copies of a claim held at a cheaper layer.

As built in byu-2ef.9, `bbyu change diff [ref]` (default: the merge base with main,
else master) reports four parts and always exits 0; blocking belongs to
`bbyu check`. Seconds per suite come from the ledger: the median of the last 3
`suite` runs of each new, changed or deleted test, summed, with how many of
each were measured. New tier-0 findings are the lint diagnostics the change
adds (renamed files compared under their new path). Weakened events are below
in §6.1. Kills, when a mutant set covers a changed line, give each new test's
kills on those lines and how many of them no other test makes. Changed lines
whose mutants all survive, new shared state and cheaper-layer copies are left
to byu-2ef.6 and the tier-2 work.

## 6. Guards

A guard is a rule with a fix instruction. Findings have stable ids, a baseline
and an ack, exactly as in bmu. Only what got worse is reported.

### 6.0 Three kinds of check, and where inference stops

Every check declares its kind. The kind decides where it may run and whether
it may fail a gate.

| Kind | Needs | Runs in | May fail a gate |
|---|---|---|---|
| `static` | The source file and config. Nothing else | `bbyu lint`, every edit hook, pre-commit, CI | Yes |
| `measured` | A run report, a probe result or a mutant result in the store | `bbyu check`, turn end, nightly | Yes |
| `inferential` | A model, for a nomination only | Review, nightly, on request | Only after an experiment confirms it. Then it is a measured fact |

Static checks are a linter in the mould of Credo, ESLint and Biome. Same input,
same output, no model anywhere in the path. `inference: off` in config (the
default in CI) leaves bbyu fully deterministic, and nothing static or measured
changes when it is switched on.

**The static rule contract**

- A rule is a pure function: `(parsed file, rule options) → diagnostics`. No
  model, no network, no clock, no store, no other file unless the rule declares
  that it reads the project index (the import and `preload` graph).
- Metadata per rule: id, category (`isolation`, `determinism`, `oracle`,
  `cost`, `layer`), languages, default severity, one-line rationale, docs
  anchor.
- A diagnostic has rule id, file, range, a message that says what is wrong, and
  a `fix` sentence that tells an agent what to do instead.
- Config as in ESLint: `rules: { sleep: error, wall-clock: [warn, { allow: [...] }] }`,
  presets `recommended` and `strict`, overrides by glob.
- Suppression in the source: `bbyu:allow <rule> <reason>` on the line or the
  line above, in the language's comment syntax. The reason is required. A
  suppression that suppresses nothing is itself a diagnostic.
- Rule tests in the RuleTester style: each rule has `valid` and `invalid`
  snippets per language with the expected rule id, line and message. Rule docs
  are generated from those cases.
- `bbyu lint [paths] [--changed] [--stdin --stdin-filename F] [--format text|json|sarif|github]`.
  Exit 1 on an error-level diagnostic. It needs no store and no prior run.
- Budget: 50 ms a file warm, a few seconds for either pilot repo.

`bbyu finding scan` is `bbyu lint` plus the store: stable ids, baseline, ack, and "new
since baseline".

**Idiomatic per ecosystem.** bbyu moves tests toward what a maintainer of that
ecosystem would write. A rule id is shared across stacks; everything else is
per language.

- Detection, message and `fix` are written per language. The `fix` names the
  native construct (section 13.7), never a bbyu helper and never a pattern
  borrowed from another stack.
- bbyu adds nothing to a project's test runtime. No test imports a bbyu module.
  The ExUnit formatter shim and any probe helper load from outside the project
  and are never needed by a committed test.
- Valid snippets in the rule tests are the idiomatic form, and they pass the
  ecosystem's own formatter and linter where those are installed (`mix format`
  and Credo, the project's ESLint or Biome config, `gdformat` and `gdlint`).
- Rules follow the ecosystem's conventions instead of flattening them. ExUnit:
  `setup_all` that returns immutable data is fine. Playwright: a loop that
  emits tests is the documented way to parameterise. GdUnit4: `before()` and
  `after()` are the suite hooks.
- A project's own conventions win over the defaults. Allow-lists and
  `bbyu:allow` exist for that, and a mapped native rule replaces bbyu's.

**Native linters are sources, not rivals.** Where a project already runs a
linter, bbyu ingests its JSON and maps rule names to bbyu rule ids
(ticket `byu-2ef.16`). A mapped native rule switches off bbyu's own rule for
that id and language, so nothing is reported twice.

| Stack | Native source | Notes |
|---|---|---|
| Elixir | `mix credo --format json` | The harness's own checks, `jump_credo_checks`, Shampoo |
| JavaScript, TypeScript | ESLint JSON, Biome's JSON reporter | `eslint-plugin-playwright` already has `no-wait-for-timeout`, `expect-expect` and `no-skipped-test`. Biome 2 takes project rules as GritQL plugins |
| GDScript | None | gdtoolkit's `gdlint` has a fixed rule set; gdstyle and gdck keep rules in a built-in registry. bbyu's own rules are the only route |

As built (`byu-2ef.16`):

- "Covered" means the files the report names plus the project files the
  source's `files` globs select, by default every file in the tool's language
  under its `cwd`. Credo and Biome list only files with issues, so the report
  alone would leave bbyu's rule on for clean files and report nothing twice
  only by luck.
- A mapped native check replaces bbyu's even when it is narrower (Credo's
  `TestMapKeyAssertionCheck` sees less than `weak-assert`). The map belongs to
  the project; it decides which check speaks for an id.
- Biome's `--reporter=json` is experimental and undocumented. Its shape comes
  from `crates/biome_cli/src/reporter/json.rs`: `diagnostics[]` with
  `category`, `message` and `location {path, start, end}`, 1-based, alongside
  summary members. A diagnostic with no file (an internal error) is skipped.
- `skipped` (6.1) is a bbyu rule in all three stacks, so bbyu's own check
  covers a Playwright file when ESLint fails.
- L (4.1) runs every source with a `run` command in both trees on the test
  files that differ: the suite's `tests` globs and test-support files,
  whatever their language. `{files}` and `{file}` in a command become those
  paths. All native diagnostics count on L, mapped or not, because L asks
  whether the project's own linter got worse. Diagnostics match on file,
  source, rule and message, never line. A source configured without `run`, or
  one that fails, leaves L unmeasured, which makes `bbyu ab` inconclusive. The
  command runs in each arm's worktree, so a linter that needs compiled deps
  (Credo in a fresh worktree) needs them there, or a `run` that points at them.
- From the pilot (`byu-2ef.14`): a tool's output can carry other lines
  before the report (`mix` compiling, a logger line with `[debug]`), so the
  report is the first line starting with `{` or `[` from which the rest
  parses. `{files}` in a source's command becomes the files it covers, in
  `bbyu finding scan` as in the L axis.

### 6.1 Tier 0: static, milliseconds

All of these are `static`.

| Rule id | ExUnit | GdUnit4 | Playwright |
|---|---|---|---|
| `serial-only` | module not `async: true` | suite needs a fixed order or shard | `workers: 1`, serial mode |
| `global-state` | `Application.put_env`, `System.put_env`, `:persistent_term`, named ETS, `Process.register`, global Mox mode | unrestored writes to autoloads, static vars, `Engine.time_scale`, `InputMap`, `ProjectSettings`; mutating a `load()`ed Resource (Godot caches and shares it) | shared `storageState`, writes outside the test's context |
| `sleep` | `Process.sleep`, `:timer.sleep` | `create_timer`, `await_millis`, `OS.delay_*` | `waitForTimeout`, bare `setTimeout` waits |
| `wall-clock` | `DateTime.utc_now`, `System.os_time` and friends (monotonic clocks are fine: they measure, they do not decide) | `Time.get_unix_*`, `Time.get_datetime_*` (ticks are monotonic and fine) | `Date.now()`, `new Date()` without `page.clock`; not inside a template string, where it only makes a unique name |
| `unseeded-random` | `:rand`, `Enum.random` without a seed | `randi`, `randf`, RNG without a seed | `Math.random` |
| `fs-outside-tmp` | `File.*` writes outside the test's temp helper | `user://`, `FileAccess`, `DirAccess` writes | writes outside `testInfo.outputDir` |
| `network`, `subprocess` | HTTP calls to a literal remote host, `System.cmd`, `Port.open` | `HTTPRequest`, `OS.execute` | requests to a literal host off 127.0.0.1; a computed URL is not reported, since it is almost always the local server |
| `shared-setup` | `setup_all` that builds data, shared sandbox mode, seeds | suite-level `before()` that builds state | `beforeAll` that builds state |
| `no-assert`, `weak-assert` | no assertion; only `assert {:ok, _} =` | no `assert_*`; print-only checks | no `expect`; screenshot only |
| `generated-count` | parameterised cases per module | loops over stage × gun inside one case | loops that emit tests |
| `layer-reason` | not applicable | file in `tests/unit` loads a scene | spec lacks a `// Browser: <reason>` line |
| `skipped` | `@tag :skip`, `@moduletag :skip`, `@describetag :skip` | a `skip_`-prefixed case, `do_skip = true` | `test.skip`, `test.fixme` and `test.only` with no condition |
| `float-equality` | `==` in an assertion where a side is float arithmetic: `/`, or an operand with a fraction other than a power of two; `Float.round` sides are exact | `assert_float(...).is_equal(...)` with float arithmetic on either side | `toBe`, `toEqual` with float arithmetic on either side |
| `unordered-assert` | a list literal compared with `Map.keys`, `Map.values`, `MapSet.to_list`, `File.ls`, `Enum.to_list` of a map, or `Repo.all` on a query the test shows in full with no `order_by`; silent when either side is sorted | an array literal compared with names a `get_next()` loop collected (`get_files()` and `get_directories()` are sorted) | an array literal compared with a `readdir` listing that is not sorted |
| `fixed-port` | `port: n` in a call or child spec, `:gen_tcp.listen(n)`, a localhost URL handed to an HTTP or socket client; ports below 1024 and port 0 are left alone | `listen(n)`, `create_server(n)`, `connect_to_host(host, n)`, a localhost URL handed to `connect_to_url` | `listen(n)`, `port: n` in a call, a localhost URL handed to `goto`, a request or `fetch` |
| `tight-timeout` | `assert_receive` deadline below `min_ms` (100) | `await_signal_on`, a scene runner's `await_signal`, `wait_until` deadline below `min_ms` (100) | `timeout:` or `setTimeout` below `min_ms` (1000); `0` turns a timeout off and is left alone |
| `racy-assert` | `assert_received` in the statement after a cast, a send to another process or a task start; `Process.alive?` in the statement after an asynchronous stop | an assertion on a node in the same frame as its `queue_free`, `call_deferred` or `set_deferred` | `expect(await locator.isVisible())` and other one-shot reads, a missing `await` on a web-first assertion or action, `networkidle`, `force: true` |
| `weakened` (diff) | assertion removed or loosened, skip or exclude tag added, timeout or retries raised, test deleted while its code stays, expected value changed in the same commit as the code |||

Prior art to reuse or port before writing rules: the harness's own checks in
`priv/practices/elixir/credo/`, `jump_credo_checks` (VacuousTest,
WeakAssertion, TestHasNoAssertions), Shampoo, tsDetect's 19 smells, and
pytest-test-categories for size enforcement.

Also static, from the project index: `layer-import`, a config-driven list of
modules a layer may not import (a unit test that aliases the Repo, loads a
scene or imports the browser driver). It works like ESLint's
`no-restricted-imports`.

And `change-detector` (byu-2ef.12): an exact-value assertion whose expected
literal is a copy of a constant in the code under test, such as
`assert_float(ride.speed).is_equal(30.0)` beside `const CRUISE_SPEED := 30.0`.
The index holds each code file's literal constants; Elixir modules are reached
by the `lib/` layout and GDScript `class_name`s by the Godot project's scripts.
See 6.3 for the limits that keep it precise.

Two more rules guard suppressions, in every language's comment syntax:
`bbyu:allow <rule> <reason>` on the line or the line above silences one
diagnostic. Without a reason it silences nothing and reports `allow-reason`;
when it silences nothing, or names no rule, it reports `unused-allow`. Each
rule also takes an `allow` option, a list of globs where it is off.

`bbyu lint` is the ESLint-shaped front end (as built in byu-2ef.8):

- Presets: `recommended`, the default (levels in `docs/RULES.md`; `layer-reason` is off) and `strict`, where every rule is an error except the low-severity ones, which warn. Then come `rules:` and glob `overrides:`.
- Inputs: paths, `--changed` (since the merge base with main, plus untracked files) and `--stdin --stdin-filename`.
- Formats: `text`, `json` (byte-identical across runs), `sarif` 2.1.0 and `github`.
- Exit codes: 1 on any error-level diagnostic. Lint writes nothing; `.bbyu/` is touched only by `scan` and the commands that scan first (`findings`, `check`, `baseline`).
- Findings: a finding is one rule in one file. Its value is the number of diagnostics. An ack hides a finding until the value rises above the acked value.
- Grammars: JavaScript and TypeScript specs parse with the vendored tree-sitter grammars.

The flake-prone rules, as built in byu-2ef.21 (docs/FLAKINESS.md section 8). The first cut followed the ticket literally and was run on both pilots before it shipped; three detections were narrowed for precision:

- `float-equality` reports float arithmetic compared exactly, not a bare fractional literal. A stored or constant value read back (`spec.delay` is `0.16`, `Settings.get(...) == 0.9`) equals its literal exactly; a result the test computes again (`hull * 1.25`, `2 / 3`) is equal only while test and code compute it in the same order. The literal-only form gave 82 hits on Overdrive and 8 on hooray-harness, almost all data read back; the arithmetic form gives 10 and 5. Scaling by a power of two (`* 0.5`) is exact and is left alone.
- `unordered-assert` in GDScript reports names collected by a `get_next()` loop. The ticket named `DirAccess.get_files()` and `get_directories()`, but Godot documents both as sorted alphabetically; `get_next()` is the documented unordered listing. Elixir also covers `File.ls`, which its docs say is not sorted.
- `fixed-port` reports a port the test binds, and a localhost URL only where the test hands it to an HTTP or socket client or to navigation. Every one of the 84 first-cut hits on hooray-harness was a URL in data (expected redirect URIs, proxy settings, config values), and 22 were `127.0.0.1:1`, an address where nothing listens. Ports below 1024 need root to bind and are left alone.
- ExUnit `racy-assert` reports `assert_received` only in the statement after the hand-off, past other mailbox checks, and treats a send to a name bound to `self()` as a send to self. A function call in between may have produced the message synchronously. The first cut gave 47 on hooray-harness; every one read, in six files, was a message the call under test sent synchronously, through a callback or a name bound to `self()`.
- With these, the pilots show 14 diagnostics on hooray-harness (8 unordered, 5 float, 1 one-shot `count()` read) and 10 on Overdrive (all float formulas), and no fixed-port or tight-timeout.
- ESLint's `playwright/prefer-web-first-assertions`, `missing-playwright-await`, `no-networkidle` and `no-force-option` map to `racy-assert`; where ESLint covered a spec, bbyu's own `racy-assert` steps aside for it, so one `networkidle` wait is one diagnostic.

The `weakened` guard, as built in byu-2ef.9 (`src/rules/weakened.ts`, pure like the rules):

- Cases are matched by name, then as renames: the same title under a renamed describe, the same body, the same checks on renamed variables, or a similar title sharing an assertion. A case that left one file and arrived in another moved.
- An assertion that disappears from one case and appears in another moved. A removed assertion is compared with an added one on the same subject (resolved through local assignments), in the same case or another. A new call to an asserting helper (`assert*`, `expect*`, `check*`, `verify*`, or a helper the project index knows asserts) covers a removed assertion.
- Strength is three levels: exact (`==`, `is_equal`, `toEqual`, keyed matchers with a value), partial (pattern with bindings, `=~`, comparisons, predicates, regex text matchers) and truthiness (`assert x`, `is_not_null`, `toBeTruthy`, negated exact). A move to a lower level is `matcher-loosened`; a widened `is_between`, `assert_in_delta` or `toBeCloseTo` range is too. A move up is silent.
- Severity: assertion removed, matcher loosened, skip added and test deleted are high; timeout raised and expected changed are medium.
- Timeouts: a raise is always reported; a new limit only above the framework default (ExUnit test 60 s, `assert_receive` 100 ms; GdUnit4 case 300 s, `wait_until` 2 s; Playwright test 30 s, `expect` 5 s), and any retries above 0. GdUnit4 defaults come from its docs (test-case and assert-signal pages).
- Mapping a test file to code: Elixir by module name with aliases expanded; GDScript by `preload`/`load` paths and `class_name`, per Godot project, skipping `addons/`; JavaScript by relative imports. Test support files (Elixir `test/support`, GDScript under `tests/`, JS under `e2e/`, `tests/`, `__tests__/`) are followed, not reported.
- A deleted test is reported only when every file it maps to remains, or it maps to none. An expected literal that changes is reported only when the code it maps to changed in the same diff.
- Excludes: an ExUnit tag in `ExUnit.start/configure(exclude:)` (or a suite's `test_helper.exs`), Playwright `testIgnore` and `grepInvert` count as skips. A mark set on a whole file is reported once per case that inherits it, or once for the file when none does.

### 6.2 Tier 1: runtime, background

All of these are `measured`. They are deterministic given the stored reports.

| Rule id | Probe |
|---|---|
| `misfiled-size`, `budget`, `slow-regression` | The ledger: measured size against declared layer; a new test in the slowest 1%; a test that got 3× slower |
| `non-hermetic` | Run under `bwrap --unshare-net`, read-only root, tmpfs. A test that fails there needed the network or the disk |
| `polluter` | Snapshot before and after each test. BEAM: ETS tables, registered names, app env, persistent terms, process count, temp entries, committed rows. Godot: orphan nodes, autoload properties, `user://` entries, time scale, input map. Browser: storage left behind, requests off localhost |
| `order-dependent` | Several shuffled file orders (ExUnit also with `--seed`), then suspects alone, then bisection of the files before them. Victim and polluter (or brittle test and state-setter) named as in iFixFlakies |
| `contention` | CPU time over wall × workers; Postgres lock waits attributed to test pairs |
| `needs-display` | GdUnit4 suites that pass under `--headless` do not need Xvfb |
| `factory-cascade` | Rows inserted per test; top-level against total factory calls (TestProf's metric) |

### 6.3 Tier 2: semantic, then proven

The model nominates. An experiment convicts. A finding no experiment confirmed
is reported as unconfirmed at low severity, or not at all.

| Rule id | Nomination | Conviction |
|---|---|---|
| `duplicate-claim` | Two tests at different layers hold the same claim | Switch off the dearer one; the kill set on that claim's code is unchanged |
| `weak-oracle` | The test would pass if the behaviour broke | The model writes the bug the test's name promises to catch; the test stays green on it |
| `tests-the-double` | The asserted value came from the test's own stub | Removing the production call leaves the test green |
| `wrong-layer` | A scene or browser test asserts a pure rule | A core-level copy of the assertion kills the same mutants |
| `repeated-setup` | Several cases compute the same deterministic result | Identical input hashes across cases in one run |
| `change-detector` | The expected value copies the implementation's constant or formula | Static match of the literal or expression |

How each one is built (byu-2ef.12):

- `duplicate-claim`: the agent writes claims (`bbyu quality claims set`) and answers
  pair questions (`bbyu quality claims judge`); the pair's input hash leaves the model
  out, so a pair is judged once whichever model asks. Conviction runs the
  mutants on the union of both claims' code files with the dearer test
  switched off by the runner's filter flag; the whole suite runs, so a kill by
  any other test counts.
- `weak-oracle`: the explicit-list provider. The agent proposes one bug for
  one test; bbyu checks it applies, runs the test's file on the clean tree
  (the test must pass) and on the bug, and convicts at once.
- `repeated-setup` needs no model: `probe.memo` names the functions and
  `bbyu probe memo` records argument and result hashes per case, so the
  nomination and the conviction are one measurement.
- `change-detector` is the static rule (6.1): an exact-value assertion whose
  expected literal equals a constant (GDScript `const`, Elixir `@attr`,
  top-level JS `const`) in a code file the test imports. The index reaches
  Elixir modules by the `lib/` layout and GDScript `class_name`s in the Godot
  project. Numbers must be 10 or more (or carry two decimals) and the value
  under test must share a name word with the constant: on the pilots, equal
  small numbers with unrelated names were chance.
- `tests-the-double` and `wrong-layer` are not built yet.

Judging rules: yes or no questions with a written critique, pairwise where
possible, order randomised, validated against hand labels (§9).

### 6.4 Where inference is allowed

Only these steps call a model. Each has a deterministic step after it.

| Step | What the model does | What makes it safe |
|---|---|---|
| Claim extraction | Writes one line per test: given, when, observable | Cached by the test's source hash. Advisory axis only |
| Duplicate pairs | Embeds claims; answers "same behaviour, yes or no" for a pair | Kill sets with the dearer test off |
| `weak-oracle` | Writes the bug the test's name promises to catch | The test is run on that bug |
| `wrong-layer`, fidelity | Says whether a claim needs a browser or a scene | A lower-layer copy kills the same mutants |
| `tests-the-double` | Points at an assertion fed by the test's own stub | The production call is removed and the test rerun |
| Equivalent mutants | Says a surviving mutant cannot change behaviour | A person waives it with a reason |
| Replay mining | Ranks commits as likely bug fixes | Reverting the fix must make a test fail |

Rules for all of them:

- A nomination is stored with the model, prompt version and input hash. The
  same input is never judged twice, so a rerun is reproducible.
- An unconfirmed nomination never reaches a gate and is hidden by default.
- The judge is scored against hand labels before its nominations are shown
  (§9), and again after any prompt or model change.
- Shrink this tier over time: a nomination that keeps recurring with the same
  syntactic shape is rewritten as a static rule. `change-detector` already is
  one where the expected value is a literal copy of a constant.

## 7. Architecture

### 7.1 Shape

TypeScript on Node 26, `node:sqlite`, tree-sitter WASM, vitest, pnpm. The
same stack as bmu, so the two read alike and could share code later. MITNC-1.0.

```
bin/bbyu.js
src/core/      model, config, findings, stats
src/store/     db.ts (SQLite schema and queries)
src/ingest/    junit.ts, playwright.ts, shard-times.ts, mutation.ts
src/runners/   suite runner, worktrees, ExUnit formatter shim
src/mutate/    mutant generation per language, kill runs
src/rules/     tier-0 rules per language
src/probes/    hermetic, order, pollution, display
src/claims/    claim store, embeddings, pair nomination
src/engine/    scan, baseline, diff, ab
src/cli/       main.ts, install.ts, hook.ts
src/mcp/       stdio MCP server
plugins/claude/   .claude-plugin/plugin.json, hooks/hooks.json, .mcp.json, skills/bbyu/SKILL.md
test/          vitest, with fixtures under test/fixtures/
```

### 7.2 Store

One SQLite file at `.bbyu/bbyu.db`, git-ignored. Tables: `tests`, `runs`,
`results` (test × run: status, duration, attempt), `mutant_sets`, `mutants`,
`kills`, `replay_cases`, `replay_results`, `resources`, `touches`, `claims`
(with an `embedding` BLOB and the `embedding_model` that made it), `nominations`
(model, prompt version, input hash, answer, critique), `convictions` (the
experiment that confirmed or dropped a nomination: its id is the one a confirmed
finding cites), `findings`, `acks`, `baselines`, `experiments`,
`experiment_reps`, `probes`.

Vectors live in `claims.embedding`. Similarity is brute-force cosine in
process: a few thousand claims compare in milliseconds. Add the `sqlite-vec`
extension only if that stops being true.

Embeddings come from any OpenAI-compatible `/v1/embeddings` endpoint named in
config (a local llama-server works). With none configured, pair nomination
falls back to token-set similarity over claims.

### 7.3 Config

`bbyu.config.yaml` (or `.bbyu/config.yaml`), written by `bbyu repo init`:

```yaml
suites:
  unit:
    runner: gdunit4            # exunit | gdunit4 | playwright | command
    cwd: games/overdrive/game
    run: "tests/run_parallel.sh -r {report_dir}"
    report: "{report_dir}/results.xml"
    format: junit
    tests: ["tests/unit/**/*_test.gd", "tests/integration/**/*_test.gd"]
    code: ["scripts/**/*.gd"]
    layers: { unit: "tests/unit/**", integration: "tests/integration/**" }
    run_files: "tests/run_parallel.sh -r {report_dir} {files:-a res://%}"  # for kill runs
    # run_except: "… --skip {tests:%t}"   # a `command` suite without some tests (claims convict);
    #                                      # exunit, gdunit4 and playwright use their own filter flag
    # mutants: mutants.json      # explicit list instead of the GDScript mutator
    variants:
      headless: { run: "tests/run_parallel.sh --headless -r {report_dir}" }
  e2e:
    runner: playwright
    cwd: games/overdrive/game
    run: "npx playwright test --config e2e/playwright.config.js --reporter=json"
    format: playwright-json
budgets: { small_ms: 100, medium_ms: 2000, top_percent: 1, slow_factor: 3 }
ab: { reps: 5, max_load: 4.0, min_gain: 0.05 }
mutate: { cap: 200, seed: 1, workers: 2, map: { "data/table.json": ["tests/unit/table_test.gd"] } }
embeddings: { url: "http://127.0.0.1:8080/v1/embeddings", model: "…" }
inference: off               # on: the claim tools run (PLAN 6.4)
claims: { threshold: 0.85, token_threshold: 0.5 }   # pair similarity, embeddings or token overlap
probe: { memo: ["scripts/catalog.gd:picture"] }     # functions the repeated-setup probe records
```

### 7.4 Ingest formats

- JUnit XML: GdUnit4 `results.xml`, ExUnit through a formatter shim, anything
  else that writes it.
- Playwright JSON reporter, and the `list` reporter's log as a fallback.
- `tests/shard_times.txt` (`<suite path>:<case> <seconds>`).
- Stryker's mutation-testing-report-schema for kills. It carries `killedBy`
  and `coveredBy` per mutant, so it is also the kill-matrix interchange.

ExUnit has no JUnit output without a dependency. The shim is a formatter file
bbyu owns, loaded with `elixir -r <shim> -S mix test --formatter Bbyu.Formatter
--formatter ExUnit.CLIFormatter`. No change to the project.

### 7.5 Mutation engines

- Elixir: ingest Muex (`--coverage-guided`, `--since <ref>`). Do not build one.
- JavaScript and TypeScript: ingest Stryker.
- GDScript: none exists, so bbyu ships a small one. Extreme mutants first
  (replace a function body with `pass` or a typed default). Use
  tree-sitter-gdscript if a WASM build is available; a line-based function
  finder is an acceptable fallback, since GDScript is indentation-scoped.
- Test mapping for GDScript is static: tests `preload` the scripts they use.

### 7.6 CLI

Grouped under nine nouns since byu-2ef.37 (section 15); `bbyu help --all`
prints every command and `src/cli/commands.ts` declares them.

```
bbyu repo triage | init | doctor | status
bbyu change check [--new] [--json] | diff [ref] | ab --suite S [--a ref[@variant]] [--b ref[@variant]] [--reps N] [--flake-reps N] [--json]
bbyu suite run <suite> [--variant V] [--reps N] | ingest <report> --suite S --format F | sample | ledger | advise
bbyu quality mutate [--suite S] [--since ref] [--cap N] [--matrix] | replay add|list|suggest|run | claims pending|set|pairs|judge|convict|weak-oracle|nominations
bbyu flake list | hunt | repro <id> | verify <id> | nominate <id>
bbyu probe hardware|hermetic|order|pollution|display|memo [--suite S] [--json]   (docs/PROBES.md)
bbyu finding lint [paths] | scan | list [--new] [--unconfirmed] | explain <id> | ack <id> <reason> | baseline
bbyu gap list | add | dismiss | report | selftest
bbyu harness prime | hook <event> --harness <name> | install <name> | uninstall <name> | mcp
bbyu triage | check | ab | lint                     (the four shortcuts)
```

## 8. Harnesses and the feature lifecycle

### 8.1 One contract, thin adapters

`bbyu harness hook <session-start|post-tool|prompt-submit|turn-end> --harness <name>`
reads the harness's JSON on stdin and prints that harness's envelope. All
logic stays in the CLI. `bbyu harness install <name>` writes the adapter.

| Harness | Adapter | Notes |
|---|---|---|
| Claude Code | Plugin: `hooks/hooks.json`, `.mcp.json`, skill. Or `bbyu harness install claude` into `.claude/settings.local.json` | Same events bmu uses |
| Codex | `.codex/hooks.json` (or `[hooks]` in `config.toml`), MCP entry, `AGENTS.md` section | Events include SessionStart, PreToolUse, PostToolUse, UserPromptSubmit, Stop. Project hooks load only once trusted (`/hooks`). Plugins may ship `hooks/hooks.json` |
| OpenCode | Plugin package under `.opencode/plugins/bbyu/` (`{ id, server }` with `tool.execute.after` and the system transform) | Not bmu's `setup(ctx)` shape, which the current release lacks; see §11 |
| Grok Build | `.grok/hooks/bbyu.json`, MCP entry, rules file | No documented context field; the rules file and MCP carry the guidance |
| HoorayHarness | The Claude plugin, loaded as is | `Agent.Skills.Plugins.Hooks` maps Claude-format hooks, including the exec form `"command": "bbyu", "args": [...]`. Add `bbyu check --new` to `hooray.json` `verify.commands` |
| Anything else, and CI | `AGENTS.md` section, `bbyu check`, `bbyu harness mcp` | Lowest common denominator |

As built in byu-2ef.10: session-start snapshots the working tree as a commit
object built through a scratch index (HEAD, the index and refs are untouched)
and prints the prime brief. post-tool runs only when the call changed a test or
support file, guards against that snapshot and prints at most three new notes.
When the guard passes 2 s, a detached `bbyu harness hook guard` finishes it and
prompt-submit delivers the notes. turn-end only snapshots. `docs/HARNESSES.md`
records each harness's payload and envelope.

Inferential work (writing claims, judging pairs) goes through MCP tools that
the host agent calls, so bbyu needs no model key of its own. A CI or nightly run
with no agent uses the configured OpenAI-compatible endpoint instead.

### 8.2 Hooks across one feature

| Moment | Harness step | bbyu |
|---|---|---|
| Ticket picked up | session start, harness `recall` | `bbyu harness prime`: suite card, budgets, and the tests that already cover the ticket's files. Baseline snapshot |
| Each edit | post-tool | Tier-0 rules on changed test files and the `weakened` guard. At most 3 lines |
| Turn end | stop | Run affected tests into the ledger in the background. Results arrive with the next prompt |
| Verify | harness `verify`, CI | `bbyu check --new`: exit 1 on new high findings |
| Review | harness `review` | `bbyu change diff <base>`: the verdict on the change. `bbyu ab` when the suite itself changed |
| E2E gate | harness e2e gate | Ingest the journey report. Budget and `layer-reason` |
| Merge, nightly | harness `finish` | Rebaseline. Nightly: kill matrix, shuffled runs, pollution, claims, budget curve |
| Retro | | A semantic finding that keeps recurring becomes a tier-0 rule |

Output rules, from what works for agents: one line per finding plus the fix,
deduplicated, never more than a few lines in band. Report only. Blocking is for
`bbyu check` in a gate.

As built in byu-2ef.22: at turn end the hook hunts the turn's changed test
files for flakes in the background (`flake.hook_budget_s`, 60 s) rather than
running affected tests into the ledger; classed flakes arrive with the next
prompt, at most three lines. `bbyu harness prime` adds the cause classes seen and the
open quarantines, `bbyu change diff` the hunt result per new or changed test, and
`bbyu suite advise` a `fix-flake` item per flake group (docs/PROBES.md).

## 9. Evals for bbyu itself

1. **Injected smells.** hooray-harness is the clean base. A script injects one
   fault at a time (flip a module to sync, add an `Application.put_env`, write
   outside the RAM directory, add a sleep, build data in `setup_all`, loosen an
   assertion, copy a LiveView test into a Playwright spec). Each is a labelled
   positive; the untouched suite is the negative set. Precision and recall per
   rule. `bbyu gap selftest` runs it.
2. **Judge calibration.** One to two hundred hand-labelled items from both
   pilots: pairs marked duplicate or distinct, tests marked strong or weak.
   True-positive and true-negative rates, tracked per prompt and model.
3. **Outcome.** Apply a plan on a branch and run `bbyu ab`: wall time falls, K
   on held-out mutants holds, R holds.
4. **Agents.** The same tickets with bbyu in the loop and without: seconds of
   test time added per ticket, unique kills added, weakened-test events.

Defences against gaming: mutants the agent never sees, the replay axis, the
`weakened` guard, and no automatic deletion.

As built in byu-2ef.13 ([docs/EVALS.md](EVALS.md)):

- **Injected smells.** `bbyu gap selftest --target <repo>` copies the target's
  git-listed source files to a temp directory, so the target is only read. It
  turns every injected rule on with no overrides and counts every diagnostic
  on the untouched copy as a false positive. It then plants one fault per
  rule per sampled file (40 by default), in the first suitable case, and lints
  each alone.
  - Eleven rules have injectors. generated-count, layer-reason, layer-import
    and change-detector do not: they depend on config or on the code under
    test, and their snippets in `src/rules/` cover them.
  - A rule whose precision is below 0.90 stays advisory.
  - On the pilots, recall was 1.00 for every rule on both. The precision lists
    are mostly real smells in the suites.
  - The runs found one rule bug, now fixed: `isPlaywright` took `node:test`
    files under `e2e/` for Playwright.
  - The copy-a-LiveView-test injection from item 1 is not built. It would
    need a two-file plant, and duplicate-claim is a nomination that `selftest
    judge` scores.
- **Judge calibration.** `bbyu gap selftest judge` scores the stored
  `duplicate-claim` and `weak-oracle` nominations against
  `eval/labels/pairs.jsonl`, as TPR and TNR per rule, model and prompt
  version. For weak-oracle, a test with a claim and no proposed bug counts as
  the judge saying strong. The label file ships empty, because labels need a
  person who has read the tests.

## 10. Decisions and the alternatives

| Decision | Alternatives rejected | Why |
|---|---|---|
| New repo, own CLI `bbyu` | A `bmu` subcommand | bmu belongs to someone else's repo; bbyu can read bmu's output when present |
| TypeScript, `node:sqlite` | Elixir, Python, Rust | Same stack as bmu, no native build, plugin and MCP patterns already proven there |
| SQLite with a vector column | ChromaDB | The ledger is relational. Chroma's in-process clients are Python only; its JS client needs a running server. A hook that fires after every edit cannot wait on one |
| Mutants plus replay as the quality proxy | Coverage, assertion counts | Research backs mutants; replay covers what they miss |
| Model nominates, experiment convicts | Trust the judge | A wrong finding costs an agent a wrong edit |
| Static checks are a linter with no model in the path | One LLM reviewer for everything | Repeatable, free to run on every edit, and testable with valid and invalid snippets |
| Own rule engine on tree-sitter, plus ingest of native linters | Rule packs written for Credo, ESLint and Biome only | One rule id across three stacks; GDScript has no extensible linter; existing Credo and ESLint rules still count |
| Host agent does inferential work over MCP | bbyu holds a model key | Works in every harness with no key management |
| Report only in session, gate in CI | Blocking hooks | bmu's rule; blocked agents route around the tool |
| Ingest Muex and Stryker | Own mutators for every language | Only GDScript lacks one |
| Never delete tests automatically | Auto-prune subsumed tests | Reduction studies show real failures missed |

## 11. Open questions (resolve in the ticket that meets them)

- ~~Does Muex report which tests killed each mutant, or only the count?~~
  Resolved in `byu-2ef.5` (Muex 0.13.2, hexdocs and changelog, December 2026).
  `mix muex --format json --output <file>` writes `summary` and `mutations`.
  Each mutation has `status` (killed, survived, invalid, timeout; the
  changelog adds no_coverage and equivalent), `mutator`, `description`,
  `location {file, line}`, `patch {before, after}` or null, `duration_ms`,
  `error` and `test_files`. There is no killed-by field: `test_files` is the
  set of files handed to `mix test`, and since 0.10.0 `error` holds the first
  ExUnit failure block as text. bbyu reads the killing test from that block
  (`N) test <name> (<Module>)` then `<file>:<line>`) and falls back to no
  link. Kill links from Muex are therefore one test per mutant at most, which
  is enough for K but understates redundancy for the kill matrix (`.6`).
- ~~Is there a prebuilt tree-sitter-gdscript WASM that web-tree-sitter 0.27
  loads?~~ Resolved in `byu-2ef.5`: no. The npm package (6.1.0) ships only
  native sources and the GitHub release has no assets. bbyu builds it once from
  the 6.1.0 source with `npx tree-sitter-cli@0.26 build --wasm` (ABI 14) and
  commits `grammars/tree-sitter-gdscript.wasm`; it loads in web-tree-sitter
  0.27 and parses the fixtures without error nodes. Rebuilding needs network
  for wasi-sdk, not a native toolchain, so the package still has no native
  build step.
- ~~Exact stdin payloads and context-injection envelopes for Codex and
  OpenCode.~~ Resolved in `byu-2ef.10` (2026-12-20); `docs/HARNESSES.md` has
  the per-harness record. Codex (docs, plus the JSON schemas built into
  codex-cli 0.179.0): snake_case stdin with `tool_name`, `tool_input` and
  `tool_response`; file edits arrive as `apply_patch` with the patch text in
  `tool_input.command`; context goes in `hookSpecificOutput.additionalContext`
  on PostToolUse, SessionStart and UserPromptSubmit; Stop takes JSON only, so
  bbyu prints nothing there. OpenCode: the docs pages do not describe the
  plugin API, so the shape comes from the `@opencode-ai/plugin` 1.18 type
  definitions, and the opencode 1.18.32 binary was checked to trigger the same
  hooks: a module `{ id, server }` whose hooks include `tool.execute.after`
  (append the note to the tool's output) and
  `experimental.chat.system.transform`. bmu's `setup(ctx)` shape with
  `ctx.tool.hook` is not in that release, so bbyu does not copy it. Grok's
  Terminal UI docs give camelCase stdin (`toolName`, `toolInput`) but document
  no context field, so in-band delivery to Grok is best effort.
- Per-test coverage on the BEAM with async tests: function-level call tracing
  per test process is the likely route. Not needed before the kill matrix.
- Which GdUnit4 suites pass under `--headless`. The existing note says to run
  Hooray Godot tests on Xvfb; `bbyu probe display` measures it per file and
  shard (byu-2ef.11). The Overdrive answer comes with the pilot report.
- How to snapshot Godot global state cheaply between cases. Resolved
  (byu-2ef.11): a GdUnit4 test session hook (`GdUnitTestSessionHook`, since
  5.1) gets `TESTCASE_BEFORE` and `TESTCASE_AFTER` through
  `session.test_event`, synchronously, and `session.find_test_by_id` names the
  case. Hooks are project settings (`gdunit4/hooks/session_hooks`, a typed
  `Dictionary[String, bool]`), so the probe registers one in an `override.cfg`
  inside a scratch worktree. Checked against gdUnit4 6.2.3 on Godot 4.7.2.
- ExUnit formatter events arrive by cast, after later tests may have run, so a
  formatter cannot credit state to the test that changed it. The shim records
  where a resource first appeared and the probe bisects the tests from there
  with `mix test file:line`. `--seed` shuffles tests within a module only;
  module order follows the parallel load of test files (checked in Elixir
  1.20.2 `ExUnit.Runner`).

## 12. Phases and tickets

Epic `byu-2ef`. `bw show byu-2ef` lists the children and what blocks what.

| Phase | Ticket |
|---|---|
| Scaffold, store, config | `byu-2ef.1` |
| Ledger: ingest and report | `byu-2ef.2` |
| Suite runner | `byu-2ef.3` |
| A/B experiment, speed and outcome axes | `byu-2ef.4` |
| Mutants and the K axis | `byu-2ef.5` |
| Kill matrix, unique kills, budget curve | `byu-2ef.6` |
| Replay and the R axis | `byu-2ef.7` |
| Tier-0 rules, findings, baseline, check | `byu-2ef.8` |
| `bbyu change diff` and the weakened-test guard | `byu-2ef.9` |
| Harness adapters and MCP | `byu-2ef.10` |
| Runtime probes | `byu-2ef.11` |
| Claims and semantic nominations | `byu-2ef.12` |
| Self-evals | `byu-2ef.13` |
| Pilot report on both repos | `byu-2ef.14` |
| `bbyu suite advise`: hot spots to strategies (section 13) | `byu-2ef.15` |
| Native linter ingest: Credo, ESLint, Biome | `byu-2ef.16` |
| Rename the CLI to `bbyu` | `byu-2ef.17` |
| Flake record: history, fingerprints, clusters (`docs/FLAKINESS.md`) | `byu-2ef.18` |
| Flake hunt: perturbations, cause class, repro | `byu-2ef.19` |
| Flake verify, quarantine, F as a set rule | `byu-2ef.20` |
| Static rules for flake-prone test code | `byu-2ef.21` |
| Flake hunt in hooks, prime and advise | `byu-2ef.22` |
| Pilot flake baseline | `byu-2ef.23` |
| Load tracking and correlation with flakes (`docs/FLAKINESS.md` 14) | `byu-2ef.31` |
| Reduced-hardware profiles and the sweep | `byu-2ef.32` |
| Container backend for hardware profiles (`docs/FLAKINESS.md` 14.5) | `byu-2ef.33` |
| Gap record: what bbyu could not handle (section 14) | `byu-2ef.34` |
| `bbyu triage`: first contact with a new repository | `byu-2ef.35` |
| `bbyu gap report`: standard issue and issue forms | `byu-2ef.36` |
| Group the CLI under nine nouns (section 15) | `byu-2ef.37` |
| The plugin brings its own bbyu: launcher, release binaries, mise install | `byu-2ef.39` |

Two tracks can run side by side after `.1`: the experiment track
(`.2` → `.3` → `.4` → `.5`) and the guard track (`.8` → `.9`, `.10`).

## 13. Strategy playbook

The strategies bbyu recommends, in the order to try them. Each one is an A/B
experiment: arm A is today, arm B applies the strategy, and it ships only on
`same-quality-faster`. `bbyu suite advise` (ticket `byu-2ef.15`) maps ledger hot spots
to these ids and prints the `bbyu ab` command for each.

As built in byu-2ef.15:

- **Where the catalogue lives.** It is `src/core/strategies.ts`. Each
  instruction draws on its PLAN 13.7 row from `src/rules/idioms.ts`. Three
  rows were added there: start from a state, select and reorder, and split
  across machines. One row is new to the playbook: start only what is needed,
  for `lean-process`.
- **Detectors.** Eight detectors read the ledger and the confirmed open
  findings: compute-once, collapse-matrix, push-down, isolate-parallel,
  no-wait, lean-process, shard-by-time and drop-dead-weight. The rest of the
  catalogue (in-memory, warm-ci, snapshot-start, thin-setup and class 3) has
  no detector yet.
- **Axes.** Each item lists its class's axes plus what `bbyu ab` itself
  requires: K always, and R once replay cases exist. A class 1 item therefore
  names K, even though class 1 is safe by construction. That keeps the rule
  that no verdict says "same quality" without K.
- **P.** There is no `bbyu ab` axis for P yet. Advice tells the user to run
  `bbyu probe pollution` on each arm.
- **Pilot fixtures.** compute-once ranks `backup_test.gd` first at 335 s
  (18%). collapse-matrix finds the theme × page family at 184 s (43.2%) and
  the five-project layout repeat at 96.5 s (22.6%).

### 13.1 Three risk classes

| Class | What changes | What could be lost | Proof needed |
|---|---|---|---|
| 1. Same tests, cheaper execution | How and where the tests run | Nothing by construction. Hidden order dependence may surface | O, F and P |
| 2. Same claims, fewer executions | Tests are memoised, merged, moved down a layer or cut from a matrix | A bug only the removed execution caught | K and R as well |
| 3. Fewer tests per run | The suite is intact; a run picks a subset | A failing test that was not picked | Miss rate against the full run, which stays at merge |

Work down the classes. Class 1 costs no quality and usually unlocks the rest.
Before any of it, read the ledger: time is concentrated (2% of Overdrive's
cases take half its time), so the first fixes are a handful of tests.

### 13.2 Class 1: same tests, cheaper execution

| Id | Strategy | Pilot target |
|---|---|---|
| `isolate-parallel` | Each test owns its state: a transaction per test, unique factory data, a tmp dir per test, no globals. Then raise workers to the core count and remove serial-only configs | 4 of 5 game Playwright configs run `workers: 1`. The harness is already there |
| `in-memory` | tmpfs for files. An injected in-memory store in place of `user://`. Postgres for tests on tmpfs or with `fsync`, `synchronous_commit` and `full_page_writes` off. Fakes at the network boundary | `user://` and `FileAccess` in 14 GdUnit files; every shard needs its own XDG directory because of them |
| `no-wait` | Replace sleeps and wall-clock waits with an awaited signal or a stepped clock. Games advance fixed ticks | pixel-fill: 8 `waitForTimeout`, timeouts of 600 and 900 s |
| `lean-process` | Start only what the test needs: no scene tree or app boot for pure logic, no Xvfb for suites that pass under `--headless`, one browser with a new context per test, one web export per run | Every GdUnit shard starts an Xvfb today |
| `shard-by-time` | Balance shards on measured time, longest first. Split a file that outgrows a shard | Overdrive already does this. Planned 267 s a shard, measured 394 s wall: untimed cases or contention |
| `warm-ci` | Cache compile output, dependencies, Godot's import cache and browsers. Report cold and warm time apart | Not measured yet |

### 13.3 Class 2: same claims, fewer executions

| Id | Strategy | Pilot target |
|---|---|---|
| `compute-once` | A deterministic, expensive result is computed once per distinct input and shared read-only. Each case asserts one property against it | 22 Overdrive cases replay whole rides and take half the suite. `backup_test.gd`: 27 cases, 336 s |
| `snapshot-start` | Start from a seeded state instead of replaying to it: a saved game, a savepoint at the boss gate, a factory-built record | Overdrive journey 2 replays two full stages |
| `collapse-matrix` | Replace a full cross product with its distinct equivalence classes, or a pairwise cover | Harness theme × page contrast: 240 tests, 43% of e2e time. Layout × 5 screens: 24% |
| `push-down` | Hold each claim at the cheapest layer that can observe it. The dearer layer keeps only what it alone can see | Overdrive journeys against `attract_test.gd`, `resume_test.gd`, `touch_controls_test.gd`. Scene-loading simulations filed under `tests/unit` |
| `thin-setup` | Build structs, not rows, where the database is not the subject. No association cascades. The smallest input that shows the behaviour | Count rows inserted per test in the harness (30 files use factories) |
| `drop-dead-weight` | A test with no unique kill and no replay catch is proposed for merge or deletion. A person approves | Needs the kill matrix |

`compute-once` is not shared state. The value is immutable and keyed by its
inputs: plain data on the BEAM, `make_read_only()` arrays and dictionaries in
Godot 4. A `setup_all` that computes a value is fine; one that inserts rows or
writes ETS is the `shared-setup` finding.

### 13.4 Class 3: fewer tests per run

| Id | Strategy | Notes |
|---|---|---|
| `select` | Run the tests a change can affect | `mix test --stale`; Playwright `--only-changed`; for GDScript the static `preload` graph. Full suite at merge and nightly. Track every miss |
| `result-cache` | Key a hermetic test's result by the hash of the files it loads, and skip on a hit | Only for tests the hermetic probe has cleared. Overdrive's balance cases depend on `scripts/core` and the balance tables |
| `order` | Last-failed first, then highest kills per second. Stop at the first failure in the inner loop | Scored by time to first failure and APFD on the replay cases |
| `budget-tier` | A budget in seconds per gate. Small tests in the inner loop, medium at the pull request, large and soak tests nightly. Tests move by measured size | Budget seconds and claims. A cap on count was met by growing one spec to 1,921 lines |

### 13.5 Holding the gain

Speed decays as agents add tests. These keep it:

- A new test must kill a mutant in the changed code that no existing test kills.
- The `weakened` guard on every diff.
- A size limit per test and a second budget per layer, checked at the gate.
- `bbyu harness prime` shows the agent which tests already cover the files it is about
  to touch, before it writes more.
- New tests run without blocking until they have passed a set number of runs
  (Riot's staging set).
- No retries. A retry hides the flake that the F axis should count.

### 13.6 What not to do

- Retries or longer timeouts to get a green run.
- Deleting tests because coverage overlaps. Use kills and replay.
- Mocking the database for speed. A real database inside a rolled-back
  transaction is fast enough and keeps fidelity (about 4,900 Go tests in about
  23 s in Brandur Leach's write-up).
- Shared mutable fixtures for speed. Share immutable results instead.
- A cap on the number of tests or files. Cap seconds.

### 13.7 The idiomatic form on each stack

A strategy is applied in the idiom of the stack it lands on. `bbyu suite advise` and
every `fix` sentence draw from this table (`src/rules/idioms.ts`).

| Need | ExUnit | GdUnit4 | Playwright |
|---|---|---|---|
| Parallel-safe test | `use ExUnit.Case, async: true`; `Ecto.Adapters.SQL.Sandbox` checkout in `setup` | Suites independent of order; shards are processes | `fullyParallel`, a fresh context per test, state through fixtures (`test.extend`) |
| Per-test data | ExMachina `build` and `insert` with sequences | A builder function that returns fresh objects; `auto_free()` | A test-scoped fixture; `addInitScript` for a seeded save |
| Temp files | `@tag :tmp_dir` | `create_temp_dir()`, `clean_temp_dir()` | `testInfo.outputPath()` |
| Wait for something | `assert_receive`, `start_supervised!` | `await_signal_on`, `simulate_frames`, the scene runner | Web-first assertions (`await expect(locator)...`), `expect.poll` |
| Control time | Inject the clock; pass time in | Fixed ticks through the scene runner | `page.clock` |
| Fake a boundary | Mox or Hammox behind a behaviour | `mock()` and `spy()`; an injected store | `page.route` |
| Compute once | `setup_all` returning immutable data into the context | `before()` filling a read-only array or dictionary | A worker-scoped fixture |
| Parameterise | `parameterize:` on the case, or a `for` over data at compile time | `test_parameters` on the case | A loop that emits `test(...)`, or projects |
| Start from a state | A factory with the state built in | A Resource file with the state built in, loaded with `ResourceLoader.load` | `storageState`, `addInitScript` |
| Start only what is needed | A plain `ExUnit.Case` for pure logic, no endpoint, Repo or app boot | `--headless` for suites that need no display | One browser per worker, a fresh `browser.newContext()` per test |
| Select and reorder | `mix test --stale`, `--failed`, `--slowest` | The static `preload` graph (bbyu) | `--only-changed`, `--last-failed` |
| Split across machines | `--partitions` with `MIX_TEST_PARTITION` | The project's shard script | `--shard=i/n` |
| Replayable randomness (never a hard-coded seed: it checks the same values on every run) | `:rand` as it is: ExUnit seeds it per test from the run's `--seed` | A `RandomNumberGenerator` whose `seed` comes from the run and is shown on failure | Derive values from `testInfo.testId` |
| Check the outcome | `assert`, `assert_receive`, a literal pattern match | `assert_that()` and the typed `assert_*` | `await expect(...)` |
| Undo a global change | Mox in private mode; `on_exit` restoring env | Restore in `after_test()` | A fixture (`test.extend`) that sets up and tears down |
| Avoid an OS process | Mox behind a behaviour for the command | `mock()` the class that shells out | `webServer` in the config starts the app once |
| Say why a layer is costly | Integration tests under their own tag and directory | Scene tests under `tests/integration` | A `// Browser: <reason>` line near the top of the spec |
| Survive a busy GPU | Assert on the state a process reports (`assert_receive`) | Count ticks with `simulate_frames` and assert on state, not frames, pixels or wall time | Step with `page.clock`; assert on state with `expect.poll` |
| Stay inside a memory cap | `start_supervised!`, so ExUnit stops what the test started; small data | `auto_free()` on everything the case creates; small data | `await context.close()`, a fresh context per test; small data |

## 14. Triage and feedback

Tickets `byu-2ef.34` (gap record), `byu-2ef.35` (`bbyu triage`) and
`byu-2ef.36` (`bbyu gap report` and the issue forms).

### 14.1 First contact: `bbyu triage`

One command for a repository bbyu has never seen. It needs no config, starts
no test unless asked, and changes nothing outside `.bbyu/`. Its report has
five parts:

1. What it found: stacks, test frameworks, suites, how tests are started,
   reports already on disk.
2. What bbyu can do here: a row for each suite across run, ingest, static
   rules, native lint ingest, mutation, flake hunt and A/B.
3. Where the time and the risk probably are.
4. What to run next, as a ladder: `init`, `run`, `ledger`, `flakes`,
   `mutate`, `ab`.
5. What bbyu could not do here.

Every factual line is marked `static`, `measured` or `not measured`. `--run`
runs each suite once. `--selftest` plants smells and reports precision and
recall per rule on this repository.

**As built (byu-2ef.35).** Detection is one module, `src/core/detect.ts`, that
`init` and `triage` share, so they agree on the suites. It walks five
directories down, past dependencies, build output, fixtures and templates. A
framework is named only from bbyu's own table with the file that shows it:
ExUnit (`mix.exs` with `test/`), GdUnit4 (`project.godot` with
`addons/gdUnit4`) and Playwright (its config) are run; pytest, go test, cargo
test, RSpec, Maven, Gradle, dotnet test, GUT, `node --test` and the JavaScript
runners in `package.json` (Jest, Vitest, Mocha, AVA, Cypress, Jasmine, tap,
uvu) are not, and each records an `unsupported-runner` gap. How tests start
today comes from CI workflow steps, `just` recipes and `make` targets named
test, e2e, check or gate, `package.json` test scripts, gate scripts and
HoorayHarness's `hooray.json` verify commands. Reports are found anywhere but
dependencies (JUnit by its root element, Playwright JSON by `config` and
`suites`, `shard_times.txt`).

Triage reasons with the starter config `init` would write, on the
`recommended` rules. The static pass lints the detected test files in memory
(at most 4000; past that it says how many it read) and counts cases with the
rules' own test-case reader. A suite's newest report on disk, with its shards
in the same directory, is ingested once as a run with purpose `triage`, which
the ledger, advice and flake record leave out; the time section prints its
ledger headline as `measured`. Runs already in the store give the headline and,
with a config, `advise`'s top items. A suite with neither is `not measured`,
with the command that would measure it. `--run` runs each suite once, one at a
time, and skips a suite while the load is over `ab.max_load`. The matrix says
`partial` for a backend whose tool (`mix`, `npx`, `godot`, `godot4` or
`$GODOT_BIN`) is not on PATH, and for mutation that needs an imported Muex or
Stryker report. Triage writes only `.bbyu/` (and the `.git/info/exclude` line
`init` also adds), exits 0 unless the usage is wrong, and with no config and no
store `bbyu harness prime` and the session-start hook say only one line, which names
`bbyu triage`. The MCP tool `bbyu_triage` returns the JSON form and
takes no arguments, so it never runs a suite.

### 14.2 The gap record

bbyu notes its own shortcomings where they happen, in the local store. The
kinds are a closed list: `unsupported-runner`, `unsupported-language`,
`parse-error`, `ingest-loss`, `axis-not-measured`, `rule-false-positive`,
`rule-miss`, `fix-not-idiomatic`, `crash`, `slow`, `other`.

- A gap's fingerprint is `<kind>:<key>` and holds nothing from the project,
  so the same shortcoming in two repositories is one fingerprint.
- False positives come from the field: `bbyu finding ack <id> --false-positive`, or a
  suppression whose reason starts with `fp:`. A plain acknowledgement is not
  a gap.
- Agents are the main users, so they get an MCP tool and two lines in the
  installed instructions for recording a gap.

**As built (byu-2ef.34).** Gaps are queued where they are met
(`src/core/gaps.ts`, any layer may call `noteGap`) and written by the CLI when
the command ends, whatever its exit (`src/store/gaps.ts`, migration 10). A
command that meets one gap twice records it once; each later command that meets
it raises its count and moves its last sighting, version and detail on, and a
dismissed gap stays dismissed. Recording never prints and never fails the
command, and a directory bbyu was never set up in (no `.bbyu`) gets none, except
from `bbyu repo init`.

| Kind | Where | Key |
| --- | --- | --- |
| `unsupported-runner` | `bbyu repo init` finds jest, vitest, mocha, ava, cypress, jasmine, tap, uvu in a `package.json`, or pytest, go, cargo, rspec, Maven, Gradle, dotnet, GUT by their files | runner |
| `unsupported-language` | a whole-project lint counts test files by other languages' conventions (`test_*.py`, `*_test.go`, `*_spec.rb`, `*Test.java`, `*.test.tsx`…) | language |
| `parse-error` | a linted file whose tree has an error node | language, grammar; the detail names the grammar's WASM digest and the first error's parent node type |
| `ingest-loss` | a JUnit element bbyu does not read; cases without `time`; a report that counts tests but yields no case | format and what; an unknown element is keyed by a hash of its name, which only the local note holds |
| `axis-not-measured` | an A/B verdict that is inconclusive for want of a required axis (not for noise) | axis, and why: `not-run`, `mutate-error`, `replay-error`, `lint-error` |
| `rule-false-positive` | `ack --false-positive`, or `bbyu:allow <rule> fp: <reason>` | rule, language |
| `rule-miss` | `selftest --target`: a rule with recall under `feedback.min_recall` (default 0.8) | rule, language of the missed files |
| `crash` | any error that is not a usage, config or reported error; the command still throws | error class, hash of bbyu's own frames; the detail is those frames (`fn@src/file:line`), never the message |
| `slow` | the post-tool hook's guard runs past its budget | `hook-post-tool` |
| `fix-not-idiomatic`, `other` | `bbyu gap add` | rule and language, or a hash of the text |

A key part is cut to `[A-Za-z0-9@._+-]`, 64 characters. Words a person wrote
(`gap add` text, an `ack --false-positive` reason) stay in the gap's local
`note` and never enter its fingerprint or detail. `bbyu gap list` lists open gaps
by kind (`--all` adds dismissed ones), `bbyu gap dismiss` closes one for this
repository, and `bbyu repo status` and `bbyu repo doctor` show the count. The MCP server
has `bbyu_gaps` and `bbyu_gap_add`, and `bbyu_ack` takes `false_positive`.

### 14.3 The standard issue

`bbyu gap report` turns a gap into an issue with fixed sections, a title that
starts with the fingerprint, and labels for kind and stack. The issue forms
in the repository have the same sections, so an issue written by hand looks
the same.

- **Safe by default.** No source, paths, test names, repository or branch
  names, user or host names, or environment values. A code snippet is added
  only for a finding the reporter names.
- **A person sends it.** The default prints the body and a pre-filled
  new-issue link. `--open` opens the link. `--send` uses `gh` after showing
  the body. No hook, gate or MCP tool can send, and there is no telemetry.
- **One issue for each fingerprint.** An existing issue gets a comment with
  the new environment and counts, so the count of comments ranks what to fix.
- **Every issue ends as a test.** A false positive with a snippet becomes a
  valid snippet in the rule's test, a miss becomes an invalid one, a crash
  gets a regression test.

Alternatives not taken: automatic telemetry (private code, no consent); a
hosted collector (a service to run); free-form issues only (not countable,
no fingerprint to de-duplicate on).

**As built (byu-2ef.36).** `bbyu gap report` (`src/cli/report.ts`) builds the
issue in `src/report/issue.ts` and redacts it in `src/report/redact.ts`;
docs/FEEDBACK.md is the reader's guide. The body's ten sections are the
fields of `.github/ISSUE_TEMPLATE/gap-report.yml`, rendered as a submitted
form is (`### <label>`). GitHub documents `title`, `labels` and `template` on
`issues/new`, and prefill of a form field by its `id`, but not `body` with a
form, so the link fills each field by id; `--print` also prints the whole
body. A link past 8000 characters is cut from the first section that does not
fit, and each later field says where the rest is. Redaction first replaces
anything shaped like a path (a numbered token that keeps the extension; bbyu's
own `src/` frames stay), a URL or an e-mail address, then removes as words the
strings it read without starting a process: the root and its name, the home
directory, the host and user names, git remotes with their owner and name,
branch and ref names, the git user name and e-mail (repository and global),
the store's test names and files, finding subjects and run commands, config
values that are not bbyu's enumerations, and environment values of 8
characters or more or shaped like a path. Words the issue's own sentences use
are never removed. The framework's version comes from the project's files
(`.tool-versions` or `mix.exs`, GdUnit4's `plugin.cfg` and `project.godot`,
Playwright's installed package); the grammar is its WASM digest; bbyu's commit
is read from its own `.git`. `--send` searches with `gh issue list --state
all` for `[<fingerprint>]` at the start of a title, comments on a hit, and
otherwise creates the issue from a body file; a repository that lacks a label
gets the issue without labels, and the command says so. `--open` and `--send`
refuse without a terminal unless `--yes`, before reading anything. The
session-start line remembers when it last spoke in the hook state, across
sessions. `bbyu_report_draft` runs `report --print --json` only.

## 15. Command surface

Ticket `byu-2ef.37`. bbyu grew to 33 top-level commands. Each capability is
needed: they differ in cost from milliseconds to hours, and hooks and gates
need narrow commands with stable exit codes. The flat list is what costs:
daily commands sit beside plumbing, near-duplicates exist (`flake` and
`flakes`, `gap` and `gaps`), and an agent reads the whole help text each
time.

| Group | Subcommands | Question it answers |
|---|---|---|
| `repo` | `triage`, `init`, `doctor`, `status` | What is here, and is bbyu set up? |
| `change` | `check`, `diff`, `ab` | Is this change good? |
| `suite` | `run`, `ingest`, `sample`, `ledger`, `advise` | What does the suite cost, and what next? |
| `quality` | `mutate`, `replay`, `claims` | What do the tests catch? |
| `flake` | `list`, `hunt`, `repro`, `verify`, `nominate` | Which tests flip, and why? |
| `probe` | `hermetic`, `order`, `pollution`, `display`, `memo`, `hardware` | What does the suite depend on? |
| `finding` | `lint`, `scan`, `list`, `explain`, `ack`, `baseline` | What is wrong in the test code? |
| `gap` | `list`, `add`, `dismiss`, `report`, `selftest` | Where does bbyu fall short here? |
| `harness` | `prime`, `hook`, `install`, `uninstall`, `mcp` | How do agents reach bbyu? |

- Shortcuts kept for good: `bbyu triage`, `bbyu check`, `bbyu ab`,
  `bbyu lint`.
- Every old spelling keeps working until 1.0 at the earliest, because
  installed hooks, gates and stored repro commands use them.
- Help comes in three sizes: groups only, one group, everything.
- One table declares every command. Help, dispatch and the README table are
  generated from it.
- MCP tool names do not change.

**As built (byu-2ef.37).** `src/cli/commands.ts` holds the one table: group,
name, old spelling, shortcut, quiet, one-line summary, usage forms and
handler. Dispatch, `bbyu help` (shortcuts and groups, 23 lines), `bbyu help
<group>`, `bbyu help --all`, the "did you mean" hint (edit distance, with a
swap of two letters as one edit) and README's command table (`bbyu help
--markdown`) are generated from it. An old spelling prints
`` bbyu: `bbyu flakes` is now `bbyu flake list` (the old spelling works until 1.0) ``
on stderr, never with `--json` before `--`, never for a shortcut, `hook` or
`mcp`; stdout and the exit code are the new spelling's. Options before a
subcommand keep working (`bbyu gap --rule R add …`). `bbyu harness install`
writes `harness hook` and `harness mcp`; `bbyu repo doctor` prints an `old`
line (never a failure) for each installed file or `hooray.json` gate line that
holds an old spelling, naming `bbyu harness install <h>` (or `bbyu harness
install hooray --write`, which now rewrites old gate lines). MCP tools call the
current spellings; their names and arguments are unchanged.

Alternatives not taken: leave the list flat and only tier the help (keeps the
near-duplicates); one do-everything command (would hide an hour of mutation
behind a call that looks cheap); separate binaries for plumbing (two things
to install and keep in step).

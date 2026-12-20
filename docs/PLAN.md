# BobsYourUncle (`byu`): research and plan (rev 1, 2026-12-20)

A test-suite evaluator for codebases where agents write most of the code and
most of the tests. It pairs with BobsMyUncle (`bmu`): bmu reports what an edit
did to the code, byu reports what it did to the tests.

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

Taken from existing logs and report files. Neither suite was run for this.

| Suite | Size | Time | Where the time goes |
|---|---|---|---|
| hooray-harness, ExUnit | 4,350 tests, 492 files, every module `async: true` | 43 s wall on 20 cores, 0 s sync | Already near the floor |
| hooray-harness, Playwright | 458 tests | 427 s of test time, 2.1 min wall on 4 workers | `theme.spec.js` is 256 tests and 272 s (64%). Its theme × page contrast loop is 240 tests and 184 s (43%). Layout specs repeated on 5 screens are 165 tests and 103 s (24%) |
| Overdrive, GdUnit4 | 1,296 cases, 87 suites | 394 s wall on 8 Xvfb shards, 8 × 267 s planned | Of the 895 cases in `tests/shard_times.txt` (1,865 s): 22 cases (2%) take 50%, 61 cases (7%) take 80%, 610 cases (68%) finish within 0.1 s and total 10 s |
| Overdrive, web journeys | 3 journeys, one 1,921-line spec | 1.8, 2.3 and 2.5 min, run side by side | Journey two replays an attract demo, a resume and two full stages that GdUnit4 already asserts natively |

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
- Overdrive's `tests/unit` averages 2.39 s a case and `tests/integration`
  1.22 s. `tests/unit/backup_test.gd` is 27 cases and 336 s: each case replays
  whole boss fights, then repeats them for every gun.
- Overdrive needs one Xvfb and one XDG data directory per shard because
  `user://` saves would collide.
- Four of five games run Playwright with `workers: 1`. pixel-fill's spec has 8
  `waitForTimeout` calls and test timeouts of 600 and 900 s.
- Harness residue: 43 test files read the wall clock, 33 have assertions that
  only match `{:ok, _}` (116 hits), 30 shell out (98 hits), 29 use `setup_all`.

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
| **F, flakes** | Tests with mixed outcomes across repetitions of one arm | Required |
| **P, pollution** | Tests that leave state behind or depend on order | When probes are available |
| **C, claims** | Claims held by at least one test | Advisory, never decides a verdict |

Why K: mutant detection tracks real-fault detection independently of coverage
(Just et al. 2014), and coverage alone does not (Inozemtseva and Holmes 2014).
Score on subsuming mutants only, since redundant mutants inflate the number
(Papadakis et al. 2016). Why R as well: reduced suites missed up to 52% of real
failed builds, more than mutant metrics predicted (Shi et al. 2018).

### 4.2 Non-inferiority rule

Arm B has the same quality as arm A when all of these hold:

- `K_B ⊇ K_A`, apart from mutants a person waived with a reason;
- `R_B ⊇ R_A`;
- no test present in both arms changed outcome;
- `F_B ≤ F_A`, and `P_B ≤ P_A` where measured.

A missing required axis makes the verdict `inconclusive`. byu never prints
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
  `1 + ab.min_gain` (default 0.10).
- Also report time to first failure and APFD on the replay cases, so ordering
  changes are visible (Shopify's Test Budget work uses both).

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
with no unique kill), confirmed duplicates, polluters, flake count, and the
budget curve (kill score kept at 25%, 50% and 75% of the time).

Verdict on a change (`byu diff <ref>`): seconds added per gate; whether each
new test kills a mutant in the changed code that no existing test kills;
changed lines whose mutants all survive; weakened tests; new shared state or
real I/O; new copies of a claim held at a cheaper layer.

## 6. Guards

A guard is a rule with a fix instruction. Findings have stable ids, a baseline
and an ack, exactly as in bmu. Only what got worse is reported.

### 6.1 Tier 0: static, milliseconds

| Rule id | ExUnit | GdUnit4 | Playwright |
|---|---|---|---|
| `serial-only` | module not `async: true` | suite needs a fixed order or shard | `workers: 1`, serial mode |
| `global-state` | `Application.put_env`, `System.put_env`, `:persistent_term`, named ETS, `Process.register`, global Mox mode | unrestored writes to autoloads, static vars, `Engine.time_scale`, `InputMap`, `ProjectSettings`; mutating a `load()`ed Resource (Godot caches and shares it) | shared `storageState`, writes outside the test's context |
| `sleep` | `Process.sleep`, `:timer.sleep` | `create_timer`, `await_millis`, `OS.delay_*` | `waitForTimeout`, bare `setTimeout` waits |
| `wall-clock` | `DateTime.utc_now`, `System.os_time` and friends | `Time.get_ticks_*`, `Time.get_unix_*` | `Date.now()` without `page.clock` |
| `unseeded-random` | `:rand`, `Enum.random` without a seed | `randi`, `randf`, RNG without a seed | `Math.random` |
| `fs-outside-tmp` | `File.*` writes outside the test's temp helper | `user://`, `FileAccess`, `DirAccess` writes | writes outside `testInfo.outputDir` |
| `network`, `subprocess` | HTTP clients without a stub, `System.cmd`, `Port.open` | `HTTPRequest`, `OS.execute` | requests off 127.0.0.1 |
| `shared-setup` | `setup_all` that builds data, shared sandbox mode, seeds | suite-level `before()` that builds state | `beforeAll` that builds state |
| `no-assert`, `weak-assert` | no assertion; only `assert {:ok, _} =` | no `assert_*`; print-only checks | no `expect`; screenshot only |
| `generated-count` | parameterised cases per module | loops over stage × gun inside one case | loops that emit tests |
| `layer-reason` | not applicable | file in `tests/unit` loads a scene | spec lacks a `// Browser: <reason>` line |
| `weakened` (diff) | assertion removed or loosened, skip or exclude tag added, timeout or retries raised, test deleted while its code stays, expected value changed in the same commit as the code |||

Prior art to reuse or port before writing rules: the harness's own checks in
`priv/practices/elixir/credo/`, `jump_credo_checks` (VacuousTest,
WeakAssertion, TestHasNoAssertions), Shampoo, tsDetect's 19 smells, and
pytest-test-categories for size enforcement.

### 6.2 Tier 1: runtime, background

| Rule id | Probe |
|---|---|
| `misfiled-size`, `budget`, `slow-regression` | The ledger: measured size against declared layer; a new test in the slowest 1%; a test that got 3× slower |
| `non-hermetic` | Run under `bwrap --unshare-net`, read-only root, tmpfs. A test that fails there needed the network or the disk |
| `polluter` | Snapshot before and after each test. BEAM: ETS tables, registered names, app env, persistent terms, process count, temp entries, committed rows. Godot: orphan nodes, autoload properties, `user://` entries, time scale, input map. Browser: storage left behind, requests off localhost |
| `order-dependent` | Several shuffled seeds, then suspects alone. Victim and polluter named as in iFixFlakies |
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

Judging rules: yes or no questions with a written critique, pairwise where
possible, order randomised, validated against hand labels (§9).

## 7. Architecture

### 7.1 Shape

TypeScript on Node ≥ 22.5, `node:sqlite`, tree-sitter WASM, vitest, pnpm. The
same stack as bmu, so the two read alike and could share code later. MIT.

```
bin/byu.js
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
plugins/claude/   .claude-plugin/plugin.json, hooks/hooks.json, .mcp.json, skills/byu/SKILL.md
test/          vitest, with fixtures under test/fixtures/
```

### 7.2 Store

One SQLite file at `.byu/byu.db`, git-ignored. Tables: `tests`, `runs`,
`results` (test × run: status, duration, attempt), `mutant_sets`, `mutants`,
`kills`, `replay_cases`, `resources`, `touches`, `claims` (with an `embedding`
BLOB), `findings`, `acks`, `baselines`, `experiments`, `experiment_reps`.

Vectors live in `claims.embedding`. Similarity is brute-force cosine in
process: a few thousand claims compare in milliseconds. Add the `sqlite-vec`
extension only if that stops being true.

Embeddings come from any OpenAI-compatible `/v1/embeddings` endpoint named in
config (a local llama-server works). With none configured, pair nomination
falls back to token-set similarity over claims.

### 7.3 Config

`byu.config.yaml` (or `.byu/config.yaml`), written by `byu init`:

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
    variants:
      headless: { run: "tests/run_parallel.sh --headless -r {report_dir}" }
  e2e:
    runner: playwright
    cwd: games/overdrive/game
    run: "npx playwright test --config e2e/playwright.config.js --reporter=json"
    format: playwright-json
budgets: { small_ms: 100, medium_ms: 2000, top_percent: 1, slow_factor: 3 }
ab: { reps: 5, max_load: 4.0, min_gain: 0.10 }
mutate: { cap: 200, seed: 1 }
embeddings: { url: "http://127.0.0.1:8080/v1/embeddings", model: "…" }
```

### 7.4 Ingest formats

- JUnit XML: GdUnit4 `results.xml`, ExUnit through a formatter shim, anything
  else that writes it.
- Playwright JSON reporter, and the `list` reporter's log as a fallback.
- `tests/shard_times.txt` (`<suite path>:<case> <seconds>`).
- Stryker's mutation-testing-report-schema for kills. It carries `killedBy`
  and `coveredBy` per mutant, so it is also the kill-matrix interchange.

ExUnit has no JUnit output without a dependency. The shim is a formatter file
byu owns, loaded with `elixir -r <shim> -S mix test --formatter Byu.Formatter
--formatter ExUnit.CLIFormatter`. No change to the project.

### 7.5 Mutation engines

- Elixir: ingest Muex (`--coverage-guided`, `--since <ref>`). Do not build one.
- JavaScript and TypeScript: ingest Stryker.
- GDScript: none exists, so byu ships a small one. Extreme mutants first
  (replace a function body with `pass` or a typed default). Use
  tree-sitter-gdscript if a WASM build is available; a line-based function
  finder is an acceptable fallback, since GDScript is indentation-scoped.
- Test mapping for GDScript is static: tests `preload` the scripts they use.

### 7.6 CLI

```
byu init | doctor | status | prime
byu run <suite> [--variant V] [--reps N]
byu ingest <report> --suite S --format junit|playwright-json|playwright-list|shard-times
byu ledger [--suite S] [--top N] [--json]
byu mutate [--suite S] [--since ref] [--matrix]
byu replay add <fix-commit> | list | run
byu ab --suite S [--a ref[@variant]] [--b ref[@variant]] [--reps N] [--json]
byu scan | findings [--new] | explain <id> | ack <id> <reason> | baseline | check [--new]
byu diff [ref]
byu probe hermetic|order|pollution|display --suite S
byu claims pending | set | pairs
byu hook <event> --harness <name> | install <name> | mcp
byu selftest
```

## 8. Harnesses and the feature lifecycle

### 8.1 One contract, thin adapters

`byu hook <session-start|post-tool|prompt-submit|turn-end> --harness <name>`
reads the harness's JSON on stdin and prints that harness's envelope. All
logic stays in the CLI. `byu install <name>` writes the adapter.

| Harness | Adapter | Notes |
|---|---|---|
| Claude Code | Plugin: `hooks/hooks.json`, `.mcp.json`, skill. Or `byu install claude` into `.claude/settings.local.json` | Same events bmu uses |
| Codex | `.codex/hooks.json` (or `[hooks]` in `config.toml`), MCP entry, `AGENTS.md` section | Events include SessionStart, PreToolUse, PostToolUse, UserPromptSubmit, Stop. Project hooks load only once trusted (`/hooks`). Plugins may ship `hooks/hooks.json` |
| OpenCode | V2 plugin file under `.opencode/plugins/byu/` | Copy bmu's adapter in `src/cli/install.ts` |
| Grok Build | `.grok/hooks/byu.json`, MCP entry, rules file | Copy bmu's adapter |
| HoorayHarness | The Claude plugin, loaded as is | `Agent.Skills.Plugins.Hooks` maps Claude-format hooks, including the exec form `"command": "byu", "args": [...]`. Add `byu check --new` to `hooray.json` `verify.commands` |
| Anything else, and CI | `AGENTS.md` section, `byu check`, `byu mcp` | Lowest common denominator |

Inferential work (writing claims, judging pairs) goes through MCP tools that
the host agent calls, so byu needs no model key of its own. A CI or nightly run
with no agent uses the configured OpenAI-compatible endpoint instead.

### 8.2 Hooks across one feature

| Moment | Harness step | byu |
|---|---|---|
| Ticket picked up | session start, harness `recall` | `byu prime`: suite card, budgets, and the tests that already cover the ticket's files. Baseline snapshot |
| Each edit | post-tool | Tier-0 rules on changed test files and the `weakened` guard. At most 3 lines |
| Turn end | stop | Run affected tests into the ledger in the background. Results arrive with the next prompt |
| Verify | harness `verify`, CI | `byu check --new`: exit 1 on new high findings |
| Review | harness `review` | `byu diff <base>`: the verdict on the change. `byu ab` when the suite itself changed |
| E2E gate | harness e2e gate | Ingest the journey report. Budget and `layer-reason` |
| Merge, nightly | harness `finish` | Rebaseline. Nightly: kill matrix, shuffled runs, pollution, claims, budget curve |
| Retro | | A semantic finding that keeps recurring becomes a tier-0 rule |

Output rules, from what works for agents: one line per finding plus the fix,
deduplicated, never more than a few lines in band. Report only. Blocking is for
`byu check` in a gate.

## 9. Evals for byu itself

1. **Injected smells.** hooray-harness is the clean base. A script injects one
   fault at a time (flip a module to sync, add an `Application.put_env`, write
   outside the RAM directory, add a sleep, build data in `setup_all`, loosen an
   assertion, copy a LiveView test into a Playwright spec). Each is a labelled
   positive; the untouched suite is the negative set. Precision and recall per
   rule. `byu selftest` runs it.
2. **Judge calibration.** One to two hundred hand-labelled items from both
   pilots: pairs marked duplicate or distinct, tests marked strong or weak.
   True-positive and true-negative rates, tracked per prompt and model.
3. **Outcome.** Apply a plan on a branch and run `byu ab`: wall time falls, K
   on held-out mutants holds, R holds.
4. **Agents.** The same tickets with byu in the loop and without: seconds of
   test time added per ticket, unique kills added, weakened-test events.

Defences against gaming: mutants the agent never sees, the replay axis, the
`weakened` guard, and no automatic deletion.

## 10. Decisions and the alternatives

| Decision | Alternatives rejected | Why |
|---|---|---|
| New repo, own CLI `byu` | A `bmu` subcommand | bmu belongs to someone else's repo; byu can read bmu's output when present |
| TypeScript, `node:sqlite` | Elixir, Python, Rust | Same stack as bmu, no native build, plugin and MCP patterns already proven there |
| SQLite with a vector column | ChromaDB | The ledger is relational. Chroma's in-process clients are Python only; its JS client needs a running server. A hook that fires after every edit cannot wait on one |
| Mutants plus replay as the quality proxy | Coverage, assertion counts | Research backs mutants; replay covers what they miss |
| Model nominates, experiment convicts | Trust the judge | A wrong finding costs an agent a wrong edit |
| Host agent does inferential work over MCP | byu holds a model key | Works in every harness with no key management |
| Report only in session, gate in CI | Blocking hooks | bmu's rule; blocked agents route around the tool |
| Ingest Muex and Stryker | Own mutators for every language | Only GDScript lacks one |
| Never delete tests automatically | Auto-prune subsumed tests | Reduction studies show real failures missed |

## 11. Open questions (resolve in the ticket that meets them)

- Does Muex report which tests killed each mutant, or only the count?
- Is there a prebuilt tree-sitter-gdscript WASM that web-tree-sitter 0.27 loads?
- Exact stdin payloads and context-injection envelopes for Codex and OpenCode.
  bmu's `src/cli/install.ts` and `main.ts` hold the working Claude, Grok and
  OpenCode versions.
- Per-test coverage on the BEAM with async tests: function-level call tracing
  per test process is the likely route. Not needed before the kill matrix.
- Which GdUnit4 suites pass under `--headless`. The existing note says to run
  Hooray Godot tests on Xvfb; the probe measures it per suite.
- How to snapshot Godot global state cheaply between cases.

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
| `byu diff` and the weakened-test guard | `byu-2ef.9` |
| Harness adapters and MCP | `byu-2ef.10` |
| Runtime probes | `byu-2ef.11` |
| Claims and semantic nominations | `byu-2ef.12` |
| Self-evals | `byu-2ef.13` |
| Pilot report on both repos | `byu-2ef.14` |

Two tracks can run side by side after `.1`: the experiment track
(`.2` → `.3` → `.4` → `.5`) and the guard track (`.8` → `.9`, `.10`).

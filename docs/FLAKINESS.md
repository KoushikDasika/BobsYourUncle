# Flakiness: find it, reproduce it, remove the cause

Rev 1, 2026-12-21. Extends `docs/PLAN.md`. Tickets `byu-2ef.18` to `byu-2ef.23`.

## 1. Position

A flaky test is a bug with a missing reproduction. bbyu's job is to turn each
one into a command that fails on demand and a named cause, then to check the
fix with that same command. Retries and quarantine contain a flake. They do not
repair it, and bbyu keeps the two apart.

Three facts from the research shape the design:

- **Reruns are a weak detector.** One study needed about 170 reruns for 95%
  confidence (Gruber et al. 2021). Provoking the failure is cheaper: 46.5% of
  flaky tests in a 52-project study were resource-affected, so running with
  less CPU exposes them (Silva et al. 2024), and noise found more flaky tests
  in fewer runs than plain reruns (Shaker, Silva et al. 2020).
- **Most flaky tests are flaky from the commit that adds them.** 75% in one
  longitudinal study, and 85% are detectable when detectors run on new or
  directly modified tests (Lam et al., OOPSLA 2020). With agents writing most
  tests, the cheapest place to catch a flake is the turn that wrote it.
- **Flakes share causes.** 75% of flaky tests failed as part of a cluster with
  a mean size of 13.5 (Parry et al. 2025). Fix causes, not tests one by one.

A fourth is a warning: fixes that developers believed in often did not lower
the flake rate (Lam et al., ICSE 2020). A fix counts when it is verified.

## 2. What v0 already has, and the gaps

Already built:

- F axis in `bbyu ab`: tests with mixed outcomes across one arm's repetitions.
- `bbyu probe order`: shuffled orders, then bisection to a victim and its
  polluter, or a brittle test and its state-setter.
- `bbyu probe pollution` and `bbyu probe hermetic`.
- Static rules `sleep`, `wall-clock`, `unseeded-random`, `global-state`,
  `network`, `fs-outside-tmp`, `shared-setup`.
- The `weakened` guard flags raised timeouts and raised retries.
- A lost kill or lost replay catch is re-run once, so a flaky test cannot fake
  a loss.

Gaps:

- No flake record from history. A test that failed yesterday and passed today
  on the same tree is not counted.
- Order is the only perturbation.
- No cause class, no reproduction command, no verified fix.
- No quarantine. No count of what flakes cost.
- F compares counts, so one new flaky test can hide behind one fixed.
- "No flakes found" does not say how strong that claim is.

## 3. Detect: four signals, cheapest first

| Signal | How | Cost |
|---|---|---|
| History | The same test on the same code tree has both a pass and a fail in the store. A pass on a retry counts as one too | Free |
| Twice in one process | Run a test twice back to back. Pass then fail means it pollutes itself (a non-idempotent-outcome test, Wei et al. 2022) | Twice the test |
| Perturbation | Run under the condition that provokes each cause class (section 4) | A bounded matrix |
| Blind reruns | Last resort | High |

**Say how strong a clean result is.** After `n` clean runs, a flake rate above
`1 − 0.05^(1/n)` would have shown with 95% probability. bbyu prints that floor
beside every "no flakes found".

| Clean runs | Rates this would have caught |
|---|---|
| 5 | above 45% |
| 10 | above 26% |
| 20 | above 14% |
| 59 | above 5% |
| 299 | above 1% |

Rare flakes are out of reach of any local run. They are found only in history,
so CI reports should be ingested continuously with their commit.

**As built (byu-2ef.18).** `n` counts only runs on a (variant, tree) that was
run more than once: a single run of a tree can show a failure but not that the
same code also passes, so counting it would overstate the floor. Runs with no
tree recorded show a flip only through a retry and are not counted. Shards are
not recorded per run, so shard is not among the conditions yet; keeping one
failing and one passing run's output per flake (section 5) is left to the hunt
(byu-2ef.19).

**New and changed tests are hunted first**, at turn end and at verify. The
matrix is affordable there because the target is a handful of tests.

**As found (byu-2ef.23, [PILOT-FLAKES.md](PILOT-FLAKES.md)).** History from
gates was nearly worthless on both pilots. A gate keeps only its last report per
worktree, and a red gate is rerun until it passes, so what survives is mostly
passes on trees run once: 22 of 31 ingested runs. The floors came out between
53% and 78%, and the one flake found came from three `bbyu suite run --reps 3` runs,
not from history. Ingesting continuously means keeping every gate report as it
is written, the red ones above all, not collecting what is left afterwards. A
failure on a tree run only once, or with no tree, is outside the record. One
such journey failure on Overdrive stays `unknown` for that reason.

## 4. Cause classes

Each class has a perturbation that reproduces it, static rules that predict it,
and a fix in the idiom of the stack (PLAN 13.7).

| Class | Perturbation that proves it | Static rules that predict it | Fix |
|---|---|---|---|
| `async-wait` | One core, a CPU quota, or stress load alongside | `sleep`, `tight-timeout`, `racy-assert` | Wait for the event, with a generous deadline. A deadline is not a wait |
| `order` | Shuffled order; the test alone; bisection | `shared-setup`, `global-state` | The test builds what it needs and restores what it changes |
| `self-pollution` | Twice in one process | | Restore in teardown: `on_exit`, `after_test()`, a fixture's teardown |
| `concurrency` | One worker against many; copies of the test in parallel | `global-state`, `fixed-port`, `serial-only` | Unique data per test; ports from the OS or the worker index |
| `time` | Shifted zone and clock: far-east and far-west zones, near midnight, month end, a DST change | `wall-clock` | Inject or control the clock |
| `random` | Several seeds | `unseeded-random` | Seed it and print the seed on failure |
| `unordered` | None reliable. Static only | `unordered-assert` | Sort, or compare as sets |
| `float` | None. Static only | `float-equality` | `assert_in_delta`, `is_equal_approx`, `toBeCloseTo` |
| `external` | The hermetic probe | `network`, `subprocess` | Fake at the boundary |
| `resource-leak` | The pollution snapshot: processes, ETS tables, orphan nodes, ports, files | | Free it in teardown; `start_supervised!`, `auto_free()` |
| `environment` | None. Shown by a co-failure cluster and by association with load, shard or worker | | Fix the shared cause once |
| `product-race` | Any of the above, when the test's own logic is deterministic and the failure is inside the code under test | | Fix the code. This is the most valuable kind of flake |

A failure seen only under perturbation and never in history is labelled
`provoked` and reported at lower severity. It is still a true dependence on
timing or environment.

**As built (byu-2ef.19).** The hunt's baseline is the test's file alone, so
`alone` runs the whole suite in its normal order and separates in either
direction: a victim fails only in the suite, a brittle test only alone. A
condition that cures a failure (`workers-1`, or `alone` for a brittle test)
leaves the baseline as the repro. The `unordered`, `float`, `resource-leak`,
`environment` and `product-race` classes have no perturbation here: the first
two are static only, `resource-leak` is the pollution probe's, and the last two
need a person reading the co-failure clusters and the code. A report that
repeats a test (`--repeat-each`, a repeat in one process) is stored as
successive attempts rather than one overwriting another.

**As found (byu-2ef.23).** On hooray-harness, a test that fails only inside the
full suite was classed `order`. The test is the TUI `app_test.exs:357`: a 10 s
deadline on a turn that retries a refused request five times. It failed 1 of 16
whole-suite runs in plain order and 5 of 36 shuffled, and the hunt compared the
shuffled runs with its file-only baseline. An order condition must be compared
with the whole suite in its usual order, or CPU and concurrency inside the
suite read as order. For ExUnit, "shuffled" is no condition at all: every run
draws a random seed. Fixed in byu-2ef.27.

**As built (byu-2ef.27).** A shuffled order is compared with the whole suite
in its usual order (the `alone` condition), and with the file alone only when
the suite cannot run single files. An order victim must also pass with the
file it was pinned to run after it: one that fails either way, or that no
single file before it fails, is not order. It stays `unknown`, with a note
("fails in the whole suite ... CPU or concurrency inside the suite, not
order") and a repro of the condition it failed under. The hunt counts every
run it made for every target, whichever file was being hunted, and runs a
whole-suite condition once for all files. A test that is not a target but
failed is listed as "also failed", with its runs and a message. Runs under
no perturbation (the file alone, the whole suite in its usual order, and an
ExUnit suite under a given seed) are stored as purpose `hunt` and count as
history in `bbyu flake list`, so `provoked` is decided after the hunt with them.

## 5. Reproduce and attribute

- **The repro is the finding.** A flake finding carries one shell command that
  reruns the exact condition (files, order, seed, wrapper, environment), and
  the fail rate under it with a 95% Wilson interval. `bbyu flake repro <id>`
  runs it.
- **Minimise.** Order: down to a pair, with the polluted resource from the
  snapshot diff. CPU: the quota at which it starts to fail. Time: the zone or
  date. Random: the seed.
- **Fingerprint failures.** Normalise the message (numbers, hex, pids, uuids,
  paths, ports and durations become placeholders), add the first stack frame
  outside the test framework, and hash. One finding per fingerprint.
- **Cluster co-failures.** Jaccard distance between the sets of runs in which
  each flaky test failed. A cluster points at one shared cause.
- **Associate with conditions.** Load average, cores, variant, shard, cold or
  warm, for failing against passing runs. Reported as association.
- **Keep the evidence.** One failing and one passing run's output per flake,
  for the agent and for a person. Comparing a passing and a failing execution
  is how Google and Microsoft locate causes (Ziftci and Cavalcanti 2020; Lam
  et al. 2019).

## 6. Fix and verify

A fix removes the cause. These are not fixes, and `bbyu flake verify` refuses
them by name: a retry added, a timeout raised, a sleep added, the test skipped,
an assertion loosened, a module turned serial.

`bbyu flake verify <id>` reruns the stored repro on the fixed tree.

- A repro that failed every time: it must now pass, twice.
- Otherwise it needs `n = ceil(ln 0.05 / ln(1 − p))` passes in a row, where
  `p` is the fail rate recorded under the repro. That is 5 runs at 50%, 14 at
  20%, 59 at 5%. Above a cap, the answer is "not confirmed: needs n runs".

**As found (byu-2ef.23).** The rate that verify rules out must not come from
the repro's small tally alone. A repro that failed 2 of 3 lets 3 clean runs
pass, but the same test failed 6 of 52 unperturbed suite runs, and ruling that
rate out takes 25 runs. A flake found only in history needs verify too. Both
are fixed in byu-2ef.27.

**As built (byu-2ef.27).** `p` is the lower of the repro's rate and the test's
flip rate in history; a repro that failed every time still needs two passes.
A `flaky` finding no hunt gave a repro is verified by rerunning the whole
suite under normal conditions at its history rate, reading the change since
the commit of its latest flip.

`bbyu ab` with the fix as arm B is the general proof: B has no flaky test that
A lacks, and K and R hold.

**As built (byu-2ef.20).** `bbyu flake verify` reads the change from the
commit the hunt's runs recorded. A refused change is one in the flaky test's
own file, or a file-wide one anywhere (a config that turns retries on, a
polluter made serial); weakenings of other tests stay the guard's business.
After a failure it runs on to the hunt's own count, so the rate now compares
with the recorded one.

## 7. Contain while unfixed

- **Quarantine uses the ecosystem's own mark.** ExUnit:
  `@tag quarantine: "<ticket> until 2027-01-15"`. Playwright: a `@quarantine`
  tag with an annotation that carries the ticket and date. GdUnit4 has no tags,
  so the entry lives under `quarantine:` in `bbyu.config.yaml`.
- A quarantine needs a ticket and an expiry. An expired one fails the gate.
  GitLab caps long quarantines at three months and names an owner for each.
- A quarantined test keeps running and is still recorded. Its failure does not
  fail `bbyu check`.
- Quarantined and known-flaky tests do not count as killers on K or catchers
  on R, in either arm. Fixing a flake gives protection back. Hiding one costs
  protection where everyone can see it.
- A budget caps open quarantines per suite. Over budget fails the gate.
- **Retries stay off in the gate.** Where a project keeps them, a pass on a
  retry is a flake event in every bbyu report. Playwright calls that outcome
  `flaky` and has `--fail-on-flaky-tests`.

**As built (byu-2ef.20).** There is no `info` level, so a valid quarantine
is not a diagnostic: `bbyu check` and `bbyu lint` list them after the
findings. The budget and the config entries are checked when the whole
project is linted, and reported on the config file. `retry-enabled` reads
Playwright configs and `test.describe.configure({ retries })`: low severity
(`warn`, never blocking) in `recommended`, high (`error`, blocking) in
`strict`. GdUnit4's `flaky_check_enable` lives in `project.godot`, which no
rule reads yet.

## 8. Prevent

- New static rules: `float-equality`, `unordered-assert`, `fixed-port`,
  `tight-timeout`, `racy-assert`, `quarantine`, `retry-enabled`. Native rules
  map onto them where they exist, such as
  `playwright/prefer-web-first-assertions` and `playwright/no-networkidle`.
- At turn end, a background hunt on changed tests with a budget in seconds.
  Report only, three lines at most.
- `bbyu harness prime` names the cause classes this repo has shown and the idiom that
  fixes each, before the agent writes a test.
- New tests do not block until they have a set number of clean runs (PLAN 13.5).

**As built (byu-2ef.22).** The turn-end hunt targets the test files the turn
added or changed (since the previous turn end, or the session's baseline),
named with `--tests`, rather than `--changed` against the default branch: a
branch's earlier turns were hunted already, and a 60-second budget is better
spent on this turn's files. A test file no run has reported yet is one
whole-file target. Runs hold their suite in `.bbyu/holds/` while they run, which
is how the hook sees another bbyu run. A clean hunt adds no note; `bbyu change diff`
shows it, with the rate it rules out.

**As found (byu-2ef.23).** On the pilots, 26 flake-rule diagnostics were read
by hand. None of them explained a failure in the history:

- `float-equality` was true as stated for 10 of 15 diagnostics, and a flake
  source for none. The 5 false ones multiply whole numbers by 1.25, 1.5 or 2.0.
  That arithmetic is exact, so no order changes a bit. The true ones fail on a
  refactor that reorders the arithmetic, or on another CPU, not on a rerun.
  The message should say so rather than promise a flip.
- `unordered-assert` was true as stated for all 8 diagnostics, and a flake
  source for none. Every one was a `Map.keys/1` of 2 or 3 keys. OTP sorts maps
  of up to 32 keys by key, so these fail only on an OTP change.
- `racy-assert` was right for its one diagnostic. `sleep` and `global-state`
  were wrong for theirs: a deliberate stall (`OS.delay_msec` followed by an
  await of the frame it delays) and an `afterEach` that resets the variable.
- `fixed-port`, `tight-timeout`, `quarantine` and `retry-enabled` reported
  nothing, and a search of both repos for the patterns behind them found
  nothing they missed.

**As built (byu-2ef.29).** `float-equality` folds the expected expression
when every operand is a numeric literal or a constant with a known value. A
constant can come from the same file, from a GDScript `class_name`, or from a
script the file preloads (`Lob.HP`). Each step must stay exact: every literal
and every intermediate is a binary64 value with no rounding, and a GDScript
division of two integers does not fold. An expression that folds is not
reported. The message now says a reordering of the arithmetic breaks the
comparison, not a rerun. On the Overdrive pilot this removed 3 of the 5 false
diagnostics. The other 2 multiply a value only known at run time by 1.25
(`hull * 1.25`), so they cannot be folded and are still reported. The GDScript
`sleep` rule no longer reports `OS.delay_msec` or `OS.delay_usec` when the next
statement awaits a frame or a signal. The next statement can follow the end of
an `if` branch. A timer await does not count. This removed the one false
`sleep` diagnostic.

## 9. Measures

Added to the suite card and to `bbyu flake list`:

- flaky run rate: runs on an unchanged tree that failed where another passed;
- per test: flip rate with its interval and the number of observations;
- seconds lost to failed attempts and reruns;
- flakes by cause class, and the share still `unknown`;
- open quarantines and their age; days from first flip to verified fix;
- the detection floor for the observations on hand.

## 10. Changes to the A/B experiment

- F: B has no flaky test that A lacks. A test the change adds is a loss if it
  is flaky. A test both arms run, seen flaky in B only, is a loss when B fails
  it significantly more often than A (Fisher's exact test, one-sided, 0.05);
  otherwise F is not measured and the verdict is inconclusive, never a pass, so
  trading one flaky test for another still does not pass. Seen once in B and
  never in A over six runs is as likely an old flake A's runs missed: the set
  rule before blamed B for such a flake in about one experiment in five
  (test/calibration.test.ts).
- F is measured from five repetitions per arm. It counts mixed outcomes across
  repetitions, passes on retry, and flake records for the arm's tree, and
  prints its detection floor.
- `--flake-reps N` adds untimed repetitions for quality only.
- Each repetition uses a different order seed where the runner allows, so the
  repetitions double as an order probe.
- Class 1 strategies (PLAN 13.2) are the ones that surface hidden order and
  concurrency flakes. Their experiments should use `--flake-reps`.

**As built (byu-2ef.20).** The flake record counts for an arm when a test
flipped in earlier runs of the same variant on the arm's tree; the
experiment's own repetitions count as mixed outcomes. Flake repetitions run
in ABBA pairs after the timed ones, each pair with seed `ab.seed + i`
(ExUnit `--seed`, else the suite's `run_seed`; an arm with a variant keeps
its own command). The floor uses the smaller arm's repetition count, cold and
flake repetitions included.

## 11. Where inference may help

Only as a nomination, under PLAN 6.4. A model may name a cause class from the
failure text and the test when no perturbation settles it, compare a passing
and a failing log, and propose a fix. The repro decides, before and after.
Give the agent the class, the repro command, both logs and the polluted
resource: repair by a model fails mostly for lack of the right context
(FlakyGuard 2025), and knowing the fix category improves the repair (FlakyFix).

**As built (byu-2ef.22).** `bbyu flake nominate` (MCP `bbyu_flake_nominate`)
stores the agent's class for an `unknown` flake as a hidden nomination and runs
that class's perturbations; the class is shown only when they reproduce the
failure (docs/PROBES.md). The skill gives the loop: read the class and the kept
logs, run the repro, fix the cause in the idiom, run verify.

## 12. Limits

- A flake below about 1% cannot be found by local runs. Only history finds it.
- A perturbation can fail a test that would never fail in CI. Hence `provoked`.
- A faked clock may not work with every runtime. The zone always does.
- GPU and driver noise in rendered frames has no fix in the test. Avoid pixel
  oracles; assert on state.
- "Fixed" is a statistical claim unless the repro was deterministic.

**Found on the pilots (byu-2ef.23).**

- The load guard compares the host's load average with `ab.max_load`. A shared
  host that idles above the guard never lets a hunt perturb anything. Set the
  guard a margin above the idle load, not at a fixed number. The one-minute
  average also carries the hunt's own previous run, so a long hunt can stop
  itself.
- Gate output that is not a structured report cannot be ingested. ExUnit's
  text output is one such case: only a JUnit file (or `bbyu suite run`) gets ExUnit
  history in.
- A `playwright-list` log kept each failure's title but not its error, so
  failures could not be grouped. Since byu-2ef.28 each numbered failure block
  gives its failed result the block's error line as message and the text
  before its attachments as detail, so it gets a fingerprint. A
  `playwright-json` report's files are resolved against its `config.rootDir`
  relative to the suite's directory, so both formats give one test one id.
  Rows a store kept before that stay split under the short path; re-ingest
  those reports into a fresh store to join them.
- A report that names no commit (GdUnit4 JUnit, most logs) is put on a tree by
  the worktree's last commit before the report's mtime. That guess is wrong
  when the worktree had uncommitted changes.
- A lock wait between async database tests (two sandboxed transactions writing
  the same seeded row) is a `concurrency` flake that no static rule can see,
  because the rule would need to know which rows both tests write. History and
  the run's log show it: the pool's "queued and checked out the connection for
  longer than" message names the waiting test.
- A game that fixes ticks per frame is independent of frame rate only if its
  inputs are too. Overdrive's journeys decide inputs from a status polled in
  real time, so on a GPU shared with a model server the same tree that passed
  its gate failed two journeys 7 times in 9 each. That is `environment`. A hunt
  provokes it only with the same GPU contention, which none of the
  perturbations of section 4 creates.

## 13. Sources

See the flakiness group in `docs/READING.md`.

## 14. Load and reduced hardware

Tickets `byu-2ef.31` (track and correlate) and `byu-2ef.32` (reduced hardware).

**Observe, then experiment.** History can show that a test fails more often
when the machine is busy. That is an association. Running the test with less
hardware and watching it fail is the proof.

### 14.1 Track

- A sampler runs beside every suite run: CPU busy fraction, CPU, memory and IO
  pressure (`/proc/pressure`), run queue, free memory, and GPU utilisation and
  memory from `nvidia-smi`.
- **Own against foreign load.** A slow test makes its own load. The run's
  process tree is measured apart, and foreign load is the total minus it.
  Associations are reported for foreign load, or they would be circular.
- Each test gets the load in its own time window, from start times in the
  report. A run-level average hides a spike that lasted one test.
- CI runs that bbyu does not start are covered by `bbyu suite sample -- <command>`.
- Missing data reads `not measured`, never zero.

### 14.2 Correlate

- Per flaky test and per cluster: the probability that a failing observation
  saw more load than a passing one (AUC, 0.5 means none), with a bootstrap
  interval; the fail rate by load tercile; a threshold only when the interval
  clears 0.65.
- At least three failing and three passing observations, or no verdict.
- Several metrics are tried per test, so results are corrected for that.
- The wording stays "association", and each one prints the experiment that
  would confirm it.

**As built (byu-2ef.31).**

- *Sampler* (`src/runners/sampler.ts`). CPU busy comes from `/proc/stat`
  deltas, which is what `os.cpus()` reads on Linux, through an injected
  reader so tests use fixture files. Own CPU is the ticks (utime, stime and
  reaped children) of the run's process group and every descendant, which
  catches a browser that leaves the group with `setsid`. The reading taken
  when the run has exited has no own share: unknown, not zero. The GPU comes
  from two long-lived streams, `nvidia-smi --query-gpu=... -l N` and
  `nvidia-smi pmon -s um`. pmon is used instead of `--query-compute-apps`
  because it also lists graphics processes (Godot, a browser) and their frame
  buffer. On a unified-memory GPU `memory.used` reads `[N/A]`; the processes'
  frame buffers are summed instead. A stream that exits or goes quiet for
  three periods reads `not measured`.
- *Store.* Migration 8: `run_samples` (one row per sample, one column per
  metric, null when not measured), `runs.sample_ms`, `runs.load_summary`
  (JSON: mean, p95 and max per metric; one column instead of three per
  metric), `results.start_ms`. Samples of runs older than the suite's latest
  `load.keep_runs` sampled runs are dropped; summaries stay.
- *Windows.* A test's window is its start to its end, padded by one period
  each side. A test shorter than two periods reads the nearest sample within
  three periods (coarse). A gap of more than three periods inside a window
  reads `not measured`. A report whose start times fall more than a minute
  outside the run (another clock or zone, as a JUnit `timestamp` with no zone
  can be) has them all dropped, and its tests use the run's summary.
- *Statistics* (`src/engine/loadstats.ts`). Metrics: foreign CPU, the load
  average before the run (foreign: it was read before the run began), foreign
  GPU utilisation and memory; memory pressure and available memory, which
  are host-wide; and total CPU, CPU pressure, total GPU utilisation and
  memory. The AUC's p-value is the one-sided normal approximation of
  Mann-Whitney U with a tie correction; Holm corrects it over the metrics
  tested for that subject. A metric is associated when the corrected p is
  below 0.05 and the lower bound of the 95% bootstrap interval (1000
  resamples, a seed per subject and metric) clears `0.5 + load.min_effect`.
  The verdict is the associated foreign or memory metric with the highest
  lower bound. A total-only association is printed as the run's own load and
  sets no verdict. The threshold is Youden's cut, failing at or above it; on
  a tie the lower cut wins.
- *Clusters* fail in a run when any member flipped, and pass in a run where a
  member passed and none flipped. They read each run's summary.
- *Confirm.* CPU: `bbyu flake hunt --suite S --tests 'file:name'`, whose
  stress, cpu-quota and one-core runs load the CPU. GPU and memory: the
  reduced-hardware sweep of byu-2ef.32.
- *A/B.* `ab.max_gpu_util` is in percent, the busiest GPU, read by one
  `nvidia-smi` query before each repetition. A noisy speed result makes the
  verdict `inconclusive`, as a load gate that gave up does.

### 14.3 Reduce the hardware

- Named profiles: a core count or share, a CPU quota, a memory cap, an IO
  limit, a busy GPU. `ci_profile` names what CI really has.
- `bbyu suite run --profile`, `bbyu ab --profile`, and a sweep,
  `bbyu probe hardware`, that walks from full hardware down and reports, per
  test, the fail rate at each level and the weakest level it survived.
- A failure at or above the CI profile is a real flake with the profile as its
  repro. A failure only below it is `provoked`, and is reported as headroom.
- **Headroom** is the weakest profile at which a suite stays green. Tracked
  over time, it warns before the flakes reach CI.
- Controls are cgroup limits through `systemd-run --user`, `taskset`, and a
  stressor for the GPU. A control the machine cannot apply is reported and
  skipped. A busy-GPU run is kept only if the sampler confirms the GPU was
  busy.
- Software rendering is a profile option, off unless asked for: some projects
  forbid it in their gates.

**As built (byu-2ef.32).**

- *Profiles* (`src/runners/profile.ts`). Built in: `half` (0.5 of the
  cores), `quarter`, `2c`, `1c`; a project adds its own under `profiles:`
  and may redefine one. Fields: `cpus`, `cpu_quota` (percent of one core, as
  systemd reads it), `cpu_stress`, `memory`, `io`, `gpu` (`busy` or
  `software`), `env`, `wrap` and `timeout_factor`. `cpu_stress` is a field
  so that the hunt's `stress` perturbation is a profile like the others.
  Cores are pinned with `taskset -c 0-<n-1>`. A quota, a memory cap (with
  `MemorySwapMax=0`) and an IO limit go into one `systemd-run --user --scope`
  around it. The IO limit is on the disk holding the suite's directory: a
  partition resolves to its disk. `cgroup.controllers` of
  `user@<uid>.service` says which controllers can be used. Each part the
  machine cannot apply is listed with its reason (tool missing, controller
  not delegated) and skipped. `bbyu suite run` applies the rest. `bbyu ab` and the
  sweep refuse such a profile, since a verdict naming hardware it did not run
  on would be false.
- *Timeout.* The default factor is one over the CPU share of the parts
  applied: the smaller of cores over the machine's cores and the quota over
  the machine's cores. On 20 cores, `1c` is ×20.
- *Stressors* (`cpu_stress`, `gpu: busy`) run beside the suite in a process
  group of their own, stopped when the run ends, so the sampler counts their
  load as foreign. That is what lets a busy-GPU run be confirmed. The run's
  foreign GPU utilisation must average at least `flake.gpu_busy_min` (50%).
  A run below it, or one with the sampler off or no `nvidia-smi`, is stored
  with status `error`, no results, and `condition not reached`. It is never
  a pass. The GPU stressor is `flake.gpu_stress`, else `stress-ng --gpu 1`.
- *Hunt.* `one-core`, `cpu-quota` and `stress` run on the profiles
  `{cpus: 1}`, `{cpu_quota: flake.cpu_quota}` and `{cpu_stress: true}`, with
  the same labels as before. `flake.wrappers` still replaces any of them.
  New: `memory-cap` (`{memory: flake.memory_cap}`, default `1G`), class
  `memory-pressure`, and `gpu-busy` (`{gpu: busy}`), class `gpu-contention`.
  A hunt run whose GPU was not busy loses the perturbation, with the reason;
  the hunt goes on. `gpu-busy` is not one of the perturbations that run on a
  busy host: a loaded CPU would confound a GPU result.
- *Sweep* (`src/probes/sweep.ts`). Levels go full hardware first, then
  profiles by `[CPU share, memory, GPU]` from most to least. Each runs the
  whole suite `--reps` times as probe runs. A test that fails on full
  hardware is not about hardware: shown, never classed, never counted below.
  Profiles trade resources (a busy GPU keeps every core), so "below" means
  less of every resource. When more than `flake.sweep_stop` of the suite
  fails at a level, the levels below it on every resource are not tried, and
  that level's tests are shown, not classed. Levels on another resource
  still run. The class is the resource of the first profile a test failed
  under: `async-wait` for CPU and IO, `memory-pressure`, `gpu-contention`.
- *CI.* At or above `ci_profile` means that level has at least the CI
  profile's hardware on every resource. Such a failure is a `flaky` finding,
  severity medium, kept as a hunt-shaped result so that `bbyu flake repro`
  reruns the whole suite under the profile. `bbyu flake list` keeps it open
  without a flip in history. A failure only below CI is `provoked`, shown in
  the sweep and in headroom, never a finding. There is no `info` severity.
  Without `ci_profile`, every failure is provoked.
- *Headroom* is the weakest level that stayed green with every level above
  it on every resource green too. It is stored with each sweep (probe kind
  `hardware`). `bbyu flake list` prints it and how it moved: SHRANK (the suite
  now needs more hardware), grew, moved (to a level on another resource) or
  unchanged.
- *Refusals.* A sweep does not start above `ab.max_load`, or while another
  bbyu process holds the suite. It holds the suite until it ends.
- *Tests.* `BBYU_CGROUP_CONTROLLERS` stands in for the controllers file.
  bbyu's own tests use stand-ins for `taskset`, `systemd-run` and `stress-ng`
  (`test/fixtures/profile/bin`) that limit nothing and tell the toy runner
  what they would have done.

### 14.4 Limits

- A GPU cannot be made smaller without root. Contention from a stressor is the
  available stand-in, and it is not the same as a weaker card.
- Reduced hardware makes legitimate deadlines fail too. That is the point for
  a test that waits on time, and noise for one that measures speed.
- Samples are once a second. A test shorter than two seconds gets a coarse
  reading.

### 14.5 Container backend

Ticket `byu-2ef.33`. A second way to apply a profile, beside `systemd-run`
and `taskset`. It is opt-in and never the default.

**Why a container.** A container engine puts each run in its own cgroup under
`system.slice`, where every controller is present. That adds what a user-level
cgroup cannot do on an ordinary login: IO limits, a small `/dev/shm`, a
process limit, no network. It also gives one place to read what happened to
the run.

**Measured on the pilot host, 2026-12-21** (Docker 29.2.1, cgroup v2, systemd
driver, 20 cores, one GPU). Only the settings were checked, not their effect.

| Started with | Inside the container |
|---|---|
| `--cpus 2` | `cpu.max` `200000 100000`; `nproc` 20; Erlang 2 schedulers online; Node `os.availableParallelism()` 2, `os.cpus().length` 20 |
| `--cpuset-cpus 0-1` | `cpu.max` unlimited; `nproc` 2; Erlang 2 schedulers; Node `os.availableParallelism()` 2, `os.cpus().length` 20 |
| `--memory 2g --memory-swap 2g` | `memory.max` 2147483648, `memory.swap.max` 0 |
| `--pids-limit 512` | `pids.max` 512 |
| `--shm-size 64m` | `/dev/shm` 64M |
| `--device-write-bps /dev/nvme0n1:10mb` | `io.max` `wbps=10485760` |
| `--device nvidia.com/gpu=all` | `nvidia-smi` lists the GPU |

**A quota and a core set are two conditions.** Under a quota the process
still sees every core. Whatever sizes a pool from the host's core count then
runs far more workers than it has CPU for, and is throttled in every period.
Playwright 1.63 takes its default worker count as 50% of `os.cpus().length`,
which is 10 workers under a quota of 2 CPUs on that host. Erlang, and so
ExUnit's default `max_cases`, followed the quota. Hosted CI usually applies a
quota or a small machine, so this is a cause of timeouts that a developer
machine never shows. The `quota-vs-cores` perturbation runs the same tests
under `cpus: N` and under `cpuset: N`: failing only under the quota is the new
class `oversubscribed`, and its fix is to size the pool from what the process
may use, in the stack's own way.

**Profile fields to flags.**

| Field | Flag | Note |
|---|---|---|
| `cpus`, `cpu_quota` | `--cpus` | A quota. The process sees every core. |
| `cpuset` | `--cpuset-cpus` | The process sees fewer cores. |
| `memory` | `--memory M --memory-swap M` | Swap off, so the cap is hard. |
| `io` | `--device-read-bps`, `--device-write-bps`, and the `iops` pair | On the block device under the worktree. |
| `shm` | `--shm-size` | Browsers use `/dev/shm`. |
| `pids` | `--pids-limit` | |
| `network` | `--network none` or a named network | `none` proves a suite needs no network. |
| `gpu` | `--device nvidia.com/gpu=all`, or nothing | Granted or withheld. No partial GPU. |

**Like for like.** A container changes the toolchain, the filesystem and the
cores a process sees, not only the limit. So the baseline of a container
sweep is the same image with no limit (`container-full`), never a host run.
Both arms of an A/B run in one image id. Speed and flake rates are never
compared across backends or images. A test that passes on the host and fails
in `container-full` is a finding of class `environment`, which is the
"works on my machine" case made repeatable.

**Evidence from the run's own cgroup.** Sampled each period and stored with
the run: `cpu.stat` (`nr_throttled`, `throttled_usec`), `memory.events`
(`oom`, `oom_kill`), `memory.peak`, `io.stat`, and the cgroup's own pressure
files. Three uses:

- **Throttled share** (throttled time over wall time), per run and per test
  window, is a direct measure where load average was a proxy.
- The cgroup's own pressure is the run's own load, which makes the split of
  own against foreign load in 14.1 exact.
- A run killed for memory is recorded as `out-of-memory`. Tests it never
  reached are `not run`, not `failed`.

**GPU.** A container can be given the GPU or not. Nothing caps its
utilisation or its GPU memory: the device-memory controller listed no region
on the pilot host (`dmem.capacity` was empty), and NVIDIA's process-sharing
limits apply to compute clients and need a mode the shared GPU cannot be put
in. `gpu: busy` stays the stressor of 14.3. `gpu: none` is the condition of a
runner with no GPU.

**Costs.**

- The suite must run in an image that holds its whole toolchain. For Godot
  that means the engine, a display server and GPU drivers.
- The limit covers the test container only. A database or server outside it
  is not limited. A shared budget for several containers through a parent
  slice is not used: reports found during the search say limits set on the
  parent are not applied reliably.
- Access to the engine's socket is equal to root on the host. bbyu adds no
  privileged flag and no socket mount.
- Start-up time is measured apart from the suite's wall time.

**Pilot note.** No hosted CI workflow file was found at the top of either
pilot repository on 2026-12-21. Their gates run on the shared host, so the
profile to hold is the busy host, not a runner size.

**As built (byu-2ef.33).**

- **Config.** `hardware.backend: host | container` (default `host`), and
  `hardware.container`: `engine` (`docker`), `image` or `build: {context,
  dockerfile}` (not both), `workdir` (`/work`), `mounts`, `user` (default the
  caller's uid:gid), `env` (variable names only, never values), `network`
  (`host`), `gpu` (`none` or `all`), and `args`. A profile can set
  `backend: container` on its own. The built-in `container-full` (no limit)
  exists only under the container backend. `bbyu repo doctor` says the backend is
  off, or checks the engine, the cgroup version and driver, each limit, the
  GPU device, the image, and containers a run left behind. `doctor --profile P`
  prints the create command, and `--probe` starts the image and prints the
  limits and each runtime's core count as the container sees them.
- **One choke point.** Under the container backend every run, whatever asked
  for it, runs in the image under `container-full` or its profile. A hunt's
  wrapper runs inside the container; a stressor still runs beside it, on the
  host. The command is `create`, `start -a`, `inspect`, `rm`, with a
  `bbyu.run=<run>` label. `--entrypoint /bin/sh` replaces the image's own
  entrypoint, as GitHub Actions does for job containers. The worktree is
  mounted at `workdir`, the report directory at its own path, and bbyu's own
  helper files read-only at theirs, so no command is rewritten. Variables pass
  by name (`-e NAME`); their values are only in the engine client's
  environment. A run's container is removed by label when it ends, when it
  times out, and on SIGINT, SIGTERM or SIGHUP, after which the signal does
  what it would have done.
- **Recorded.** Each run stores the backend, the engine version, the image id,
  the limits as resolved, and the start-up time (from asking for the container
  to its start). Wall time runs from the container's start to its finish, as
  the engine recorded them.
- **Throttled share** is `nr_throttled / nr_periods`: the share of CPU periods
  the quota throttled. `throttled_usec` sums over each CPU's run queue, so
  over wall time it can exceed 1 and was not used. The raw milliseconds are
  kept beside it (`throttled_ms`). It is stored per run and per sample, and
  `bbyu flake list --load` tests it like any load metric, with scope `limit`.
- **Where the cgroup is read.** The container's first process's
  `/proc/<pid>/cgroup`, under `BBYU_CGROUP_ROOT` (default `/sys/fs/cgroup`).
  When the host cannot read it, `exec` in the container reads it every
  ⌈2000 / `load.sample_ms`⌉ samples, and the run says so. On the host
  backend, a `systemd-run` scope of the run's own process tree is read the
  same way. The cgroup is gone once the container exits, so the totals are its
  last readings: a run that dies within one sample period has no peak memory.
- **Out of memory.** A run is `out-of-memory` only when its own process died
  of SIGKILL (exit 137, or no status) and the engine or the cgroup saw a
  memory kill. The engine's `OOMKilled` flag alone means some process in the
  container was killed. When the runner survives that, its results stand, and
  the run notes that a test that failed then failed under memory pressure.
  Tests an out-of-memory run never reached are not stored: they are counted
  as not run, and add no failing observation. A mutant whose run is killed
  for memory counts as killed.
- **The block device** for an IO limit is found from `stat` of the run's
  directory and `/sys/dev/block`, not from mount table text. With none
  (overlay, tmpfs, network filesystem), each IO part is skipped with the
  reason. IOPS limits are container-only; on the host they are skipped.
- **GPU.** `gpu: all` uses `--device nvidia.com/gpu=all` when `docker info`
  lists that CDI device, and `--gpus all` otherwise.
- **`quota-vs-cores`** runs after `shuffle`. Under the container backend it
  pairs `{cpus: N}` against `{cpuset: N}`; on the host, `CPUQuota=N×100%`
  against `taskset` on N cores (`flake.oversub_cpus`, default 2). Failing
  under the quota and not the cores is `oversubscribed`. The quota run also
  counts as failing when the test failed at all while throttled in more than
  `flake.oversub_min` percent (default 25) of its periods. Failing under both
  is `async-wait`. The fix is the stack's: ExUnit's `max_cases`, Playwright's
  `workers:`, GDScript's `OS.get_processor_count()`.
- **The sweep** under the container backend puts `container-full` at the top,
  and first runs a host reference (`host-full`, not a level). A test whose
  outcome on the host and in `container-full` separates (the hunt's rule, in
  either direction) is an `environment` finding naming the image, with
  `container-full` as its repro. The class is never nominated, since no
  perturbation proves it. A sweep pins one image id for every level. A hunt
  and `bbyu flake repro` resolve the image to its id once, so every run and
  repro command names the id, not the tag.
- **Not compared.** Headroom is not compared with a sweep on another backend
  or in another image, and the sweep and `bbyu flake list` say why. Flips are
  counted only between runs of one backend and image. In `bbyu ab`, both arms
  run in one image id. When the two trees would build different images, the
  experiment is refused; `--image <image>` pins one for both.
- **Tests.** bbyu's own tests use a fake engine (`test/fixtures/container`)
  that runs each container's command on the host. They need no engine.
  `test/container.integration.test.ts` checks the limits on a real engine. It
  needs `BBYU_TEST_IMAGE`, a local image with `/bin/sh`, and is skipped with
  that reason without it. It passed with `alpine:latest` on the pilot host on
  2026-12-21: `cpu.max`, `memory.max`, swap 0, `pids.max` and `/dev/shm`
  as set; a 256 MB read under 128M was `out-of-memory`; four busy loops under
  `cpus: 1` were throttled in more than half their periods; and 40 MB written
  under `write_bps: 10M` took 2 to 8 s.

**Later, not in the first ticket.**

- Stall injection: `pause` freezes a container through the freezer cgroup
  without the process seeing a signal. Freezing a service for a short time
  while the tests wait on it is a direct test of waits and timeouts.
- Limits changed while a run is in flight (`container update`), to model a
  neighbour that arrives mid-run.
- Network delay and loss with `tc netem`, which needs the `NET_ADMIN`
  capability in the container.
- Rootless engines. They use the user's delegated controllers, so they have
  the same IO gap as `systemd-run --user`. Not verified here.

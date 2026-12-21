# Pilot report: hooray-harness and Overdrive (2026-12-20)

bbyu ran on its two pilot repos for the first time: ledgers, static findings,
the display probe and a sampled kill matrix. Nothing was changed in either
repo. Everything ran in shared clones outside both, at
`~/git/BobsYourUncle-pilot/` (`git clone --shared`, so the clones only read the
originals' objects). Each clone held its own `bbyu.config.yaml` and `.bbyu/`.
The configs are [examples/hooray-harness.bbyu.config.yaml](../examples/hooray-harness.bbyu.config.yaml)
and [examples/overdrive.bbyu.config.yaml](../examples/overdrive.bbyu.config.yaml).

| Pilot | Commit scanned | Where the ledger came from |
|---|---|---|
| hooray-harness | `7a7225b1e` (origin/main, 2026-12-20, the deployed release) | ExUnit: one `bbyu suite run unit` in the clone. Playwright: the three gate logs of v3.11.0 and v3.11.1 (2026-12-17 and 18), ingested as `playwright-list` |
| hooray-games, Overdrive | `d30f34a` (origin/main, 2026-12-19) | GdUnit4: the 8 shard reports of the gate run of 2026-12-20 on `7938c9e` (9 commits past origin/main), merged into one run. Journeys: three passing gate logs from 2026-12-18 and 19 |

The host had 20 cores and a load average of 2.6 to 8.6 throughout, shared with
other agents and a GPU model server. One suite ran at a time.

## 1. Ledgers

### hooray-harness, ExUnit (`unit`)

| | PLAN section 2 | Measured |
|---|---|---|
| Tests | 4,350 in 492 files | 5,040 run (5,027 tests and 13 doctests) in 570 files, 75 excluded by tag |
| Wall | 43 s on 20 cores, 0 s sync | 62.2 s, all async (bbyu's run, load 2.6). The v3.11.1 gate logs: 44.2 and 55.7 s |
| Summed test time | not read | 1,228 s |

- Concentration: 183 tests make 50% of the summed time and 720 make 80%; the
  slowest 1% (51 tests) hold 28.9%.
- Sizes: 3,401 small tests (≤100 ms) take 50 s in all; 1,537 medium take 690 s;
  102 large take 488 s.
- Layers: `core` 3,760 tests and 1,021 s, `web` 470 and 165 s, `cli` 583 and 39 s.
- Slowest: `glob_test.exs` "200,000 files return a bounded, explicitly truncated
  answer" (20.1 s), `personas_live_test.exs` (10 tests, 54.6 s).

The difference from PLAN: the suite grew by 690 tests between the logs PLAN read
and origin/main, and the wall grew with it. PLAN's conclusion stands: every
module is async, and with 20 cores the wall is set by the slowest few tests.

### hooray-harness, Playwright (`e2e`)

| | PLAN section 2 | Measured (v3.11.0 and v3.11.1 gates) |
|---|---|---|
| Tests | 458 | 542 run and 60 skipped (602) |
| Test time | 427 s | 745.8 s |
| Wall | 2.1 min on 4 workers | 3.6, 3.8 and 3.9 min on 4 workers |
| `theme.spec.js` | 256 tests, 272 s (64%) | 337 tests, 524.2 s (70%) |
| Contrast loop | 240 tests, 184 s (43%) | the family `* * passes color contrast`: 312 tests, 391.8 s (52.5%) |
| Layout on 5 screens | 165 tests, 103 s (24%) | 32 titles in 7 files × 5 projects, 121.2 s (16.3%) |

PLAN read a log (`test/fixtures/pilot/harness/e2e.list.log`) older than the
gate logs of December 8, which already had 518 tests. The 60 skipped tests are
conditional skips per screen (`test.skip(condition, reason)`), the native
construct, and not findings. The contrast matrix grew with each new theme and
is now over half of the suite.

### Overdrive, GdUnit4 (`od-unit`)

| | PLAN section 2 | Measured (gate run of 2026-12-20) |
|---|---|---|
| Cases | 1,296 in 87 suites | 1,296 in 125 test files |
| Time | 394 s wall on 8 Xvfb shards, 8 × 267 s planned | 2,577 s of case time; shards of 286, 316, 318, 318, 324, 328, 337 and 350 s |
| Concentration | of the 895 cases in `shard_times.txt` (1,865 s): 22 cases take 50%, 61 take 80%, 610 finish within 0.1 s and total 10 s | of all 1,296: 41 cases take 50%, 131 take 80%; 779 finish within 0.1 s and total 12.0 s |

- Layers: `tests/unit` 953 cases, 2,133 s, mean 2.24 s; `tests/integration`
  343 cases, 444 s, mean 1.30 s. Unit cases are slower than integration cases,
  as PLAN found (2.39 and 1.22 s then).
- 186 cases filed under `tests/unit` take over 2 s (bbyu's `misfiled-size`).
- Slowest files: `backup_test.gd` (27 cases, 278.8 s), `balance_test.gd`
  (16, 200.2 s), `boss_guns_balance_test.gd` (17, 149.6 s),
  `spire_ramp_test.gd` (29, 143.2 s).
- `backup_test.gd` is 279 s, against 336 s in PLAN: its 8 cases "two strikes
  keep the boss fight lengths on <stage>" still take 22 to 26 s each.

Every shard now runs past the 267 s it was planned for, by 7 to 31%. The plan
came from `shard_times.txt`, which knew 895 of the 1,296 cases.

### Overdrive, web journeys (`od-web`)

| Journey | PLAN | Measured (three passing gates) |
|---|---|---|
| boots, renders the garage and selects a starting loadout | 1.8 min | 1.6, 1.6, 1.8 min |
| resume a banked campaign, clear both new highways and bosses, then restart | 2.3 min | 2.3, 2.4, 2.4 min |
| Retina phone › touch controls, rotation, resize and focus loss | 2.5 min | 2.5, 2.9, 2.9 min |

A fourth gate log (2026-12-18) had the first journey fail at 42.9 s, so the
ledger left it out.

## 2. Static findings

`bbyu finding scan` on each clone. The tables give every rule, as files and
diagnostics (`bbyu lint --format json`); a finding is one rule in one file.

| Rule | harness, bbyu alone | harness, with Credo and ESLint | Overdrive |
|---|---|---|---|
| `serial-only` | 0 | 0 | 0 |
| `global-state` | 1 file, 1 | 1, 1 | 0 |
| `sleep` | 1, 1 | 0 | 1, 1 |
| `wall-clock` | 47, 84 | 47, 84 | 1, 3 |
| `unseeded-random` | 0 | 0 | 0 |
| `fs-outside-tmp` | 98, 662 | 12, 43 | 49, 70 |
| `network` | 0 | 0 | 0 |
| `subprocess` | 40, 107 | 40, 107 | 0 |
| `shared-setup` | 0 | 0 | 1, 1 |
| `no-assert` | 0 | 0 | 0 |
| `weak-assert` | 4, 4 | 0 | 0 |
| `generated-count` | 4, 6 | 4, 6 | 71, 186 |
| `layer-reason` | 0 | 0 | 0 |
| `layer-import` | 0 | 0 | 0 |
| `change-detector` | 1, 1 | 1, 1 | 34, 102 |
| `skipped` | 0 | 0 | 0 |
| `allow-reason`, `unused-allow` | 0 | 0 | 0 |
| Files linted | 626 | 626 | 135 |

The harness's `fs-outside-tmp` counts are with its temp directory named
(`tmp: [tmp_dir, ram_dir]`). With the default, the rule fired 1,428 times in
207 files.

With Credo and ESLint as sources, Credo's report covers every
`test/**/*.exs`, so its mapped checks replace bbyu's `sleep`, `global-state`,
`fs-outside-tmp`, `serial-only` and `weak-assert` there. Credo reported 68
issues, all `FileSizeCheck` on `lib/`, so none mapped; ESLint reported none
(the harness runs it with `--max-warnings 0`).

### False positives

At least twenty findings per repo were read by hand: 38 on the harness, 50 on
Overdrive (all 34 `change-detector` findings among them).

| Rule | Pilot | Read | False | Cause |
|---|---|---|---|---|
| `fs-outside-tmp` | harness | 15 | 15 | Every path was inside a per-test directory reached through a helper (`HoorayHarness.TestTmp.mkdir!()`), a setup context key (`%{root: root}`, `%{work: root}`) or a function parameter (`dir`). The rule only trusts the names in `tmp`. In 90 of the 98 files the test uses `TestTmp`, `ram_dir` or `tmp_dir` |
| `fs-outside-tmp` | harness, Playwright | 1 | 1 | `page.screenshot({ path: testInfo.outputPath(...) })` writes inside the test's output directory; the rule does not see `outputPath` inside an options object |
| `fs-outside-tmp` | Overdrive | 5 | 4 | The writes are to `user://` with a file name unique to the test file, and each shard has its own XDG data directory, so the message "every case and shard shares" is wrong here. One more (`boss_uniqueness_test.gd` writing `res://reports/boss-lineup.png`) is a real write into the project, by one case only |
| `change-detector` | Overdrive | 34 | 18 | All 18 compare a string: a state or kind name (`"garage"`, `"mode"`, `"mine"`, `"gunner"`), a storage key (`"hooray-overdrive-run-v1"`) or displayed copy (`"CUT OFF"`, `"LAUNCH RUN"`). Those strings are the behaviour under test, not tuning. The 16 numeric ones are true: `assert_int(Ride.MAX_ENEMIES).is_equal(12)`, `assert_float(Pickups.HEALTH).is_equal(25.0)`, `VICTORY_CREDITS` as `100` in 8 boss files |
| `change-detector` | harness | 1 | 1 | `"{stored}"` is the masked value the API returns, a string contract |
| `wall-clock` | harness | 8 | 6 | `DateTime.utc_now()` shifted by an offset to build an expired token, a lease time or a reset date, fed to code that reads the clock itself; the result does not depend on when the test runs. The 2 true ones render a live elapsed time from `System.system_time` and can tick past a second |
| `wall-clock` | Overdrive | 1 | 1 | `Date.now()` in a watchdog that fails a wait after 60 real seconds; the budget itself is counted in game ticks |
| `sleep` | harness | 1 | 1 | A deliberate slow hook double that exercises a timeout, already marked `credo:disable-for-next-line LexCredo.Check.Warning.NoProcessSleepInTests`. bbyu does not read Credo's comment; with Credo as a source the finding is gone, because Credo's own check honours it |
| `sleep` | Overdrive | 1 | 1 | `OS.delay_msec(250)` simulates a stalled frame, the input of the test, not a wait |
| `shared-setup` | Overdrive | 1 | 1 | `checkpoint_test.gd`'s `before()` plays one ride and records it once; the cases only read the records. This is the compute-once construct `bbyu suite advise` recommends (PLAN 13.7) |
| `global-state` | harness | 1 | 1 | A module variable in `cache.spec.js` that `afterEach` empties after every test |
| `generated-count` | Overdrive | 8 | 1 | `partner_loss_test.gd` steps 30 frames twice and is reported as 60 rows: short frame loops (32 or fewer) count as rows. 3 more are true but inflated: a pair of rides compared (`gauntlet_test.gd`, 48 rows for 3 × 8 scenarios), a list of UI nodes checked (`attract_test.gd`), 3 frames per step (`partner_scene_test.gd`, 8,064 rows where the case sweeps 4 sizes × 2 areas × 2 times × 2 sides × 21 steps). 4 are true scenario matrices (`balance_test.gd`: 2 ranks × 7 kinds × 4 guns) |
| `subprocess` | harness | 4 | 0 | True: `System.cmd("git", ...)` in tests of code that drives git. The cost is real; the advice to fake it only fits where git is not the point |
| `weak-assert` | harness | 4 | 0 | True: `assert {:ok, _} = ...` and `assert is_map(...)` as the only checks |
| `generated-count` | harness | 3 | 0 | True: `theme.spec.js` emits 288 tests (12 × 2 × 12) from one loop |

Summed over what was read: harness 25 false of 38, Overdrive 26 false of 50.
Most of the false findings come from two rules (`fs-outside-tmp`,
`change-detector` on strings) and one missing piece of context (a clock read
relative to now). Follow-ups are in section 5.

### After the rule fixes

The same lint on the same commits after the follow-up tickets, as files and
findings, bbyu alone:

| Rule | Pilot | Before | After | What changed |
|---|---|---|---|---|
| `change-detector` | Overdrive | 34, 102 | 17, 29 | Numbers only (byu-2ef.24). All 29 compare a number; no numeric finding was lost |
| `change-detector` | harness | 1, 1 | 0 | The masked `"{stored}"` string |
| `wall-clock` | harness | 47, 84 | 24, 46 | Offsets and date arithmetic no longer count, except a start bound to a start name. Both true live-elapsed findings stay (`tool_card_test.exs:18`, `tool_steps_test.exs:49`) |
| `wall-clock` | Overdrive | 1, 3 | 0 | The watchdog's `Date.now() - lastChange` is an elapsed time |
| `shared-setup` | Overdrive | 1, 1 | 0 | `checkpoint_test.gd`'s `before()`: no case writes what it built |
| `generated-count` | Overdrive | 71, 186 | 64, 146 | Loops that assert nothing are steps; a list of objects under one assertion is not a dimension. `partner_loss_test.gd` 60 to none, `gauntlet_test.gd` 48 to 24 (3 × 8), `partner_scene_test.gd` 4,032 to 1,344, `attract_test.gd` 2 × 2 × 6 to 2 × 4 × 2 (the phone sizes, read from the file's constant) |
| `generated-count` | harness | 4, 6 | 4, 6 | Playwright, unchanged |
| `fs-outside-tmp` | harness | 98, 662 | 1, 2 | Only provably shared paths: literals, `File.cwd!()`, `Application.app_dir`, `:code.priv_dir` (byu-2ef.25). Helper, context and parameter paths are unknown and not reported. The 2 left are true: `test/support/suite/tmp.ex` writes the shared `tmp/test` base under `File.cwd!()`. The Playwright screenshot is gone: `outputPath` is trusted even when `tmp` is configured |
| `fs-outside-tmp` | Overdrive | 49, 70 | 49, 72 | The message now says `user://` is shared by the run's cases and by parallel runs that share an XDG data directory, not every shard. `Image.save_png` now counts as a write: +2, both true writes into `res://reports/` (`boss_uniqueness_test.gd:315`, `partner_loss_scene_test.gd:175`) |

One correction to the table above. `balance_test.gd:72`, counted as a true
2 × 7 × 4 matrix, builds a printed table in those loops and asserts nothing
in them. It checks 2 rows, so it is no longer reported. `balance_test.gd:105`
shrinks to 2 × 3 for the same reason: its 5-step loop only sets clocks.

### What the native sources showed

- Running Credo inside `bbyu finding scan` first failed: `mix` printed compiler output
  and a logger line holding `[debug]` before the JSON, and the parser started
  at that bracket. ESLint got the literal `{files}`. Both were fixed here: the
  report is now the first line starting with `{` or `[` from which the output
  parses, and `{files}` becomes the files the source covers.
- A mapped native check replaces bbyu's. On the harness that is what PLAN 6.0
  wants for `sleep` (Credo honours its own disable comment) and it hides
  `fs-outside-tmp`'s false positives in `.exs` files, but it also hides bbyu's
  4 true `weak-assert` findings: Credo's `TestMapKeyAssertionCheck` checks
  something narrower.

## 3. Which suites need a display

`bbyu probe display --suite od-unit` ran the whole suite once on Xvfb and once
with `--headless --ignoreHeadlessMode`, in one Godot process each, with the
shards of the December 20 gate run as `probe.shards`.

The whole-suite headless run never finished. After 40.5 minutes it had written
171 errors and 325,786 failures and stopped making progress, so its report says
nothing about any one file. One file that crashes the headless renderer takes
every later file down with it. Two changes to the probe came out of this,
both in this ticket:

- `--alone` skips the whole-suite headless run and runs each file alone, in its
  own Godot process, with a limit of 120 s plus five times the file's normal
  time.
- The probe resumes. A run of the same command on the same code tree is reused
  rather than repeated, so a probe that stops part way picks up where it was.
  The final run reused 37 runs from the first attempt.

Result, with `--alone`, on commit d30f34a:

| | Files | Shards that could drop Xvfb |
|---|---|---|
| Pass the same headless | 108 of 125 | |
| Need a display | 17 (2 unit, 15 integration) | 0 of 8 |

The 17 files that need a display: `tests/unit/campaign_graph_test.gd`,
`tests/unit/boss_uniqueness_test.gd`, and in `tests/integration/`:
`carrier_scene`, `partner_loss_scene`, `speed_presentation`,
`touch_controls`, `scenery_stream`, `resume`, `neon_row_scene`, `track_view`,
`mode_select`, `slagworks_scene`, `drydock_scene`, `main_scene`,
`spire_ramp_scene`, `hud_bars` and `attract`.

No shard can drop Xvfb: `main_scene_test.gd` is in all 8, and `attract_test.gd`
or `touch_controls_test.gd` in most. The gain is in how the shards are cut.
108 files, every unit file but two, could run in headless shards without Xvfb
if the 17 display files were sharded on their own. That is an experiment for
`bbyu ab`, not a change this report makes (section 5).

## 4. What each test is worth: one balance suite

Suite `od-balance`: `tests/unit/balance_test.gd` alone (15 cases, 16 results
with a parameterised case; 127.8 s of test time, 132.7 s wall), mutants from
`scripts/core/**/*.gd` (57 files). Frozen set: 200 mutants (`mutate.cap`),
seed 1. `bbyu quality mutate --matrix --sample 16` then `bbyu suite ledger --value`: every
test run on each sampled mutant, with no early stop.

| | Sample A (path order, before the fix) | Sample B (seeded file order) |
|---|---|---|
| Files the 16 mutants came from | 14, `arcade.gd` to `boss_stride.gd` | 14, `arcade.gd` to `tally.gd` |
| Killed | 2 (12.5%) | 1 (6.3%) |
| Killing tests | `test_a_full_run_pays_within_fifteen_percent…` (2, 1 unique), `test_a_cleared_stage_pays_about_what_it_did`, `test_a_boss_takes_about_two_minutes…` | `test_one_clear_buys_a_few_ranks…` (0.02 s) |
| Tests that kill nothing | 12 of 16 | 15 of 16 |

Across both samples that is 32 distinct mutants and 3 kills. The slowest
case, `test_the_strongest_build_still_fights_a_boss_for_at_least_75_seconds`
(72.2 s, 56.5% of the suite), killed none of the 32. The other two cases over
18 s killed one between them, and a case earlier in the cover killed it too.

How to read it:

- The score says what this sample of mutants reaches, not what the suite is
  worth. The mutants are extreme (`body -> return false`, `pass`,
  `return 0.0`) and spread over all 57 core files. Most land in boss scripts
  that `balance_test.gd` never calls. A suite of balance checks with
  tolerances is built not to fail on small changes.
- No kill in 32 mutants puts the 72 s case's kill rate on this mutant
  population below about 9% (95%, rule of three). That is advisory dead
  weight, as the ledger labels it, not a case to delete. Its value is
  whatever the population misses: a balance regression across bosses that no
  single-function mutant makes.
- The next measurement should take mutants only from the lines the suite
  runs (a coverage-mapped `code:` list, or `--since` on a balance change),
  not from all of `scripts/core`.

Three problems surfaced while making this run. All three are fixed in this
ticket:

- **The sample went to the files that sort first.** `sampleMutants` visited
  files round-robin in path order, so 16 of 57 files always meant the first 16
  alphabetically (sample A: nothing after `boss_*.gd`, never `ride.gd`). The
  file order is now shuffled with the seed.
- **`.bbyu/` was copied into a worktree.** On a clone where `.bbyu/` is not
  ignored, applying the working tree to a mutant's worktree copied the
  worktrees directory into itself (`ERR_FS_CP_EINVAL`). bbyu's own directory
  is never an untracked file now.
- **A Godot worktree has no import cache.** `.godot/` is gitignored, so in
  a fresh worktree GdUnit4's class names do not resolve and the run writes no
  report. This one is config, not code: the example config runs
  `$GODOT_BIN --headless --path . --import` before each suite command, which
  takes about 7 s in a fresh worktree.

## 5. Experiments to run next

Each one is an A/B with both arms named, for `bbyu ab` to decide. Experiments
2 and 3 ran on December 21 (byu-2ef.30); their results follow the list. The
others are still proposals.

1. **Overdrive backup cases, rides computed once.** Suite `od-unit`.
   A: today's `tests/unit/backup_test.gd` (27 cases, 278.8 s; 8 cases of 22 to
   26 s replay whole boss fights per stage). B: a `before()` that plays each
   stage's fight once into a read-only Dictionary, each case asserting one
   property against it. `bbyu ab --suite od-unit --a HEAD --b WORKTREE`.
   At stake: up to 188 s of the 279 (bbyu suite advise, compute-once).
2. **Harness contrast tests reduced to distinct colour pairs.** Suite `e2e`.
   A: today's 312 `* * passes color contrast` tests (391.8 s, 52.5% of the
   suite). B: each distinct foreground and background pair checked once per
   palette. `bbyu ab --suite e2e --a HEAD --b WORKTREE`. **Ran: same quality,
   1.27× faster.**
3. **Harness layout specs on the screens that differ.** Suite `e2e`.
   A: 32 layout titles × 5 projects (121.2 s). B: the same titles on 3 projects
   that cover the distinct breakpoints (iphone18promax, mbp13, ultrawide34).
   `bbyu ab --suite e2e --a HEAD --b WORKTREE`. **Ran: same quality, 1.09×
   faster (clears today's 5% bar, not the 10% bar it ran under).**
4. **Overdrive balance cases, the competent rider run once per stage.** Suite
   `od-unit`. A: today's `boss_guns_balance_test.gd` (17 cases, 149.6 s; four
   groups of near-equal cases). B: the rider's run for each stage computed once
   in `before()`, cases asserting against it.
   `bbyu ab --suite od-unit --a HEAD --b WORKTREE`.
5. **Overdrive shards that drop Xvfb.** Suite `od-unit`. A: today's run, every
   shard on Xvfb. B: the same commit with the 17 display files of section 3
   sharded on their own on Xvfb and the other 108 in `headless` shards, as a
   variant. `bbyu ab --suite od-unit --a HEAD --b HEAD@split`. No shard drops
   Xvfb as cut today, so the gain comes only from cutting them again.

### Results: harness e2e (byu-2ef.30)

Both ran on the pilot clone at 7a7225b, suite `e2e` (4 workers), five ABBA
repetitions per arm under `ab.max_load` 12, with every quality axis bbyu
requires. HoorayHarness itself was not changed: each B arm was a diff in a
worktree of the clone. The patches, mutant generators, mutant lists, configs
and reports are in [experiments/harness-e2e](experiments/harness-e2e/).

| | Experiment 2: contrast | Experiment 3: layout |
|---|---|---|
| Change | each dressed palette on the pages that cover its colour pairs; both sun themes keep all 12 pages | layout specs on 3 screens instead of 5 |
| Tests removed | 169 (312 contrast tests to 143) | 96 (240 layout tests to 144) |
| Wall, median, A → B | 144.0 s → 113.2 s | 143.8 s → 132.1 s |
| Test time, A → B | 503.5 s → 382.9 s | 502.7 s → 461.5 s |
| Speed-up, 95% CI | **1.27× (1.19–1.30)** | 1.09× (1.08–1.11) |
| K: mutants A kills, B keeps | 7 of 30; 7 | 3 of 20; 3 |
| O, F, L | no outcome changed; no flake; no new lint | the same |
| Verdict at the 10% bar of the day | **same-quality-faster** | same-quality-not-faster |
| Verdict at today's 5% bar (`ab.min_gain`) | **same-quality-faster** | **same-quality-faster** |

The two were measured apart, not together. Experiment 2 alone takes 31 s off
a 144 s wall (21%), and test time falls by 24%. The ticket's ceiling of 1.2 to
1.5 minutes for both reductions together was not reached and not measured: the
rest of the suite is neither contrast nor layout, and experiment 3 did not
clear the bar on its own.

**How the pairs were counted.** An instrumented copy of arm A wrote every node
axe checked, with its colours, for each of the 312 tests
(`measure-pairs.patch`). axe passed 10,514 nodes and left 11,028 incomplete
(text over gradients and overlays, where it cannot tell the background); it
failed none. The passing nodes hold 577 distinct (palette, foreground,
background, expected ratio) pairs over 25 palettes. One test per pair, as the
proposal read, would be 577 tests, more than today's 312, so arm B checks each
pair once by page instead: a greedy cover of each palette's pairs takes 3 to 6
of the 12 pages. The two sun themes keep every page, so a page's own colours
are still checked in light and dark.

**The K mutants**, generated mechanically and sampled with a seed, each sent
only to the spec the experiment changes (the other specs are the same in both
arms, so leaving them out can only understate what B keeps):

- Contrast: 15 palette mutants (a foreground token takes the value of the
  surface it is drawn on) and 15 template mutants (a text colour class becomes
  `text-base-300`). A killed 5 palette mutants and 2 template ones. The 23
  survivors are A's own blind spots, not B's: most template mutants sit on
  elements none of the 12 pages shows, and a token used only over a gradient
  is among the nodes axe leaves incomplete.
- Layout: 2 mutants per breakpoint prefix, each removing one class. A killed
  3, all on the chat rail and controls, by tests that run on the phone and
  `mbp13`. Every `2xl:`, `3xl:` and `4xl:` mutant survived in A as well: the
  layout specs assert no sideways scroll and column widths, and do not notice
  a band-specific grid falling back to the smaller one. The two laptops B
  drops are the only screens in the `2xl` and `3xl`-only bands, so the specs'
  blind spot there predates the experiment.

**What it took.** A first attempt gave up: after arm A's cold compile the load
stayed above 12 through `ab.max_retries` 10, about 110 s of backoff in all; 60
retries fixed it. The first layout run's K was wrong and was thrown away: a
mutant's timeout left no time for the app's start-up under parallel workers,
so every layout mutant "died" at 6 s, and each timed-out run left a fake LLM
server holding a port partition. Both were bbyu bugs, fixed in byu-2ef.38
before the run above.

**Still open.** The cover is a measured list, and it moves with the UI: on
HoorayHarness's main 34 commits later, 17 of the 25 palettes' covers differ.
A change to the spec there needs the pairs measured again, or a page set that
does not depend on the measurement (the eight pages that ever appear in a
cover), and its own `bbyu ab` on that commit.

Rule follow-ups found by this pilot (tickets under `byu-2ef`):

- `change-detector`: compare numbers only; a string constant is a name, a key
  or copy.
- `fs-outside-tmp`: report only a path provably outside the test's
  directories (a literal, `File.cwd!`, `priv/`), not one from a helper,
  context or parameter; see `testInfo.outputPath` inside an options object.
- `generated-count`: count only the dimensions a case could take as
  parameters, not frame loops or compared pairs.
- `shared-setup`: do not flag a `before()` whose result the cases only read.
- `wall-clock`: do not flag now shifted by an offset, or two readings
  subtracted.
- `ingest`: take several shard reports as one run (since byu-2ef.26:
  `bbyu suite ingest reports/shard_*/report_1/results.xml --suite od-unit --format junit`).
- `advise`: a finding in another suite's test file under the same cwd was
  counted as a suite-wide setting (od-web got a `no-wait` for a GdUnit file).
  Fixed here.

# Pilot flake baseline: hooray-harness and Overdrive (2026-12-21)

The flake tools' first run on real suites (byu-2ef.23). The question was
how flaky each pilot suite is today, which causes account for the time lost,
and which fixes would buy back the most. Nothing changed in either pilot repo.
Every run, store and report lived in the shared clones at
`~/git/BobsYourUncle-pilot/` (see [PILOT.md](PILOT.md)). Each clone got a fresh
`.bbyu/bbyu.db`, and the stores from the first pilot were kept beside it.

The host has 20 cores and a GPU that it shares with a model server and other
agents. Its load average ranged from 2 to 26, mostly 5 to 15. One suite ran
at a time.

## 1. History: what the gates kept

| Suite | Runs ingested | Distinct trees | Trees run twice or more | Flaky run rate | Detection floor (95%) |
|---|---|---|---|---|---|
| hooray-harness `unit` (ExUnit) | 4 | 2 | 1 tree, 3 runs | 25% (1 of 4) [4.6–70%] | a flip rate above 63% |
| hooray-harness `e2e` (Playwright) | 6 | 5 | 1 tree, 2 runs | 0 of 6 | above 78% |
| Overdrive `od-unit` (GdUnit4) | 16 | 14 | 2 trees, 4 runs | 0 of 16 | above 53% |
| Overdrive `od-web` (journeys) | 5 | 4, and 1 unknown | none | none can be measured | nothing ruled out |

Where the runs came from:

- **`unit`.** The pilot's own JUnit run of 2026-12-20 on `7a7225b1e`, plus three
  `bbyu suite run unit --reps 3` runs on the clone's HEAD. The gate keeps ExUnit
  output only as a text log, which bbyu cannot ingest (section 5). The four
  text logs show one red gate: release-3.11.0 on `74e4ec89` (2026-12-17 01:56)
  had 4 failures. The rerun on the same commit at 02:03 was killed before its
  result line, so no log shows those four tests passing on that tree.
- **`e2e`.** Every `playwright-list` log under `tmp/gates/logs/` and under the
  worktrees' gate logs. The root copies are duplicates of the worktree copies,
  so they were ingested once. Six runs and 603 tests, all passing.
- **`od-unit`.** Every GdUnit4 report beside the hooray-games worktrees: 16
  runs, the sharded ones ingested as one run each (byu-2ef.26). 1,340 tests,
  all passing. The commit of each is the worktree's last commit before the
  report's mtime, because GdUnit4 reports do not name a commit.
- **`od-web`.** The five journey logs. One of them, from the `wel-web`
  worktree (2026-12-18), failed "boots, renders the garage and selects a
  starting loadout" at 42.9 s with "a kill between route 5 s and 13 s". That
  worktree no longer exists, so its commit is unknown.

The floors say what the history is worth. A gate keeps only its last report
per worktree, and a red gate is usually rerun until green, so what survives is
mostly passes. Twenty-two of the 31 runs were on trees run only once. Only a
test failing more than half the time could have shown up. Every flake in
section 2 came from bbyu's own repeated runs, not from history.

## 2. Flakes found

Three hooray-harness unit tests flipped on one tree (`bab53f7a`, the clone's
HEAD). The evidence is 52 whole-suite runs of that tree: three from
`bbyu suite run unit --reps 3` and 49 made by three hunts, plus the hunts'
file-only runs. **The suite failed 8 of 52 whole-suite runs (15.4%,
[8.0–27.5%]) with nothing changed.** That is about one gate run in seven. No
Overdrive GdUnit4 test and no harness Playwright test flipped, but their floors
(section 1) rule out only flakes that fail half the time or more. The Overdrive
journeys are in section 2.2.

### 2.1 hooray-harness `unit`

| Test | Fails (whole-suite runs) | bbyu's class | Read by hand | Evidence |
|---|---|---|---|---|
| `hooray_harness_cli/tui/app_test.exs:357` "mount resume: :new starts a session working in the TUI's repo, not the app's" | 6 of 52 (11.5%, [5.4–23.0%]); 0 of 6 file-only runs | `order` (provoked), repro `bbyu-cb64f`: 2 of 3 under the whole suite shuffled with seed 3 | `async-wait`, not order | Every failure is `assert_receive {:session_event, ...}` for `:done` or `:error` giving up after 10,000 ms. The turn's model request goes to a closed port (`127.0.0.1:1`) and is retried 5 times. In one failure the mailbox held the fourth `:retrying` event ("attempt 4 of 5") 9.2 s after the test began, so the turn needs most of the 10 s deadline even when nothing is wrong. Inside the full suite it runs out. It failed 1 of 16 times in plain order and 5 of 36 shuffled, and those intervals overlap. ExUnit draws a random seed on every run anyway (section 5) |
| `sessions_test.exs:211` "ensure with a persona binds it, on the default agent" | 1 of 52 (1.9%, [0.3–10.1%]); 0 of 10 file-only runs | `unknown`: no hunt condition reproduced it in 22 runs | `concurrency`: a row lock between async tests | See below |
| `work/fleet/dispatcher_test.exs:228` "dispatches a non-default project's ticket in its own workspace" | 1 of 52 (1.9%, [0.3–10.1%]) | `unknown`: 0 failures in 23 runs of the second hunt (file alone, whole suite, one core, 25% CPU quota) | `async-wait` | `assert eventually(...)` gave up with "Expected truthy, got false" at 10.6 s. That run was the first hunt's slowest whole-suite run (88.8 s, load 10.4). `eventually/2` polls every 100 ms until `assert_receive_timeout` (10 s) |

In the TUI test's failure output, the mailbox also held 123 to 210
`{:sessions_changed, id}` messages from other tests' sessions. They do not
cause the failure, but they bury the event the test waits for.

**The persona flake, read from the log.** The failure was not in the test's
body. It happened in `setup`, in `Persona.sync_from_files()`. Its
`INSERT ... ON CONFLICT DO NOTHING` for a shipped persona waited 15 s, and the
pool then killed the connection. The run's log names it: "client ... (test
ensure with a persona binds it...) timed out because it queued and checked out
the connection for longer than 15000ms". `test_helper.exs` commits the
shipped personas once, so that "a test's own sync changes nothing". But in
PostgreSQL a speculative insert still waits when another open transaction has
updated or deleted the conflicting row. Every test runs in its own sandbox
transaction, so any async test that edits a shipped persona in place holds that
row until it ends. One does: `personas_live_test.exs:239` updates `review`
in place. The suite's other persona edits are to rows the test made itself
(`own_copy/1`, unique ids). The lock is held only as long as the holder test
runs, so the flake needs the holder to run past 15 s at the same moment. That
explains why it is rare and why no hunt condition provoked it. With one file,
or on one core, there is no concurrent holder.

**Gate history adds one more red run.** release-3.11.0 on `74e4ec89` failed four
tests at once: `member_test.exs:70`, `dispatcher_test.exs:211` (another
`eventually`), `chain_test.exs:201` ("await done") and
`sandbox_wall_test.exs:451`. Four unrelated waits failing in one run is the
mark of a slow host, the `environment` class, not of four separate bugs. The
first hunt ran `member_test.exs` 42 times and `sessions_test.exs` 22 times
under baseline, alone, shuffle, one core and a 25% CPU quota, with no failure.
That rules out a fail rate above 6.9% for the member tests and above 13% for
the session tests. It never reached the other three files (section 5).

### 2.2 Overdrive `od-web` (the journeys)

The journeys ran through bbyu for the first time: a fresh Web export, then
the gate's Playwright run on the GPU renderer (the od-web suite in
[examples/overdrive.bbyu.config.yaml](../examples/overdrive.bbyu.config.yaml)).
There was one `bbyu suite run od-web`, then a hunt: 3 baseline runs and 2 runs of
`--repeat-each 2`. That is 9 executions of each journey, all on tree `d30f34a`,
which is identical to `94a10ad`, where the gate passed all three on
2026-12-19.

| Journey | Failed | Error |
|---|---|---|
| boots, renders the garage and selects a starting loadout | 7 of 9 | "a kill between route 5 s and 13 s": the rider fires from route 5 to 13 s and hits nothing (kills 0, hits 0). In the two passes it got kills 1, hits 1 over the same route |
| resume a banked campaign, clear both new highways and bosses, then restart | 7 of 9 | "the ordinary-input rider never reaches 0 hull": the scripted rider is offered CONTINUE |
| Retina phone › touch controls, rotation, resize and focus loss | 0 of 9 | |

No run passed all three journeys. **The same code that passed the gate two
days earlier fails most runs on this host today.** That makes the cause
`environment`, not the code. bbyu could not class it (section 5: the hunt
matched none of its own results), so its class is `unknown`, read by hand as
`environment`, and it has no repro command.

What differs is the GPU. A model server held it at 88–95% the whole time
(`nvidia-smi pmon`: llama-server 91%, the journeys' Chrome 1%). The only pass
of "boots" outside the repeated runs came at 04:20, when the GPU read 0%. The
spec makes game state independent of frame rate: each frame runs a fixed
number of ticks. But the rider's decisions come from a status read "up to 12
ticks old", polled in real time every 100 ms. When frames slow down, an input
lands on a different tick, the rider is elsewhere on the road, and a shot that
used to kill misses. The two passes under 93% GPU show this is a matter of
chance under contention, not a certain failure.

The fix belongs in the spec, in Playwright's idiom: decide inputs on exact
ticks. Either give the game a test clock that advances only when the spec
asks (a lockstep `?ticks=` mode, which is not a gameplay setter), or make the
assertions hold for any input timing: "a kill before route 13 s" from a rider
that aims at the enemy it reads from the status, not from one that holds fire
at whatever lane it is in. Until then, run the web gate with nothing else on
the GPU. Overdrive took 72 commits to `main` in the 14 days to 2026-12-21. A
journey gate that fails most runs while the GPU is shared means each of them
either waits for the GPU or is rerun, about 270 s a run.

## 3. Static rules: precision, read by hand

Every diagnostic of the flake rules on both repos was read (the rules of
[FLAKINESS.md](FLAKINESS.md) section 8, plus `sleep` and `global-state`, which
predict the same classes). There are two measures. **As stated** asks whether
the message is true of the code. **As a flake source** asks whether the code can
fail on a rerun of the same tree on the same machine. Recall was checked by
searching both repos for the patterns behind the rules that reported nothing.

| Rule | Diagnostics (harness + Overdrive) | Read | True as stated | Flake source | Notes |
|---|---|---|---|---|---|
| `float-equality` | 5 + 10 | 15 | 10 (67%) | 0 | The 5 false ones multiply whole numbers by 1.25, 1.5 or 2.0 (`Lob.HP * 1.5` with `HP := 30.0 * 110.0 / 24.0`, which is 137.5). Every step is exact, so no order can change a bit. The 10 true ones (`* 0.4`, `30.0 / 18.0 * 0.1`, `* 1.1`, `1.0 + 0.3 + 1.0`, `2 / 3`) are deterministic on one machine and CPU. They would break on a refactor that reorders the arithmetic, not on a rerun |
| `unordered-assert` | 8 + 0 | 8 | 8 (100%) | 0 | All compare `Map.keys/1` or `MapSet.to_list/1` of 2 or 3 keys against a sorted list. Maps of up to 32 keys are sorted by key in every current OTP, so these pass every time. The order is not promised, and an OTP change could break them |
| `racy-assert` | 1 + 0 | 1 | 1 | 1, unobserved | `theme.spec.js:173`: `expect(await layer.locator(':scope > *').count()).toBeGreaterThan(5)` right after `toBeAttached()`. The layer is attached before its children are drawn. Fix: `await expect.poll(() => layer.locator(':scope > *').count()).toBeGreaterThan(5)` |
| `tight-timeout` | 0 | – | – | – | Both Playwright configs set generous timeouts. GdUnit4 and ExUnit tests set none below a second |
| `fixed-port` | 0 | – | – | – | Correct: harness tests that bind use `listen(0)` (`test/support/fakes/fake_host.ex`), and the journeys serve on `server.address().port`. The port numbers in harness tests are strings in URLs that are never bound |
| `quarantine` | 0 | – | – | – | Correct: no `@tag :flaky`, `test.fixme`, `test.fail` or skipped GdUnit4 case |
| `retry-enabled` | 0 | – | – | – | Correct: both Playwright configs set `retries: 0`, and no ExUnit or GdUnit4 setup reruns a failure |
| `sleep` | 0 + 1 | 1 | 0 | 0 | `tick_clock_test.gd:77` `OS.delay_msec(250)` stalls a frame on purpose, to prove a slow frame still runs four ticks. The next line awaits the frame. It waits for nothing |
| `global-state` | 1 + 0 | 1 | 0 | 0 | `cache.spec.js:18` `held = []` in `test.afterEach` is the reset, already listed in PILOT.md as a false positive |

Fewer than ten diagnostics exist for every rule but `float-equality`, so the
others were all read. No rule predicted any flake of section 2. Two are waits
whose work legitimately takes most of a 10 s deadline. One is a database row
lock between async tests, which a rule would need to know which rows two tests
both write to see. One is input timing in a game under GPU contention.

## 4. Causes ranked by seconds lost

Each failure costs a rerun of the unit suite: 74 s, the mean wall time of the
52 whole-suite runs. That is a lower bound, because a gate rerun also repeats
compilation and the other gate steps, and someone has to notice the failure.
The run count is an estimate: 175 commits reached hooray-harness `main` in the
14 days to 2026-12-21, about 88 a week. Assume each one ran the unit gate once.

| Cause | Test | Rate per run | Seconds lost per week [95% interval] |
|---|---|---|---|
| `async-wait`: a 10 s deadline on a turn that retries a refused model request 5 times | TUI `app_test.exs:357` | 11.5% | 748 [350–1,489] |
| `concurrency`: a seeded row held by another async test's transaction | `sessions_test.exs:211` | 1.9% | 125 [22–656] |
| `async-wait`: `eventually/2` runs out at 10 s | `dispatcher_test.exs:228` | 1.9% | 125 [22–656] |
| All flakes together | | 15.4% of runs | 997 [519–1,785], about 17 minutes a week |

Overdrive's GdUnit4 suite showed no flake. Its journeys (section 2.2) are not
in the table because they are not rare: on this host, with the GPU shared, they
fail most runs (7 of 9 executions each), and every gate run on a shared GPU
costs at least one rerun of about 270 s.

### Three fixes to make first

1. **TUI `app_test.exs:357`: end the turn quickly.** The test checks the
   session's workspace, not the retry policy. Give the session a single model
   attempt through the test's own settings scope, so the turn ends with its
   first `econnrefused` in well under a second. Do not raise
   `assert_receive_timeout`: `bbyu flake verify` refuses a raised timeout,
   because it hides the flake without removing it. Then subscribe the test only
   to its session's topic, so a failure shows the event it was waiting for.
   Verify: `bbyu flake verify bbyu-cb64f`. The hunt measured 2 of 3 under
   the repro condition, but verify rules out the lower whole-record rate of
   11.5% (byu-2ef.27): 25 whole-suite runs, about 31 minutes.
2. **`personas_live_test.exs:239`: stop editing a shipped persona in place.**
   This is the test that holds the row, so the fix goes in the holder, not in
   the test that fails. Either give the "a persona whose prompt differs from
   its file is marked" case its own shipped-persona copy under a test root
   (`Persona.sync_from_files(root: ...)` with a unique id, as
   `persona/sync_test.exs` does), or move it to a module with `async: false`.
   ExUnit runs those modules after every async one, so the row is never held
   while another test syncs. Dropping the redundant `Persona.sync_from_files()`
   from `sessions_test.exs`' setup also shrinks the window: `test_helper.exs`
   already committed the rows. Verify: `bbyu flake verify bbyu-dc7bb`. It has
   no hunt repro, so verify reruns the whole suite at its history rate
   (byu-2ef.27). Ruling out 1.9% takes 155 whole-suite runs, about 3 hours;
   raise `flake.verify_max` for it, or the answer is "not confirmed".
3. **`dispatcher_test.exs:228`: trigger the dispatch, then check once.** The
   dispatcher reads projects on a cron (`cron_specs(pid)[:dispatch]` in the
   same file). The test polls `Jido.AgentServer.state/1` for up to 10 s and
   hopes the schedule fires in time, and under load it sometimes does not.
   Have the test send the dispatch signal itself and assert on the state that
   follows. The same `eventually` pattern failed at
   `dispatcher_test.exs:211` in the release-3.11.0 gate. Verify:
   `bbyu flake verify bbyu-bd7be`, as for the persona flake.

The racy assertion at `theme.spec.js:173` (section 3) is a one-line fix with
no observed failure. It belongs with these three, but it cannot be verified
because nothing has failed.

## 5. Where the tools were wrong or blind

Each item says whether it is fixed by a follow-up ticket in epic `byu-2ef` or
recorded in [FLAKINESS.md](FLAKINESS.md).

**The hunt (byu-2ef.27, fixed)**

- **It throws away what its own runs saw.** A whole-suite run made while
  hunting one file reports every test, but the hunt counts only that file's
  targets. In the first hunt, a whole-suite run failed the dispatcher target,
  which belonged to a later file. The hunt then reported that target as
  "unknown, no flake reproduced; over 0 runs". The TUI failure in the same
  hunt was not a target and was not reported at all.
- **It repeats whole-suite runs for every file.** Five target files at about
  65 s per whole-suite run spent the 2,400 s budget on two files. Three files
  got no baseline.
- **`bbyu flake list` leaves hunt runs out.** 49 unperturbed whole-suite runs held
  7 of the 8 flips, and none of them reached the flake record.
- **It classed the TUI flake as `order`.** Shuffled whole-suite runs were
  compared with the file-only baseline, not with whole-suite runs in plain
  order. A test that fails only inside the suite, from CPU or concurrency, then
  looks order-dependent. For ExUnit the shuffle condition is not a
  perturbation anyway: every run already draws a random seed. The fix it
  printed (`on_exit`, `start_supervised!`) does not apply.
- **`provoked` was wrong for the same reason.** The TUI test flipped in
  unperturbed runs, but those were hunt runs, so the history knew nothing of
  them.
- **Verify can call a flake fixed too early.** It rules out the rate of the
  repro tally. For the TUI test that is 2 of 3, so 3 clean runs pass it, while
  the whole-record rate of 11.5% needs 25.
- **Verify needs a hunt repro.** The persona and dispatcher flakes have none,
  so neither can be verified today.

**Ingest and probes (byu-2ef.28, fixed)**

- **One Playwright test had two identities.** A `playwright-json` report names
  files relative to the config's `testDir` (`game.spec.js`). A
  `playwright-list` log names them relative to where Playwright ran
  (`e2e/game.spec.js`). The gate logs and bbyu's own runs therefore stored
  each journey twice. The od-web hunt took its targets from the gate history
  and matched none of its own 5 runs, so it reported "over 0 runs" for
  journeys it had just watched fail 7 of 9 times. History is split the same
  way.
- **A `playwright-list` log keeps no error.** The Overdrive `wel-web` failure
  is stored with no message and no fingerprint, though the log has
  "Error: a kill between route 5 s and 13 s".
- **The hermetic condition could not boot hooray-harness.** bwrap's read-only
  root made the app's egress listener under `$XDG_RUNTIME_DIR` fail with
  `:erofs`, so the perturbation tested the probe and not the suite.

**Rules (byu-2ef.29, fixed: 3 of the 5 `float-equality` and the `sleep` one; see FLAKINESS section 8)**

- `float-equality` flags exact arithmetic, and its message promises a flip
  that a rerun cannot produce. `sleep` flags a deliberate frame stall
  (section 3).

**Recorded in FLAKINESS.md, no code change**

- **Gate history is survivorship.** A gate keeps only its last report per
  worktree, and red gates are rerun until green, so the floors stayed between
  53% and 78%. The record needs every gate report as it is written.
- **ExUnit text logs cannot be ingested.** The four release logs showed a red
  gate, which had to be read by hand.
- **Reports with no commit** (GdUnit4, logs) were put on a tree by file mtime.
- **The load guard blocked the first hunt.** This host idles at a load of 5 to
  8, above the default `ab.max_load` of 4, so every perturbation was skipped.
  The pilot configs now use 12. A long hunt also raises the one-minute load
  itself.
- **Tools that were not installed:** `stress-ng` and `faketime`. Neither suite
  has a `run_copies` command. The stress, clock and parallel-copies conditions
  never ran.
- **No static rule sees a lock between async database tests.** History and
  the pool's log message found it. A rule would need to know which rows two
  tests both write.

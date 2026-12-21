# Runtime probes

`bbyu probe hermetic|order|pollution|display [--suite S] [--alone] [--json]` runs a suite
in ways its normal runs do not, and turns what it measured into `measured`
findings (PLAN 6.0 and 6.2). Static rules catch what a test says it does; the
probes catch what it does. Rerunning a suite until something flakes is too
costly to be the detector, so each probe looks for a cause.

Every probe run is stored with purpose `probe`, so the ledger and the A/B
baselines never read it. Each probe keeps its full result in the `probes`
table. Findings land in the store like lint findings: `bbyu finding list`, `ack`,
`explain` and `check` see them. A probe that measures the whole suite closes
the findings of its rule that it no longer finds. A probe that cannot measure
something fails with the reason, and never reports a pass it did not measure.

Config, all optional:

```yaml
probe:
  writable: [_build, deps]      # hermetic: paths (from the project root) left writable
  seeds: 3                      # order: shuffled runs
  seed: 1                       # order: the first seed
  headless_variant: headless    # display: the suite variant that runs Godot with --headless
  shards:                       # display: shard name to test-file globs (default: one per file)
    unit: ["tests/unit/**"]
suites:
  my-suite:
    workers: 4                  # parallel efficiency (bbyu suite ledger)
```

## `hermetic`: no network, no disk

**Measures.** The suite runs once normally and once under
`bwrap --unshare-net` with the root mounted read-only, a tmpfs on `/tmp` and
`/var/tmp`, `TMPDIR=/tmp`, the report directory and each `probe.writable`
path bound read-write, and the project itself shown read-only again (it may
live under `/tmp`). `$XDG_RUNTIME_DIR`, when set, is covered by a fresh
writable directory under the report directory, as `/tmp` is: an app that opens
a socket there would otherwise fail on the read-only root. A test that passed normally and fails in the sandbox is
rerun both ways (its files alone, when the suite has `run_files`). Only a test
that fails in the sandbox twice and passes normally twice gets a
`non-hermetic` finding, so one flaky failure is not reported.

**Cannot see.** Which of the two it needed: the network or the disk. The
failure message is in the finding. A test that reaches a service on loopback
(a database on `localhost`) passes, because loopback works in the sandbox. A
suite that cannot start at all in the sandbox (it compiles into a read-only
`_build`, or downloads at start) produces no report: the probe fails and names
the log, and says when the log shows a read-only file system error (`erofs`).
A flake hunt's `hermetic` condition is skipped with the same reason. List what the build writes in `probe.writable`; a path missing after
the normal run is created as an empty directory, since bwrap binds only paths
that exist.

**Needs.** `bwrap` (bubblewrap) on `PATH`, and unprivileged user namespaces.
With either missing the probe exits 1 and says which.

## `order`: victims and polluters

**Measures.** The suite runs normally, then `--seeds K` more times with the
test files in a seeded shuffled order through `run_files`. ExUnit also gets
`--seed N`, which shuffles the tests within each module; it does not reorder
modules, which run in the order their files loaded. A test whose
outcome changes is examined as iFixFlakies does:

- it passes when its file runs alone: a **victim**. The files that ran before
  it in a failing order are bisected (each step runs a subset, then the
  victim's file) to the one after which it fails: the **polluter**.
- it fails when its file runs alone: **brittle**. The files before it in a
  passing order are bisected to the one it needs first: the **state-setter**.

Bisection runs files in the order given, so the polluter is named as a file,
and as a test when that file holds one test. ExUnit is the exception: `mix
test` loads test files in parallel, so module order only roughly follows the
command line. For ExUnit the candidates are every other file, and each
bisection step runs with up to three seeds (the one that exposed the change
first) and counts if any run reproduces it. One `order-dependent` finding per
victim or brittle test names both sides. At most 10 changed tests are examined
per probe; the rest are listed.

**Cannot see.** A polluter in the victim's own file (each file runs as a unit),
an effect that needs two files together (reported as "depends on more than one
file"), and dependence that none of the K orders exposed. A runner that does
not honour the file order it is given (Playwright with several workers) gives
no reliable order: run it with one worker for this probe.

## `pollution`: what a test leaves behind

**Measures, for every runner.** `git status` and file stamps (size, mtime)
under the suite's directory, before and after the run. When the suite leaves a
file new or changed, each test file runs alone to say which one writes it. A
path that every single-file run writes is the runner's own output (a cache, a
counter) and is listed, not reported. `.bbyu/` is never counted.

**Measures, through a helper** that bbyu loads from outside the project. No
project file refers to it, and nothing is committed:

| Runner | Helper | How it loads | What it records per test |
|---|---|---|---|
| ExUnit | `Bbyu.Pollution` in `src/runners/exunit_formatter.exs` | the formatter shim bbyu already loads (`elixir -r … -S mix test --formatter Bbyu.Formatter`), switched on by `BBYU_POLLUTION_OUT` | named ETS tables, registered names, application env keys, the persistent-term count, processes still alive (by registered name or initial call); per Ecto repo (Postgres or SQLite), table row counts before and after the whole run, read with `Sandbox.unboxed_run` |
| GdUnit4 (5.1 or later) | `src/probes/gdunit_hook.gd` | a test session hook: the probe runs the suite in a scratch worktree (with the `.godot` import cache copied in), copies the hook to `res://.bbyu-probe/` and registers it in an `override.cfg` there | orphan nodes, every autoload's script variables, files under `user://` (new or rewritten; `logs`, `shader_cache` and `vulkan` skipped), `Engine.time_scale`, InputMap actions |
| Playwright | `src/probes/playwright_fixture.js` | `NODE_OPTIONS=--import=<file>`: the project's own `@playwright/test` imports and requires (ES modules, CommonJS and TypeScript specs) get `test` extended with one automatic fixture | requests to a non-loopback host are aborted, recorded as `non-hermetic`, and fail the test; storage changed in a browser context the test did not create (one shared through a worker fixture or `beforeAll`) |

A resource is reported only if it is still there when the run ends; a test
that restores what it changed is not. Each helper writes one JSON line per
resource to `$BBYU_POLLUTION_OUT`, and the probe fails if the helper wrote
nothing (it did not load).

ExUnit formatters get events by cast, after later tests may already have run,
so the shim cannot see which test left a resource. It records where the
resource first appeared (`at`) and the order the tests finished in. The probe
then reruns the tests from that point on with `mix test file:line …` and
bisects to the one that leaves the resource again. A resource no single test
reproduces is reported for the suite.

**Cannot see.** State outside the suite's directory and the runtime's own
memory: host-wide temp files (other processes write there too), external
services, Godot state that is not an autoload variable, a Playwright context a
test creates and closes itself, and a test's own per-test `context` (Playwright
throws it away after the test anyway). ExUnit attribution reruns tests in a
fresh VM, so a leak that needs an earlier test's state to happen is reported
for the suite. Ecto row counts were checked against the formatter's code paths,
not yet against a live repository (byu-2ef.14 runs it on hooray-harness).

## `display`: which GdUnit4 suites need Xvfb

**Measures.** The suite runs normally and with the variant named by
`probe.headless_variant` (default `headless`), which you define with a run
command that starts Godot with `--headless`. A test file passes headless when
every test in it passed in the normal run and passed headless too. A file that
differs is rerun alone headless (when the variant has `run_files`), because a
crash in one file can sink a whole headless run. A shard (from
`probe.shards`, or one per file) whose files all pass headless could drop Xvfb.
The probe only measures: no finding, and gates keep running as they do.

```yaml
suites:
  od-unit:
    runner: gdunit4
    variants:
      headless:
        run: "bash addons/gdUnit4/runtest.sh --headless --ignoreHeadlessMode -a res://tests -rd {report_dir}"
        run_files: "bash addons/gdUnit4/runtest.sh --headless --ignoreHeadlessMode {files:-a res://%} -rd {report_dir}"
```

`--alone` skips the whole-suite headless run and runs every file alone
headless, each with a limit of 120 s plus five times its normal time (capped at
the suite's `timeout`). Use it when one crashing file sinks the whole headless
run: on Overdrive that run hung after 40 minutes with 171 errors and no usable
report (docs/PILOT.md section 3). The probe resumes. A run of the same command
(report directory aside) on the same code tree, from an earlier probe or suite
run, is reused rather than run again, so a probe that stopped part way picks
up where it left off. The text says how many runs it reused.

**Cannot see.** Rendering differences that no assertion checks: a file passes
headless when its tests pass, not when its frames look the same.

## `memo`: results cases recompute

**Measures.** `probe.memo` names GDScript functions, as
`path/to/script.gd:function` relative to the suite's `cwd`. In a scratch
worktree, bbyu renames each one and appends a wrapper with the same signature
that times the original and passes a hash of its arguments (`var_to_str`) and
of its result to `gdunit_memo_hook.gd`, a GdUnit4 session hook registered there
through `override.cfg`. Neither the project nor any test refers to them. After
one run, two or more cases that called a function with the same arguments and
got the same result are a `repeated-setup` finding (low severity) with the
seconds computing each result once would save. Calls in a suite `before()` are
already shared and are not counted.

```yaml
probe:
  memo: ["scripts/catalog.gd:picture", "scripts/level_builder.gd:build"]
```

**Cannot see.** Work done outside the named functions, and arguments whose
`var_to_str` text differs although the values are equal for the function (an
object with a changing field it ignores). The same arguments giving different
results in one run mean the function is not deterministic: it is listed and
not reported.

## `flake hunt`: name the cause, keep a repro

`bbyu flake hunt [--suite S] [--tests <file[:name]>...] [--changed] [--budget SECONDS] [--reps N]`
runs flaky tests under the condition that provokes each cause class
(docs/FLAKINESS.md section 4). Targets default to the open `flaky` findings
`bbyu flake list` recorded; `--tests` names files or tests, `--changed` takes the
test files changed against the merge base.

Per test file: `flake.reps` baseline runs of the file alone, then each
perturbation in turn. A condition stops once every open target has failed
twice under it. A target is classed by the first perturbation that separates:
a fail rate whose 95% Wilson interval sits above the baseline's, or two
failures against a clean baseline. Nothing separates: `unknown`, with how
often it failed across the hunt and the fail rate the runs rule out; a target
the budget never reached is "not run".

**Every run counts.** A whole-suite condition runs once for all the target
files: an earlier file's whole-suite runs serve the next file's targets. At
the end every run of the hunt is read once, and each target's tally covers
all of them, whichever file was being hunted. A test that is not a target but
failed is listed as "also failed (not a target)" with its runs and a message.
Runs under no perturbation (the file alone, the whole suite in its usual
order, an ExUnit suite under a given seed, since every ExUnit run draws one)
are stored as purpose `hunt` and are history for `bbyu flake list`; perturbed and
bisection runs are probes.

| Perturbation | How | Class |
|---|---|---|
| `twice` | ExUnit `--repeat-until-failure 2`, Playwright `--repeat-each 2 --workers 1`, else the suite's `run_repeat` (`{n}`) | `self-pollution` |
| `alone` | The whole suite in its normal order, against the file alone (the baseline). Failing only in the suite: a victim; failing only alone: a brittle test | `order` |
| `shuffle` | The whole suite in seeded shuffled file orders (ExUnit also `--seed`), against the whole suite in its usual order | `order` |
| `quota-vs-cores` | A CPU quota of `flake.oversub_cpus` cores (default 2) against that many whole cores: `{cpus: N}` against `{cpuset: N}` under the container backend, `CPUQuota` against `taskset` on the host. Failing under the quota only (or at all while throttled in more than `flake.oversub_min`% of its periods) is `oversubscribed`; under both, `async-wait` | `oversubscribed` |
| `one-core` | Profile `{cpus: 1}`: `taskset -c 0` | `async-wait` |
| `cpu-quota` | Profile `{cpu_quota: N}`: `systemd-run --user --scope -p CPUQuota=N%` (`flake.cpu_quota`, default 25) | `async-wait` |
| `stress` | Profile `{cpu_stress: true}`: `stress-ng --cpu 0` beside the run | `async-wait` |
| `parallel-copies` | Playwright `--repeat-each N --workers N`, else `run_copies` (`{n}`); N is `flake.copies` | `concurrency` |
| `workers-1` | ExUnit `--max-cases 1`, Playwright `--workers 1`; separates when the test passes there and fails normally | `concurrency` |
| `tz` | `TZ=Pacific/Kiritimati` and `TZ=Etc/GMT+12` | `time` |
| `clock` | libfaketime at 23:59:58 on a year end and a month end, and just before a DST change | `time` |
| `seed` | `probe.seeds` seeds from `probe.seed`: ExUnit `--seed`, else `run_seed` (`{seed}`) | `random` |
| `hermetic` | The hermetic probe's sandbox: `bwrap --unshare-net`, read-only disk | `external` |
| `memory-cap` | Profile `{memory: flake.memory_cap}` (default `1G`): `MemoryMax` with swap off | `memory-pressure` |
| `gpu-busy` | Profile `{gpu: busy}`: `flake.gpu_stress` (else `stress-ng --gpu 1`) beside the run. A run whose GPU the load sampler did not see busy (`flake.gpu_busy_min`) is discarded | `gpu-contention` |

**Minimised where cheap.** Order: the files before the target are bisected to
the one it depends on, and the repro runs just that pair; the files that one
leaves behind (and the target's own file does not) are named. A victim must
also pass with that file run after it. One that fails either way, or that no
single file before it fails, fails in company (CPU or concurrency inside the
suite): it stays `unknown`, with a note and a repro of the condition it failed
under. CPU: a binary
search for the highest quota at which it still fails. Zone, clock and seed:
each is its own condition, so the one that fails is the one in the repro.

**Result.** Per target: the class, the fail rate under the condition with its
interval, the baseline, the mean host load, the fix in the suite's idiom, and
the shell command that reruns the condition. `bbyu flake repro <id>` (the
`flaky` finding id) reruns it `--reps` times and prints the command. One
failing and one passing run's output are kept under `.bbyu/flakes/<id>/`. The
hunt is stored as a probe record of kind `flake`, and on the test's `flaky`
finding (value: the fail rate under the condition). A failure seen only under
a perturbation, never as a flip in history, is `provoked` and one severity
lower; it stays open until a later hunt says otherwise.

**Tools.** A perturbation whose tool is missing is skipped, with the tool
named; the hunt still exits 0. `bbyu repo doctor` lists each perturbation as
available or not. `flake.wrappers` replaces a wrapper (`{cmd}` is the run as
`/bin/sh -c '...'`, `{quota}` and `{time}` fill in), which is how bbyu's own
tests inject them.

**Load.** Above `ab.max_load` only `stress` and `parallel-copies`, which make
their own load, run; the others are listed as skipped with the load. The hunt
stops before a run that would pass `--budget` (default `flake.budget`, 900 s)
and lists what it did not try.

```yaml
flake: { reps: 3, budget: 900, copies: 4, cpu_quota: 25, wrappers: {}, verify_max: 60, quarantine_max: 5, hook_budget_s: 60,
         memory_cap: 1G, gpu_stress: null, gpu_busy_min: 50, sweep_stop: 0.2, oversub_min: 25, oversub_cpus: 2 }   # the defaults
```

**Cannot see.** A flake rarer than about one in `reps` runs under every
condition; a runtime libfaketime does not reach (the zone always works); and a
failure that needs two conditions at once.

## `probe hardware`: the level at which each test starts to fail

`bbyu probe hardware [--suite S] [--profiles a,b,c] [--reps N] [--json]` runs
the whole suite on full hardware, then under each profile from most hardware
to least, `--reps` times each (default 2). Profiles default to all of them:
the built-in `half`, `quarter`, `2c` and `1c`, and the project's own
(docs/FLAKINESS.md 14.3). A profile this machine cannot apply in full is
skipped, with what is missing.

Per test that failed anywhere: the fail rate at each level with its 95%
Wilson interval, whether it rises as hardware falls, the weakest level it
passed every time walking down from full hardware, and its class: the
resource of the first profile it failed under (`async-wait` for CPU,
`memory-pressure`, `gpu-contention`). A test that fails on full hardware is
not about hardware and is not classed.

With `ci_profile` set, a failure at a level with at least the CI profile's
hardware is a `flaky` finding with the profile as its repro (`bbyu flake
repro` reruns the suite under it). A failure only below it is `provoked`:
headroom, information only. Once more than `flake.sweep_stop` (20%) of the
suite fails at a level, the sweep stops descending there and says so.

The suite's **headroom** (the weakest level it stayed green at) is stored
with each sweep, and `bbyu flake list` prints how it moved since the last one.
The sweep does not start above `ab.max_load` or while another bbyu process
runs the suite. `bbyu suite run --profile P` and `bbyu ab --profile P` run on one
profile; `bbyu repo doctor` lists each control and profile.

```yaml
profiles:
  2c4g: { cpus: 2, memory: 4G }
  gpu-busy: { gpu: busy }
ci_profile: 2c4g
```

**Under the container backend** (`hardware.backend: container`,
docs/FLAKINESS.md 14.5) every level runs in one image id, and the top is
`container-full`, the image with no limit. A host run on full hardware comes
first as a reference, not a level. A test whose outcome there and in
`container-full` separates is an `environment` finding naming the image: the
image differs from the host, not the hardware. Headroom is never compared with
a sweep on another backend or in another image; the sweep says so instead.

```yaml
hardware:
  backend: container
  container: { image: "ghcr.io/acme/ci:2026-12", env: [MIX_ENV], network: none }
profiles:
  ci-runner: { cpus: 4, memory: 16G, shm: 1G, io: { write_bps: 200M } }
ci_profile: ci-runner
```

### Flake verify: proof that a fix worked

`bbyu flake verify <id>` first reads the change since the hunt (from the
commit its runs recorded, else HEAD) with the weakened-test guard. A change
to the flaky test's file, or a file-wide change anywhere, that adds a retry,
raises a timeout, adds a sleep, skips a test, loosens an assertion or turns a
module serial (ExUnit losing `async: true`; Playwright `test.describe.serial`,
`mode: 'serial'`, `workers: 1`, or losing `fullyParallel: true`) is refused by
name, with exit 1 and no runs.

Then it reruns the hunt's repro on the working tree. A repro that failed every
recorded run must pass twice; otherwise it needs `ceil(ln 0.05 / ln(1 − p))`
passes in a row, where `p` is the lower of the recorded rate and the test's
flip rate in history (14 at 20%). A flake seen only in history, with no hunt
repro, is verified by rerunning the whole suite under normal conditions at its
history rate, reading the change since the commit of its latest flip. Above
`flake.verify_max` it answers "not confirmed: needs n runs" without running.
After a failure it runs on to the hunt's own count and prints the rate now,
with exit 1. On success the `flaky` finding is closed with the runs named in
its message; `bbyu flake list` reopens it only for a flip after the verification.
Every verification is kept as a probe record of kind `flake-verify`.

### Nominate: an agent's class, shown only once reproduced

With `inference: on`, `bbyu flake nominate <id> --class C --model M
[--critique TEXT]` (MCP `bbyu_flake_nominate`) takes a cause class for an open
`flaky` finding that no hunt classed. It is stored as a nomination
(`src/claims/nominations.ts`, rule `flake-class`, prompt `flake-class/1`) with a
hidden inferential finding, once per test and class. bbyu then hunts the test
with only that class's perturbations (`time`: zone and clock; `random`: seeds;
and so on). When they separate it from its baseline, the hunt's result and the
`flaky` finding carry the class ("class nominated by M, reproduced"), the
nomination is confirmed and its own finding closes, so one finding remains.
When they do not, the nomination stays hidden (a conviction record of kind
`unmeasured` keeps why) and the command exits 1. Classes with no perturbation
(`unordered`, `float`, `environment`, `product-race`) cannot be nominated: no
run could confirm them.

### In the agent's loop

- **Turn end.** The hook hunts the test files the turn changed, in the
  background, within `flake.hook_budget_s` (60 s), and leaves one note per
  classed flake for the next prompt: class, test, repro id, fix. It skips the
  hunt above `ab.max_load` or while another bbyu process holds the suite, and
  says so (docs/HARNESSES.md).
- **`bbyu harness prime`** lists the cause classes hunts have named in each suite with
  their counts and the fix for each, the detection floor of the flake record,
  and the open quarantines with days to expiry.
- **`bbyu change diff`** gives each new or changed test its hunt result for the file as
  it is now (the hunt keeps the file's content hash), or "not hunted".
- **`bbyu suite advise`** turns each flake group (a co-failure cluster, or tests with
  the same failure) into a `fix-flake` item ranked with the speed items by the
  seconds its flips cost, with its class, the repro command (or the hunt to run
  when no class is named) and the `bbyu flake verify` command.

### Quarantine

A test that may not block the gate yet is quarantined in its ecosystem's own
form, with a ticket and an end date:

| Stack | Mark |
|---|---|
| ExUnit | `@tag quarantine: "APP-12 until 2027-01-15"` (also on `@moduletag` and `@describetag`) |
| Playwright | `tag: '@quarantine'` with `annotation: { type: 'quarantine', description: 'APP-12 until 2027-01-15' }` |
| GdUnit4 | under the suite in `bbyu.config.yaml`: `quarantine: [{ test: <name or file › name>, ticket: APP-12, until: 2027-01-15 }]` |

The `quarantine` rule fires on a mark with no ticket, no date or a past date
(today's date reaches the rule as an option, so it stays pure). `bbyu check`
lists every valid quarantine; a measured finding on a quarantined test is
listed as held and does not fail it. More open quarantines in a suite than
`flake.quarantine_max` fails `bbyu check`. A quarantined test keeps running:
`bbyu ab` leaves it out of O and lists it, and quarantined and known-flaky
tests (an open `flaky` finding) never count as killers on K or catchers on R
in either arm. They are listed as unreliable.

## Parallel efficiency

`bbyu suite ledger` prints the latest run's parallel efficiency: summed test time
over wall time times workers (`suites.<name>.workers`, default 1). Near 1, the
workers are busy; well below 1, they wait on each other, on setup, or on the
slowest shard.

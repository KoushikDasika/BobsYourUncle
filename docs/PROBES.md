# Runtime probes

`bbyu probe hermetic|order|pollution|display [--suite S] [--json]` runs a suite
in ways its normal runs do not, and turns what it measured into `measured`
findings (PLAN 6.0 and 6.2). Static rules catch what a test says it does; the
probes catch what it does. Rerunning a suite until something flakes is too
costly to be the detector, so each probe looks for a cause.

Every probe run is stored with purpose `probe`, so the ledger and the A/B
baselines never read it. Each probe keeps its full result in the `probes`
table. Findings land in the store like lint findings: `bbyu findings`, `ack`,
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
    workers: 4                  # parallel efficiency (bbyu ledger)
```

## `hermetic`: no network, no disk

**Measures.** The suite runs once normally and once under
`bwrap --unshare-net` with the root mounted read-only, a tmpfs on `/tmp` and
`/var/tmp`, `TMPDIR=/tmp`, the report directory and each `probe.writable`
path bound read-write, and the project itself shown read-only again (it may
live under `/tmp`). A test that passed normally and fails in the sandbox is
rerun both ways (its files alone, when the suite has `run_files`). Only a test
that fails in the sandbox twice and passes normally twice gets a
`non-hermetic` finding, so one flaky failure is not reported.

**Cannot see.** Which of the two it needed: the network or the disk. The
failure message is in the finding. A test that reaches a service on loopback
(a database on `localhost`) passes, because loopback works in the sandbox. A
suite that cannot start at all in the sandbox (it compiles into a read-only
`_build`, or downloads at start) produces no report: the probe fails and names
the log. List what the build writes in `probe.writable`; a path missing after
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

## Parallel efficiency

`bbyu ledger` prints the latest run's parallel efficiency: summed test time
over wall time times workers (`suites.<name>.workers`, default 1). Near 1, the
workers are busy; well below 1, they wait on each other, on setup, or on the
slowest shard.

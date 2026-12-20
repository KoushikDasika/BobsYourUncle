# BobsYourUncle (`bbyu`)

A test-suite evaluator for codebases where agents write most of the code and
the tests. It measures what each test costs and what only it catches, runs A/B
experiments that show a faster suite kept the same quality, and gives coding
agents guards against slow, shared or weakened tests. It pairs with
[BobsMyUncle](https://github.com/johnkabler/BobsMyUncle).

- [docs/PLAN.md](docs/PLAN.md): research, design, decisions and phases.
- [docs/READING.md](docs/READING.md): the reading list behind the design.
- `test/fixtures/pilot/`: sample report files from the two pilot repos.
- Tickets: beadwork. Run `bw ready`.

## Install and run

Node 22.5 or later (for `node:sqlite`) and pnpm.

```sh
pnpm install      # also builds dist/
node bin/bbyu.js --help
```

State lives in `.bbyu/` (git-ignored; `bbyu init` adds it to `.git/info/exclude`).

## Commands

| Command | What it does |
|---|---|
| `bbyu init [--local] [--force]` | Write `bbyu.config.yaml` (or `.bbyu/config.yaml` with `--local`) with detected ExUnit, GdUnit4 and Playwright suites |
| `bbyu doctor` | Check Node, config, store and each suite's `cwd` |
| `bbyu status` | One line: suites, tests, runs, open findings |
| `bbyu ingest <report> --suite S --format F` | Store one run from a report. Formats: `junit`, `playwright-json`, `playwright-list`, `shard-times`; `stryker` and `muex` store a mutant set with its kills |
| `bbyu ledger [--suite S] [--top N] [--last N] [--json]` | Measured cost per suite |
| `bbyu run <suite> [--variant V] [--reps N] [--timeout S]` | Run a suite, record wall and CPU time, load, cores and commit, ingest its report |
| `bbyu mutate [--suite S] [--since ref] [--cap N] [--json]` | Freeze a mutant set for the code tree and run it: killed, timed out, survived, invalid |
| `bbyu ab --suite S [--a ref[@variant]] [--b ref[@variant]] [--reps N] [--json]` | A/B experiment: speed-up with a 95% interval and the quality axes |
| `bbyu lint [paths] [--changed] [--stdin --stdin-filename F] [--format text\|json\|sarif\|github]` | Static rules on test files, like a linter; writes nothing. `--print-docs` prints `docs/RULES.md` |
| `bbyu scan` | Lint every test file and record findings in the store |
| `bbyu findings [--new] [--json]` | Open findings (scans first); `--new`: new or worse since the baseline |
| `bbyu explain <id>` | A finding's rule, why it matters, its status and its diagnostics |
| `bbyu ack <id> <reason>` | Hide a finding until it gets worse |
| `bbyu baseline` | Record every open finding as known |
| `bbyu check [--new]` | Exit 1 on (new) high or medium findings; the command for a gate |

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

### `bbyu mutate`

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

### `bbyu ledger --json`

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
  "misfiled": [{ "file": "…", "case": "…", "project": "", "seconds": 81.5, "layer": "unit" }]
}
```

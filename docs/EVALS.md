# Evals for bbyu itself

`bbyu gap selftest` measures bbyu's own judgements (PLAN 9). There are two parts.
Planted smells score the static rules, and hand labels score the model that
nominates claims.

## Planted smells: `bbyu gap selftest --target <repo>`

```
bbyu gap selftest --target ../hooray-harness [--rules sleep,no-assert] [--max-files 40] [--json]
```

1. **Copy the target.** It copies the target's source files, its config and
   its project markers (`project.godot`, `mix.exs`, `package.json`) to a temp
   directory, then removes the copy when it is done. Only the files git lists
   are copied: tracked and untracked files, but nothing ignored, so
   `.hooray/worktrees/` and the like stay out. Outside a repository it walks
   the tree and skips dependency and build directories. The target is only
   read, and a test checks that every file in it is byte-identical before and
   after a run.
2. **Measure every rule everywhere.** Every rule being measured is switched on
   at `warn` with its configured options, and per-file `overrides` are
   dropped.
3. **Count negatives.** The untouched copy is linted first. Every diagnostic a
   measured rule gives there counts as a false positive.
4. **Plant positives.** It samples up to `--max-files` test files (default
   40), spread evenly over the sorted list. Each injector then plants one
   fault in one file at a time, in the first test case that suits it. It skips
   a case where that rule already reports. Each fault is linted alone, with
   the rest of the project as it is. The fault is caught (a true positive)
   when the rule's diagnostic count in that file goes up; otherwise it is a
   miss (a false negative).

| Rule | ExUnit | GdUnit4 | Playwright |
|---|---|---|---|
| serial-only | drop `async: true` | module var bumped in the case | `test.describe.configure({ mode: 'serial' })` |
| global-state | `Application.put_env` | `Engine.time_scale = 0.5` | module `let` bumped in the case |
| sleep | `Process.sleep(10)` | `await get_tree().create_timer(0.1).timeout` | `page.waitForTimeout(100)` |
| wall-clock | `DateTime.utc_now()` | `Time.get_unix_time_from_system()` | `Date.now()` |
| unseeded-random | `Enum.random(1..10)` | `randi()` | `Math.random()` |
| fs-outside-tmp | `File.write!` to the cwd | `FileAccess.open("user://…")` | `node:fs` import, `writeFileSync` to the cwd |
| network | `Req.get` to a public host | `HTTPRequest.new()` | `page.goto` to a public host |
| subprocess | `System.cmd` | `OS.execute` | `node:child_process` import, `execSync` |
| shared-setup | `setup_all` that starts an Agent | `before()` that builds an object | `test.beforeAll` that opens a page |
| no-assert | every assertion becomes `:ok` | … becomes `pass` | … becomes `void 0` |
| weak-assert | `assert x != nil` | `assert_that(x).is_not_null()` | `expect(x).toBeTruthy()` |

Some injectors skip a case or a file on purpose:

- **no-assert** skips a case that would still check something with its
  assertions removed. That covers a call to a helper the project index knows
  asserts, a call to a helper imported from the project that bbyu cannot
  follow (JavaScript), and an Elixir match on a pattern (`{:ok, n} = …`). The
  rule gives those the benefit of the doubt, so planting there would score a
  correct silence as a miss.
- **no-assert and weak-assert** skip a case if any of its assertions cannot be
  rewritten: `assert_receive`, `flunk`, an unchained GdUnit4 assert, or a bare
  `expect(x)`.
- **JavaScript files that another runner owns** get no faults: `node:test`,
  vitest, mocha, jest, ava, tap or uvu. The Playwright rules do not apply to
  them.
- **Rules with no injector:** generated-count, layer-reason, layer-import and
  change-detector. They fire only on a layer map, a config option or the code
  under test, and a planted line cannot supply those. Their valid and invalid
  snippets in `src/rules/` test them instead.

### Reading the table

```
rule              TP   FN   FP  precision  recall
sleep              4    0    1       0.80    1.00  advisory
no-assert          4    0    0       1.00    1.00

false positives (diagnostics on the untouched copy):
  sleep test/my_app/debounce_test.exs:8 `Process.sleep` waits a fixed time instead of for the event.

below precision 0.90, advisory: sleep
```

- Precision is TP / (TP + FP), and recall is TP / (TP + FN). A dash means
  nothing was counted.
- **A false positive is any diagnostic on the untouched suite.** Real suites
  have real smells, so the printed precision is a lower bound. Review the
  list. A diagnostic that is right is a real smell, not a rule error: fix the
  test, or keep it with `bbyu:allow <rule> <reason>` on its line, and the
  next run no longer counts it. A diagnostic that is wrong is a rule bug: add
  it to the rule's `valid` snippets and fix the rule.
- **Misses** list the file and line of each planted fault the rule did not
  report. Each one is a recall bug in the rule, or an injector that planted
  something the rule rightly ignores.

### The precision floor

A tier-0 rule whose measured precision is below **0.90** stays advisory.
Leave it at `warn` or `info` in the preset, and do not let a gate fail on it,
until the false-positive list is reviewed and the rule or the suite is fixed.
A false finding costs an agent a wrong edit, and more than a missed one costs.

### Pilot runs (2026-12-20)

Both runs sampled 40 files at the default setting. The target's `git status`
was unchanged after each run.

| | hooray-harness | hooray-games |
|---|---|---|
| Test files, sampled, faults planted | 546, 40, 410 | 72, 40, 356 |
| Time | 16 s | 8 s |
| Recall | 1.00 for every rule | 1.00 for every rule |
| Precision below 0.90 | wall-clock 0.34 (74 FP), fs-outside-tmp 0.03 (1115), subprocess 0.28 (98) | serial-only 0.88 (5), sleep 0.80 (8), fs-outside-tmp 0.41 (47) |
| Other false positives | serial-only, global-state and sleep 1 each, weak-assert 2 | wall-clock 2 |

Reviewing the lists:

- **Real smells in the suites:**
  - `workers: 1` in Playwright configs.
  - `page.waitForTimeout` in pixel-fill.
  - A `Process.sleep` in a hooks runner test.
  - A module variable written in `afterEach`.
- **Mostly genuine reads of the real clock:** the wall-clock hits.
- **A known gap in the rule:** fs-outside-tmp and subprocess fire on any
  `File`/`fs` or `System.cmd`/`child_process` call, and cannot tell when a
  path or command is a temp one built at runtime. They are advisory for that
  reason.
- **Two rule bugs the selftest found, now fixed:**
  - hooray-games had 13 no-assert false positives in `node:test` files under
    `e2e/` (`navigation.test.js`, `serve.test.js`). `isPlaywright` now treats
    a file that imports another test runner as not Playwright.
  - The fs-outside-tmp and subprocess rules in Playwright files do not follow
    an inline `require('node:fs').writeFileSync(…)`. The injector uses an
    imported binding, the common form; the inline gap is logged on
    byu-2ef.13.

## Judge calibration: `bbyu gap selftest judge`

```
bbyu gap selftest judge [--labels eval/labels/pairs.jsonl] [--json]
```

This scores the stored nominations (`bbyu quality claims`) against labels a person
wrote. Rates are grouped by rule, model and prompt version, so a prompt
change shows up as a new row:

```
judge calibration: 5 pair labels, 4 oracle labels
  duplicate-claim m1 p1: TPR 0.50 (1/2), TNR 0.50 (1/2), unjudged 1
  weak-oracle m1 p1: TPR 0.50 (1/2), TNR 1.00 (1/1), unjudged 1
```

- **Pair labels** (`duplicate` or `distinct`) are scored against
  `duplicate-claim` nominations. The judge's yes or no is its answer, and the
  order of the two tests does not matter.
- **Oracle labels** (`weak` or `strong`) are scored against `weak-oracle`
  nominations:
  - A proposed bug for the test means the judge said weak.
  - A test with a stored claim and no proposal means it said strong: the agent
    read the test and found nothing to break.
  - Any other test is unjudged.
- **TPR** is the share of labelled positives (duplicate, weak) the judge
  called positive. **TNR** is the share of labelled negatives (distinct,
  strong) it called negative. Unjudged labels count in neither.

The label format and how to add labels are in
[eval/labels/README.md](../eval/labels/README.md). PLAN 9 asks for 100 to 200
labels from both pilots. Writing them takes a person reading the tests.

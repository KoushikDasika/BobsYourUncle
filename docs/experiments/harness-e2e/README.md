# Harness e2e experiments (byu-2ef.30)

The material behind docs/PILOT.md section 5, experiments 2 and 3. HoorayHarness
itself is not changed: each B arm is a working-tree diff in a worktree of a
pilot clone, and `bbyu ab --suite e2e --a HEAD --b WORKTREE` runs there.

| File | What it is |
|---|---|
| `measure-pairs.patch` | Arm A's `theme.spec.js`, writing every node axe checked (pass, fail, incomplete) with its colours to `$PAIRS_OUT`, one line per test |
| `pair-cover.cjs` | Reads that file: the distinct (foreground, background, expected ratio) pairs per palette, and a greedy page cover of them (`contrast-cover.json`) |
| `b1-contrast.patch` | Arm B of experiment 2: each dressed palette on its cover pages; both sun themes keep all twelve pages |
| `b2-layout.patch` | Arm B of experiment 3: the layout projects without `laptop15` and `laptop17` |
| `contrast-mutants.cjs`, `.json` | K mutants for experiment 2: a palette's foreground token takes its surface's value, or a text colour class becomes `text-base-300`; 15 of each, seeded |
| `layout-mutants.cjs`, `.json` | K mutants for experiment 3: one breakpoint class (`sm:` … `4xl:`, `max-*:`) removed from a template; 2 per prefix, seeded |
| `bbyu.config.*.yaml` | The pilot config with `run_files`, `mutants` (set the absolute path) and a `mutate.map` sending each mutant to the spec it targets |
| `ab-*.txt` | The `bbyu ab` reports |

To run one again, from a clone of HoorayHarness at the same commit (7a7225b):

```sh
git worktree add --detach ../hh-b HEAD && cd ../hh-b
git apply /path/to/b1-contrast.patch            # or b2-layout.patch
cp /path/to/bbyu.config.contrast.yaml bbyu.config.yaml   # fix the mutants path
MIX_DEPS_PATH=$PWD/../hooray-harness/deps mise exec -- bbyu ab --suite e2e --a HEAD --b WORKTREE
```

The map sends a mutant only to the spec its experiment changes. The other
specs are identical in both arms, so leaving them out can only understate what
B keeps, never hide a loss.

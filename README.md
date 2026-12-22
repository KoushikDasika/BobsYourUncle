# BobsYourUncle (`bbyu`)

**Your agents write a thousand tests. Which ones earn their keep?**

`bbyu` finds what to speed up, merge, fix or drop, and **proves the suite still catches everything afterwards**.

- ⚡ **Faster suites, with proof.** Runs your old suite against the new one, and
  calls it a win only if the new one catches everything the old did.
- 🧬 **Mutation testing at the core.** Plants bugs in your code (its own, or
  Stryker's and Muex's) and shows which tests catch them, and which catch nothing.
- 🔍 **Every second accounted for.** What each test costs, and what only it catches.
- ♻️ **Better tests, not just fewer.** Points to tests that repeat one costly setup,
  run the same case many times over, check the same behaviour twice, or sit in
  a slower layer than they need, and says how to merge or move them.
- 🎲 **Flakes, solved.** Provokes the failure, names the cause, hands you the
  command that repeats it, and checks your fix.
- 🧪 **Your suite on worse hardware.** Reruns it on fewer cores, less memory, a
  busy CPU or GPU, or a CI-sized container, to find the tests that only pass on
  your fast machine.
- 🎯 **Judges the change, not the whole repo.** On a PR it looks only at what
  the diff touched: seconds added, new problems, weakened tests, new flakes. It
  maps each test to the code it exercises, so a planted bug runs only the tests
  that can see it.
- 🛡️ **No cheating.** Spots the agent that weakens a test to get to green.
- 🤖 **Built for agents.** Hooks and MCP tools for Claude Code, Codex and
  OpenCode, and a gate for CI.
- 🔒 **Yours.** Runs on your machine. No telemetry, and no model unless you turn one on.

```
$ bbyu ab --suite e2e --a HEAD --b WORKTREE
  speed-up A/B 1.14× [95% CI 1.13–1.17]
  kills:    A catches 10 of 30 planted bugs; B keeps all 10
  outcomes: 526 tests in both, 0 changed; 96 removed
  verdict:  same-quality-faster
```

<sub>A real run, shortened: 96 end-to-end tests gone, 20 seconds saved every time, nothing lost.</sub>

**Works with** ExUnit · Playwright · Vitest · Jest · pytest · PHPUnit ·
`node --test` · GdUnit4, run directly, through `just` or `make`, or
[in Docker](docs/COMMANDS.md#your-own-test-command).

Pairs with [BobsMyUncle](https://github.com/johnkabler/BobsMyUncle), which keeps
an eye on the code itself.

**See it on real projects:** the [pilot report](docs/PILOT.md) has the numbers
from two codebases: where the test time goes, what bbyu found, and the A/B runs.

**Found a problem?** [Open an issue](https://github.com/KoushikDasika/BobsYourUncle/issues),
or let bbyu write it: `bbyu gap report` drafts one with your project's details
stripped out, and `--send` files it once you say yes.

## How is this different from a mutation testing tool?

A mutation library is one instrument inside `bbyu`, not a competitor. It answers
one question: do the tests catch planted bugs? `bbyu` answers a different one:
did the suite get faster while catching the same bugs?

- **Verdict, not a score.** A mutation tool prints a kill percentage. `bbyu ab`
  compares two versions of a suite and returns `same-quality-faster`,
  `quality-lost` or `inconclusive`.
- **Kills are one axis of five.** The others are replay of real reverted bug
  fixes, outcomes, flakes and native lint. A suite can keep its mutation score
  and still get flakier.
- **Set comparison, not a percentage.** Arm B must kill every mutant arm A
  killed, on a frozen mutant set. Two suites at 80% can kill different mutants;
  a score hides that.
- **Speed is measured properly.** Interleaved repetitions, load checks, a
  confidence interval on the speed-up. Mutation tools do not measure suite time.
- **Value per test.** The kill matrix gives unique kills per second for each
  test, so slow tests that catch nothing unique show up.
- **Guards that need no mutation run.** Static rules on test code, a
  weakened-test check on every diff, flake hunting with a repro command,
  hardware profiles.
- **Stack-agnostic.** It ingests Stryker and Muex reports and makes its own
  mutants where no tool exists, such as GDScript.
- **Agent wiring.** Hooks, MCP tools and a gate, so agents hit the checks during
  the work.

A mutation run alone is the right choice when the only question is how strong
the tests are today.

## Install

**Claude Code.** Install the plugin. Nothing else is needed:

```text
/plugin marketplace add KoushikDasika/BobsYourUncle
/plugin install bbyu@bobsyouruncle
```

The plugin carries a small launcher (`plugins/claude/bin/bbyu`). On first use it
downloads the bbyu executable for your machine from this repo's
[releases](https://github.com/KoushikDasika/BobsYourUncle/releases), checks its
SHA-256 against the release's `SHA256SUMS`, and keeps it in
`~/.local/share/bbyu/exe/`. The first session says it is fetching; the hooks, the
MCP tools and `bbyu` in Claude's shell work once that finishes. There are builds
for Linux and macOS, on x64 and arm64. A bbyu already on your `PATH` is used
instead, `BBYU_BIN` names one, and `BBYU_NO_DOWNLOAD=1` turns the download off.

**Your own shell, and CI.** With [mise](https://mise.jdx.dev):

```sh
mise use -g github:KoushikDasika/BobsYourUncle    # or without -g, to pin it in a project's mise.toml
```

Or unpack `bbyu-<version>-<os>-<arch>.tar.gz` from a release and put `bbyu` on
your `PATH`. It is one file, with no Node to install.

**HoorayHarness.** Two steps, because agents' commands and the gate run in the
harness's sandbox, which sees mise's tools and not your `PATH`:

```sh
mise use github:KoushikDasika/BobsYourUncle       # in the project: pins bbyu in mise.toml and installs it
hooray plugin marketplace add KoushikDasika/BobsYourUncle
hooray plugin install bbyu@bobsyouruncle
```

The plugin's hooks and MCP server find the bbyu that mise installed.
`bbyu harness install hooray` prints the gate lines for `hooray.json`.

**Codex, OpenCode, Grok Build.** Install bbyu as for your own shell, then run
`bbyu harness install <harness> --write` in the project ([docs/HARNESSES.md](docs/HARNESSES.md)).

**From source.** Node 26 and pnpm:

```sh
pnpm install && pnpm build                    # writes dist/bbyu, for the platform it was built on
cp dist/bbyu ~/.local/bin/                    # or anywhere on your PATH
```

From a checkout, without building, `node bin/bbyu.js` runs the same thing on Node 26.

## Quick start

```sh
cd ~/code/your-repo
bbyu triage                                   # first look: suites, cost, risk, what to run next
bbyu repo init                                # write bbyu.config.yaml from what triage found
bbyu suite run unit                           # measure a suite
bbyu lint                                     # findings in the test code
bbyu ab --suite unit --a HEAD --b WORKTREE    # is my change faster at the same quality?
bbyu check --base origin/main                 # the gate: exit 1 on what your branch adds
```

`bbyu triage` needs no config and starts no test. State lives in `.bbyu/`
(git-ignored; `bbyu repo init` and `bbyu triage` add it to `.git/info/exclude`).

## Commands

Nine groups, each answering one question, and four shortcuts for the commands
typed every day. The tables are generated from `src/cli/commands.ts`; what each
command reports, its config and its JSON are in [docs/COMMANDS.md](docs/COMMANDS.md).

<!-- bbyu:groups:begin -->
| Group | Subcommands | Answers |
|---|---|---|
| **repo** | triage, init, doctor, status | What is here, and is bbyu set up? |
| **change** | check, diff, ab | Is this change good? |
| **suite** | run, ingest, sample, ledger, history, advise | What does the suite cost, and what next? |
| **quality** | mutate, replay, claims | What do the tests catch? |
| **flake** | list, hunt, repro, verify, nominate | Which tests flip, and why? |
| **probe** | hardware, hermetic, order, pollution, display, memo | What does the suite depend on? |
| **finding** | lint, scan, list, explain, ack, baseline | What is wrong in the test code? |
| **gap** | list, add, dismiss, report, selftest | Where does bbyu fall short here? |
| **harness** | prime, hook, install, uninstall, mcp | How do agents reach bbyu? |

Shortcuts: `bbyu triage`, `bbyu check`, `bbyu ab`, `bbyu lint`.
<!-- bbyu:groups:end -->

<!-- bbyu:commands:begin -->
| Command | What it does |
|---|---|
| **repo** | What is here, and is bbyu set up? |
| `bbyu repo triage [--run] [--selftest] [--json] [--out <file>]` (shortcut `bbyu triage`) | first contact: what bbyu finds here, what it can do, what to run next |
| `bbyu repo init [--local] [--force]` | write a starter config and exclude .bbyu/ from git |
| `bbyu repo doctor` | check Node, config, store, each suite's cwd and the installed files |
| `bbyu repo status` | one-line summary, with the open gap count |
| **change** | Is this change good? |
| `bbyu change check [--base <ref> [--weakened]] [--new] [--json]` (shortcut `bbyu check`) | exit 1 on high or medium findings a branch adds: the command for a gate |
| `bbyu change diff [ref] [--json]` | verdict on a change: seconds added, new findings, weakened tests |
| `bbyu change ab --suite S [--a ref[@variant]] [--b ref[@variant]] [--reps N] [--flake-reps N] [--seed N] [--speed-only] [--allow-code-diff] [--keep] [--timeout S] [--profile P] [--image I] [--json]` (shortcut `bbyu ab`) | A/B experiment: speed-up with a 95% CI and the quality axes |
| **suite** | What does the suite cost, and what next? |
| `bbyu suite run <suite> [--variant V] [--reps N] [--timeout S] [--profile P]` | run a suite, record its conditions and ingest its report |
| `bbyu suite ingest <report>... --suite S --format junit\|playwright-json\|playwright-list\|shard-times [--variant V] [--commit SHA] [--samples FILE]` | store a report as a run, or import a mutation report |
| `bbyu suite sample --out <file> [--every MS] -- <command> [args...]` | sample the host's load around any command, for CI |
| `bbyu suite ledger [--suite S] [--top N] [--last N] [--value] [--json]` | measured cost: concentration, slowest tests and files, layers |
| `bbyu suite history [--suite S] [--all] [--runs-per-day N] [--import] [--json]` | suite time over time and the cuts bbyu ab proved |
| `bbyu suite advise [--suite S] [--top N] [--last N] [--json]` | hot spots mapped to strategies, slowest stake first |
| **quality** | What do the tests catch? |
| `bbyu quality mutate [--suite S] [--since ref] [--cap N] [--json]` | the frozen mutant set and its kills; --matrix for the kill matrix |
| `bbyu quality replay add <fix-commit> [--suite S] [--paths p ...]` | past fixes reverted: does the suite catch each bug again? |
| `bbyu quality claims pending\|set\|pairs\|judge\|convict\|weak-oracle\|nominations [--suite S] [--json]` | semantic nominations the agent writes and bbyu convicts |
| **flake** | Which tests flip, and why? |
| `bbyu flake list [--suite S] [--load] [--json]` | the flake record: flip rates, seconds lost, clusters, conditions |
| `bbyu flake hunt [--suite S] [--tests <file[:name]>...] [--changed] [--budget SECONDS] [--reps N] [--json]` | rerun flaky tests under the conditions that provoke each cause class |
| `bbyu flake repro <id> [--reps N] [--json]` | rerun a hunt's repro condition and print its shell command |
| `bbyu flake verify <id> [--json]` | after a fix: rerun the repro until it rules out the recorded fail rate |
| `bbyu flake nominate <id> --class C --model M [--critique TEXT] [--json]` | nominate a cause class for a flake no hunt classed |
| **probe** | What does the suite depend on? |
| `bbyu probe hardware [--suite S] [--profiles a,b,c] [--reps N] [--json]` | the whole suite under each hardware profile, most hardware first |
| `bbyu probe hermetic [--suite S] [--json]` | the tests that need the network or disk outside the suite |
| `bbyu probe order [--suite S] [--seeds K] [--json]` | shuffled order: order-dependent tests with victim and polluter |
| `bbyu probe pollution [--suite S] [--json]` | the state each test leaves behind |
| `bbyu probe display [--suite S] [--alone] [--json]` | which suites pass headless |
| `bbyu probe memo [--suite S] [--json]` | results the cases recompute |
| **finding** | What is wrong in the test code? |
| `bbyu finding lint [paths] [--changed] [--stdin --stdin-filename F] [--format text\|json\|sarif\|github] [--with-native] [--lint-report <tool>=<file> ...]` (shortcut `bbyu lint`) | static rules on test files; no store, no prior run |
| `bbyu finding scan [--lint-report <tool>=<file> ...]` | lint with every configured lint source and record findings |
| `bbyu finding list [--new] [--unconfirmed] [--json]` | open findings (scans first); --new for new or worse since the baseline |
| `bbyu finding explain <id>` | a finding, its rule, its idiom and each place it occurs |
| `bbyu finding ack <id> [--false-positive] <reason>` | hide a finding until it gets worse |
| `bbyu finding baseline` | record every open finding as known |
| **gap** | Where does bbyu fall short here? |
| `bbyu gap list [--all] [--json]` | what bbyu could not handle here, by kind |
| `bbyu gap add <kind> [--rule R] [--lang L] <text>` | record a gap by hand |
| `bbyu gap dismiss <fingerprint> <reason>` | close a gap for this repository |
| `bbyu gap report [<fingerprint>...] [--all] [--print \| --open \| --send] [--yes] [--include-snippet <finding id>...] [--note <text>] [--json]` | a gap as a redacted GitHub issue; sends nothing unless you send it |
| `bbyu gap selftest --target <repo> [--rules a,b] [--max-files N] [--json]` | bbyu's own precision and recall on a repository's tests |
| **harness** | How do agents reach bbyu? |
| `bbyu harness prime [--files a b ...]` | start-of-task brief: suite cost, budgets, rules, top findings |
| `bbyu harness hook <session-start\|post-tool\|prompt-submit\|turn-end> --harness claude\|codex\|opencode\|grok\|hooray` | read a harness's hook JSON on stdin and print its envelope |
| `bbyu harness install <harness> [--shared] [--write]` | wire bbyu into a harness |
| `bbyu harness uninstall <harness>` | take out what install wrote |
| `bbyu harness mcp` | MCP server over stdio |
<!-- bbyu:commands:end -->

## Docs

| Doc | What is in it |
|---|---|
| [COMMANDS](docs/COMMANDS.md) | Per-command detail: A/B axes, mutation, lint config, diff JSON, ledger, flakes, load, containers |
| [PLAN](docs/PLAN.md) | Research, design, decisions and phases |
| [RULES](docs/RULES.md) | Every static rule: what it flags, why, and the native fix per stack |
| [FLAKINESS](docs/FLAKINESS.md) | Finding, reproducing and removing flaky tests |
| [PROBES](docs/PROBES.md) | Runtime probes: hermeticity, order, pollution, display, hardware |
| [HARNESSES](docs/HARNESSES.md) | Hook payloads and envelopes for each agent harness |
| [EVALS](docs/EVALS.md) | How bbyu measures its own precision and recall |
| [FEEDBACK](docs/FEEDBACK.md) | Gaps, `bbyu gap report` and what is sent (nothing, unless you send it) |
| [PILOT](docs/PILOT.md), [PILOT-FLAKES](docs/PILOT-FLAKES.md) | The first runs on two real repositories: ledgers, findings read by hand, false positives, experiments |
| [READING](docs/READING.md) | The reading list behind the design |

**Your history stays yours.** `bbyu suite history` shows a suite's time over
time and the cuts `bbyu ab` proved. bbyu keeps it in
`~/.local/share/bbyu/history.jsonl`, outside every repository, and sends it
nowhere. `BBYU_HISTORY=off` keeps none.

**No telemetry.** bbyu sends nothing on its own. Only `bbyu gap report --open`
(a link in your browser) and `--send` (an issue filed with `gh`) send anything,
and both show you the redacted issue and ask first. See
[docs/FEEDBACK.md](docs/FEEDBACK.md).

Exit codes: 0 ok, 1 a check or gate failed, 2 usage error.

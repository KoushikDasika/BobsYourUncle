---
name: bbyu
description: Use bbyu (BobsYourUncle) to see what this repo's test suite costs, to check new or changed tests against its rules, and to answer the notes bbyu adds after edits (tier-0 findings and weakened tests). Use before changing tests, when a bbyu note appears, and before finishing a task that touched tests.
---

# bbyu: the test-suite guard

bbyu measures this repo's tests and guards them. It reports; it never blocks
an edit. Blocking belongs to `bbyu check --new` in a gate.

## At the start of a task

Run `bbyu harness prime --files <files you will change>` (or the `bbyu_prime` tool).
It lists each suite's measured cost, the budgets, the rules new tests meet,
the top open findings and the tests that already reach those files. Extend
those tests before writing new ones.

## When a bbyu note appears after an edit

Each note is one line: what is wrong, where, and the fix.

- A tier-0 finding (`bbyu sleep test/x_test.exs:12: ...`): apply the fix. If the
  code is intentional, run `bbyu finding ack <id> "<reason>"`; `bbyu finding list --new`
  lists the ids.
- A weakened test (`bbyu weakened assert-removed ...`): an assertion was removed
  or loosened, a skip or exclude tag was added, a timeout or retry count was
  raised, or a test was deleted while its code stays. Restore the check, or make
  the code pass it. Never weaken or delete a test to get green.

## Flaky tests: fix the cause, then verify

At the end of a turn that changed test files, bbyu hunts them for flakes in the
background; what it finds comes with your next prompt, one line per flaky test:
`bbyu flaky <class> <test>: ... repro: bbyu flake repro <id>. Fix: ...`.
`bbyu_flake_hunt` runs a hunt yourself. The loop for each one:

1. Read the class and the kept logs: the hunt keeps one failing and one passing
   run under `.bbyu/flakes/<id>/fail` and `.../pass`.
2. Run the repro (`bbyu_flake_repro`) until you have seen it fail.
3. Fix the cause in the stack's idiom, as the note's fix says: wait for the
   event, restore state in teardown, give each test its own data, control the
   clock, seed the randomness, fake the boundary.
4. Run `bbyu_flake_verify`. It reruns the repro until the recorded fail rate is
   ruled out and closes the finding.

These do not count as a fix, and verify refuses them: a retry, a longer
timeout, a sleep, a skip or exclude tag, a looser assertion, or making a module
serial. A quarantine needs a ticket and an expiry date, and is not a fix
either. With `inference: on`, when a hunt cannot name the class
(`unknown`), you may name one with `bbyu_flake_nominate` and the line in the
failure that points to it; bbyu shows the class only when that class's
perturbations reproduce the failure.

## Before you finish

- `bbyu check --new` must exit 0.
- `bbyu change diff` gives the verdict on the change: seconds added per suite, new
  findings, weakened tests, what the new tests kill, and the flake hunt result
  of each new or changed test (or "not hunted").
- A claim that the suite got faster at the same quality needs `bbyu ab`, which
  says "same quality" only when the kill axis was measured.

## Making a suite faster

`bbyu_advise` lists hot spots, slowest stake first. Each item names a strategy,
the tests involved, the construct to use in this stack, and the `bbyu ab`
command that proves the change. Apply one item at a time and run that command.
Ship the change only on `same-quality-faster`. An item marked for a person to
decide is not yours to apply. Never remove a test to make a suite faster.

## Claims: nominations a test run must confirm

Only when the repo sets `inference: on`. You do the reading; bbyu stores what
you write and runs the experiment. Nothing you nominate reaches a gate until a
run confirms it, and `bbyu finding list` hides it until then (`--unconfirmed` shows
it, at low severity).

1. `bbyu_claims_pending` lists tests with no claim for their current source.
   For each, write one claim with `bbyu_claims_set`: `given` (the state it sets
   up, in domain words), `when` (the one action), `observable` (what it checks,
   as behaviour a caller sees), `files` (the code files it pins down, relative
   to the suite's cwd), the `source_hash` you were given and your `model`.
2. `bbyu_claims_pairs` (`cross_layer` for pairs in two layers) lists claims that
   read alike. For each, answer yes or no with `bbyu_claims_judge`: do the two
   tests check the same behaviour, so that a bug that fails one would also fail
   the other? Add a one-sentence critique naming what differs. A pair is never
   judged twice.
3. `bbyu_weak_oracle`: name one bug in the code under test that a test's name
   promises to catch and that its assertions might miss, as the smallest edit
   (`file`, `start`, `end`, `replacement`). bbyu runs the test on it; it is a
   finding only if the test stays green.
4. `bbyu quality claims convict --all` switches the dearer test of each yes off and
   compares kill sets. Only a confirmed nomination becomes a finding, with the
   seconds it would save or the bug the test misses.

## When bbyu gets it wrong

A finding that is wrong is acked with `bbyu_ack` and `false_positive`, with the
reason, and a suppression for one is written `bbyu:allow <rule> fp: <reason>`;
both record a `rule-false-positive` gap. Anything else bbyu missed or could not
do goes in with `bbyu_gap_add` (`bbyu gap add <kind> [--rule R] [--lang L]
"<what>"`); `bbyu_gaps` lists what is recorded. A plain ack is not a gap.
Record gaps; never send them. `bbyu_report_draft` drafts the redacted issue
for one; sending it is for a person (`bbyu gap report --send`).

## Tools

`bbyu_prime`, `bbyu_triage`, `bbyu_status`, `bbyu_findings`, `bbyu_explain`, `bbyu_ack`, `bbyu_gaps`, `bbyu_gap_add`, `bbyu_report_draft`,
`bbyu_ledger`, `bbyu_flakes`, `bbyu_flake_hunt`, `bbyu_flake_repro`, `bbyu_flake_verify`,
`bbyu_flake_nominate`, `bbyu_diff`, `bbyu_ab_last`, `bbyu_advise`, `bbyu_claims_pending`, `bbyu_claims_set`,
`bbyu_claims_pairs`, `bbyu_claims_judge`, `bbyu_weak_oracle`. Tests stay idiomatic to their stack
(ExUnit, GdUnit4, Playwright); no project test imports bbyu.

---
name: bbyu
description: Use bbyu (BobsYourUncle) to see what this repo's test suite costs, to check new or changed tests against its rules, and to answer the notes bbyu adds after edits (tier-0 findings and weakened tests). Use before changing tests, when a bbyu note appears, and before finishing a task that touched tests.
---

# bbyu: the test-suite guard

bbyu measures this repo's tests and guards them. It reports; it never blocks
an edit. Blocking belongs to `bbyu check --new` in a gate.

## At the start of a task

Run `bbyu prime --files <files you will change>` (or the `bbyu_prime` tool).
It lists each suite's measured cost, the budgets, the rules new tests meet,
the top open findings and the tests that already reach those files. Extend
those tests before writing new ones.

## When a bbyu note appears after an edit

Each note is one line: what is wrong, where, and the fix.

- A tier-0 finding (`bbyu sleep test/x_test.exs:12: ...`): apply the fix. If the
  code is intentional, run `bbyu ack <id> "<reason>"`; `bbyu findings --new`
  lists the ids.
- A weakened test (`bbyu weakened assert-removed ...`): an assertion was removed
  or loosened, a skip or exclude tag was added, a timeout or retry count was
  raised, or a test was deleted while its code stays. Restore the check, or make
  the code pass it. Never weaken or delete a test to get green.

## Before you finish

- `bbyu check --new` must exit 0.
- `bbyu diff` gives the verdict on the change: seconds added per suite, new
  findings, weakened tests and what the new tests kill.
- A claim that the suite got faster at the same quality needs `bbyu ab`, which
  says "same quality" only when the kill axis was measured.

## Tools

`bbyu_prime`, `bbyu_status`, `bbyu_findings`, `bbyu_explain`, `bbyu_ack`,
`bbyu_ledger`, `bbyu_diff`, `bbyu_ab_last`. Tests stay idiomatic to their stack
(ExUnit, GdUnit4, Playwright); no project test imports bbyu.

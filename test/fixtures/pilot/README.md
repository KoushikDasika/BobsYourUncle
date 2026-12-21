# Pilot fixtures

Real report files from the two pilot repos, captured 2026-12-20.

- `overdrive/shard_times.txt`: per-case GdUnit4 times, `<suite path>:<case> <seconds>`. 895 cases, 1,865 s.
- `overdrive/results.sample.xml`: GdUnit4 JUnit XML, trimmed to 36 suites and 123 cases.
- `harness/e2e.list.log`: a full Playwright `list` reporter log with ANSI codes and web-server noise. 458 tests, 427 s of test time.
- `overdrive/web-gate.list.log`: a Playwright `list` reporter log of the Overdrive web gate, captured 2026-12-21, with one failure block ("Error: a kill between route 5 s and 13 s"). The checkout path is replaced by `/work/hooray-games`.

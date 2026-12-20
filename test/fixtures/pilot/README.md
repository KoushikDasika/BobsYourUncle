# Pilot fixtures

Real report files from the two pilot repos, captured 2026-12-20.

- `overdrive/shard_times.txt`: per-case GdUnit4 times, `<suite path>:<case> <seconds>`. 895 cases, 1,865 s.
- `overdrive/results.sample.xml`: GdUnit4 JUnit XML, trimmed to 36 suites and 123 cases.
- `harness/e2e.list.log`: a full Playwright `list` reporter log with ANSI codes and web-server noise. 458 tests, 427 s of test time.

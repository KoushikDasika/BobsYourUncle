<!-- bbyu:begin -->
## bbyu (BobsYourUncle): the test-suite guard

This repo's tests are measured and guarded by `bbyu`. It reports, never blocks.

- At the start of a task run `bbyu prime --files <the files you will change>` (or the `bbyu_prime` tool) to see what the suite costs, the rules new tests meet and the tests that already reach those files.
- After you edit a test, bbyu may add up to three lines: a new tier-0 finding or a weakened test (assertion removed or loosened, skip added, timeout raised, test deleted while its code stays). Fix it, or record why with `bbyu ack <id> "<reason>"` for a finding.
- Never weaken or delete a test to get green. A deletion needs a kill matrix behind it.
- Before you finish: `bbyu check --new` must pass. `bbyu diff` gives the verdict on your change.
- When a bbyu note is wrong, record it with `bbyu ack <id> --false-positive "<why>"` (or the `bbyu_ack` tool with `false_positive`).
- When bbyu misses something or cannot handle this repository, record it with `bbyu gap add <kind> [--rule R] [--lang L] "<what>"` (or the `bbyu_gap_add` tool); `bbyu gaps` lists them.
- Record gaps; never send them. Sending one to bbyu's maintainers is for a person, with `bbyu report` (the `bbyu_report_draft` tool only drafts).
<!-- bbyu:end -->

# Feedback: gaps, reports and what happens to them

bbyu notes its own shortcomings where it meets them: a runner it cannot run, a
report element it skips, a rule that is wrong. That is the gap record (PLAN
14.2). `bbyu gap report` turns a gap into a GitHub issue that looks the same every
time, so issues can be counted, de-duplicated and turned into tests (PLAN
14.3).

## Sending one

```sh
bbyu gap list                                   # what is recorded here
bbyu gap report <fingerprint>                   # print the issue and a pre-filled link; sends nothing
bbyu gap report <fingerprint> --open            # ask, then open the link in the browser
bbyu gap report <fingerprint> --send            # show the body, ask, then file it with gh
bbyu gap report --all                           # the open gaps seen most (feedback.max_per_run, default 5)
bbyu gap report <fp> --include-snippet <finding id>   # add the lines that finding flagged, at most 30
bbyu gap report <fp> --note "<your words>"      # fill "Notes from the reporter"
```

With no fingerprint and a terminal, `bbyu gap report` offers each open gap in
turn. `--open` and `--send` ask before anything leaves the machine. Without a
terminal they refuse unless `--yes` is given. Nothing else in bbyu sends
anything: no hook, no gate, no MCP tool (`bbyu_report_draft` only drafts), and
there is no telemetry.

Issues go to the repository in bbyu's `package.json`. `feedback.repo:
owner/name` sends them to a fork instead, which needs the issue forms below
for the pre-filled link to fill its fields.

**One issue for each fingerprint.** Before `--send` creates an issue, it
searches the repository's issues, open and closed, for the fingerprint in the
title. If one exists, it adds a comment with the new environment and counts,
and creates nothing. `--print` and `--open` print that search link so you can
check first. After a send the gap is `reported`, `bbyu gap list` shows the
issue's link, and the gap is not offered again.

## The issue

Title: `[<fingerprint>] <one line>`. Labels: `gap`, `kind:<kind>`,
`stack:<stack>` when the gap names one, and `from-bbyu-report`. When the
repository lacks a label, `gh` refuses the whole issue; `bbyu gap report` then
files it without labels and says so.

The body has these sections, in this order. They are the fields of the
`gap-report` issue form, so an issue written by hand has the same shape:

1. Fingerprint
2. Kind
3. bbyu version and commit
4. Environment: OS and architecture, Node, the framework and its version
   (read from the project's files: `.tool-versions` or `mix.exs`, GdUnit4's
   `plugin.cfg` and `project.godot`, Playwright's installed package), and the
   tree-sitter grammar's digest
5. What happened
6. Counts: occurrences, first and last seen
7. What was expected
8. Evidence: bbyu's own detail for the gap, and a snippet only if you named
   its finding
9. Reproduce
10. Notes from the reporter: only what you write with `--note`

## What a report never holds

A gap's fingerprint and detail are built from bbyu's own words, so the same
shortcoming in two repositories is one fingerprint. On top of that, every
body is redacted before you see it:

- Removed wherever they appear: the project's directory and name, the home
  directory, the host name, the user's name, git remotes (with their owner
  and repository), branch names, the git user name and e-mail, test names and
  files, finding subjects, run commands, config values that are not bbyu's
  own enumerations (suite and profile names, commands, paths, images), and
  environment values that could name something.
- Replaced by shape: a path becomes a numbered token that keeps its
  extension (`<file-1>.exs`); a URL becomes `<url>`; an e-mail address
  becomes `<email>`.
- Kept: the language, the framework and its version, rule ids, counts,
  config keys, and bbyu's own stack frames (`fn@src/file.ts:12`).
- Never sent: the gap's local note. It can hold a name from the project's
  files, or words you wrote for yourself.

A snippet is the only project text a report can carry, and only for the
finding you name with `--include-snippet`, shown in the preview before
anything is sent.

## What a maintainer does with each kind

| Kind | What happens |
|---|---|
| `rule-false-positive` | With a snippet: it becomes a valid case in that rule's test, before the rule changes. Without one: the count ranks the rule for review. |
| `rule-miss` | With a snippet: it becomes an invalid case in that rule's test, then the rule learns it. |
| `fix-not-idiomatic` | The fix text for that rule and stack is rewritten in the stack's own idiom (PLAN 13.7). |
| `unsupported-runner`, `unsupported-language` | Counted by reactions and comments, to rank what to support next. |
| `parse-error` | The construct goes into the grammar's test corpus; a grammar update or a workaround follows. |
| `ingest-loss` | The element or field becomes a fixture report in the ingest tests. |
| `axis-not-measured` | The stack's backend for that axis is fixed or added. |
| `crash` | A regression test from bbyu's own frames, then the fix. |
| `slow` | A benchmark at the budget, then the fix. |
| `other` | Read and labelled with the kind it turns out to be. |

Every issue ends as a test or as a ranked request. Closing one without a test
says why.

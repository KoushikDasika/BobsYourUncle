# Judge-calibration labels

`bbyu gap selftest judge` scores the semantic judge (the host agent answering
`bbyu quality claims judge` and proposing `bbyu quality claims weak-oracle` bugs) against
these labels. See [docs/EVALS.md](../../docs/EVALS.md) for how the rates are
computed.

`pairs.jsonl` holds one JSON object a line. Blank lines and lines starting
with `#` are skipped.

```jsonl
{"kind":"pair","a":"test/my_app/cart_test.exs › totals the prices","b":"e2e/cart.spec.js › shows the total [chromium]","label":"duplicate"}
{"kind":"pair","a":"test/my_app/cart_test.exs › adds an item","b":"test/my_app/cart_test.exs › totals the prices","label":"distinct"}
{"kind":"oracle","test":"test/my_app/cart_test.exs › totals the prices","label":"strong"}
{"kind":"oracle","test":"game/tests/unit/score_test.gd › test_resets","label":"weak"}
```

- **Test names** use the key that `bbyu quality claims pending` prints:
  `<file> › <name>`, plus ` [<project>]` for a Playwright project.
- **`pair`** means two tests prove the same behaviour (`duplicate`) or not
  (`distinct`). The order of `a` and `b` does not matter.
- **`oracle`** means a plausible bug in the code under test would leave the
  test green (`weak`), or not (`strong`).

How to label:

1. Read both tests and the code they reach. Label what is true, not what the
   judge is likely to say.
2. Skip a pair or test you cannot decide. A wrong label costs more than a
   missing one.
3. Aim for 100 to 200 labels across both pilots (PLAN 9). Balance the
   labels: about as many duplicates as distinct pairs, and as many weak tests
   as strong ones. Otherwise one rate rests on a handful of items.
4. Commit labels with the reason in the message. Never edit a label to
   improve a judge's score.

The file ships empty. Its labels have to come from a person reading the
pilots' tests.

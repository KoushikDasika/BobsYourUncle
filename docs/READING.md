# Reading list

Compiled 2026-12-20; flakiness, linter and resource-limit entries added
2026-12-21. Every URL
appeared in a search result or was fetched on the day it was added, unless
marked otherwise. Numbers come from abstracts and summaries, so recheck any
figure before quoting it.

## Start here

1. **Kent Beck, Test Desiderata.** https://testdesiderata.com/ . Twelve properties that trade off. The rubric for scoring a test.
2. **Software Engineering at Google, ch. 11.** https://abseil.io/resources/swe-book/html/ch11.html . Size (what a test needs) is separate from scope (what it checks). Ch. 12 to 14 follow at the same path.
3. **Adam Bender, SMURF: Beyond the Test Pyramid (2024).** https://testing.googleblog.com/2024/10/smurf-beyond-test-pyramid.html . Speed, maintainability, utilization, reliability, fidelity. Utilization is the axis the older canon lacks.
4. **Just et al., Are mutants a valid substitute for real faults? (FSE 2014).** https://homes.cs.washington.edu/~mernst/pubs/mutation-effectiveness-fse2014-abstract.html . Why kills are the quality proxy.
5. **Petrović et al., Practical Mutation Testing at Scale (TSE 2021).** https://arxiv.org/abs/2102.11378 . Mutate the diff, cap and filter. The template for an affordable mutation budget.
6. **Shi et al., Evaluating test-suite reduction in real software evolution (ISSTA 2018).** https://mir.cs.illinois.edu/gyori/pubs/issta18.pdf . Reduced suites missed up to 52% of real failed builds. Why bbyu never deletes on its own and keeps a replay axis.
7. **Gyori et al., PolDet (ISSTA 2015)** https://mir.cs.illinois.edu/gyori/pubs/issta15pollution.pdf and **Shi et al., iFixFlakies (FSE 2019)** https://par.nsf.gov/servlets/purl/10111143 . Snapshot-and-diff finds polluters; victim, polluter and cleaner are the vocabulary.
8. **Vladimir Dementyev, TestProf II: Factory therapy.** https://evilmartians.com/chronicles/testprof-2-factory-therapy-for-your-ruby-tests-rspec-minitest . Factories are the main cause of slow suites when they cascade. TestProf is the closest existing tool.
9. **Mufeez Amjad (Linear), AI coding has made CI a bottleneck (Sep 2026).** https://linear.app/now/ci-bottleneck-reworked . Agents write most tests, the suite quadrupled, isolation became a declared per-file property.
10. **Birgitta Böckeler, Harness engineering for coding agent users (Apr 2026).** https://martinfowler.com/articles/harness-engineering.html . Guides and sensors, computational and inferential. The nearest published frame for deterministic against semantic checks.
11. **Harman, O'Hearn, Sengupta, Harden and Catch (FSE 2025)** https://arxiv.org/abs/2504.16472 and **Meta, The Death of Traditional Testing (Feb 2026)** https://engineering.fb.com/2026/02/11/developer-tools/the-death-of-traditional-testing-agentic-development-jit-testing-revival/ . The opposing thesis: generate change-specific tests and throw them away.
12. **Banik et al., All Smoke, No Alarm (Jun 2026).** https://arxiv.org/abs/2606.18168 . 80.2% of 86,156 agent-written test patches had a weak or no explicit oracle.
13. **Zhong, Raghunathan, Carlini, ImpossibleBench (2025).** https://arxiv.org/abs/2510.20270 . How often agents pass by editing tests or special-casing.
14. **Noel Llopis, Back to The Future, part 1 (2008).** https://gamesfromwithin.com/back-to-the-future-part-1/ . Input replay with state compared per frame, rendering off. The blueprint for cheap game journeys.

## What makes a test good

- Vladimir Khorikov, four pillars (they multiply). https://enterprisecraftsmanship.com/posts/unit-test-value-proposition/
- Michael Feathers, A Set of Unit Testing Rules (2005). https://www.artima.com/weblogs/viewpost.jsp?thread=126923 (site was down on the day; URL as cited elsewhere)
- Simon Stewart, Test Sizes (2010). https://testing.googleblog.com/2010/12/test-sizes.html
- Bazel Test Encyclopedia. https://bazel.build/reference/test-encyclopedia
- Hillel Wayne, "Integration tests" are just vibes (2024). https://buttondown.com/hillelwayne/archive/integration-tests-are-just-vibes . Derive the layer from measured properties.
- pytest-test-categories: size enforcement as a plugin. https://pytest-test-categories.readthedocs.io/

## Fixtures, shared state, databases

- Gerard Meszaros, xUnit Test Patterns: Shared Fixture http://xunitpatterns.com/Shared%20Fixture.html , Fresh Fixture http://xunitpatterns.com/Fresh%20Fixture.html , Erratic Test http://xunitpatterns.com/Erratic%20Test.html , Obscure Test http://xunitpatterns.com/Obscure%20Test.html (HTTP only)
- Dan Croak, Mystery Guest. https://thoughtbot.com/blog/mystery-guest
- Martin Fowler, Eradicating Non-Determinism in Tests. https://martinfowler.com/articles/nonDeterminism.html
- DHH, Slow database test fallacy. https://dhh.dk/2014/slow-database-test-fallacy.html . The case for database-backed tests.
- Is TDD Dead? series. https://martinfowler.com/articles/is-tdd-dead/
- Brandur Leach, Don't mock the database (2025). https://www.crunchydata.com/blog/dont-mock-the-database-data-fixtures-are-parallel-safe-and-plenty-fast . About 4,900 Go tests in about 23 s on real Postgres with a transaction per test.
- ClassDojo, 18,957 tests in under 6 minutes. https://engineering.classdojo.com/2024/12/13/backend-testing-at-classdojo-2024/ . The coupling cost of a shared scenario.
- Cal Paterson, against clearing the database between tests. https://calpaterson.com/against-database-teardown.html
- Hermetic Servers (2012). https://testing.googleblog.com/2012/10/hermetic-servers.html
- Rails testing guide (transactional tests). https://guides.rubyonrails.org/testing.html

## Shape and cross-layer duplication

- Martin Fowler, TestPyramid. https://martinfowler.com/bliki/TestPyramid.html
- Ham Vocke, The Practical Test Pyramid. https://martinfowler.com/articles/practical-test-pyramid.html
- Martin Fowler, On the Diverse And Fantastical Shapes of Testing. https://martinfowler.com/articles/2021-test-shapes.html
- Martin Fowler, Mocks Aren't Stubs. https://martinfowler.com/articles/mocksArentStubs.html
- Mike Wacker, Just Say No to More End-to-End Tests. https://testing.googleblog.com/2015/04/just-say-no-to-more-end-to-end-tests.html
- Alan Myrvold, Fixing a Test Hourglass. https://testing.googleblog.com/2020/11/fixing-test-hourglass.html
- J.B. Rainsberger, Integrated Tests Are A Scam. https://blog.thecodewhisperer.com/permalink/integrated-tests-are-a-scam ; contract tests https://blog.thecodewhisperer.com/permalink/getting-started-with-contract-tests
- Gary Bernhardt, Boundaries. https://www.destroyallsoftware.com/talks/boundaries
- Ian Cooper, TDD: Where Did It All Go Wrong? https://www.infoq.com/presentations/tdd-original/
- Kent C. Dodds, Write tests. Not too many. Mostly integration. https://kentcdodds.com/blog/write-tests
- Justin Searls, How to Stop Hating Your Tests. https://testdouble.com/insights/how-to-stop-hating-your-tests ; smell workbook https://github.com/testdouble/test-smells
- GitLab, testing levels. https://docs.gitlab.com/development/testing_guide/testing_levels/ . A written per-layer policy a tool could check.
- Bisht et al., redundancies across testing levels (ICSTW 2023). https://research.chalmers.se/publication/536520 . One of very few papers on cross-layer duplicates.
- Koochakzadeh and Garousi, tester-assisted redundancy detection (2010). https://prism.ucalgary.ca/items/fb331137-db00-4917-b985-402f13f90ac3

## Measuring effectiveness

- Inozemtseva and Holmes, Coverage is not strongly correlated with test suite effectiveness (ICSE 2014). https://cs.ubc.ca/~rtholmes/papers/icse_2014_inozemtseva.pdf
- Zhang and Mesbah, Assertions are strongly correlated with test suite effectiveness (FSE 2015). https://people.ece.ubc.ca/amesbah/resources/papers/fse15.pdf
- Schuler and Zeller, Checked coverage. https://www.st.cs.uni-saarland.de/publications/details/schuler-stvr-2013
- Molina et al., State Field Coverage (2025). https://arxiv.org/abs/2510.03071 . A static oracle-strength metric.
- Niedermayr et al., Will my tests tell me if I break this code? https://arxiv.org/abs/1611.07163
- Vera-Pérez et al., pseudo-tested methods (Descartes). https://arxiv.org/pdf/1807.05030
- Petrović and Ivanković, State of Mutation Testing at Google. https://research.google/pubs/state-of-mutation-testing-at-google/
- Petrović et al., Does mutation testing improve testing practices? https://arxiv.org/abs/2103.07189
- Beller et al., mutation testing at Facebook. https://arxiv.org/abs/2010.13464
- Papadakis et al., Threats to the validity of mutation-based test assessment. https://orbilu.uni.lu/handle/10993/28927 . Score on subsuming mutants.
- Kurtz et al., Mutant Subsumption Graphs. https://www.academia.edu/124341041/Mutant_Subsumption_Graphs
- Ivanković et al., Code Coverage at Google. https://homes.cs.washington.edu/~rjust/publ/google_coverage_fse_2019.pdf

## Test smells

- van Deursen et al., Refactoring Test Code (2001). https://ir.cwi.nl/pub/4324
- tsDetect. https://testsmells.github.io/pages/testsmelldetector.html
- Spadini et al., test smells and code quality. https://repository.tudelft.nl/record/uuid:4555186f-113c-45c0-8b06-fb106295ae8e
- Panichella et al., Test smells 20 years later. https://link.springer.com/article/10.1007/s10664-022-10207-5 . Tools overstate; validate every rule against labels.
- Lucas et al., LLMs detecting test smells. https://arxiv.org/abs/2407.19261
- Melo et al., agentic smell detection with small models. https://arxiv.org/abs/2504.07277

## Flakiness, pollution, isolation

- Luo et al., An Empirical Analysis of Flaky Tests (FSE 2014). https://experts.illinois.edu/en/publications/an-empirical-analysis-of-flaky-tests/
- Parry et al., A Survey of Flaky Tests. https://eprints.whiterose.ac.uk/id/eprint/230095/1/parry2021.pdf
- Zhang et al., Empirically revisiting the test independence assumption. https://homes.cs.washington.edu/~mernst/pubs/test-independence-issta2014-abstract.html
- Lam et al., iDFlakies. https://cs.gmu.edu/~winglam/publications/2019/LamETAL19iDFlakies.pdf
- Gruber et al., flaky tests in Python. https://arxiv.org/abs/2101.09077 . About 170 reruns for 95% confidence, so rerunning is not the detector.
- Lam et al., dependent-test-aware regression testing. https://cs.gmu.edu/~winglam/publications/2020/LamETAL20ISSTA.pdf
- Bell and Kaiser, VMVM. https://jonbell-net.pages.dev/bibliography/vmvm.html
- Bell et al., ElectricTest. https://par.nsf.gov/servlets/purl/10112169
- Bell et al., DeFlaker. https://cs.cornell.edu/~legunsen/pubs/BellETAL18DeFlaker.pdf . A failing test that ran no changed code is flaky.
- Cândido et al., test suite parallelization in open source. https://damorim.github.io/publications/candido-etal-ase17.pdf
- John Micco, Flaky Tests at Google. https://testing.googleblog.com/2016/05/flaky-tests-at-google-and-how-we.html
- Jeff Listfield, Where do our flaky tests come from? https://testing.googleblog.com/2017/04/where-do-our-flaky-tests-come-from.html
- Meta, Probabilistic Flakiness. https://engineering.fb.com/2020/12/10/developer-tools/probabilistic-flakiness/
- Spotify, Test Flakiness. https://engineering.atspotify.com/2019/11/test-flakiness-methods-for-identifying-and-dealing-with-flaky-tests/
- GitHub, Reducing flaky builds by 18x. https://github.blog/engineering/infrastructure/reducing-flaky-builds-by-18x/
- Slack, Handling Flaky Tests at Scale. https://slack.engineering/handling-flaky-tests-at-scale-auto-detection-suppression
- Uber, Flaky Tests Overhaul. https://www.uber.com/blog/flaky-tests-overhaul/
- Dropbox, Athena. https://dropbox.tech/tech/2019/05/athena-our-automated-build-health-management-system
- Silva et al., Shake It! Detecting flaky tests caused by concurrency with Shaker (ICSME 2020). https://cin.ufpe.br/~damorim/publications/Silva_ETAL_ICSME20.pdf . Noise finds more flaky tests in fewer runs than reruns.
- Silva et al., The Effects of Computational Resources on Flaky Tests. https://arxiv.org/pdf/2310.12132 . 46.5% of flaky tests were resource-affected; less CPU is a cheap detector.
- Lam et al., A Large-Scale Longitudinal Study of Flaky Tests (OOPSLA 2020). https://cs.gmu.edu/~winglam/publications/2020/LamETAL20OOPSLA.pdf . 75% are flaky when added.
- Lam et al., A Study on the Lifecycle of Flaky Tests (ICSE 2020). https://cs.gmu.edu/~winglam/publications/2020/LamETAL20FaTB.pdf . Claimed fixes often did not lower the flake rate.
- Wei et al., Preempting Flaky Tests via Non-Idempotent-Outcome Tests (ICSE 2022). https://cs.gmu.edu/~winglam/publications/2022/WeiETAL22NIO.pdf . Run a test twice in one process.
- Parry et al., Systemic Flakiness (2025). https://arxiv.org/abs/2504.16777 . 75% of flaky tests fail in clusters that share a cause.
- Ziftci and Cavalcanti, De-Flake Your Tests (ICSME 2020). https://research.google/pubs/pub51022/ . Locating the cause from passing against failing executions.
- Lam et al., Root Causing Flaky Tests in a Large-Scale Industrial Setting (ISSTA 2019). https://cs.gmu.edu/~winglam/publications/2019/LamETAL19RootFinder.pdf
- Romano et al., An Empirical Analysis of UI-based Flaky Tests (ICSE 2021). https://arxiv.org/pdf/2103.02669 . Async wait leads for web UI tests.
- Fatima et al., FlakyFix. https://arxiv.org/abs/2307.00012v4 ; FlakyGuard https://www.arxiv.org/pdf/2511.14002 . What a model needs to repair a flaky test.
- AppSignal, Eight common causes of flaky tests in Elixir. https://blog.appsignal.com/2021/12/21/eight-common-causes-of-flaky-tests-in-elixir
- DockYard, A better solution for waiting for async tasks in tests. https://dockyard.com/blog/2024/06/06/a-better-solution-for-waiting-for-async-tasks-in-tests
- Playwright: retries and the `flaky` outcome https://playwright.dev/docs/test-retries , command line (`--repeat-each`, `--fail-on-flaky-tests`) https://playwright.dev/docs/test-cli
- GitLab, test quarantine process. https://handbook.gitlab.com/handbook/engineering/testing/quarantine-process/
- Airtable, managing flaky tests in a large monorepo. https://medium.com/airtable-eng/how-airtable-manages-flaky-tests-in-a-large-scale-monorepo-5fe09922e90c

Resource limits and containers (for `docs/FLAKINESS.md` 14):

- Docker, resource constraints (`--cpus`, `--memory`, `--memory-swap`). https://docs.docker.com/engine/containers/resource_constraints/
- Docker, `container update`: change limits on a running container. https://docs.docker.com/reference/cli/docker/container/update/
- Docker, `container pause`: suspends every process through the freezer cgroup. https://docs.docker.com/reference/cli/docker/container/pause/
- Linux kernel, CFS bandwidth control: quota, period, `nr_throttled`, `throttled_time`. https://docs.kernel.org/scheduler/sched-bwc.html
- Linux kernel, control group v2. https://docs.kernel.org/7.2/admin-guide/cgroup-v2.html
- CPU-Limits kill Performance: Time to rethink Resource Control. https://arxiv.org/html/2510.10747v1
- Erlang/OTP patch, "Honor CPU quotas when deciding number of online schedulers", and the later cgroup v2 patch. https://build.opensuse.org/projects/home:Ledest:erlang:22/packages/erlang/files/0175-erts-Honor-CPU-quotas-when-deciding-number-of-online.patch?expand=0
- Erlang in containers under a CPU quota, a worked test. https://gist.github.com/tony612/322e212913344c75c144c12493d75f7c
- Language runtimes and container limits (host core count against the quota). https://kindatechnical.com/docker-fundamentals/language-runtimes-and-container-limits
- NVIDIA, per-GPU compute and memory limits with MPS: what can and cannot be capped. https://docs.nvidia.com/dynamo/latest/many-model-serving/per-gpu-compute-and-memory-limits-with-mps
- Docker forum, a parent slice's `memory.max` overridden for a container. https://forums.docker.com/t/cgroup-memory-max-is-overridden/143620

## Selection, reduction, budgets

- Yoo and Harman, Regression testing minimization, selection and prioritization: a survey. https://coinse.github.io/publications/pdfs/Yoo2011kx.pdf
- Paul Hammant, The Rise of Test Impact Analysis. https://martinfowler.com/articles/rise-test-impact-analysis.html
- Memon et al., Taming Google-Scale Continuous Testing. https://research.google/pubs/taming-google-scale-continuous-testing/
- Machalica et al., Predictive Test Selection. https://arxiv.org/abs/1810.05286 ; post https://engineering.fb.com/2018/11/21/developer-tools/predictive-test-selection/
- Shi et al., Balancing trade-offs in test-suite reduction. https://mir.cs.illinois.edu/gyori/pubs/fse14reduction.pdf
- Cruciani et al., FAST-R. https://github.com/ioemilio/FAST-R
- Pan et al., ATM https://arxiv.org/abs/2210.16269 and LTM https://arxiv.org/abs/2304.01397 . Similarity-based minimisation; embeddings find near-duplicate tests.
- Shopify, Spark Joy by Running Fewer Tests. https://shopify.engineering/spark-joy-by-running-fewer-tests
- Shopify, Keeping Developers Happy with a Fast CI. https://shopify.engineering/faster-shopify-ci
- Shopify, Test Budget: Time Constrained CI Feedback. https://shopify.engineering/test-budget-time-constrained-ci-feedback . APFD and time to first failure.
- Stripe, Selective Test Execution (Apr 2026). https://stripe.dev/blog/selective-test-execution-at-stripe-fast-ci-for-a-50m-line-ruby-monorepo . File-open tracing gives the dependency graph and the filesystem guard from one mechanism.
- Datadog Test Impact Analysis. https://docs.datadoghq.com/tests/test_impact_analysis/
- TestProf: part I https://evilmartians.com/chronicles/testprof-a-good-doctor-for-slow-ruby-tests , part III https://evilmartians.com/chronicles/test-prof-3-guided-and-automated-ruby-test-profiling , docs https://test-prof.evilmartians.io/
- Evil Martians, TestProf Digest 2026.4. https://evilmartians.com/chronicles/test-prof-digest-2026-surprising-finds-from-30k-specs

## Agents and CI

- Anthropic, Agentic coding is straining CI (Sep 2026). https://claude.com/blog/agentic-coding-is-straining-ci-heres-how-we-scaled-test-impact-analysis-at-anthropic
- Stripe, Minions. https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents
- Tian Pan, The Merge Queue Is the New Bottleneck. https://tianpan.co/blog/2026-07-02-the-merge-queue-is-the-new-bottleneck
- Mergify, Merge Queues Were Built for Humans. https://mergify.com/blog/merge-queues-and-ai-coding-agents (vendor)
- Ryan Lopopolo (OpenAI), Harness engineering. https://openai.com/index/harness-engineering/ . Lint messages written as fix instructions for the agent.
- Mitchell Hashimoto, My AI Adoption Journey. https://mitchellh.com/writing/my-ai-adoption-journey . Every recurring agent mistake becomes a tool.
- Birgitta Böckeler, TDD inside the agent loop. https://martinfowler.com/articles/exploring-gen-ai/tdd-in-the-agent-loop.html . Score outcomes, not claimed process.
- Geoffrey Huntley, Ralph. https://ghuntley.com/ralph/ ; back pressure https://ghuntley.com/pressure/
- Moss, Don't waste your back pressure. https://banay.me/dont-waste-your-backpressure
- Armin Ronacher, Agentic Coding Recommendations. https://lucumr.pocoo.org/2025/6/12/agentic-coding/
- Dex Horthy, 12-Factor Agents. https://github.com/humanlayer/12-factor-agents
- Simon Willison, Designing agentic loops. https://simonwillison.net/2025/Sep/30/designing-agentic-loops/ ; red/green TDD https://simonwillison.net/guides/agentic-engineering-patterns/red-green-tdd/
- Simon Willison on StrongDM's Software Factory (holdout scenarios). https://simonwillison.net/2026/Feb/7/software-factory/
- Anthropic, Effective harnesses for long-running agents. https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents
- Nicholas Carlini, Building a C compiler with a team of parallel Claudes. https://www.anthropic.com/engineering/building-c-compiler
- Kent Beck, Augmented Coding: Beyond the Vibes. https://tidyfirst.substack.com/p/augmented-coding-beyond-the-vibes ; Genie Wants to Leap https://newsletter.kentbeck.com/p/genie-wants-to-leap

## Agent-written tests: quality and gaming

- Tian Pan, The Test the Agent Wrote That Tests Nothing. https://tianpan.co/blog/2026/05/17/test-agent-wrote-that-tests-nothing
- Egashira et al., TestSuiteBench (Oct 2026). https://arxiv.org/abs/2610.13065 . Agent suites score under 60% mutation score; 73% of mutants die to exactly one reference test.
- Jhanglani et al., Beyond Test Presence (Jul 2026). https://arxiv.org/abs/2607.12068 . Agent tests have more flakiness candidates, mostly from file I/O.
- Hora and Robbes, Are Coding Agents Generating Over-Mocked Tests? https://arxiv.org/abs/2602.00409
- Chen et al., Rethinking the Value of Agent-Generated Tests. https://arxiv.org/pdf/2602.07900
- Konstantinou et al., do LLM oracles capture actual or expected behaviour? https://arxiv.org/abs/2410.21136
- Mathews and Nagappan, design choices of LLM test generators. https://arxiv.org/abs/2412.14137
- Gabor et al., EvilGenie. https://arxiv.org/abs/2511.21654 . A judge plus test-edit detection is the effective pair.
- Zhao et al., SpecBench. https://arxiv.org/abs/2605.21384
- METR, Recent Frontier Models Are Reward Hacking. https://metr.org/blog/2025-06-05-recent-reward-hacking
- Alshahwan et al., TestGen-LLM at Meta. https://arxiv.org/abs/2402.09171
- Foster et al., Mutation-Guided LLM-based Test Generation at Meta (ACH). https://arxiv.org/abs/2501.12862
- Becker et al., Just-in-Time Catching Test Generation at Meta. https://arxiv.org/abs/2601.22832
- Mündler et al., SWT-Bench. https://arxiv.org/abs/2406.12952
- Yu et al., UTBoost. https://arxiv.org/abs/2506.09289
- Tip et al., LLMorpheus. https://arxiv.org/abs/2404.09952
- Tian et al., LLMs for equivalent mutant detection. https://arxiv.org/abs/2408.01760
- Qodo Cover. https://github.com/qodo-ai/qodo-cover ; Mutahunter https://github.com/codeintegrity-ai/mutahunter

## Building the judge

- Hamel Husain, Creating a LLM-as-a-Judge That Drives Business Results. https://hamel.dev/blog/posts/llm-judge/
- Husain and Shankar, AI Evals FAQ. https://hamel.dev/blog/posts/evals-faq/
- Shankar et al., Who Validates the Validators? https://arxiv.org/abs/2404.12272
- Eugene Yan, Evaluating the Effectiveness of LLM-Evaluators. https://eugeneyan.com/writing/llm-evaluators/
- Anthropic, Demystifying evals for AI agents. https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents
- Jiang et al., CodeJudgeBench. https://arxiv.org/abs/2507.10535 . Pairwise beats pointwise; order shifts accuracy.
- Crupi et al., LLM-as-a-judge for code. https://arxiv.org/abs/2507.16587

## Elixir

- Ecto.Adapters.SQL.Sandbox. https://hexdocs.pm/ecto_sql/Ecto.Adapters.SQL.Sandbox.html
- Phoenix.Ecto.SQL.Sandbox (browser tests in the test's transaction). https://phoenix-ecto.hexdocs.pm/Phoenix.Ecto.SQL.Sandbox.html
- `mix test` (`--stale`, `--partitions`, `--slowest`, `--repeat-until-failure`). https://mix.hexdocs.pm/Mix.Tasks.Test.html
- `mix xref`. https://mix.hexdocs.pm/Mix.Tasks.Xref.html
- ExUnit.Case (`:group`, `:parameterize`, `:tmp_dir`). https://hexdocs.pm/ex_unit/ExUnit.Case.html
- José Valim, Mocks and explicit contracts. https://dashbit.co/blog/mocks-and-explicit-contracts
- Andrea Leopardi, How to Async Tests in Elixir (2025). https://andrealeopardi.com/posts/async-tests-in-elixir/
- Zarar Siddiqi, Speeding up Elixir test suites (Sep 2026). https://bitbytebit.substack.com/p/speeding-up-elixir-test-suites . 13,000 tests from 313 s to 64 s, with the pitfalls listed.
- Fredrik Teschke, Elixir CI on Speed. https://ftes.de/articles/2025-02-14-elixir-ci-on-speed
- Saša Jurić, Towards Maintainable Elixir: Testing. https://medium.com/very-big-things/towards-maintainable-elixir-testing-b32ac0604b99 (not re-read; page returned 403)
- Leopardi and Matthias, Testing Elixir. https://www.oreilly.com/library/view/testing-elixir/9781680508918/
- Wojtek Mach, Req API Client Testing. https://dashbit.co/blog/req-api-client-testing
- Muex, mutation testing. https://muex.hexdocs.pm/readme.html
- Shampoo, test-quality Credo checks and rule catalogue. https://github.com/iautom8things/shampoo
- jump_credo_checks. https://github.com/Jump-App/credo_checks
- Credo, adding custom checks. https://credo.hexdocs.pm/adding_checks.html
- StreamData. https://hexdocs.pm/stream_data/ExUnitProperties.html

## Games and determinism

- GdUnit4: scene runner https://mikeschulze.github.io/gdUnit4/advanced_testing/sceneRunner , orphan nodes https://mikeschulze.github.io/gdUnit4/advanced_testing/orphan
- Godot command line (`--fixed-fps`, `--headless`, `--disable-render-loop`). https://docs.godotengine.org/en/stable/tutorials/editor/command_line_tutorial.html
- Glenn Fiedler, Fix Your Timestep! https://gafferongames.com/post/fix_your_timestep/ ; Deterministic Lockstep https://gafferongames.com/post/deterministic_lockstep/
- Llopis and Houghton, Backwards Is Forward (GDC 2006). https://gamesfromwithin.com/backwards-is-forward-making-better-games-with-test-driven-development/
- Factorio Friday Facts #60, Tests all around. https://factorio.com/blog/post/fff-60 ; #366 https://www.factorio.com/blog/post/fff-366
- Riot, Determinism in League of Legends. https://technology.riotgames.com/node/67
- Riot, Automated Testing for League of Legends. https://technology.riotgames.com/node/33 . New tests wait in a staging set before they may block.
- Robert Masella, Automated Testing of Gameplay Features in Sea of Thieves (GDC 2019). https://gdcvault.com/play/1026366/Automated-Testing-of-Gameplay-Features
- Brian Provinciano, Automated Testing and Instant Replays in Retro City Rampage. https://gdcvault.com/play/1021826/Automated-Testing-and-Instant-Replays
- Will Wilson, Testing Distributed Systems w/ Deterministic Simulation. https://thestrangeloop.com/2014/testing-distributed-systems-w-slash-deterministic-simulation.html
- Phil Eaton, What's the big deal about Deterministic Simulation Testing? https://notes.eatonphil.com/2024-08-20-deterministic-simulation-testing.html
- Unmesh Joshi, Deterministic Simulation Testing (Nov 2026). https://martinfowler.com/articles/deterministic-simulation-testing.html
- TigerBeetle VOPR. https://docs.tigerbeetle.com/about/vopr
- Antithesis, DST primer. https://antithesis.com/resources/deterministic_simulation_testing/
- ApprovalTests. https://approvaltests.com/
- Playwright: isolation https://playwright.dev/docs/browser-contexts , parallelism https://playwright.dev/docs/test-parallel , sharding https://playwright.dev/docs/test-sharding
- Wang et al., LLM agents for video game testing (TITAN). https://arxiv.org/abs/2509.22170

## Linters to copy and to ingest

- ESLint, custom rules and RuleTester. https://eslint.org/docs/latest/extend/custom-rules (from memory; not fetched on the day)
- eslint-plugin-playwright (`no-wait-for-timeout`, `expect-expect`, `no-skipped-test`). https://github.com/playwright-community/eslint-plugin-playwright
- Biome linter plugins (GritQL). https://biomejs.dev/linter/plugins/ ; examples https://biomejs.dev/recipes/gritql-plugins
- gdtoolkit (`gdlint`, fixed rule set). https://github.com/Scony/godot-gdscript-toolkit

## Harness hook references

- Codex hooks. https://developers.openai.com/codex/hooks
- Chroma JS client (needs a running server). https://www.npmjs.com/package/chromadb

## Bug reports from a CLI

- GitHub, creating an issue from a URL query (`title`, `labels`, `template`). https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/creating-an-issue
- Starship, `bug_report.rs`: builds the report, asks, then opens a pre-filled issue link. https://docs.rs/crate/starship/1.25.1/source/src/bug_report.rs
- BlueBuild, `bug_report.rs`: the same pattern, and prints the link when no browser opens. https://docs.rs/crate/blue-build/0.8.6/source/src/commands/bug_report.rs
- Qwen Code, `/bug`: system information pre-filled, link printed as a fallback. https://www.mintlify.com/QwenLM/qwen-code/cli/bug

## Gaps the search found

- No paper or tool scores a suite on regression catching per CI second.
- Almost nothing on duplicate tests across layers outside one automotive study.
- No research on database isolation by transaction rollback, or on factories against fixtures.
- No mutation tool for GDScript, and no write-up on GDScript replay testing.
- Nothing on GPU or driver noise in screenshot oracles for WebGL games.

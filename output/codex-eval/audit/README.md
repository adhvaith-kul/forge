# Where Forge helps and what it costs

Forge makes approved decisions and verification steps visible across sessions. The clearest measured advantage was retaining a chosen rule under a tight text budget. In the live coding pilot, standalone Codex was faster and equally successful. No live run required a handoff.

## Live coding results

Each workflow ran once on each of three tasks using Codex gpt-6.2-sol. Both changed only the intended files and passed all held-out checks. Both ran smoke tests. The [original pilot](../README.md) describes the different client configurations, task order and cache accounting.

| Metric, summed over three tasks | Codex alone | Forge with Codex |
| --- | ---: | ---: |
| Passing patches | 3/3 | 3/3 |
| Wall time | 68.7 s | 173.7 s |
| Input including cache reads | 300,908 | 761,262 |
| Output | 1,897 | 4,948 |
| Input per passing patch | 100,303 | 253,754 |
| Separate review runs | 0 | 3 |

Forge took about 35 additional seconds per task. Its worker consumed 442,769 input tokens, Diffmap 72,982 and review 245,511. The last two stages account for 41.8% of Forge input and 69.2% of the excess over standalone. Even the worker alone used 47.1% more input. Client configuration and tool differences prevent attributing that gap to a single feature. Token totals do not establish subscription costs.

All three Forge event logs contain a commit, verification result, walkthrough, review and request for human sign-off. This measures traceability. The baseline was instructed to leave changes uncommitted. No human review time or merge was measured. A separate review found no confirmed defect in these runs. Each recorded finding count of one is explained by the mandatory same-family warning in [review-phase.ts](../../../packages/build/src/review-phase.ts). The dashboard omits Diffmap usage, so the table uses all recorded calls.

## Controlled tests of context management

These offline tests call Forge code directly. Counts use Forge's estimate of 3.8 characters per token. They exclude model instructions outside the measured text, tool requests, internal CLI history and generated answers. The fixtures reuse three traces and one test log. The cases are deterministic and correlated.

### Can an exact decision survive a fresh session?

For each task, we inserted a rule at the start, middle or end of its recorded event text, represented as conversation entries. We forced a rotation and searched the resulting working context for the exact sentence. For the comparison, we took the same number of characters from the end of the original text.

| Position | Pinned in Forge | Equal-length recent text | Unpinned in Forge |
| --- | ---: | ---: | ---: |
| Start | 3/3 | 0/3 | 0/3 |
| Middle | 3/3 | 0/3 | 0/3 |
| End | 3/3 | 3/3 | 0/3 |

A pin preserved all nine rules. The recent-text comparison is a simple heuristic, not Codex's native compaction. The experiment tests exact availability, not whether a model obeys the rule. Pinning requires someone to identify important information. Each pinned conversation sentence appeared twice because both the brief and the restored ledger carried it.

### Does the worker's actual handoff format always save space?

We also ran the production worker brief builder using one requirement per task and replayed each task's recorded agent text as a completion report. We repeated that same report and brief to simulate retries, then forced a rotation. The table sums the prior-context section across three tasks, excluding the new task prompt common to both conditions.

| Attempts per task | Before rotation | After rotation | Change |
| ---: | ---: | ---: | ---: |
| 1 | 434 | 1,161 | +167.5% |
| 3 | 1,257 | 1,454 | +15.7% |
| 6 | 2,491 | 1,895 | −23.9% |

The [worker](../../../packages/build/src/worker-brief.ts) pins every task brief. Before rotation the worker excludes system and task entries from prior context. After rotation the [compiler](../../../packages/context/src/engine.ts) embeds them in the brief. Six attempts therefore carry six copies of the rule. This explains why short sessions can grow. These artificial rotations do not identify an optimal threshold for real tasks.

### How much log text is needed to find a failure?

We inserted one known failure at the beginning, middle or end of 50, 200 and 474 lines from the [test run](verified.tap). In a second set every background line also included ERROR. We used the verifier's 1,200-character threshold and counted the full Vault preview plus a search for ERROR, adding a targeted search for “1440 minutes” when the first search missed. The target phrase was known to the evaluator.

| Fixture | First search found target | Full logs | Preview and search results | Reduction |
| --- | ---: | ---: | ---: | ---: |
| Original background | 9/9 | 23,580 | 3,505 | 85.1% |
| Repeated ERROR | 4/9 | 34,791 | 10,077 | 71.0% |

The preview alone showed 12 of 18 targets. The targeted query retrieved all five missed lines. The [Vault](../../../packages/context/src/vault.ts) stops at 40 matches, so broad searches can omit late failures. Retrieval exceeded the raw log size in all three short noisy cases. The comparison is against pasting full logs. Standalone Codex can also filter logs with shell tools. These percentages cannot be applied to the live token totals.

## Reliability and priorities

All 75 selected tests passed across seven suites covering context, prompt limits, vault scope, build integrity, cancellation and approval gates, reviewed commit identity and worktree safety. The first sandboxed run encountered a denied process inspection and stalled. The completed rerun used local fixtures and simulated services. This is regression coverage, not a production success rate.

1. Deduplicate unchanged pinned task briefs while retaining changed requirements and outstanding feedback. Check that an old decision cannot override a newer one.
2. Count Diffmap in usage totals and report reviewer configuration warnings separately from code defects.
3. Measure review value on a balanced set of clean and deliberately faulty patches. Report confirmed defects caught, false alarms, extra time and extra input per confirmed catch.
4. Compare Codex alone and Forge on matched multi-session tasks with the same model, tools and acceptance checks. Measure rule compliance after restart, human reminders, total input per passing patch and time to approval. Include a standalone log-search option and repeat each condition.

## Reproduce

Run from the repository root at revision 558a292 with Node 24.3.0. The following reads the saved pilot traces and frozen test log, uses in-memory SQLite and rewrites only measurements.json. It makes no model calls.

    node output/codex-eval/audit/measure.mjs

[Raw measurements](measurements.json) · [Analysis script](measure.mjs) · [Pilot calls](../run/results.json)

To repeat the regression checks separately, run the following command. Keep the original TAP file fixed for exact fixture sizes.

    node --test --test-reporter=tap --test-concurrency=1 test/{context,prompt-budget,vault-scope,build-gates-cancel,merge-head,worktree-safety,build-integrity}.test.ts

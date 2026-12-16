# Forge vs. standalone Codex

Codex-only pilot on three local JavaScript tasks. Each arm started from the same Git commit for a given task. Both used `gpt-6.2-sol` via the signed-in Codex CLI. The order alternated across tasks. The grader was held outside the working repository and executed after each run.

| Task | Standalone result | Standalone wall time | Standalone input tokens | Forge result | Forge wall time | Forge input tokens |
| --- | --- | ---: | ---: | --- | ---: | ---: |
| Blank task titles | Pass | 22.8 s | 100,048 | Pass | 51.7 s | 244,295 |
| Catalog category filter | Pass | 25.1 s | 100,598 | Pass | 64.5 s | 245,833 |
| Webhook retry policy | Pass | 20.9 s | 100,262 | Pass | 57.5 s | 271,134 |

## Model usage by arm

The standalone metrics come from Codex JSONL. The Codex ACP adapter reports uncached input separately from cache reads and writes. The Forge input column adds those components to match the standalone total input field. Output is reported separately. Forge runs three model calls per task in this pilot. It runs the worker, generates Diffmap, and requests a same-family review. Worktree setup, verification, and review are included in Forge wall time. Human planning, review time, and a GitHub merge were outside both timed runs.

| Arm | Accepted patches | Total wall time | Total input | Cached reads | Total output | Codex calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Standalone | 3/3 | 68.7 s | 300,908 | 280,549 | 1,897 | 3 |
| Forge | 3/3 | 173.7 s | 761,262 | 623,115 | 4,948 | 9 |

## Worker and review overhead

| Task | Forge worker time | Forge worker input | Additional Forge Codex calls |
| --- | ---: | ---: | ---: |
| Blank task titles | 22.7 s | 147,148 | 2 |
| Catalog category filter | 30.3 s | 147,726 | 2 |
| Webhook retry policy | 27.1 s | 147,895 | 2 |

## Interpretation

This pilot compares two execution workflows on three small tasks with one run per condition. The handoff compiler and long-context workloads remain separate experiments. The retry task required finding a checked-in policy, and nobody intervened during a timed run. Standalone Codex used `--ignore-user-config`; Forge used its pinned ACP adapter with the machine’s CLI configuration. The model matched, but the client instructions and tool surfaces can differ. Cached-input differences and subscription usage cannot be converted into dollar savings from these runs.

The benchmark counts individual runtime calls. For completed Forge runs, the project dashboard summary omits the Diffmap call, so the dashboard total is smaller than the all-call total above.

See [the runner](pilot.mjs) and [raw run metrics](run/results.json). Each task directory contains the patch. The runner defines the held-out assertions. Pass flags and per-stage usage are in results.json. Unfiltered terminal transcripts and machine-local paths are excluded.

## Reproduction

Tested on Forge revision 558a292, Node.js 24.3.0, Codex CLI 0.173.0, and the Codex ACP adapter 2.13.0. From the workspace root, run the entry point below with Codex and Forge's pinned ACP adapter on PATH and Codex signed in. Pick a new output path to retain this run. The benchmark makes three standalone calls and up to nine Forge calls using the signed-in account.

    node output/codex-eval/pilot.mjs output/codex-eval/repeat-run

The runner creates repositories without remotes and leaves their final patches beside the results.

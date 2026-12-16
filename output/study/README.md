# Forge evaluation materials

Start with the [root README](../../README.md) for setup and the two runnable demo projects. Run the commands below from the project root. The [server](../../apps/server/src), [client](../../apps/web) and [shared packages](../../packages) are included alongside this study.

The original project revision is 558a292. The original prompt assembler is frozen in output/study/original.ts. The saved TAP history predates the fix and contains 75 passing tests. The updated local regression run is verified-new.tap.

## Regrade the saved responses

Use Node 24.3.0, Python 3.12 and tiktoken 0.12.0. In a clean checkout or fresh extraction run the following from the directory containing package.json. Use an isolated environment when executing generated code. The grader runs the supplied responses with Node permissions, a time limit and separate VM contexts. Do not substitute untrusted archives.

    npm ci
    python3 -m pip install tiktoken==0.12.0
    sh output/study/evaluate.sh

No model calls are needed. The tokenizer downloads its public vocabulary on first use. Compare the output with output/study/summary.txt. In the summary, each coding row gives session count followed by [passing functions, input, cached input, output, tokens per pass, illustrative microdollars per pass] and counts by placement. Summary creation is included in the worker row. The cost scenario assumes $1, $0.10 and $4 per million uncached, cached and output tokens respectively. These are hypothetical weights.

## How to read the results

The [primary results](orchestration-results.json) report session counts, held-out pass counts, token usage, stress-test misses and gate results. The [paired function results](grades.json) include a failure example. In `4-2-forge`, the worker treated the number of unresolved decisions as a list. Compare [the original answer](raw/4-2-forge.json) with [the typed follow-up](clarified/4-2-forge.json). Original scores are preserved. The follow-up answers a separate question.

The scripts use the fixed [75-test history](../codex-eval/audit/verified.tap), generated TAP logs, local task fixtures, package sources installed from the lockfile and saved pilot patches. No private dataset or training step is required. The 1,200-line setting repeats 75 test names with changing build labels. Repeated tasks and positions are correlated. Token totals include cache reads once. Study conditions and seeds appear in the scripts. The CLI deployment and managed history may vary in new runs.

## Evidence

- tasks.json contains names, descriptions, pinned requirements, starter bodies and withheld tests. Each main filename starts with the zero-based pair and position, then the method. The file condition wrote the requirements to AGENTS.md. The prompt field records the request supplied to the CLI. CLI-internal instructions and automatic file inclusion are outside this field.
- raw/ holds 132 CLI responses, the six diagnostic fixtures and review labels. Each response includes the request, final answer, CLI usage fields, completed tool command records and elapsed milliseconds. The package prompts include excerpts of ms and lodash-es. Their [license notices](notices) accompany the source excerpts.
- clarified/ contains 15 additional responses including three summaries for the typed follow-up. The original answers were never replaced.
- grades.json records checks by function, diagnostic outcomes, reviewer verdicts, Diffmap excerpt counts and prompt-budget results. packages.json records the 18 source edits. The stress scripts provide a secondary fixed-seed test on saved outputs. Bootstrap intervals resample the five pairs and retain each pair's three positions.
- [The full-workflow pilot](../codex-eval/README.md) includes the earlier runner, usage totals and patches. The saved pilot involved the complete Forge build workflow. The newer context experiment keeps the CLI interface fixed. The two experiments have different denominators.
- budget.patch contains the application and regression test changes relative to 558a292. The included packages already contain the change. Apply the patch only to a separate original checkout if needed.

## Optional new Codex sessions

These commands consume Codex quota. With Codex CLI 0.173.0 authenticated and the requested model available, run from the repository root. Use new directory names to avoid reusing saved model answers. The log command regenerates its six TAP fixtures. Run all three main commands before grading new results. These scripts create temporary directories under the system temporary folder.

    STUDY_DIR=repeat node output/study/run.mjs
    STUDY_DIR=repeat node output/study/probes.mjs --live
    STUDY_DIR=repeat node output/study/external.mjs --live
    STUDY_DIR=repeat-typed node output/study/run.mjs --clarify

Fresh outputs may vary. To grade a new set, use a second copy and substitute repeat and repeat-typed for raw and clarified in that copy. Preserve the original evidence.

## Orchestration study

The four additional experiments use 109 Codex CLI calls separate from the previous 147. All scripts reside in output/study. The replay command above runs both studies. For the new study, verification.mjs runs Forge's actual verification step in a temporary non-Git directory and uses a local adapter to supply fixed candidate functions. It does not call a provider. The script deliberately stops successful runs on entry to the walkthrough stage, recording the reviewing state before the stop. It tests no merge or external service. The 24 check configurations cover two suite sizes, six seeded defects, and six corresponding controls.

- orchestration/ contains the saved prompts, answers, usage and command records. History length filenames identify task index, count of 75-line blocks and condition. The file condition uses a real AGENTS.md, reconstructed by orchestration.mjs from tasks.json.
- The two chain identifiers map to task indices [0,1] and [3,5]. The rolling worker returns both code and a memo for the next step. The Forge worker receives the compiled context after a forced rotation. The active requirement content is scored separately from executable behavior.
- The conflict cases pair a current approval with a superseded decision or a later unapproved draft. The state assertions run before model invocation. To recheck the Blueprint fixtures offline, run STUDY_DIR=orchestration node output/study/orchestration.mjs without the live flag.
- verify-*.json files contain four acceptance cases each. The six contracts and twelve fixed implementations appear in raw/truth.json. verification.json records both gate outcomes and per-case checks. The subset analysis enumerates combinations of these recorded checks rather than calling a model again.
- orchestration-results.json contains per-call scores and group totals. A pass or exact-match metric is only applicable to coding rows. The file condition cannot expose automatic project file inclusion through the user prompt alone. The test-generation row is scored via the gates. The original pass metric requires all held-out examples. The supplementary fixed-input generator uses 100 additional cases per function.
- A new live study requires a signed-in Codex CLI and consumes subscription quota. Run STUDY_DIR=repeat-orchestration node output/study/orchestration.mjs --live from the root. Reuse the same output directory to resume missing calls. In a separate copy, replace the orchestration directory with that set before replaying evaluate.sh. The initial study and the orchestration study use separate directories.

# Harness benchmark task packs

AetherOS accepts a portable JSON task pack for repeatable, read-only skill
comparisons. Copy [the example](harness-benchmark-pack.example.json) into the
workspace and replace its tasks with tasks you are licensed to use.

Each task has a stable ID, optional domain, prompt, and deterministic grading
criteria. `must_contain` and `must_not_contain` are case-insensitive literal
substring checks. Keep the criteria in the manifest: AetherOS evaluates them
after each run and never includes them in the prompt sent to the agent.

The task-pack runner accepts 1–8 tasks, runs each task once with the baseline
and once with the selected skill, and stores the report under
`~/.aether/harness-lab/benchmark-runs/`. The manifest must be inside the
selected workspace. Runs are read-only and fit text deliverables; benchmarks
that require file creation, browser interaction, containers, or their own
rubric/LLM graders need a matching isolated runner before use.

## Official dataset adapters

The official benchmark panel supports upstream JobBench and LAB formats.
Adapters discover tasks, create separate baseline/candidate runs, and preserve
official grading outputs. Dataset revisions match the pinned upstream
dependencies. Datasets are not bundled and retain their own setup requirements
and licenses.

Install only the tasks required for a run:

```sh
scripts/setup-official-benchmarks.sh jb "$HOME/.aether/benchmarks/dependencies" biostatisticians/task1
scripts/setup-official-benchmarks.sh lab "$HOME/.aether/benchmarks/dependencies" antitrust-competition/analyze-antitrust-hsr-strategy
```

In **Memory → skill evolution → official benchmark**, select JobBench or LAB,
enter its installed repository's absolute path, load tasks, and choose a
selected candidate skill. Baseline and candidate get independent inputs and
output directories. Agent prompts exclude rubric files.

- **JobBench** reads `dataset/main/<occupation>/<task>/task_folder/` and runs
  upstream `eval/judge.py` on generated deliverables with `RUBRICS.json`.
  Scores preserve upstream rubric weights.
- **LAB** reads `tasks/<practice-area>/<task>/task.json` and `documents/`, then
  runs upstream `evaluation.run_eval`. It reports partial and all-pass results.
  Setup installs Pandoc in the grader virtual environment. An explicit
  OpenAI-compatible base URL can select a custom model transport while
  retaining upstream rubric and scoring logic.

Graders use `JUDGE_API_KEY` from the daemon environment, falling back to the
key stored in `~/.aether/gateway-key`. Keys are passed through environment
variables, never command arguments or reports. Set the grader model ID and API
base URL in the panel. Grader errors remain unscored and retain a log path.

Reports and per-variant logs/artifacts are saved in
`~/.aether/harness-lab/official-runs/<run-id>/`. Running an official comparison
does not automatically adopt the candidate.

The native CLI exposes task discovery and grading:

```sh
cargo run -p aether-bench -- official-tasks /absolute/path/config.json
cargo run -p aether-bench -- official-grade /absolute/path/config.json occupation/task1 /absolute/path/run
```

Example configuration:

```json
{
  "kind": "job_bench",
  "repository": "/absolute/path/job-bench-eval",
  "judge_model": "your-model-id",
  "judge_api_base": "http://127.0.0.1:8080/v1"
}
```

For a deterministic contract smoke using installed graders and a local fake
model (no model credentials or quality claims):

```sh
yarn smoke:official --jobbench /path/job-bench-eval --lab /path/harvey-labs
```

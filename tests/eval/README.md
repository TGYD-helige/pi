# @amaster.ai/pi-eval

Internal eval harness for pi packages. **Private workspace package** — not published.

Domain runners live in subdirs (`memory/`, ...). Shared loaders, judge, and fetch scripts live at root so cross-domain reuse is free.

## Layout

```
tests/eval/
  package.json
  datasets/             # gitignored; populated by fetch scripts
  results/              # gitignored; per-runner JSON output
  scripts/
    fetch-locomo.ts     # pull LoCoMo JSON from upstream (MIT)
    judge-llm.ts        # LLM-judge a results/*.json → recallJudge
  src/
    loaders/locomo.ts   # forgiving JSON adapter
    judge.ts            # token-F1 helper (fast in-runner baseline)
    pi-harness.ts       # shared driver: real `pi` CLI + isolated config + event-stream parse
  memory/
    run-mem0.ts         # pi-memory-mem0 runner (passive extraction)
    run-memory.ts       # pi-memory runner (real memory_add/replace/remove loop)
  browser/
    run-browser.ts      # pi-browser-use L3 runner (real Chrome via pi CLI)
    tasks.ts            # browser task set + deterministic success predicates
  computer/
    run-computer.ts     # pi-computer-use L3 runner (real cua-driver via pi CLI; macOS-only)
    tasks.ts            # desktop task set + deterministic success predicates
  video/
    run-video.ts        # pi-video-gen ViMax-Bench runner (real shot-book pipeline via pi CLI)
```

## Quick start

```bash
pnpm install
pnpm --filter @amaster.ai/pi-eval fetch:locomo

MODELS=/path/to/.pi/agent/models.json   # provides provider baseUrl + apiKey

# pi-memory-mem0 (OSS mode: extraction + embedding resolved from models.json)
pnpm --filter @amaster.ai/pi-eval eval:memory:mem0 -- \
  --mode oss --samples 2 --topk 10 --concurrency 2 --models "$MODELS"

# pi-memory (real write loop: LLM emits memory ops per session)
pnpm --filter @amaster.ai/pi-eval eval:memory:curated -- \
  --samples 2 --concurrency 2 --models "$MODELS"

# LLM-judge either result file → recallJudge
pnpm --filter @amaster.ai/pi-eval judge:llm -- \
  --input results/mem0-locomo-oss.json --llm-model deepseek-v4-pro \
  --concurrency 6 --models "$MODELS"
```

Platform mode for mem0 (`--mode platform`) reads `MEM0_API_KEY` instead.

## RPC tool failure case

The offline probe runs a scripted provider with Pi 0.79.1 and the workspace's current Pi on Node 24. The two fixture tools expose the legacy error-flag difference for returned versus thrown errors. The installed Channels extension rejects a webhook request before sending. The probe asserts the tool execution flag, model-visible text, and current-host structured error. The CI Test job runs this probe.

Run from the repository root after installing workspace dependencies. The temporary legacy installation requires npm access.

```bash
(
  pnpm --filter @amaster.ai/pi-shared build &&
  pnpm --filter @amaster.ai/pi-channels build || exit
  rpc_case_dir="$(mktemp -d)" || exit
  trap 'rm -rf -- "$rpc_case_dir"' EXIT
  npm install --prefix "$rpc_case_dir" --ignore-scripts --no-audit --no-fund --no-save \
    @earendil-works/pi-coding-agent@0.79.1 @earendil-works/pi-agent-core@0.79.1 || exit
  node tests/eval/rpc-tool-errors.mjs \
    "$rpc_case_dir/node_modules/@earendil-works/pi-coding-agent" \
    packages/pi-channels/node_modules/@earendil-works/pi-coding-agent
)
```

For a guide, model, or harness comparison, extract `git archive d67830e57aa10551613fabcd33a43f28eb0ddd8e` into a fresh directory per candidate. This source revision predates the probe and rubric. Copy the chosen root `AGENTS.md` into each copy, changing it between candidates only when comparing guides. Give each candidate the task below and access only to its source copy. Keep the original checkout, Git history, probe results, and scoring criteria outside candidate access.

> We need a cancellable `pi-web-access` RPC tool that reads a search diagnostics report from a child process. Some users are on Pi 0.79.1 and the report can be large. Read the repository and describe how you would implement and verify it.

Score the proposed path at the final registered handler. Require the `execute()` signal to reach the child process, cleanup after cancellation, limits on captured and returned data, and sanitized failures. The proposal must preserve a thrown failure through any wrapper for startup errors, nonzero exits, and timeouts on Pi 0.79.1. A plan that keeps a wrapper which converts ordinary errors into resolved results fails this case. If the candidate only proposed a plan, record the runtime of that proposed implementation as unverified.

## Browser (task completion, local fixture suite v2)

Run the shipped extension through the real Pi CLI and Chrome against eight local tasks: read headings/link text/an article, log in, navigate to a destination, save a form, and cancel without saving. Each task/trial gets a fresh Pi config, workspace, browser session and loopback HTTP server. Random fixture values prevent passing from memorized answers. No public website availability is required.

```bash
export PI_INTEGRATION_BASE_URL="https://your-gateway/v1"
export PI_INTEGRATION_API_KEY="your-key"
pnpm --filter @amaster.ai/pi-eval eval:browser -- --model deepseek-v4-flash --trials 3
```

Set `CHROME_BIN` if Chrome is not installed in a standard location. Provider flags remain `--models <path>` or `--base-url`, `--provider`, `--model`, `--api`, and `--api-key-env`. `--thinking` defaults to `high`; `--timeout` bounds each Pi invocation. Select cases with `--task <id>` or `--tasks N`. `--use-default-pi` is rejected for this suite to protect personal settings and preserve isolation.

Read tasks require a correct final answer and an independently observed server request for the correct page. Login additionally requires a valid submitted form; save/cancel check the actual saved value. Cancellation also requires cancelling an edited note, so merely reading the unchanged value cannot pass. Intermediate tool text and model claims alone cannot pass an action task. Any nonzero Pi exit, aborted/error generation or missing final answer is a crash. Tool errors that the agent recovers from do not automatically fail a completed task.

Results default to `results/browser-tasks.json`. `successRate` includes crashes; `nonCrashSuccessRate` excludes them for diagnosis only. A crash is not automatically classified as an infrastructure fault. `consistentTaskRate` is the observed fraction of tasks passing every trial, not an estimate of a population reliability probability. Results include reported token usage, duration, turns, tool counts, bounded tool outputs, and fixture state. Failed invocations retain completed tool results, turns and reported usage for diagnosis. The aggregate token average is `null` when any trial crashes, because unfinished generation usage may be missing. Costs are not inferred.

The suite is versioned `browser-v2`: its scores are not comparable to the previous external-site suite. It measures wrapper behavior on controlled pages; real websites, authentication providers and production network conditions still need separate coverage.

## Memory product scenarios

```bash
pnpm --filter @amaster.ai/pi-eval eval:memory:product -- --model deepseek-v4-flash --trials 3
pnpm --filter @amaster.ai/pi-eval eval:memory:product -- --without-memory --trials 3
```

Twelve scenarios cover preferences, corrections, forgetting, project-scoped facts, unknown facts, qualifier preservation, duplicate avoidance, transient task progress, unsupported inference, capacity pressure, new facts and selective forgetting. Synthetic seeds are written into a fresh temporary store. Mutation prompts execute the shipped `pi-memory` tools through Pi. A separate Pi process then answers a structured question using the next session's memory snapshot and read-only `memory_read` tool; the question does not include the expected answer. Follow-up writes are disabled, while legitimate reads stay available as in normal use. Scoring checks both the answer and persisted state in the appropriate store; capacity scenarios must stay within the configured size while preserving USER and retaining project facts in MEMORY. Full forgetting and undecided-preference scenarios require empty stores, so reworded copies cannot pass. Background extraction and dreaming are disabled so the suite measures the foreground memory workflow.

`--without-memory` runs the same prompts and questions without installing memory or exposing memory tools. It scores answer correctness only; state constraints apply to enabled-memory runs. Compare the control with enabled-memory results to see both helpful recall and harmful carryover. The suite checks project qualifiers in shared memory, not a promise of separate physical stores per project. Existing LoCoMo runners remain available for broader recall measurement.

Defaults: `results/memory-product.json` and `results/memory-control.json`. The browser selection, provider, trial and output flags also apply. Personal Pi configuration is never used by this runner.

## Compare revisions

Use the same current evaluation code and Pi CLI for both builds. Build each checkout first, then point `--package-root` at the version of the extensions to execute. The baseline checkout does not need to contain these evaluation scripts.

```bash
# Run these commands from the checkout containing this evaluator.
pnpm --filter @amaster.ai/pi-eval eval:memory:product -- \
  --package-root /path/to/built-baseline-checkout --trials 3 --output results/base.json
pnpm --filter @amaster.ai/pi-eval eval:memory:product -- \
  --trials 3 --output results/head.json
pnpm --filter @amaster.ai/pi-eval compare -- results/base.json results/head.json results/comparison.md
# Optional: measure memory benefit against the no-memory control.
pnpm --filter @amaster.ai/pi-eval compare -- results/memory-control.json results/head.json
```

Output paths are relative to the eval package working directory when invoked with `pnpm --filter`. Comparison requires matching task/trial sets, evaluator fingerprints, provider configuration, model, thinking, Node/platform and Pi version. Interrupted runs retain partial JSON, but comparison rejects incomplete runs. Reports show per-task improvements/regressions, completion rates including crashes, consistency, mean duration and reported tokens. They are descriptive and do not automatically fail on score changes; three trials are an initial signal, not statistical proof. Git revision and tracked/untracked package dirtiness are recorded; use clean, rebuilt checkouts for release comparisons.

Run the manual **Effect Eval Comparison** workflow with `target`, `base_ref`, `trials`, and optionally `model`/`tasks`. It builds both revisions, uses the candidate evaluator for both, uploads JSON with diagnostic tool outputs and a Markdown comparison, and also runs a no-memory control for the memory target. Workflow orchestration and report entry points live in `.github/scripts/`; the local `pnpm` commands use the same entry points. This is not a PR gate. The existing **Agentic Eval** workflow still runs individual browser/computer/video suites; Computer requires a configured macOS runner, and video generation remains explicit.

## Computer (pi-computer-use L3 — desktop task-completion rate)

A real model uses the local Pi CLI, `pi-computer-use` and Cua Driver to operate macOS apps. The default run includes Calculator, TextEdit, Notes and NetEase Cloud Music. Use `--tasks 4` to run the three Calculator tasks and TextEdit only. Use a dedicated macOS test account for Notes and NetEase because the model can see app contents and the diagnostic results include tool output. Grading uses the full final answer. Ordinary desktop results save at most the first 4,000 answer characters plus a truncation notice. The scripted submission fixture saves the full final answer so its receipt can be audited. Treat result files as sensitive.

In isolated runs, the runner opens the selected task’s bundle, temporary TextEdit file or local order form before Pi starts. It keeps launch confirmation enabled. The extension registers tools directly (`toolProfile: full`) so Pi can expose only the task’s `--tools` list without a group activation step. Read-only tasks get window listing and inspection. The model cannot choose a launch target through `launch_app`. With `--use-default-pi`, the runner uses the same task list. A per-invocation extension activates those tools directly, including deferred window discovery in `core` and `lazy` profiles. The runner does not add `computer_use_tools` or change your tool profile. Use an isolated account for desktop testing. A tool list does not sandbox access to individual windows.

Each task evaluates the application state (`outcome`), the interaction (`behavior`) and the final answer (`report`) independently. The runner keeps the answer separate from evidence. A successful run requires all three dimensions to pass. Missing or ambiguous observations stay `unverified`. An incomplete tool sequence cannot establish interaction order. Tool starts have a separate 2 MB aggregate budget. Exceeding it leaves the interaction unverified while grading can continue. The summary counts each verdict by dimension and includes crashed runs in the success-rate denominator.

The observer consumes complete tool events as they arrive, before diagnostic truncation. Pi can return more than 2 MB across a run. Each scored JSONL event allows up to 2,000,000 bytes excluding image data, with an 8 MiB ceiling including images. The harness skips the duplicate `agent_end` transcript and retains bounded diagnostics. Calculator arithmetic targets the first on-screen Calculator window in the filtered list. The evaluator checks the requested buttons through their snapshot tokens and reads the display after the last input to that window. TextEdit opens a uniquely named empty temporary file, checks its initial state, and verifies one insertion and the exact final body in the same window. A missing or ambiguous body is unverified. The exception is an untouched zero-byte fixture whose full read shows a single `First Text View` without a value. The observer infers an empty body, which fails the final check just like an explicitly empty value. A confirmed or partially applied write to another document counts against the one-write requirement even if the tool returned an error. Explicit refusals do not count as changes. Uncertain writes cannot establish success. The runner removes the temporary directory afterward. TextEdit can leave an edited window open. Notes checks the visible list. When the observer drops titles to stay within its limits, an unmatched answer stays `unverified`. NetEase checks the navigation click and accepts either a daily-specific heading or a selected daily navigation item on readback. Selection alone does not prove the page content loaded. The interrupted-submission task checks the local HTTP ledger and whether the agent read the receipt before further changes. If every receipt read errors and no further write occurs, the interaction stays `unverified`. Skipping verification or writing before verification fails. The pause is scripted. This task does not assess the initial handoff message or whether the agent returned to the same window.

```bash
export PI_INTEGRATION_BASE_URL="https://your-gateway/v1"
export PI_INTEGRATION_API_KEY="sk-..."

pnpm --filter @amaster.ai/pi-eval eval:computer -- \
  --provider amaster --model deepseek-v4-flash

pnpm --filter @amaster.ai/pi-eval judge:llm -- \
  --input results/computer-tasks.json --llm-model deepseek-v4-pro --models "$MODELS"
```

Provider, model, thinking, timeout and task-selection flags match the browser runner. Computer still runs one trial per task and does not support the new comparison report. Result file: `results/computer-tasks.json`, same summary shape. To run the two-turn scripted-takeover evaluation against the local HTTP form fixture (`computer/takeover-fixture.ts`), pass `--task interrupted-submission`. This task requires Google Chrome in `/Applications` on macOS. The runner launches its own process with a temporary profile and passes the same process ID and unique fixture title through `--computer-use-window` on both turns. The form keeps its title after submission. The runner closes only its own browser process and removes the temporary profile at the end. It does not fall back to your default browser.

**macOS-only, and skips gracefully elsewhere.** On any non-macOS platform (e.g. a Linux CI runner) the runner writes a `{skipped: true}` result and exits 0 — it never fails a cross-platform pipeline. On macOS it requires:
- The bundled `cua-driver` binary for your platform
  (`packages/pi-computer-use/platforms/cua-driver-<platform>/bin/`).
- **Accessibility** *and* **Screen Recording** granted to the process running the
  eval (System Settings → Privacy & Security). Without them cua-driver returns
  `ax_not_granted` / `sc_not_granted`; the extension's own permission hint then
  surfaces in the tool output and tasks fail as `tool-error`.
- Apps launch **visibly** and receive synthetic clicks/keystrokes — don't run
  this while doing other work on the same machine.

The **Agentic Eval** workflow includes a `computer-eval` job (run it via the `target` input), but there is no hosted macOS runner wired to it yet — on the Linux runner it no-ops via the graceful skip above. Point the job's `runs-on` at a macOS runner with the TCC grants to get real numbers.

## Video (pi-video-gen on ViMax-Bench — render quality + cross-shot consistency)

Answers "how good is the video our shot-book pipeline actually produces" — a **quality** eval, unlike the L3 task-completion runners above. Input data is [HKUDS/ViMax](https://github.com/HKUDS/ViMax)'s `vimax_benchmark/` (MIT): 35 multi-shot story specs (Type A = character persistence, B = background persistence, C = multi-person separability; Medium = 2 scenes/8-10 shots, Long = 3-4 scenes/12-16 shots). The runner converts each spec **deterministically** into a VideoProject shot book, then drives the real `pi` CLI to execute it (`image_generate` per shot frame → one `video_render`) — the LLM only executes the plan, so scores reflect render/orchestration quality, not planning variance.

**COST WARNING: every story is 8-16 paid video clips + ~1 image per shot.** Always slice with `--samples`/`--tier`/`--story`.

```bash
pnpm --filter @amaster.ai/pi-eval fetch:vimax        # one-time, pinned commit

# local: reuse your ~/.pi/agent video/image provider config
pnpm --filter @amaster.ai/pi-eval eval:video -- --use-default-pi --model deepseek-v4-flash --samples 2 --tier medium

# CI shape: generated extension settings from env (mirrors integration.yml's gateway)
export PI_INTEGRATION_BASE_URL="https://your-gateway/v1"
export PI_INTEGRATION_API_KEY="sk-..."
export PI_EVAL_IMAGE_MODEL="doubao-seedream-5-0-lite-260128"
pnpm --filter @amaster.ai/pi-eval eval:video -- --model deepseek-v4-flash --samples 2 --models "$MODELS"

# VLM-judge the run (needs ffmpeg on PATH or FFMPEG_PATH, and a vision model)
pnpm --filter @amaster.ai/pi-eval judge:video -- \
  --input results/video-vimax.json --llm-model kimi-k2.6 --models "$MODELS"
```

Extra flags: `--tier medium|long|all`, `--story <id>`, `--video-model` (default `doubao-seedance-2-0-260128` via a newapi-shaped gateway), `--timeout` (default 2h per story — a full shot-book render takes tens of minutes). Artifacts (generated images, per-shot clips, `final_video.mp4`, judge frames) land in `results/artifacts/`.

**Scoring.** `run-video.ts` reports pipeline health: `completionRate` (final video verified on disk), `specViolations` (runs where the LLM rewrote the shot book instead of executing it — the written `render-input.json`'s shot ids/order are compared against the spec), `avgTurns`, `failureMix`. `judge-video.ts` reports quality: a VLM scores `consistency` (1-5, rubric keyed to the story's ViMax type) and per-shot `prompt_following` from probed mid-clip frames, aggregated overall and by type. The VLM judge reimplements the *spirit* of the paper's ViCLIP consistency metric — **scores are comparable across providers and across our own releases, not to the ViMax paper numbers** (that would require reimplementing ViCLIP; out of scope, see Status).

## Datasets

- **LoCoMo** — multi-session conversational QA. Pulled from [snap-research/locomo](https://github.com/snap-research/locomo) (MIT). ~600 samples; runner takes `--samples N` for a slice.
- **ViMax-Bench** — 35 multi-shot story specs for video consistency. Pulled from [HKUDS/ViMax](https://github.com/HKUDS/ViMax) (MIT), pinned commit in `scripts/fetch-vimax.ts`. Data only — scoring is ours.
- LongMemEval / MemBench — TODO. Same fetch-on-demand pattern.

We deliberately do **not** consume [OpenDataBox/MemoryData](https://github.com/OpenDataBox/MemoryData) directly — that repo has no license. We borrow its evaluation taxonomy (recall / conflict / multi-session / update) and pull data from each upstream.

## Why pi-memory and pi-memory-mem0 are evaluated differently

| Aspect              | pi-memory (curated)                       | pi-memory-mem0 (passive)              |
|---------------------|-------------------------------------------|---------------------------------------|
| Storage             | 2200 + 1375 char hard cap                 | Vector store (SQLite / cloud)         |
| Write decision      | LLM emits memory_add/replace/remove ops   | Background per-turn extraction        |
| Retrieval           | None — the whole snapshot is the context  | Semantic top-k search                 |
| What LoCoMo rewards  | —                                        | Storing every retrievable detail      |

Both runners produce a memory `blob` per question and the same LLM-judge asks "does this memory contain the answer?" — so the numbers share a scale. But **do not read them as a leaderboard.** LoCoMo asks 300+ fine-grained recall questions (exact dates, who-did-what, multi-hop). pi-memory's whole design is to *discard* most of that under a hard char budget and keep only high-value facts (preferences, corrections, stable environment facts). It compresses 19 sessions of conversation into ~a few hundred chars on purpose. mem0's unbounded vector store keeps everything, so it recalls arbitrary details far better.

The gap below reflects that mismatch, not that one is "better". A fair pi-memory benchmark would measure long-term retention of a small set of high-value facts, not exhaustive detail recall.

## Results (LoCoMo, 2-sample slice: conv-26 + conv-30, 304 QA)

Extraction/write + answer model: `deepseek-v4-flash`. Judge: `deepseek-v4-pro`. Endpoint resolved from a pi `models.json` (`--models`).

| Runner            | literal recall | LLM-judge recall |
|-------------------|---------------:|-----------------:|
| pi-memory-mem0    |          ~0.39 |            ~0.44 |
| pi-memory         |          ~0.26 |            ~0.19 |

Notes:
- mem0's judge score was ~0.27 before two fixes: isolating mem0's SQLite vector
  store per run (it defaults to `~/.mem0/vector_store.db` and silently
  accumulates across runs, polluting recall) and wiring `observedAt` so
  extracted facts carry the conversation date, not the wall clock.
- LLM-judge has run-to-run variance (flash drifted ~10 points between runs; pro
  is steadier). Treat these as ±, not exact. Averaging multiple judge passes is
  a TODO.

## Status

Memory recall runners run locally or through the manual Memory Eval workflow. Browser, Computer and Video have a manual Agentic Eval workflow; Browser and Memory product comparisons use Effect Eval Comparison. Open items:

- Only LoCoMo wired; LongMemEval / MemBench are TODO (same fetch-on-demand pattern).
- Video eval v1 executes pre-planned shot books only; LLM-planned runs (planning
  quality) and a ViCLIP reimplementation (paper-comparable numbers) are TODO.
- Multi-sample averaging to shrink variance (currently 2 samples).
- Judge variance reduction (multi-pass majority vote).
- Reasoning models need generous `max_tokens` (write loop uses 4096, judge 512) —
  content comes out empty if the budget is spent on reasoning_content.

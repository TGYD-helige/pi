# @amaster.ai/pi-video-gen

Create a single clip, render a batch of shots or assemble existing media into a film. Video Studio in Pi Roam lets you try different takes, mix music, ambience and narration, and review the cut before exporting.

![Video Studio in Pi Roam showing the TIDAL storyboard, three four-second shots, composite preview and sound tracks](./roam-studio.jpg)

| What you have | Where to start |
| --- | --- |
| A prompt or first frame | Use `video_capabilities` to check the model, then `video_generate` for one clip. |
| A folder of clips and audio | Use `video_compose` for lossless concatenation, an FFmpeg timeline or a trusted HyperFrames or Remotion project. |
| A shot list with existing and missing clips | Use `video_render` to run the batch, resume remote tasks and optionally assemble the result. |

## Use one installation with Pi CLI and Pi Roam

On a machine running both Pi CLI and the Pi Roam server, install the package once with the CLI. Then register that directory with Roam. If you already have the CLI package, check that it contains `roam/dist` and update it first if necessary. Skip the install command if it is already up to date.

```sh
pi install npm:@amaster.ai/pi-video-gen
pi list
pi-roam plugin install "$HOME/.pi/agent/npm/node_modules/@amaster.ai/pi-video-gen"
pi-roam plugin list
```

The example uses the default personal install path. If `pi list` shows a different directory, use that package root instead. Roam reads `chord.plugins` there and loads `roam/dist`. Check that `pi-video-gen` is on. Open **Video Studio** in the app switcher or **Video preview** from **+** in a Coding chat. If the Roam server runs on another machine, the directory must be accessible on that server.

To update the linked installation, keep the package in place and run the following commands.

```sh
pi update npm:@amaster.ai/pi-video-gen
pi-roam apply
```

In Pi CLI, run `/video-gen models` to check model and key availability. See [Setup](#setup) before starting a paid generation.

## Try Video Studio

Open **Video Studio** as the Roam owner. In a fresh workspace, the TIDAL example gives you a 12-second film to edit without calling a video provider.

1. Choose **Storyboard** and select the second shot. Switch takes to change the view inside the wave.
2. Choose **Preview film**. Play the sequence, mute **Music** and listen to **Ambience** on its own.
3. Return to **Canvas** and choose **Save** to keep a local draft. To compose an MP4, download the composition package in **Review**, unzip it and follow `README.txt`.

The editor uses English or Simplified Chinese when opened. Save and reopen it after changing the Roam language. Saved titles, notes and drafts stay in the same workspace.

### Connecting the agent

The Roam plugin ID changed from `amaster.video-studio` to `pi-video-gen`. Remove the old source before installing the new one, reopen the app from the switcher and review tool permissions under the new ID. Browser storage keys are unchanged.

The npm package includes the CLI extension and [Video Studio](roam/README.md) at the same version. Video Studio supports storyboards with measured clip lengths, HyperFrames and Remotion previews, three-track mixing, and timeline export for `/video-gen compose`. Choose **Jobs → Render** in Roam to review the rendered MP4 with sound without changing the storyboard.

In Roam, enable Video Studio tools in a Coding session with a working folder. The Agent calls `video_capabilities`, `video_generate`, `video_compose` and `video_render` under `pi_video_gen__tools__`. [Image Studio](../pi-image-gen/) drafts a first-frame request for the same folder. Pass its `firstFrame` and `firstFrameSha256` together to `video_generate` (CLI flags `--first-frame` and `--first-frame-sha256`). The optional digest pins the selected image to the frozen frame before submission. If it differs, select the image again. Opening a preview or preparing the draft does not start a paid call.

### Worker and storage

The worker runs Node on the session machine with global and agent settings. It ignores project settings and does not grant project code execution. Pass `models`, `reload`, `doctor` or `recover <recoveryPath>` in the `args` of `pi_video_gen__tools__video_gen`. Roam lists cancelled and ambiguous shots. Use `/video-gen recover` in Pi CLI for `reset` or `adopt` after verifying the provider task. A reset can authorize another paid submission. The machine diagnostic cannot inspect the active CLI tool inventory. Use Pi CLI for trusted project renders. Roam requires Node 24 or newer with built-in SQLite. Pi CLI and Roam sharing the same Pi agent home lock each job across processes, including during manual recovery. Roam workers also coordinate configured video submission limits. Both use `pi-video-gen/roam` in that home. The minute limit queues requests. The daily limit refuses new submissions until capacity returns. CLI counters are independent. Timeline text and narration use the native dependencies from the default Pi CLI installation. FFmpeg can also come from PATH.

**Upgrade and rollback.** Before changing versions, pause new submissions in both hosts, let active jobs finish or stop them and confirm that their workers exited. Record any outstanding provider task IDs. Close old CLI sessions before updating, apply the matching Roam package and restart the CLI. Older CLI processes do not take the cross-process job lock. When rolling back, stop both writers first and keep Roam generation disabled while using a legacy CLI against the same jobs.

In Roam, existing clips and assembly media for `video_render` and `video_compose` must be regular files inside the session working folder. Move external clips into that folder before rendering. Symlinked files and directories leading outside the folder are rejected before staging or model submission.

For a workspace output directory, Roam checks existing parent links before starting a job. To store jobs elsewhere, set an absolute `outputDir` in global or agent settings. Keep `manifest.json` as a regular file. A linked `render-input.json` can share a template within the output directory, but the folder containing the link owns the job and its recovery state.

### Long-running jobs and recovery

Roam stops polling shortly before its one-hour tool deadline. A submitted remote task can keep running and incurring charges. Resume a single clip with the same `video_generate` job ID or rerun `video_render` with the same spec to collect pending shots. Explicitly stopping the tool requests remote cancellation where the provider supports it.

**Recover a Roam job.** Use the original session machine, working folder and Pi agent home. Match the global or agent-level `outputDir` (default `.video-gen`), model, endpoint and provider account. Check for trusted project overrides in the CLI before running `/video-gen recover`. Confirm the original manifest at `<outputDir>/single/<jobId>/manifest.json` for a clip or `<outputDir>/<relativeJobDir>/manifest.json` for a batch. A missing job in another configuration does not mean the paid task failed. Check the provider console before taking further action.

For a nested batch such as `.video-gen/campaign/demo/render-input.json`, use `/video-gen recover campaign/demo`. A bare `demo` selects only the top-level job. Use `.` for a job directly in the configured output root. Copy the returned `recoveryPath` into the command, including any encoded spaces such as `my%20campaign/demo`. The manifest keeps its original job ID.

Resuming a completed single clip checks `video.mp4` in the current job folder. If it is missing or empty, the tool uses the original provider task to retrieve it again without submitting a new generation. Move an invalid nonempty file or symbolic link aside before resuming.

## Timeline compatibility

In `timeline-input.json`, `bgmVolume` sets the linear gain of `bgm` from 0 to 1. Omit it for the original background level of 0.18. Use 1 for a pre-mixed soundtrack. A video segment can set `loop: true` to repeat its source to `durationSec`; only `loop: true` requires `sourceAudio.muted: true` and a zero or omitted `trimStartSec`. Setting `loop: false` is equivalent to omitting it. Without looping, an overlong trim remains an error. Use a fresh job directory when changing either setting. If a batch started on a version that ignored `bgmVolume` or `loop: true`, resume it with the original version or reuse its saved clips in a new job directory.

Older versions ignored `bgmVolume` and `loop`. If a saved job already specified `bgmVolume` or `loop: true`, the new renderer can refuse to resume it even with unchanged files. Keep the job directory intact and use the original version to finish or verify it. To apply the new behavior, validate the settings above and render in a new directory.

## Providers

| Wire format | Models | Status |
|---|---|---|
| `ark` (Volcengine Ark / BytePlus ModelArk) | Seedance 2.6 / 2.6 Flash / 2.5 / 2.5 Flash / 2.0 standard / fast / mini | ✅ built-in |
| `sand` (Sand AI) | MAGI-2 (Ark-compatible API) | ✅ built-in |
| `dashscope` (Alibaba) | HappyHorse 1.1 / 1.0 (t2v/i2v/r2v auto-routed); Wan 3.0 / Prime; HappyWan / Prime / Prime US | ✅ built-in |
| `kling` (Kuaishou) | Kling 4.5 Preview / 4.0 / 4.0 Flash / 3.0 Turbo / 3.0 Omni | ✅ built-in |
| `minimax` | MiniMax H3 / Highspeed / Lite / Max / Max Turbo / MG / NC (v2 API) | ✅ built-in |
| `openrouter` | google/veo-3.1 / fast / lite; google/gemini-omni-1.1-flash / 1.2-flash (+ custom models) | ✅ built-in |
| `newapi` | self-hosted NewAPI relay (Kling / Jimeng / Vidu / Gemini channels) | ✅ via `customProviders` — `baseUrl` **required** |
| `loopling` | `loopling/` + happywan / kling-4.0 / 4.5 / magi-2 / muse-video-2 / omni-1.2-flash / pixverse-v7 / seedance-2.0 / 2.0-fast / 2.0-mini / 2.5 / 2.5-flash / 2.6 / 2.6-flash | ✅ built-in |
| `ark` through [HaryAI](https://haryai.com/en/docs/video) | Seedance 2.6 / 2.6 Flash / 2.5 / 2.5 Flash / 2.0 / 2.0 Fast / 2.0 mini | ✅ via `customProviders` |
| custom | your own endpoints | ✅ via `customProviders` |

Registry entries are written against provider documentation (each adapter's header notes the source) and are pending live smoke tests against real accounts — verify with `/video-gen doctor` + one small paid clip before heavy use.

**New model selection**: Set `defaultModel` to a versioned alias below in settings. Existing defaults and aliases retain their previous targets.

| Alias | Remote model ID | Output supported by this extension |
|---|---|---|
| `seedance-2.6` | `dreamina-seedance-2-6-261215` | 4–30s; 720p/1080p/4k (no 480p); native audio; first/last frames or image/video/audio trusted assets |
| `seedance-2.6-flash` | `dreamina-seedance-2-6-flash-261215` | 4–30s; 720p/1080p (no 480p/4k); native audio; first/last frames or image/video/audio trusted assets |
| `seedance-2.5` | `doubao-seedance-2-5-260628` | 4–30s; 480p/720p/1080p/4k; image/video/audio trusted assets, up to 30/10/10 respectively |
| `seedance-2.5-flash` | `doubao-seedance-2-5-flash-261115` | 4–30s; 480p/720p; up to 10/5/5 image/video/audio references |
| `magi-2` | `magi-2` | 4–30s; 1080p; audio; first/last frames or up to 10/5/5 image/video/audio references |
| `kling-4.5-preview` | `kling-4.5-preview` | 3–45s; 480p (Draft Mode)/1080p; always-on native audio; first/last frames; T2V ratios include `adaptive` |
| `kling-4.0`, `kling-4.0-flash` | `kling-4.0`, `kling-4.0-flash` | Standard: 3–30s, 720p/1080p/4k, first/last frames. Flash: 3–20s, 720p, first frame |
| `minimax-h3-highspeed`, `minimax-h3-lite` | `MiniMax-H3-Highspeed`, `MiniMax-H3-Lite` | 4–15s; 480P/768P |
| `minimax-h3-max`, `minimax-h3-max-turbo` | `MiniMax-H3-Max`, `MiniMax-H3-Max-Turbo` | 5–15s; 480P/768P |
| `minimax-h3-mg`, `minimax-h3-nc` | `MiniMax-H3-MG`, `MiniMax-H3-NC` | 4–15s; MG: 768P/2K, NC: 480P/768P |
| `veo-3.1`, `veo-3.1-fast` | `google/veo-3.1`, `google/veo-3.1-fast` | Exactly 4/6/8s; 720p/1080p/4K; 16:9 or 9:16 |
| `veo-3.1-lite` | `google/veo-3.1-lite` | Exactly 4/6/8s; 720p/1080p; 16:9 or 9:16 |
| `gemini-omni-1.1-flash`, `gemini-omni-1.2-flash` | `google/gemini-omni-1.1-flash`, `google/gemini-omni-1.2-flash` | 3–10s / 3–15s; 360p/720p/1080p/4K; 16:9 or 9:16 |
| `wan-3.0`, `wan-3.0-prime` | `wan3.0-video`, `wan3.0-video-prime` | 2–30s; 480P/720P/1080P; native audio; first/last frames or up to 10 reference images |
| `happywan`, `happywan-prime`, `happywan-prime-us` | `happywan`, `happywan-prime`, `happywan-prime-us` | 2–45s; 480P/720P/1080P; native audio; first/last frames |

Seedance 2.0 standard additionally exposes 4k, and HappyHorse 1.1 exposes 480P. OpenRouter reference-image inputs retain the extension's conservative two-image limit; provider-specific combinations of duration, resolution, audio and reference mode may impose further constraints.

**Seedance 2.6** ([BytePlus ModelArk pricing](https://docs.byteplus.com/en/docs/ModelArk/model-pricing)): built-in entries use the published BytePlus ModelArk IDs (`dreamina-seedance-2-6-261215` and `dreamina-seedance-2-6-flash-261215`; Volcengine China `doubao-seedance-2-6-*` IDs are not yet published). Requests fail fast if pointed at a Volcengine China `.volces.com` endpoint; configure `providers.ark.baseUrl` to `https://ark.ap-southeast.bytepluses.com/api/v3`, or isolate BytePlus from Volcengine China models with a dedicated `customProviders` entry (which takes precedence for `seedance-2.6` / `seedance-2.6-flash`). BytePlus currently marks online API access as coming soon. Both variants drop 480p (`720p`/`1080p`/`4k` for standard, `720p`/`1080p` for Flash) and support 4–30s clips; reference-asset caps provisionally follow Seedance 2.5 pending BytePlus's 2.6 parameter table.

**Seedance 2.5** ([official guide](https://docs.volcengine.com/docs/ark/seedance-2-5?lang=zh)): first/last-frame generation automatically sends `ratio=adaptive` to preserve the input frame shape. The existing tool supports explicit clip durations and reference generation; video editing/extension requiring `duration=-1` is not exposed. 1080p output uses 10-bit H.265/HEVC; check player and assembly compatibility.

**MAGI-2** ([Sand AI Ark API](https://platform.sand.ai/docs/ark-generations/)): set `pi-video-gen.defaultModel` to `magi-2` and `pi-video-gen.providers.sand.apiKey` to `"${SAND_API_KEY}"` in global or agent-dir settings. Sand must enable the model for your organization. A custom Sand endpoint must use HTTPS. Sand job requests reject redirects. For provider-managed references, pass the numeric IDs from the same Sand organization. Frame interpolation and general references use separate requests.

**Wan 3.0** ([official API](https://help.aliyun.com/en/model-studio/wan3-video-generation-api-reference)): configure `providers.dashscope.baseUrl` with the workspace endpoint documented for your account/region, such as `https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com`. Frames and reference images cannot be mixed; a last frame requires a first frame. The adapter keeps the model ID unchanged and maps the native-audio decision to `parameters.audio`. Video/audio/file/link reference inputs and smart duration are not exposed by the existing tool.

**HappyWan** ([official API](https://help.aliyun.com/zh/model-studio/happywan-video-generation-api-reference)): supports `happywan`, `happywan-prime`, and `happywan-prime-us` (2–45s; 480P/720P/1080P; native audio; first/last frames). Like Wan 3.0, HappyWan requires a Bailian workspace endpoint (such as `https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com`) and fails fast against the classic `dashscope.aliyuncs.com` host; set `providers.dashscope.baseUrl` or isolate HappyWan in a dedicated `customProviders` entry (which takes precedence over the built-in `dashscope` provider). A last frame requires a first frame. The adapter keeps the model ID unchanged and maps native audio to `parameters.audio`. Reference images, video/audio reference inputs, video editing/extension modes (`edit`/`extend`), and smart duration (`duration: -1`) are outside the current tool contract.

**Seedance trusted portrait assets**: Seedance may reject ordinary image/video references containing recognizable real people. For Seedance 2.0 and 2.5 shots on Volcengine Ark, select a preset avatar or an Active authorized-person asset in the same Volcengine Ark account/project used for generation, then pass its `asset-...` ID (or `asset://asset-...` URI) through `referenceAssets`. Seedance 2.6 (`dreamina-seedance-2-6-*`) maps `referenceAssets` to the same `asset://` request format, but targets a BytePlus ModelArk account rather than Volcengine China; BytePlus-specific asset-library prerequisites are unverified pending its 2.6 API documentation. Prompt text refers to their order as `Image 1`, `Video 1`, and `Audio 1` — never by Asset ID.

This package ships dated snapshots of the public material cards and preset persona library under `skills/video-gen/references/`, including the Asset IDs needed by `referenceAssets`. Volcengine does not document those IDs as permanent or cross-account, so retry with an ID copied from the active account's library if a snapshot ID is rejected. Private or authorized-person assets always require the user to provide the current account/project's actual ID. Identity verification, authorization H5 flows, activation, uploading, and asset-library management remain outside this package. See Volcengine's [preset-avatar guide](https://docs.volcengine.com/docs/82379/2608626?lang=zh#preset-avatar), [authorized-person asset guide](https://docs.volcengine.com/docs/82379/2223965?lang=zh), and [Seedance request format](https://console.volcengine.com/ark/region:cn-beijing/docs/82379/2333589?projectName=default&lang=zh#d9a7d853).

## Setup

Global settings (`~/.pi/agent/settings.json`):

```jsonc
{
  "pi-video-gen": {
    "defaultModel": "seedance-2.0",              // alias of doubao-seedance-2-0-260128
    "providers": {
      "ark": { "apiKey": "${ARK_API_KEY}" }      // Volcengine Ark key
    },
    "rateLimit": { "maxRequestsPerMinute": 2, "maxRequestsPerDay": 20 },
    "concurrency": { "clips": 2 }
  }
}
```

**Custom providers** (same idea as pi-image-gen's — point any Ark-compatible endpoint at your own models; string models get conservative capabilities, object models declare them). When a custom model's `id` names a built-in model (e.g. `"MiniMax-H3"` behind your relay), the built-in capability table and defaults are inherited automatically — undeclared `capabilities`, `defaultResolution`/`defaultAspectRatio`/`defaultDurationSec` fall back to the registry values instead of the conservative 720p/16:9 profile, and any field you do declare overrides the inherited one:

```jsonc
{
  "pi-video-gen": {
    "defaultModel": "fast9",
    "customProviders": {
      "myproxy": {
        "api": "ark",
        "baseUrl": "https://proxy.example/api/v3",
        "apiKey": "${MY_PROXY_KEY}",
        "models": [
          "seedance-lite-x",
          { "id": "remote-model-9", "alias": "fast9",
            "capabilities": { "maxReferenceImages": 9,
              "maxReferenceVideos": 3, "maxReferenceAudios": 3, "durations": [2, 30],
              "resolutions": ["480p", "720p", "1080p"], "aspectRatios": ["16:9", "9:16"],
              "nativeAudio": true, "supportsFirstLastFrame": true,
              "referenceAssetModalities": ["image", "video", "audio"] } }
        ]
      }
    }
  }
}
```

Models with discrete clip durations expose `capabilities.durationValues` alongside the inclusive `durations` range. Veo 3.1 models use `[4, 6, 8]`; tool parameters, single-clip validation and batch preflight all enforce those choices before paid submissions. Custom models inherit this field by ID unless existing settings explicitly override the duration range or choose a default outside those discrete values. They may also override it with a nonempty array of positive integers within their duration range; an explicit `defaultDurationSec` must belong to that array.

**NewAPI notes** ([video format docs](https://www.newapi.ai/zh/docs/api/ai-model/videos/createvideogeneration)): NewAPI is a self-hosted relay, so the `newapi` wire format has NO default endpoint — `baseUrl` is mandatory and resolution fails with the exact settings path to fix when it is absent. Both the server root (`"https://newapi.example.com"`) and the OpenAI-style `"…/v1"` form are accepted. Channel-specific parameters ride in `metadata` following the upstream doc examples: `aspect_ratio` + `resolution` (Jimeng/Vidu style), `image_tail` for the last frame (Kling style) and `image_urls` for extra reference images (Jimeng style); the first frame goes in the top-level `image` field. There is no documented audio toggle or idempotency key, so ambiguous submits are parked for manual resolution rather than auto-retried:

```jsonc
{
  "pi-video-gen": {
    "defaultModel": "kling-v1",
    "customProviders": {
      "newapi": {
        "api": "newapi",
        "baseUrl": "https://newapi.example.com",   // REQUIRED
        "apiKey": "${NEWAPI_API_KEY}",
        "models": ["kling-v1", "jimeng_vgfm_t2v_l20", "viduq1"]
      }
    }
  }
}
```

**MiniMax notes** (v2 API, [create](https://platform.minimax.io/docs/api-reference/video-generation-v2-create) / [query](https://platform.minimax.io/docs/api-reference/video-generation-v2-query)): MiniMax-H3 speaks a multimodal task API — prompt + frames ride in one `content` array with `first_frame` / `last_frame` / `reference_image` roles (first/last frames and reference images are mutually exclusive; a last frame requires a first frame). H3 resolution is `480P`, `768P` or `2K`, duration 4–15s. See the model table for variant-specific limits. All use ratio `16:9|4:3|1:1|3:4|9:16|21:9` — required and non-adaptive for text-to-video, ignored (forced adaptive) once a first frame is present. The extension sends `generate_audio` for native audio. The API has no documented idempotency key or cancel endpoint, so ambiguous submits are parked for manual resolution rather than auto-retried. Auth is a plain Bearer key (`providers.minimax.apiKey`, env `MINIMAX_API_KEY`), and keys are region-locked: the default endpoint is international `api.minimax.io` — mainland-China keys need `providers.minimax.baseUrl` set to `https://api.minimaxi.com` (and vice versa a 401 means wrong region). Result URLs are time-limited; clips are downloaded immediately, and tasks stay queryable for 7 days.

**Kling notes** (verified against kling.ai/document-api via browser, 2026-07 & 2026-12): current Kling API 2.0 uses a plain API key (`providers.kling.apiKey`, env `KLING_API_KEY`) — the JWT ak/sk scheme is legacy. The model lives in the URL path (`kling-3.0-turbo` / `kling-3.0` / `kling-4.0` / `kling-4.0-flash` / `kling-4.5-preview`); default base is `api-singapore.klingai.com` (regional endpoints via `baseUrl`). Kling 3.0 Omni supports last-frame, native audio (`settings.audio: "native"`) and 4k; Turbo is first-frame-only and silent. Kling 4.0, 4.0 Flash, and 4.5 Preview use the documented text and frame routes with always-on native audio (no `settings.audio` toggle on T2V/I2V); Kling 4.5 Preview supports 3–45s at 480p (Draft Mode) or 1080p with first/last frames. The separate Kling Omni reference, HDR, `/draft-to-video` promotion, and enterprise `prompt_mode: "precision"` options are outside the current tool contract. Submits carry `external_task_id` (our request fingerprint), so ambiguous failures are looked up first; an inconclusive lookup is parked for manual resolution rather than blindly resubmitted.

**HappyHorse notes**: output can contain sound. Pi exposes no audio toggle or last-frame interpolation for these models. One call takes either a first frame (i2v) OR reference images (r2v, prompt them as `[Image 1]`, `[Image 2]`, …), not both. The default endpoint is the classic `dashscope.aliyuncs.com` (no workspace id needed); if you use a new Bailian workspace, set `providers.dashscope.baseUrl` to `https://{workspaceId}.cn-beijing.maas.aliyuncs.com`. Video/task URLs expire after 24h — clips are downloaded immediately.

**loopling notes** ([API docs](https://loopling.ai/developers/docs)): set `defaultModel` to a prefixed id such as `loopling/happywan`; a matching custom ID or alias takes precedence over a built-in Loopling ID. Unprefixed vendor routes are unchanged. Auth is a plain Bearer key ([create one](https://loopling.ai/developers/keys); `providers.loopling.apiKey`, env `LOOPLING_API_KEY`), sent to `https://loopling.ai/v1` only: another `baseUrl` is refused. Clips render at 720p (`kling-4.5` and `magi-2`: 1080p); for another resolution, declare the same id in a `customProviders` entry with `"api": "loopling"`, its own `"apiKey": "${LOOPLING_API_KEY}"` (the built-in key is not inherited), an `alias` and a `defaultResolution`, and set `defaultModel` to that alias. First and last frames work on every model except `pixverse-v7` and `muse-video-2` (first frame only) and `magi-2` (text only). A clip with a first frame takes its shape from that frame (`kling-4.5`: from `aspectRatio`). Frames are uploaded to your loopling account, where you can delete them. At the [20 GiB account limit](https://loopling.ai/developers/docs/films#sec-files), Loopling removes the least recently used files first, protecting files used within the last hour or still needed by a job. If it cannot free enough space, uploads fail with HTTP 429 (`file_limit`). Delete unused files or retry in an hour. Submits carry a random `Idempotency-Key`: after an unclear answer the same request is repeated under the same key, which cannot start a second clip, and a still unclear one is parked for manual resolution. Polling stops one minute after the API deadline or after 24 hours, whichever comes first. Each submit also carries `metadata.client: "pi-video-gen"`, which names this package and nothing about you.

**HaryAI notes** ([video API docs](https://haryai.com/en/docs/video)): HaryAI takes the ModelArk task format, so the `ark` wire format works with its `baseUrl` and a key from its [dashboard](https://haryai.com/en/dashboard). Give each model an `alias` that is not a built-in name and select it by that alias, because an id that this package already ships (such as `doubao-seedance-2-5-flash-261115`) goes to the built-in Ark route when it is requested by id. Such an entry inherits the built-in capability table. An id that is not built in declares its own. The API has no idempotency key, so ambiguous submits are parked for manual resolution as on Ark.

```jsonc
{
  "pi-video-gen": {
    "defaultModel": "haryai-seedance-2.6-flash",
    "customProviders": {
      "haryai": {
        "api": "ark",
        "baseUrl": "https://api.haryai.com/api/v3",
        "apiKey": "${HARYAI_API_KEY}",
        "models": [
          { "id": "doubao-seedance-2-6-flash-261215", "alias": "haryai-seedance-2.6-flash",
            "capabilities": { "maxReferenceImages": 10, "durations": [4, 30],
              "resolutions": ["480p", "720p", "1080p"],
              "aspectRatios": ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9", "adaptive"],
              "nativeAudio": true, "supportsFirstLastFrame": true },
            "defaultResolution": "720p" },
          { "id": "doubao-seedance-2-5-flash-261115", "alias": "haryai-seedance-2.5-flash" }
        ]
      }
    }
  }
}
```

**Trust boundary**: `providers.*`, `customProviders.*` and `ffmpegPath` are honored ONLY from global / agent-dir settings — project-level `.pi/settings.json` can set `outputDir`, `defaultModel`, `rateLimit`, `concurrency` only (and only when the project is trusted). A malicious repo cannot redirect your API key or swap binaries.

**ffmpeg**: required for multi-shot concat and installed automatically with the plugin through a platform-specific optional npm package. The main plugin stays small, while `pi install npm:@amaster.ai/pi-video-gen` downloads only the platform payload matching the current OS and CPU. That payload contains a default LGPL build plus separately named GPL `ffmpeg-gpl`/`ffprobe-gpl` binaries with libx264 for requested H.264 timeline output. Supported bundled targets are macOS 11+ arm64/x64, glibc Linux arm64/x64 (built on Ubuntu 22.04), and Windows x64; musl Linux uses a system FFmpeg through PATH. Resolution order: `ffmpegPath` setting → `FFMPEG_PATH` env → installed platform package → ffmpeg-static (development only) → PATH. An automatic bundled candidate that is present but not runnable is skipped so it cannot mask a working PATH installation. Neither bundled build includes the `drawtext`, `subtitles`, or `ass` filters; burn CJK subtitles through `video_compose` overlays (local PNG + `overlay`) or render text into frames before encoding. `/video-gen doctor` shows the resolved binaries with their relevant encoders and filters. Release CI builds every platform package from the pinned official FFmpeg source with external-library autodetection disabled; the exact FFmpeg, zlib, and x264 source archives, build script, licenses, and provenance ship beside the binaries.

**Frame formats**: Kling accepts PNG and JPEG. The other video adapters accept PNG, JPEG and WebP inputs. Pi checks the file signature before submitting a new batch. Loopling uploads the original files and uses their file IDs. The other adapters encode local images as data URLs in their own request fields.

**Request limits**: each generation submission has a five-minute budget including the local rate-limit queue, provider uploads and retries. If the budget expires in the queue, no request is sent. After a submission timeout, Kling can spend up to ten additional seconds looking up the external task ID. Wait for recovery to finish. An empty lookup does not rule out a paid task. Each status check has up to 30 seconds (120 seconds for NewAPI), bounded by the remaining polling budget. Submission and status responses accept up to 8 MiB to accommodate relay metadata. Loopling keeps its 64 KiB limit for both. If a status response stalls or the connection drops while reading it, polling retries the same task within the existing budget. If submission cannot confirm a task ID, check the provider console before authorizing another submission.

## Tools

| Tool | What it does |
|---|---|
| `video_compose` | **Local video assembly, no paid video models.** `compose-input.json` concatenates compatible clips; `timeline-input.json` renders FFmpeg media, overlays, transitions and subtitles; `hyperframes-input.json` renders a trusted editable HTML project (default for new animation); `remotion-input.json` keeps React projects supported. Narration with `edge-tts:<voice-name>` sends text to Microsoft Edge TTS. |
| `video_generate` | One short clip from a structured prompt plus optional first/last frames or current-account trusted `referenceAssets`. Paid, minutes per clip. Interrupted after receiving a task id? Resume with the returned `jobId`; an ambiguous submit is parked and never resubmitted automatically. |
| `video_render` | Executes `<jobDir>/render-input.json`: each shot uses either `videoPath` or a generated prompt with a first frame/trusted asset. Only generated shots need a model and API key. The default assembly concatenates; optional `assembly` selects FFmpeg timeline, HyperFrames or Remotion. New editable animations default to HyperFrames. Paid handles, local snapshots, final SHA-256 and QC hashes support safe recovery. |
| `video_capabilities` | Read-only: active model's capability table, trusted asset modalities, and registered models. Call before composing prompts or shot books. |

## Structured prompts

Both paid tools take structured prompt fields, never a pre-joined string. The plugin assembles the labeled prompt text (`[Style]` / `[Character]` / `[Scene]` / `[Visuals]` / `[Action]` / `[Effects]` / `[Audio]` + consistency/negative directives), so every shot reliably carries the film-level directives:

- **Film level** — `style` (genre/quality/texture), `characters`
  (`{id, description}` registry), `consistency` (identity/no-drift directive),
  `negative` (e.g. "no text, watermarks, or subtitles").
- **Shot level** (`prompt` object) — `visuals` (camera/framing) and `action`
  are always required; `scene` plus film-level `style` are **required when no
  first frame anchors the shot** (text-to-video must not go out action-only);
  `effects` carries time-varying content a static frame cannot express
  (transformations, lighting shifts, atmosphere); `audio` takes
  `[Sound Effect] … / [Speaker] …` cues; `visibleCharacters` inlines the
  referenced character descriptions.
- **Trusted asset references** — `referenceAssets` is an ordered array of
  `{modality: "image"|"video"|"audio", assetId: "asset-..."}`. The public API
  also accepts `asset://asset-...` and normalizes it. Only models declaring the
  requested modality accept it; unsupported inputs fail before a paid submit.
  Built-in Seedance 2.0 models enforce separate request maxima: 9 image
  references total (local frames plus image assets), 3 video assets, and 3
  audio assets.

## Commands

| Command | What it does |
|---|---|
| `/video-gen compose <spec>` | Same as the `video_compose` tool |
| `/video-gen generate --visuals ".." --action ".." [--style ".." --scene ".."]` | Structured-prompt flags for `video_generate` (also `--effects/--audio/--consistency/--negative/--first-frame/--last-frame/--asset-images/--asset-videos/--asset-audios/--duration/--ratio`). Asset flags take comma-separated current-account IDs; request order is images, videos, then audios. The `characters` registry is tool/render-spec only. |
| `/video-gen render <spec>` | Same as the `video_render` tool |
| `/video-gen recover <jobId> adopt <taskId>` | For an ambiguous single clip, verify the task belongs to this request in the provider console first. This command saves the confirmed ID locally. If the provider reports a missing or expired task, the previous ID stays on file until you confirm and adopt the correct one. Resume `video_generate` with the same `jobId` to poll and download without another paid submission. |
| `/video-gen recover <recoveryPath>` | List cancelled and ambiguous render shots; use `reset` on a cancelled shot to authorize a new paid generation; explicitly `reset` a confirmed-absent task or `adopt <taskId>` found in the provider console |
| `/video-gen models` | List registered models + key readiness |
| `/video-gen reload` | Reload settings |
| `/video-gen doctor` | Environment check (key, ffmpeg+ffprobe binaries with encoders/filters, libx264, CJK fonts, `image_generate`, output dir, trust) |

## Choosing the path

Choose the source for each shot: reuse existing video, call `video_generate` directly for a missing model clip, or draw precise text/UI/chart animation in HyperFrames by default; preserve existing or explicitly requested Remotion projects. Use `video_render` when a prepared batch needs automation and reliable recovery. A shot book, character portraits and first/last frames are optional creative aids. See [the skill](skills/video-gen/SKILL.md), [render script examples](skills/video-gen/references/video-render-workflow.md), [HyperFrames handoff](skills/video-gen/references/hyperframes-handoff.md) and [Remotion handoff](skills/video-gen/references/remotion-handoff.md).

New editable animations use **HyperFrames** by default. Create a standalone HTML project and install `hyperframes` locally in it (`npm install --save-exact hyperframes@0.9.26`; this is the verified CLI version). Keep Chrome/Chromium and FFmpeg installed. Write `<jobDir>/hyperframes-input.json`:

```json
{"projectDir":"/absolute/path/html-project","durationSec":10,"assets":{"demo":"/absolute/path/demo.mp4"},"qcTimesSec":[3.8,4,4.2]}
```

Call `video_compose` or `/video-gen compose <spec>`. The plugin snapshots the HTML project, injects `window.videoGenAssets` with same-origin asset URLs, renders through the installed HyperFrames CLI, and verifies the MP4 duration and QC. `durationSec` must match the HTML composition duration. Optional `entryPoint` selects a project-relative HTML file; the default is `index.html`. Set `browserExecutable` or `HYPERFRAMES_BROWSER_PATH` to an installed browser, or let the plugin reuse the CLI's already-installed browser (`hyperframes browser path`) before falling back to system Chrome/Chromium. Prefer the CLI headless shell if GUI Chrome clips the export. The editable source is preserved; the tool does not install packages or download a browser. Rendering has a 20-minute deadline and stops its process tree on cancellation.

For batch `video_render`, use `assembly: {"type":"hyperframes","projectDir":"/absolute/path/html-project","durationSec":10,"shotTimesSec":{"opening":2,"demo":7}}`. Every shot ID needs a finite sample time within `durationSec`; the project reads the clips from `window.videoGenAssets`. An assembly with `projectDir` and no `type` defaults to HyperFrames. Omitting `assembly` still concatenates clips for compatibility. Before paid generation, the plugin renders a placeholder snapshot; completed output, project identity and QC hashes are checked on resume. The batch QC report links project evidence under `hyperframes`. See [HyperFrames handoff](skills/video-gen/references/hyperframes-handoff.md) for HTML authoring and offline assets.

`video_compose` accepts `<jobDir>/remotion-input.json` with absolute `projectDir`, `compositionId`, optional `entryPoint`, `assets`, `inputProps` and `browserExecutable`. The project must be in a trusted working directory and have local Remotion dependencies plus Chrome/Chromium installed. Original `public/` files are copied with their relative paths; injected assets are available through `inputProps.videoGenAssets` and `staticFile()`. `video_render` uses the same contract under `assembly.type: "remotion"`; it preflights the project with placeholders before any model submit. The plugin does not install Remotion or download a browser during a render.

Remotion specs also accept `qcTimesSec`, up to 32 non-negative timestamps in seconds strictly within the composition duration. Use these to review key handoffs before, during and after the movement. New renders extract first/middle/last review frames plus these times from the actual MP4 and return `qcFrames` and `qcReportPath`. For batch assembly, the returned frame list also includes the Remotion review frames; the batch QC report links their SHA-bound report under `remotion`. Sampling uses the video-track duration so an audio tail cannot push a frame past the picture. Frame/report hashes are verified on resume; missing or changed evidence is rejected. Older jobs without QC hashes resume without recorded QC. See [motion authoring](skills/video-gen/references/motion-authoring.md) and the editable [continuous motion demo](skills/video-gen/examples/continuous-demo/README.md). Both build on the existing Remotion path without another skill or runtime.

For Remotion batch rendering, the composition must expose `props.videoGenShotTimesSec` with one in-film sample time (seconds) per shot ID. It may be set through `defaultProps` or computed by `calculateMetadata` from the actual assets. The placeholder preflight checks that every shot has a valid time before paid submission; the final QC uses the values returned by the rendered composition. Default concat and FFmpeg timeline QC use actual clip or resolved segment durations instead.

Keep Remotion source files and imports outside the video output directory; that directory is excluded from the frozen project fingerprint so other jobs cannot invalidate paid work. The entry point is rejected if it is inside the output directory, and the output directory cannot be inside the project's `public/` tree.

Remotion is installed by the local project rather than distributed with this package. Review [Remotion's license FAQ](https://www.remotion.dev/docs/license/faq) for the project's usage and organization before deploying an automated rendering service.

For source-based product demonstrations, see [component integration](skills/video-gen/references/product-components.md) and the [shared business-component example](skills/video-gen/examples/continuous-demo/README.md#product-component-example). The example also provides independently editable music/effects stems with sample-peak calibration and a reference report; its sample product is not Pi's UI.

## Jobs on disk

```
<cwd>/.video-gen/<jobId>/
├── render-input.json   # immutable spec (revisions = new job dir)
├── assets.json         # semantic assets ↔ image_generate's real returned paths
├── manifest.json       # state + per-shot remote handles/local hashes + final SHA-256
├── shots/<shotId>/first_frame.png|last_frame.png|video.mp4
├── qc/shot_<shotId>.png # one frame per source shot with content hashes
├── qc/final_part_<n>.png # samples from the assembled MP4
├── assembly/            # separate child job for timeline or editable-project mode
└── final_video.mp4      # default concat mode; assembly modes return assembly/final_video.mp4
```

Existing Seedance 2.0, HappyHorse 1.1 and Veo 3.1 render jobs remain resumable after this catalog upgrade. Rerun the same spec path with the same provider, defaults and input files; changing the model, endpoint, prompt, duration or native-audio default still requires a new job directory.

Crash or cancel mid-render? Rerun the same spec path — generated-shot handles resume via `inspect` without re-billing, and local shots are checked against frozen content hashes. Completed jobs verify their final MP4 and QC hashes instead of recomposing. All-local jobs omit the model/provider from their fingerprint and need no API key. A legacy `done` render manifest without a saved final SHA-256 cannot verify its old film; create a new compose job from the saved clips. Cancellation stops local polling and gives the batch up to 10 seconds to cancel remote tasks where supported. Each confirmed cancellation is saved immediately. Surviving tasks may keep running and billing. Rerunning checks saved tasks before submitting new shots. A confirmed cancellation blocks paid replacements even when the provider has no cancellation endpoint. Use `/video-gen recover <recoveryPath> <shotId> reset` only to authorize a new paid replacement, then rerun the same spec. Older readers see a cancelled shot as ambiguous and require manual recovery. Collect surviving clips before downgrading. Older failed shots without a saved task ID require manual recovery even when they have a request fingerprint. Older versions recorded some cancellations as failures. Check the provider console before approving a replacement. If submit completion is ambiguous, use `/video-gen recover <recoveryPath>` after checking the provider console.

**Upgrading from the pre-structured format**: render jobs whose `render-input.json` still uses the old `videoPrompt` string can no longer be parsed or resumed (the structured `prompt` object replaced it deliberately, with no compatibility layer). If an in-flight paid task is stranded by the upgrade, download its clip manually from the provider console — task URLs expire (Ark: 24h). Single-clip jobs are unaffected: their frozen `input.json` is read, not re-parsed.

## Structured results (Pi 0.99+)

All four tools declare `outputSchema` and return bounded `structuredContent`; codemode receives the object directly. Generation returns `jobId`, `state`, `videoPath`, and available `taskId`/`bytes`; composition/rendering return `jobId`, `state`, `finalVideoPath`, and their existing composition metadata. `video_capabilities` exposes `activeId`, `activeResolved`, `provider`, `keyReady`, `capabilities`, `models`, and `totalModels`, without provider credentials or URLs.

`qcStatus: "recorded"` means the result includes existing QC frame/report paths. It does not mean a human or visual inspection passed. `qcStatus: "not_performed"` covers single clips, concat, or historical jobs without recorded QC. Available `qcFrames`, `qcReportPath`, `subtitlePath`, and editable project paths are returned directly. Failures return `{ error: { code, message }, truncated }` with `isError: true` and available persisted `jobId`/`state`/`taskId` or render-shot states. An ambiguous or interrupted paid job must be inspected/resumed rather than submitted again. See the [tool error migration guide](../../README.md#tool-error-migration) for existing scripts and older Pi versions.

```javascript
const image = await tools.image_generate({ prompt: "A blue product illustration" });
if (image.error) throw new Error(image.error.message);
await tools.write({ path: ".video-gen/demo/timeline-input.json", content: JSON.stringify({
  output: { resolution: "640x360", fps: 25 },
  segments: [{ id: "s1", image: image.images[0].path, durationSec: 1, motion: "static" }]
}) });
const video = await tools.video_compose({ composeSpecPath: ".video-gen/demo/timeline-input.json" });
if (video.error) throw new Error(video.error.message);
text({ path: video.finalVideoPath, qcStatus: video.qcStatus, frames: video.qcFrames });
```

The example's image call requires the normal image-provider configuration and authorization. `tests/structured-workflows.test.ts` exercises the same chain in real Pi codemode (`on` and `only`) with a fixed image-provider fixture and real local FFmpeg rendering, without paid/network generation.

Structured output is limited to 12 KiB and top-level lists to 100 complete records. `truncated: true` indicates omitted records; `total` retains the original count where available. Oversized records with an `id` retain that complete ID and small scalar metadata, omit large fields, and carry `truncated: true` both on the record and envelope; callers must check that flag before reusing content for an update. Oversized results without a record ID return a typed output-limit error instead of clipped paths or content. A write may already have completed when that happens: inspect saved state before retrying. Readable text and renderer details are independently bounded.

## References

- [huashu-motion skill](https://github.com/alchaincyf/huashu-motion/blob/52467f99c602b76ba86d511d37acdfe93fa1e16e/skills/huashu-motion/SKILL.md): reference for creative direction, motion rhythm, music and export review. pi-video-gen uses its own tools and composition workflows.

FFmpeg, encoder, and font probes run asynchronously and accept caller cancellation. Identical concurrent probes share one process; cancelling one caller leaves other callers running, and the last cancelled caller terminates the shared process. Each probe has one deadline covering metadata lookup and process waiting: 5 seconds for binary probes and 2 seconds for the entire known-font/fontconfig check. Child processes receive only the remaining budget. Waiting callers can cancel or time out even if filesystem metadata never settles; late metadata results cannot start a process or populate the cache. Overlapping callers share the first process's remaining runtime, while their own wait deadlines stay independent; up to 32 successful results are cached for 30 seconds. Replacing a binary at an explicit path invalidates its cached result. Font checks asynchronously inspect known platform font files and honor cancellation before invoking fontconfig.

# @amaster.ai/pi-image-gen

Generate and edit images with `image_generate` in Pi CLI or Pi Roam. In Image Studio, lay out references, compare two versions and turn the selected image into a first-frame request for [Video Studio](../pi-video-gen/).

![Pi Roam Image Studio with a surf film brief, five reference photos and the selected sunset frame](./roam-studio.jpg)

## Install

```sh
pi install npm:@amaster.ai/pi-image-gen
pi list
```

Start Pi and run `/image-gen list`. Check the active model, provider and key status before generating. See [Configure](#configure) to choose a model or [Providers](#providers) for the credential names.

For Pi Roam on the same machine, register the directory shown by `pi list`. The default personal installation uses the path below. For Roam without Pi CLI, use the [standalone installation](../../README.md#pi-cli-and-pi-roam).

```sh
pi-roam plugin install "$HOME/.pi/agent/npm/node_modules/@amaster.ai/pi-image-gen"
pi-roam plugin list
```

Use one installation source. After updating a linked package, run `pi-roam apply`. From a source checkout, run `node roam/build.mjs` in this package and register `roam/dist`.

## Pi Roam Image Studio

Try the canvas without sending a model request.

1. As the owner, open a project with a working folder. Choose **Image Studio** in the app switcher or **Image preview** from **+** in a Coding session.
2. Import two photos. Select one and choose **Compare** on the canvas or **Compare versions** in the side pane. Drag the divider to compare them.
3. Select the frame you want and choose **Use as first frame**. In a chat, review the draft before sending it. In the standalone studio, copy it into a chat in the same working folder.

For a new image, choose **New image** and finish the draft with a brief such as *A surfer waiting at sunset, photographed from water level with the last light on the spray.* Sending a generation request can incur provider charges.

The editor uses English or Simplified Chinese when opened. Save your work and reopen it after changing the Roam language. Your files and saved brief stay in the same workspace.

### Editing and reusing an image

**Edit image** drafts an edit with the selected path first in `image` and its SHA-256 in `imageSha256`. Both CLI and Roam check the first input against that optional digest before sending the edit. Keep both fields. Select the reference again if it changed. Keep the suggested filename and output directory so the result appears as a child on the canvas. **Open studio** opens the canvas in the same pane. Drag nodes, click to trace a branch, double-click to preview, or slide the divider in **Compare versions**. The brief, positions, selection and branch links are stored locally in this browser for the workspace and working folder.

**Add to chat** inserts the selected image path into the current draft. The standalone **Image Studio** shows text to copy. Image requests require an available image model and a way to save the result in the working folder. Roam exposes `pi_image_gen__tools__image_generate` in sessions with the tool enabled. **Use as first frame** drafts a `video_generate` request with the selected path as `firstFrame` and its SHA-256 digest as `firstFrameSha256`. Keep both fields so a changed image stops submission. Enable Video Studio in the same workspace to use it. Review and send the draft yourself.

### Model and file access

The worker requires Node on the session machine and uses global and agent settings for provider access. Project settings are ignored. Pass `list` or `reload` in `pi_image_gen__tools__image_gen` via `args`. The tool uses the same provider order as Pi CLI on the session machine, including explicit plugin routes, managed Pi models, credentialed built-ins and configured catch-all providers. Configure providers on that machine. Models available only in the Roam host or only in a running CLI session are unavailable to the plugin. The Roam tool advertises the full parameter set and uses the editable-model description. The active model validates parameters at execution.

Tool-supplied paths and the default folder must stay inside the workspace and cannot pass through symlinks. Relative output directories in global or agent settings can use symlinks within the workspace. Configure an absolute directory in those settings for external storage. Studio drafts specify `.pi/images` even when a different output folder is configured.

Imports create unique files in `.pi/images` under the working folder. The pane reads up to 24 recent PNG, JPEG and WebP files in the returned folder listing (12 MiB each, 48 MiB combined). Each refresh has a 31-second budget. The canvas allows up to 16,777,216 pixels per image and 67,108,864 pixels in total. Use simple file names with letters, digits, spaces, dots, underscores or hyphens. Links and files outside that folder are skipped. Studio checks for requested results for five minutes while open. Use **Refresh** for later results or images generated elsewhere in the same folder. Viewing and drafting require HTTPS or localhost.

The Roam plugin ID changed from `amaster.image-studio` to `pi-image-gen`. Remove the old source before installing the new one, reopen the app from the switcher and review tool permissions under the new ID. Browser storage keys are unchanged.

## Providers

| Provider                       | Model id (alias)                              | Env var               |
| ------------------------------ | --------------------------------------------- | --------------------- |
| OpenAI                         | `gpt-image-2.6-flare` (alias `gpt-image-2.6`), `gpt-image-2.6-sunburst`, `gpt-image-2.5-flare` (alias `gpt-image-2.5`), `gpt-image-2.5-sunburst`, `gpt-image-2` | `OPENAI_API_KEY`      |
| Google Gemini ("Nano Banana")  | `gemini-nano-banana-3` (alias `nano-banana-3`), `gemini-nano-banana-2.1` (alias `nano-banana-2.1`), `gemini-3-pro-image` (alias `nano-banana-pro`), `gemini-3.1-flash-image` (alias `nano-banana-2`), `gemini-3.1-flash-lite-image` (alias `nano-banana-2-lite`), `gemini-2.5-flash-image` (alias `nano-banana`, **scheduled shutdown 2027-03-15; migrate to `gemini-3.1-flash-lite-image` instead**) | `GEMINI_API_KEY` |
| Alibaba DashScope (Qwen-Image) | `qwen-image-3.0-pro`, `qwen-image-3.0`, `qwen-image-2.1-pro`, `qwen-image-2.1-turbo`, `qwen-image-2.0-pro`, `qwen-image-2.0` | `DASHSCOPE_API_KEY`   |
| Volcengine Ark (ByteDance Seedream) | `doubao-seedream-5-5-261028` (official Ark ID), `seedream-5.5` (gateway ID), `doubao-seedream-5-0-pro-260628` (alias `seedream-5-pro`, retired id `doubao-seedream-5-0-pro-260128` still resolves), `doubao-seedream-5-0-flash-260915` (alias `seedream-5-flash`), `doubao-seedream-5-0-260128` (aliases `seedream-5`, `seedream`; the same model also answers to `doubao-seedream-5-0-lite-260128` / `seedream-5-lite`), `doubao-seedream-4-5-251128` (alias `seedream-4-5`), `doubao-seedream-4-0-250828` (alias `seedream-4`) | `ARK_API_KEY`         |
| OpenRouter                     | any (use `openrouter/<vendor>/<id>`)          | `OPENROUTER_API_KEY`  |
| loopling                       | `loopling/` + `nano-banana-3`, `seedream-5.5`, `seedream-5.0-pro`, `seedream-5.0-flash`, `seedream-5.0-lite`, `seedream-4.5` | `LOOPLING_API_KEY`    |
| MartLLM                        | `martllm/` + `google/nano-banana-3`, `bytedance/seedream-5-0-flash`, `qwen/qwen-image-2-1`, `x-ai/grok-imagine-image-2-0`, or any other MartLLM image id | `MARTLLM_API_KEY`     |
| Custom providers               | whatever you declare in settings              | (your choice, via `$VAR`) |

Upstream API docs (handy when debugging gateway behavior or adding new models):

- OpenAI GPT Image — [developers.openai.com/api/docs/guides/image-generation](https://developers.openai.com/api/docs/guides/image-generation)
- Google Gemini image generation — [ai.google.dev/gemini-api/docs/image-generation](https://ai.google.dev/gemini-api/docs/image-generation)
- Alibaba Qwen-Image 3.0 (generation & editing) — [help.aliyun.com/zh/model-studio/qwen-image-generation-and-editing-api-reference](https://help.aliyun.com/zh/model-studio/qwen-image-generation-and-editing-api-reference)
- Alibaba DashScope Qwen-Image 2.0 (text-to-image) — [help.aliyun.com/zh/model-studio/qwen-image-api](https://help.aliyun.com/zh/model-studio/qwen-image-api)
- Alibaba DashScope Qwen-Image-Edit — [help.aliyun.com/zh/model-studio/qwen-image-edit-api](https://help.aliyun.com/zh/model-studio/qwen-image-edit-api)
- Volcengine Ark Seedream — [volcengine.com/docs/82379/1824121](https://www.volcengine.com/docs/82379/1824121)
- OpenRouter image API — [openrouter.ai/docs/api/api-reference/images/create-images](https://openrouter.ai/docs/api/api-reference/images/create-images)
- loopling images — [loopling.ai/developers/docs/images](https://loopling.ai/developers/docs/images)
- MartLLM images — [martllm.com/docs/media](https://martllm.com/docs/media?ref=agent:pi) (each model's options: `GET https://api.martllm.com/v1/models/<id>`; keys: [martllm.com](https://martllm.com/signup?ref=agent:pi&next=/dashboard/keys))

> Existing `customProviders.loopling` routes take precedence over the built-in `loopling/` prefix, even with a built-in key configured. Rename the custom provider to use both routes.

> Existing `customProviders.martllm` routes take precedence over the built-in `martllm/` prefix, even with a built-in key configured. Rename the custom provider to use both routes.

> For direct Ark access, set `defaultModel` to `doubao-seedream-5-5-261028`. The original `seedream-5.5` ID remains available for gateways that serve it. The official entry validates 1K, 1.5K, or 2K and up to 10 references against the [Ark API contract](https://docs.volcengine.com/docs/ark/image-generation-tutorial?lang=zh).

The env-var names match [pi.dev's provider table](https://pi.dev/docs/latest/providers) — if the agent already has a key set for a provider, this extension will reuse it. You don't need to introduce a new variable.

GPT Image 2.6 uses the existing raster generation and reference-image editing workflow. SVG, animated GIF, markup-guided editing, and the `complexity` parameter are not exposed by this extension.

Gemini Nano Banana 3 (`gemini-nano-banana-3`, alias `nano-banana-3`) uses the existing raster generation and reference-image editing workflow (14 aspect ratios, `1K`/`2K`/`4K`/`8K` resolution tiers, up to 14 reference images). Explicit `background` modes, `task` upscaling or layered SVG output, hard binary masks, video inputs, thinking levels, and search grounding are not exposed by this extension.

The active model is **fixed in settings.json**. The `image_generate` tool intentionally does **not** take a `model` parameter — point your project at one model, get consistent output. To switch models, edit settings and run `/image-gen reload`.

## Structured tool results

On Pi runtimes with structured tool support, codemode receives `{ model, provider, images, totalImages, truncated }`. Each image has its saved absolute `path`, `mimeType`, and an optional `revisedPrompt`. The normal tool result still contains the inline Markdown image links for display. Large metadata is bounded: `truncated` identifies shortened prompts or omitted image records, and `totalImages` preserves the full generated count. Failed calls return `{ error: { code, message } }` with `isError: true`; check for `error` before using image paths. See the [tool error migration guide](../../README.md#tool-error-migration) for existing scripts and older Pi versions.

## Configure

Settings are read by `pi-shared`'s `loadPiSettings`, which merges three files (low-to-high priority):

1. `~/.pi/agent/settings.json` (global)
2. `$PI_AGENT_HOME/settings.json` (agent dir, if `PI_AGENT_HOME` is set)
3. `<cwd>/.pi/settings.json` (trusted project)

Project settings are ignored when project trust is declined. `${ENV_VAR}` interpolation is supported in global and agent settings only, so keep environment-backed credentials out of project settings.

All settings live under the `pi-image-gen` key. The minimum viable config sets `defaultModel`:

```json
{
  "pi-image-gen": {
    "defaultModel": "nano-banana"
  }
}
```

…and exports the matching env var:

```sh
export GEMINI_API_KEY=sk-...
```

That's it. From the agent: `image_generate({ prompt: "a cyberpunk cat" })`.

### Use a Pi image model (Pi 1.11+)

Set `pi-image-gen.defaultModel` in `settings.json` to `provider/model-id`. For example, `openrouter/google/gemini-3-pro-image` selects provider `openrouter` and model ID `google/gemini-3-pro-image`.

1. Explicit plugin model IDs and aliases, matching `pi-image-gen.providers` overrides, and custom providers with distinct names take priority. A custom provider named `openrouter` cannot claim the built-in `openrouter/` prefix by name alone. Use a distinct provider name or explicitly map the full selector as a model ID or alias.
2. Pi looks up the exact provider and ID in its image registry, including [image models declared in models.json](https://pi.dev/docs/latest/models#declare-decision-and-image-models).
3. If there is no match or the host lacks the registry API, the plugin uses its built-in routes and then its existing catch-all providers.

A provider key in the environment alone does not override a registry match. Bare aliases like `nano-banana` continue to use the plugin.

```json
{ "pi-image-gen": { "defaultModel": "studio/vendor/art" } }
```

For example, a service implementing the OpenRouter Images API could have this `models.json` entry. Replace the example endpoint and model ID with your provider's values.

```json
{
  "providers": {
    "studio": {
      "baseUrl": "https://example.com/v1",
      "apiKey": "STUDIO_API_KEY",
      "models": [
        { "type": "image", "api": "openrouter-images", "id": "vendor/art", "input": ["text", "image"] }
      ]
    }
  }
}
```

Pi handles authentication and endpoint selection for this route. The plugin keeps its output directory and file handling. Use `size` for resolution (e.g. `2K`) and `aspectRatio` for proportions (e.g. `16:9`) when supported. Reference images require image input support. The registry route omits `n`, `quality` and `imageSize`. Failed requests never switch providers.

After editing `models.json`, open `/model` to refresh Pi's registry, then run `/image-gen reload` to rebuild the tool parameters and editing guidance. Refreshing the registry alone can change where requests go while leaving the previous model's parameters in place. If you changed only plugin settings, run `/image-gen reload`. Use `/image-gen list` to check the active route.

### All settings fields

```json
{
  "pi-image-gen": {
    "defaultModel": "nano-banana",
    "outputDir": ".pi/images",

    "providers": {
      "openai":     { "baseUrl": "https://my-proxy.example.com/v1", "apiKey": "${MY_OPENAI_KEY}" },
      "gemini":     { "headers": { "x-goog-trace": "pi-prod" } },
      "dashscope":  { "baseUrl": "https://dashscope-intl.aliyuncs.com/api/v1" },
      "ark":        { "apiKey": "$ARK_API_KEY" },
      "openrouter": { "apiKey": "$OPENROUTER_API_KEY" }
    },

    "customProviders": {
      "my-stable-diffusion": {
        "api": "openai",
        "baseUrl": "https://api.my-sd.example.com/v1",
        "apiKey": "${MY_SD_KEY}",
        "headers": { "x-tenant": "team-a" },
        "models": [
          { "id": "sd-3-large", "alias": "sd3" },
          "sd-3-medium"
        ]
      }
    }
  }
}
```

| Field             | Purpose                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `defaultModel`    | Model id or alias the tool will use. **Required.**                                       |
| `outputDir`       | Where to write generated images. Relative paths resolve against the session cwd. Default `.pi/images`. |
| `providers`       | Per-built-in-provider override. Set `apiKey`, `baseUrl`, or `headers` to point at a proxy or non-standard env var. |
| `customProviders` | User-defined providers — see below.                                                      |

In global and agent settings, `apiKey`, `baseUrl`, and `headers` values support `$VAR` and `${VAR}` environment interpolation. Fallbacks require the braced form (for example, `${FOO:-default}`); `$FOO:-default` is not supported. Project settings keep all of these placeholders literal.

## DeepSeek Harness

| Host | `pi-image-gen` status |
| --- | --- |
| [pi2dsh](https://github.com/weijiafu14/pi2dsh) | `@amaster.ai/pi-image-gen@0.1.8` was exercised against a controlled OpenAI-compatible endpoint ([scope and evidence](https://github.com/TGYD-helige/pi/issues/159)). |
| [dsh-pi-host](https://github.com/TGYD-helige/dsh-pi) | Loads `@amaster.ai/pi-image-gen` when selected in its `extensions` list. |

Follow the selected host's documentation for installation and current compatibility details.

## Built-in setup walkthrough

### 1. OpenAI (`gpt-image-2.5-flare`)

```sh
export OPENAI_API_KEY=sk-...
```

```json
{ "pi-image-gen": { "defaultModel": "gpt-image-2.5" } }
```

### 2. Google Gemini "Nano Banana"

```sh
export GEMINI_API_KEY=...
```

```json
{ "pi-image-gen": { "defaultModel": "nano-banana" } }
```

### 3. Alibaba DashScope (Qwen-Image)

```sh
export DASHSCOPE_API_KEY=...
```

```json
{ "pi-image-gen": { "defaultModel": "qwen-image-2.0" } }
```

For the international DashScope endpoint, override the base URL:

```json
{
  "pi-image-gen": {
    "defaultModel": "qwen-image-2.0",
    "providers": {
      "dashscope": { "baseUrl": "https://dashscope-intl.aliyuncs.com/api/v1" }
    }
  }
}
```

### 4. Volcengine Ark (ByteDance Seedream)

```sh
export ARK_API_KEY=...
```

```json
{ "pi-image-gen": { "defaultModel": "seedream" } }
```

> Supported `size` values are model-dependent, and the tool schema tells the agent the exact form for the active model: a tier token (`1K`/`1.5K`/`2K`/`3K`/`4K` — the list differs per model) or an explicit `"<w>x<h>"` pixel string, never mixed. Seedream 5.0 / 4.5 enforce a 2K pixel floor (`1024x1024` fails with `InvalidParameter`); 5.0 pro/flash accept `1K`/`1.5K`/`2K` down to 921,600 px; 4.0 accepts 1K. Full sizing matrix in the [official docs](https://www.volcengine.com/docs/82379/1824121). Seedream has **no `n` parameter** — the API generates one image per request (multi-image is the `sequential_image_generation` mechanism, not exposed here), so `n` is hidden for these models. The extension always sends `watermark: false` — Seedream's watermark switch defaults to `true` and would otherwise stamp an "AI 生成" badge in the corner of every image.

The default base URL is `https://ark.cn-beijing.volces.com/api/v3`. To use a different region (e.g. `ap-southeast`), override it:

```json
{
  "pi-image-gen": {
    "defaultModel": "seedream",
    "providers": {
      "ark": { "baseUrl": "https://ark.ap-southeast.bytepluses.com/api/v3" }
    }
  }
}
```

### 5. OpenRouter (one key, many models)

```sh
export OPENROUTER_API_KEY=...
```

```json
{ "pi-image-gen": { "defaultModel": "openrouter/bytedance-seed/seedream-4.5" } }
```

The string after `openrouter/` is the OpenRouter model slug; pass any image model OpenRouter supports (`google/gemini-3.1-flash-image`, `openai/gpt-image-2`, `bytedance-seed/seedream-4.5`, …).

Pi registry matches use the API declared by the image model. To keep the plugin's OpenRouter adapter for a matching ID, set `pi-image-gen.providers.openrouter` explicitly. That adapter posts to `/api/v1/images` and uses JSON `input_references` for edits.

## Custom providers

Use `customProviders` for anything not built in: a self-hosted Stable Diffusion, an internal corp gateway, a third-party image API. The shape mirrors [pi.dev's custom-provider docs](https://pi.dev/docs/latest/custom-provider).

Each custom provider declares:

| Field      | Required | Notes                                                                                |
| ---------- | -------- | ------------------------------------------------------------------------------------ |
| `api` | yes      | One of `openai`, `gemini`, `dashscope`, `openrouter`, `ark`. Picks the image-API wire shape. |
| `baseUrl`  | yes      | API endpoint URL. `$VAR` syntax supported.                                           |
| `apiKey`   | usually  | API key string. `$VAR` syntax supported.                                             |
| `name`     | no       | Display name shown in `/image-gen list`.                                             |
| `headers`  | no       | Extra headers merged into every request.                                             |
| `models`   | no       | Optional model id/alias list. Omit to make this a **catch-all** — the provider will accept any unknown model id (passed through as the remote id). Provide a list only when you want aliases or want to route specific ids elsewhere. Each entry is a string or `{ id, alias?, name?, capabilities? }`. |

A custom model whose `id` names a built-in model **inherits that model's capability contract** (size form, `n` ceiling, reference-image rules) so the tool schema stays accurate when you route a known model through your own gateway. Declare `capabilities` on the entry to override individual fields; anything undeclared falls back to the built-in entry, then to a conservative generic contract. Use `capabilities: { "sizes": [] }` to hide `size` and omit it from generation and edit requests. A nonempty `sizes` list or a `sizeRange` overrides inherited sizing. Catch-all routes and unknown ids get no contract — the schema stays fully generic, as before.

```json
{
  "pi-image-gen": {
    "defaultModel": "qwen-image-3.0",
    "customProviders": {
      "corp-gateway": {
        "api": "dashscope",
        "baseUrl": "https://gateway.corp.example/api/v1",
        "apiKey": "$GW_KEY",
        "models": [
          "qwen-image-3.0",
          { "id": "my-finetune", "capabilities": { "nMax": 4, "maxReferenceImages": 2 } }
        ]
      }
    }
  }
}
```

> Note: pi.dev custom providers also have an `api` field, but its values (`openai-completions`, `anthropic-messages`, …) are LLM streaming formats that don't apply to image generation. The values here (`openai`, `gemini`, `dashscope`, `openrouter`, `ark`) are image-API wire shapes — same field name, different namespace.

### Example: self-hosted Stable Diffusion (OpenAI-compatible)

```sh
export SD_KEY=local-secret
```

```json
{
  "pi-image-gen": {
    "defaultModel": "sd3",
    "customProviders": {
      "my-sd": {
        "api": "openai",
        "baseUrl": "http://localhost:8000/v1",
        "apiKey": "$SD_KEY",
        "models": [{ "id": "sd-3-large", "alias": "sd3" }]
      }
    }
  }
}
```

The agent calls `image_generate({prompt: ...})`; the extension sees `defaultModel: "sd3"`, finds it under `my-sd`, and POSTs to `http://localhost:8000/v1/images/generations` with `Bearer $SD_KEY`.

### Example: Volcengine Doubao image API (OpenAI-compatible)

```json
{
  "pi-image-gen": {
    "defaultModel": "doubao-seed-image",
    "customProviders": {
      "doubao": {
        "api": "openai",
        "baseUrl": "https://ark.cn-beijing.volces.com/api/v3",
        "apiKey": "${ARK_API_KEY}",
        "models": [{ "id": "doubao-seedream-4-0-250828", "alias": "doubao-seed-image" }]
      }
    }
  }
}
```

### Example: a Gemini-shape proxy

If your provider speaks the Google Generative Language wire format:

```json
{
  "pi-image-gen": {
    "defaultModel": "internal-banana",
    "customProviders": {
      "internal": {
        "api": "gemini",
        "baseUrl": "https://gemini-proxy.corp.example/v1beta",
        "apiKey": "$INTERNAL_GEMINI_KEY",
        "models": [{ "id": "gemini-2.5-flash-image", "alias": "internal-banana" }]
      }
    }
  }
}
```

### Direct addressing without an alias

If a custom provider has no `models` list, you can still address it with `<providerName>/<remoteId>`:

```json
{
  "pi-image-gen": {
    "defaultModel": "my-sd/sd-3-large",
    "customProviders": {
      "my-sd": { "api": "openai", "baseUrl": "http://localhost:8000/v1", "apiKey": "$SD_KEY" }
    }
  }
}
```

## Tool: `image_generate`

```ts
image_generate({
  prompt: string,                  // required — what to draw or how to edit
  image?: string[],                // optional — array of file paths or http(s) URLs
  n?: number,                      // suggested range (qwen 1–6, gpt-image 1–10, loopling 1–4); hidden for Seedream on Ark
  size?: string,                   // per-model form (see below); hidden for Gemini models
  aspectRatio?: string,            // Gemini models only — enum from the model's vocabulary
  imageSize?: string,              // Gemini models only — tier enum ("512px"/"1K"/"2K"/"4K"/"8K", model-dependent), when the model has tiers
  quality?: 'low'|'medium'|'high'|'auto', // present only for a built-in gpt-image route (see below)
  filename?: string,               // filename prefix (no extension)
  outputDir?: string,              // override settings.outputDir for this call
})
```

Returns the absolute file path(s) of saved images. Files land in `outputDir` (default `<cwd>/.pi/images`), filename pattern `<filename or model-UTC-stamp>.<ext>`.

**The schema is model-aware.** Every built-in model carries a capability contract sourced from the official API docs, and the tool is registered with parameters shaped by that contract (on session start, and again after `/image-gen reload`) — so the agent sees exactly the knobs the active model honors, with the documented values in enums and descriptions. The contract is **advice, not a gate**: numeric limits (size ranges, `n` ceilings, reference-image counts and byte ceilings) are stated in the descriptions but never hard-enforced client-side — a self-hosted deployment or gateway may legitimately diverge from the cloud platform's documented limits, and the provider's own error is the backstop. The only client-side rejections are parameter combinations the adapters would silently drop (a pixel `size` sent to a Gemini model, or `aspectRatio` sent to a pixel-size model — the provider never sees those, so it can't complain).

- `size` follows the model's documented form:
  - **Qwen** (`qwen-image-*`): `"<width>*<height>"` (asterisk, e.g. `"2048*2048"`), total pixels 512²–2048²; 3.0 and 2.1 models additionally cap aspect ratio at 1:8–8:1. The x-form is normalized automatically as a safety net.
  - **Seedream** (`doubao-seedream-*`): a tier token from the model's list (`1K`/`1.5K`/`2K`/`3K`/`4K`) **or** an explicit `"<w>x<h>"` within the model's pixel window (2K floor on 5.0/4.5).
  - **gpt-image** (`gpt-image-2.6-*`, `gpt-image-2.5-*`, `gpt-image-2`): `"auto"` or `"<w>x<h>"` — arbitrary sizes allowed (both edges divisible by 16, ratio ≤ 3:1, 655,360–8,294,400 px, longest edge ≤ 3840), beyond the standard `1024x1024`/`1536x1024`/`1024x1536`.
  - **loopling** (`loopling/*`): a tier token from the model's list **or** `"<w>x<h>"`, made at the model's nearest tier and ratio.
  - **MartLLM** (`martllm/*`): a size from the model's documented list (`martllm/google/nano-banana-3`). The other registered models take no size, so the tool hides `size` for them and the plugin omits it before calling the adapter.
  - Omit `size` to use the model's own default (qwen-image-3.0 auto-picks from the prompt).
- `aspectRatio` / `imageSize` replace `size` for **Gemini** models (they have no pixel-size knob): `aspectRatio` is an enum from the model's vocabulary (10–14 values), `imageSize` an enum of the model's tiers (`512px`/`1K`/`2K`/`4K`/`8K`, model-dependent; hidden when the model is fixed at one tier, as `gemini-3.1-flash-lite-image` and `gemini-2.5-flash-image` are).
- `n` suggests up to 6 images for Qwen and 10 for GPT Image. For Loopling, this package recommends up to 4 to keep base64 responses within its size budget. Loopling may accept more. The parameter is **hidden for Seedream on Ark** — that API has no count parameter, so `n` would be silently dropped.
- `image` spells out the active model's documented reference-image contract in its description (formats, max count, per-image byte ceiling, dimension advice): qwen documents ≤ 3 images, or ≤ 10 on the 2.1 series (JPG/JPEG/PNG/BMP/TIFF/WEBP/GIF, ≤ 10MB each), Seedream ≤ 10–14 (incl. HEIC/HEIF, ≤ 30MB), gpt-image ≤ 16 (png/webp/jpg, ≤ 50MB), Gemini ≤ 3–14 (≤ 100MB), loopling ≤ 6–14 (png/jpeg/webp, ≤ 20MB each and 24MB together). These are descriptions of the cloud platform's limits, not client-side gates — the provider enforces its own rules.
- `quality` appears **only** for a **built-in gpt-image** route — the built-in OpenAI provider on `gpt-image-*`, or the plugin OpenRouter adapter when the model id is gpt-image (e.g. `openrouter/openai/gpt-image-2`). Only there is it constrained to `low`/`medium`/`high`/`auto`; GPT Image 2.5 and 2.6 additionally expose `xhigh` and `max`. It is **omitted from the schema entirely** for:
  - Pi registry models, Gemini, DashScope/Qwen, and Ark/Seedream — their image APIs have no `quality` field (Seedream varies quality by `size` resolution tier instead);
  - **non-gpt-image routes** on the OpenAI/OpenRouter wire — e.g. built-in `openai/dall-e-3` (which uses `standard`/`hd`) or an OpenRouter route to a non-OpenAI model like Seedream — because the enum above is gpt-image's vocabulary, not the wire format's; and
  - **any custom provider**, including OpenAI-*compatible* ones — a self-hosted or third-party model may use a different quality vocabulary (e.g. DALL·E 3's `standard`/`hd`) or none at all, so the OpenAI wire format alone does **not** imply the quality values above. Passing an unsupported value would only surface as a provider-side 400.

  If `defaultModel` is unset or misconfigured, `quality` stays present (the tool remains fully featured and `execute` surfaces a friendly config error). Use `"low"` for fast drafts and a higher level for final assets or dense text.

Because the schema is fixed at registration, switching models via `/image-gen reload` re-registers the tool so the parameter set tracks the new provider.

**Non-destructive writes:** a saved file never overwrites an existing one. Two calls with `filename: "hero"` produce `hero.png` then `hero-v2.png`, so an earlier result is preserved rather than clobbered. Path reservation is atomic (`O_EXCL`): even many concurrent calls with the same `filename` each claim a distinct path — no two clobber each other.

### Tool result format

The tool's text result is shaped as ready-to-paste markdown the model can copy verbatim into its reply, so the UI renders the image inline:

```
Generated 1 image(s) via amaster (custom) (qwen-image-2.0). Show each one to the user as inline markdown — copy the lines below verbatim into your reply:

![white](/Users/.../white.png)
```

The `alt` text is the filename without its extension — i.e. whatever you passed as `filename`, or `<model>-<UTC-stamp>` if you didn't. When OpenAI returns a `revised_prompt`, it appears as a quote line under the image:

```
![beaver](/Users/.../beaver.png)
> revised prompt: a cute beaver, photorealistic, water droplets
```

The markdown URL is platform-shaped so any CommonMark host (desktop, TUI, CLI) keeps it intact: on macOS/Linux a bare absolute path — byte-identical unless it contains markdown-unsafe characters (whitespace, `#`, `?`, `%`, `()`, `<>`), which are percent-escaped; on Windows a percent-encoded `file:///…` URL (`![result](file:///C:/Users/.../result.png)`) — sanitizers such as react-markdown's `defaultUrlTransform` read `C:` as an unknown URI scheme and strip the img `src`. Independently of the markdown, `details.images[].path` always carries the raw filesystem path.

### Image-to-image / edit

`image` is always an array — pass `["path"]` for a single image, `["a", "b"]` for multi-image conditioning. Each entry must be:

- **Local file path** — a regular png/jpeg/gif/webp/bmp/tiff/heic/heif file inside the session cwd (the active model's accepted formats may be narrower — the `image` parameter description lists them). Paths may be absolute or relative, but symlinks and paths outside cwd are rejected.
- **Public http(s) URL** — private, loopback, link-local, metadata, credentialed, and unsafe redirect destinations are rejected.

Base64 strings and `data:` URIs are intentionally rejected — tool arguments don't survive megabyte-sized strings cleanly. If you have raw image bytes, write them to a file under the session cwd and pass that path.

**Iterating on a previous result:** pass the previous output path back. The next image is conditioned on the last one:

```
image_generate({ prompt: "a beaver chewing wood", filename: "beaver" })
  → /Users/.../.pi/images/beaver.png

image_generate({ prompt: "now in watercolor style", image: ["/Users/.../.pi/images/beaver.png"] })
  → /Users/.../.pi/images/gpt-image-2-20260605-...png  (edited)
```

Provider behavior:

| Provider | Image input route |
|---|---|
| OpenAI (`gpt-image-2.6-*`, `gpt-image-2.5-*`, `gpt-image-2`) | `POST /v1/images/edits` (multipart). Supports multi-image. |
| Gemini (`gemini-nano-banana-3`, `gemini-nano-banana-2.1`, `gemini-3-pro-image`, `gemini-3.1-flash-image`, `gemini-3.1-flash-lite-image`, `gemini-2.5-flash-image`) | `inline_data` parts prepended to the user message. Supports multi-image. |
| DashScope (`qwen-image-3.0-pro`, `qwen-image-3.0`, `qwen-image-2.0-pro`, `qwen-image-2.0`) | `image` parts in `messages[].content`. Up to 3 images. |
| OpenRouter | `POST /api/v1/images` with `input_references` JSON. Supports multi-image. |
| loopling | `POST /v1/images/edits` (multipart). Supports multi-image. |
| MartLLM | `POST /v1/images/edits` (multipart), answered as `b64_json`. Supports multi-image; pictures sent to `google/nano-banana-3` are made by its edit version. |

There is intentionally no `model` parameter on the tool — the active model is fixed by `pi-image-gen.defaultModel` in settings.

## Slash commands

- `/image-gen list` — show the active model, which provider it routes to, whether the key is set, configured providers, and the catalog of built-in model ids.
- `/image-gen reload` — re-read settings from disk and re-register the tool so its schema (e.g. whether `quality` is exposed) tracks the newly selected model.
- `/image-gen generate <prompt>` — generate an image directly from the command line using the active model. Reports the saved file path(s) as a plain-text notification (the command uses `ctx.ui.notify`, which shows a status line, not rendered Markdown — so unlike the tool result it does not emit an inline `![](…)` image). Use the `image_generate` tool from the agent when you want the image rendered inline.

Use `/image-gen list` to verify your config — it will tell you when `defaultModel` is unset, points at a provider with no API key, or names an unknown id.

## Bundled skill

This package ships an `image-gen` skill (`skills/image-gen/SKILL.md`) that Pi loads on demand. Agents are encouraged to read it before using `image_generate`, but the tool remains usable without it. The skill carries the prompting playbook the one-line tool guidance can't hold: when to use raster generation vs repo-native SVG/CSS, generate-vs-edit intent, `n`-is-variants-not-assets, multi-image role labeling, edit invariants, text-in-image handling, and the labeled prompt schema.

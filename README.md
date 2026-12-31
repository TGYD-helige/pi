# Pi

Install individual extensions for Pi CLI and Pi Roam. Search the web, automate a browser, schedule recurring work, or turn a set of images into a short film. If you're building a host, start with the [TypeScript packages](#consuming-packages).

[Get started](#pi-cli-and-pi-roam) · [Browse packages](#packages) · [Extension previews](#extension-previews) · [Development](#development) · [Contributors](#contributors)

| [Image Studio](./packages/pi-image-gen/) | [Video Studio](./packages/pi-video-gen/) |
| --- | --- |
| [![Pi Roam Image Studio with five surf photos and a selected first frame](./packages/pi-image-gen/roam-studio.jpg)](./packages/pi-image-gen/) | [![Pi Roam Video Studio showing the three shots and audio mix for TIDAL](./packages/pi-video-gen/roam-studio.jpg)](./packages/pi-video-gen/) |
| Compare references and pick a first frame. | Arrange shots, mix audio and preview the film. |

## Pi CLI and Pi Roam

Try Image Studio with two photos you already have. You can compare them without a provider key. Use Node.js 24 or later and a package release that includes the entry point for your host.

**Pi CLI** — Install the extension, then start Pi and run `/image-gen list` to check the active model and credential status.

```sh
pi install npm:@amaster.ai/pi-image-gen
pi list
```

**Pi Roam 1.12** — On the Roam server, register the package directory. If you already installed it with Pi CLI on this machine, skip the npm step and use the directory from `pi list` in the second command.

```sh
npm install --prefix "$HOME/.pi/roam-packages" @amaster.ai/pi-image-gen
pi-roam plugin install "$HOME/.pi/roam-packages/node_modules/@amaster.ai/pi-image-gen"
pi-roam apply
pi-roam plugin list
```

Check that `pi-image-gen` is enabled. As the owner, open a project with a working folder, choose **Image Studio**, import two images and select **Compare**. Drag the divider to see both versions.

For another extension, substitute its package name below. Pi CLI reads `pi.extensions` and Roam reads `chord.plugins`. Check the package README for compatible releases, credentials and external programs. To use tools in Roam, enable the plugin for the agent and grant Work on the selected machine.

## Packages

| Category | Package | Purpose |
| --- | --- | --- |
| Core | [`@amaster.ai/pi-shared`](./packages/shared/) | Shared runtime types and contracts: settings loader, session/event/artifact types, turn and subagent types. |
| Core | [`@amaster.ai/pi-storage`](./packages/storage/) | JSON-file and MySQL/Prisma persistence adapters for sessions, transcripts, events, memory, artifacts, subagents, and scheduled tasks. |
| Extension | [`@amaster.ai/pi-attachments`](./packages/pi-attachments/) | Attachment normalization, local/remote upload handling, document parsing, and model-readable attachment prompts. |
| Extension | [`@amaster.ai/pi-telemetry`](./packages/pi-telemetry/) | Runtime traces, TTFT, token/cost accounting and diagnostics with Langfuse, Arize Phoenix and OpenTelemetry exporters. |
| Extension | [`@amaster.ai/pi-task-scheduler`](./packages/pi-task-scheduler/) | Cron-based scheduled task management with LLM-callable tools. |
| Extension | [`@amaster.ai/pi-goal`](./packages/pi-goal/) | Derives a goal from the conversation and keeps the agent working until the condition is met, with iteration/token backstops. |
| Extension | [`@amaster.ai/pi-browser-use`](./packages/pi-browser-use/) | Browser automation via chrome-devtools-mcp, with opt-in live-session retention and cloud lifecycle adapters. |
| Extension | [`@amaster.ai/pi-web-access`](./packages/pi-web-access/) | Web search (including Cloudflare), URL content extraction, and image search across configurable providers. |
| Extension | [`@amaster.ai/pi-computer-use`](./packages/pi-computer-use/) | Cross-platform computer-use tools for desktop automation. |
| Extension | [`@amaster.ai/pi-channels`](./packages/pi-channels/) | Native messaging channels: Feishu, WeCom, and webhooks. |
| Extension | [`@amaster.ai/pi-memory`](./packages/pi-memory/) | Persistent curated memory (`MEMORY.md` + `USER.md`) injected into the system prompt as a snapshot frozen between compactions. |
| Extension | [`@amaster.ai/pi-memory-mem0`](./packages/pi-memory-mem0/) | Search and store semantic memories with Mem0. |
| Extension | [`@amaster.ai/pi-security`](./packages/pi-security/) | Resource-aware security policy engine and tool authorization. |
| Extension | [`@amaster.ai/pi-teamwork`](./packages/pi-teamwork/) | Team collaboration and issue management via Multica. |
| Extension | [`@amaster.ai/pi-image-gen`](./packages/pi-image-gen/) | Image generation via OpenAI gpt-image, Google Nano Banana, Alibaba Qwen-Image, OpenRouter, and custom providers. |
| Extension | [`@amaster.ai/pi-video-gen`](./packages/pi-video-gen/) | Direct video-model clips, mixed-shot batch rendering with recovery, and local concat, FFmpeg timeline or editable HyperFrames (default) / Remotion composition. Includes subtitles, QC and bundled FFmpeg runtimes. |
| Extension | [`@amaster.ai/pi-lark`](./packages/pi-lark/) | Lark/Feishu workspace integration through lark-cli, including calendar, docs, drive, sheets, Base, tasks, mail, wiki, and IM skills. |
| Extension | [`@amaster.ai/pi-wecom`](./packages/pi-wecom/) | WeCom workspace integration through wecom-cli, including contacts, messages, meetings, schedules, todos, docs, and smart sheets. |
| Extension | [`@amaster.ai/pi-dingtalk`](./packages/pi-dingtalk/) | DingTalk workspace integration through dws CLI, including calendar, docs, chat, todos, sheets, AI tables, approvals, mail, wiki, and meeting minutes. |

Core packages provide types and persistence used by every host application. Extension packages declare their Pi runtime entry point in the `pi.extensions` field of `package.json`, and Pi loads it from there.

Every package is ESM-only and published under the `@amaster.ai` npm scope.

## Extension Previews

![Pi packages preview](./preview.png)

<table>
  <tr>
    <td><a href="./packages/pi-attachments/"><strong>@amaster.ai/pi-attachments</strong></a><br><img src="./packages/pi-attachments/preview.png" alt="pi-attachments preview" width="260"></td>
    <td><a href="./packages/pi-telemetry/"><strong>@amaster.ai/pi-telemetry</strong></a><br><img src="./packages/pi-telemetry/preview-observability.png" alt="pi-telemetry preview" width="260"></td>
    <td><a href="./packages/pi-task-scheduler/"><strong>@amaster.ai/pi-task-scheduler</strong></a><br><img src="./packages/pi-task-scheduler/preview.png" alt="pi-task-scheduler preview" width="260"></td>
  </tr>
  <tr>
    <td><a href="./packages/pi-browser-use/"><strong>@amaster.ai/pi-browser-use</strong></a><br><img src="./packages/pi-browser-use/preview.png" alt="pi-browser-use preview" width="260"></td>
    <td><a href="./packages/pi-computer-use/"><strong>@amaster.ai/pi-computer-use</strong></a><br><img src="./packages/pi-computer-use/preview.png" alt="pi-computer-use preview" width="260"></td>
    <td><a href="./packages/pi-channels/"><strong>@amaster.ai/pi-channels</strong></a><br><img src="./packages/pi-channels/preview.png" alt="pi-channels preview" width="260"></td>
  </tr>
  <tr>
    <td><a href="./packages/pi-memory/"><strong>@amaster.ai/pi-memory</strong></a><br><img src="./packages/pi-memory/preview.png" alt="pi-memory preview" width="260"></td>
    <td><a href="./packages/pi-security/"><strong>@amaster.ai/pi-security</strong></a><br><img src="./packages/pi-security/preview.png" alt="pi-security preview" width="260"></td>
    <td><a href="./packages/pi-teamwork/"><strong>@amaster.ai/pi-teamwork</strong></a><br><img src="./packages/pi-teamwork/preview.png" alt="pi-teamwork preview" width="260"></td>
  </tr>
  <tr>
    <td><a href="./packages/pi-image-gen/"><strong>@amaster.ai/pi-image-gen</strong></a><br><img src="./packages/pi-image-gen/preview.png" alt="pi-image-gen preview" width="260"></td>
    <td><a href="./packages/pi-web-access/"><strong>@amaster.ai/pi-web-access</strong></a><br><img src="./packages/pi-web-access/preview.png" alt="pi-web-access preview" width="260"></td>
    <td><a href="./packages/pi-memory-mem0/"><strong>@amaster.ai/pi-memory-mem0</strong></a><br><img src="./packages/pi-memory-mem0/preview.png" alt="pi-memory-mem0 preview" width="260"></td>
  </tr>
  <tr>
    <td><a href="./packages/pi-lark/"><strong>@amaster.ai/pi-lark</strong></a><br><img src="./packages/pi-lark/preview.png" alt="pi-lark preview" width="260"></td>
    <td><a href="./packages/pi-wecom/"><strong>@amaster.ai/pi-wecom</strong></a><br><img src="./packages/pi-wecom/preview.png" alt="pi-wecom preview" width="260"></td>
    <td><a href="./packages/pi-dingtalk/"><strong>@amaster.ai/pi-dingtalk</strong></a><br><img src="./packages/pi-dingtalk/preview.png" alt="pi-dingtalk preview" width="260"></td>
  </tr>
  <tr>
    <td><a href="./packages/pi-goal/"><strong>@amaster.ai/pi-goal</strong></a><br><img src="./packages/pi-goal/preview.png" alt="pi-goal preview" width="260"></td>
    <td><a href="./packages/pi-video-gen/"><strong>@amaster.ai/pi-video-gen</strong></a><br><img src="./packages/pi-video-gen/preview.png" alt="pi-video-gen preview" width="260"></td>
  </tr>
</table>

## Requirements

- Node.js `>=24`
- pnpm `10.18.3`

Use Corepack when possible:

```sh
corepack enable
corepack install -g pnpm@10.18.3
```

## Development

Install dependencies:

```sh
pnpm install
```

Run the full local check:

```sh
pnpm run pr-check
```

Common commands:

```sh
pnpm build
pnpm typecheck
pnpm test
pnpm --filter @amaster.ai/pi-storage prisma:generate
```

`@amaster.ai/pi-storage` includes a Prisma schema at `packages/storage/prisma/schema.prisma`. The root `build` and `typecheck` scripts generate the Prisma client before compiling project references.

### Translating the Roam studios

Image Studio and Video Studio each keep two sets of catalogs. Use `roam/host/locales` for Roam controls, job errors and chat drafts. Register these messages in `host/messages.ts` and read them with `useMessages`. Use `roam/src/locales` for the self-contained editor. Its build bundles the catalogs so opening a project needs no translation service.

Add a named key to `en.ts` and the matching translation to `zh-Hans.ts`. Use a function for the whole sentence when it contains a count, file name or other value. To add a language, register its host catalog and update the editor's `src/locale.ts`. Verify both the full editor and the chat pane with a saved draft.

### Testing packaged extensions

The Package step in CI reuses the Build job’s output and runs `pnpm test:packages` to check published paths and bundled skills and import CLI entries from the archives. The publish workflow checks only the packages still due for release and publishes those archives in dependency order.

**Roam Integration** selects changed plugins and related authorization cases. Stage A packs and loads them together with `pi-telemetry`. Stage B asks the integration model for `READY`. Stage C runs one job per selected plugin, provider or platform scenario. Both integrations select all plugins for shared runtime, lockfile or setup-pi-build changes. Changes to build-typescript.mjs or check-packages.mjs alone select no plugins. Documentation-only changes outside skills skip the plugin matrix. In **Actions → Roam Integration → Run workflow**, choose a plugin such as `pi-goal` or use `all`.

Declare Roam command policy sources in `package.json` under `roamDependencies.commandPolicies` and observed model producers under `roamDependencies.producers`. The build embeds these lists in the Work profile. CI selects consumers when a mapped command policy or producer entry changes. Declare extensions bundled through public imports as workspace dev dependencies so changes to their source also select the consuming plugin. Keep test-only plugin combinations in [the authorization fixtures](tests/fixtures/roam-authorization.mjs).

CLI and Roam share the [scenario matrix](.github/scripts/integration-matrix.mjs), user prompts and expected results. Browser session lifecycle stays on CLI. Roam uses scripted responses for offline Work checks. Live scenarios use the gateway for model turns, check tool execution and results, and export to the same Phoenix project as CLI. Video composition uses a local timeline without a model. Roam uses its own session and trace IDs, so CLI subagent trace hierarchy assertions are specific to CLI.

### Integration gates

Both Integration and Roam Integration use `pull_request`. Same-repository PRs run the selected live cases automatically. A separate `workflow_run` on the default branch checks the completed suite, its approval, smoke and gate jobs, and the current PR head before publishing a status. Neither test suite has status-write permission. Fork and Dependabot PRs run offline checks without repository secrets. The required `CLI integration gate` and `Roam integration gate` statuses track the reviewed run on that exact head commit.

For a non-draft fork PR, a successful offline **Integration** run automatically requests approval under **Actions → Reviewed fork integration**. Follow the pending gates from the PR to the approval request. Roam runs one Local E2E per selected plugin. Neither offline result satisfies the live gates.

Before approving the `fork-integration` environment, review the full revision shown in the run name, including build scripts, actions and dependencies. Both suites will receive integration credentials. After approval, the workflow checks that the PR is open and the head still matches, then runs both suites at the pinned SHA. Each smoke and extension check appears on the PR with a link to its job log. Roam skips local cases that passed in the latest successful offline suite on that fork revision. If that suite is missing, incomplete or failed, the reviewed run includes local checks. A new commit needs a new review.

To retry manually or test a Dependabot PR, select **Run workflow** on `master` and enter the PR number and full head SHA. Manual single-package runs do not satisfy the PR gates.

To reproduce one local case, build with the workspace toolchain, then use Node 26.15.1 for Roam.

```sh
pnpm build
packs=$(mktemp -d)
pnpm test:packages "$packs"

# Switch to Node 26.15.1 for these commands.
npm install --prefix "$packs/sdk" --no-save @earendil-works/pi-roam@1.12.0
node .github/scripts/roam-e2e.mjs "$packs/sdk/node_modules/@earendil-works/pi-roam" "$packs" pi-goal
```

Media tests need ffmpeg and ffprobe. For computer use, run `node packages/pi-computer-use/scripts/fetch-driver.mjs` to install the verified native driver.

## Consuming Packages

On Pi 0.99+, video, teamwork, curated memory, Mem0, and scheduler tools expose bounded structured results for codemode scripts. Scripts can consume IDs, complete memory entries/task prompts, media paths, and available QC metadata directly; see the corresponding package READMEs for result contracts.

This repository contains the open-source runtime contracts, adapters, and orchestration helpers that are consumed by Pi Agent and related applications. The packages are intentionally small and composable: host applications provide HTTP routing, authentication, model runtime setup, deployment configuration, and product-specific UI.

Install only the packages your application needs:

```sh
pnpm add @amaster.ai/pi-shared @amaster.ai/pi-storage
```

Most packages expose a root entry point. Some packages also expose focused subpath entry points:

```ts
import { createRuntimeStorage } from "@amaster.ai/pi-storage";
import { JsonRuntimeStorage } from "@amaster.ai/pi-storage/json";
import { loadPiSettings } from "@amaster.ai/pi-shared/settings";
import { createLangfuseExporter } from "@amaster.ai/pi-telemetry/langfuse";
import { createOtelExporter, createPhoenixExporter } from "@amaster.ai/pi-telemetry/otel";
import memoryExtension from "@amaster.ai/pi-memory/extension";
```

Pi loads an extension package from the entry declared in its `package.json` `pi.extensions` field. Host applications that import an extension directly can use the package's default export; `pi-goal`, `pi-memory`, `pi-security`, `pi-task-scheduler`, and `pi-telemetry` also expose it as an `./extension` subpath.

See each package README for package-specific examples and public API notes.

## Tool error migration

Structured plugin failures now expose `error.code` for handling and `error.message` for display. During an upgrade, scripts that may call both versions can read the message with `typeof result.error === 'string' ? result.error : result.error?.message`. Causes and recovery guidance are present when the tool has verified, actionable information.

On Pi before 0.99, tool execution throws a sanitized exception so the host records the call as failed and exposes the error text to the agent. On Pi 0.99 and newer, tool execution failures carry `isError: true` and the structured error object. Policy denials before execution expose formatted text through the Pi hook.

## DeepSeek Harness

Compatibility depends on the host, DSH, Pi, and extension versions. Follow the selected host's documentation for installation and current support.

| Host | Loading model |
| --- | --- |
| [pi2dsh](https://github.com/weijiafu14/pi2dsh) | Discovers explicitly installed Pi packages in a DSH profile. |
| [dsh-pi-host](https://github.com/TGYD-helige/dsh-pi) | Loads package names configured in its `extensions` list. |

## Contributors

Thanks to [everyone who has contributed to Pi](https://github.com/TGYD-helige/pi/graphs/contributors). To get started, see [Development](#development) and [how integration checks work on forks](#integration-gates).

<a href="https://github.com/TGYD-helige/pi/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=TGYD-helige/pi" alt="Pi contributors" />
</a>

## License

Apache-2.0

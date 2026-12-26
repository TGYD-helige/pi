# Pi

![Pi packages preview](./preview.png)

Shared TypeScript packages for Pi runtime applications.

On Pi 0.99+, video, teamwork, curated memory, Mem0, and scheduler tools expose bounded structured results for codemode scripts. Scripts can consume IDs, complete memory entries/task prompts, media paths, and available QC metadata directly; see the corresponding package READMEs for result contracts.

This repository contains the open-source runtime contracts, adapters, and orchestration helpers that are consumed by Pi Agent and related applications. The packages are intentionally small and composable: host applications provide HTTP routing, authentication, model runtime setup, deployment configuration, and product-specific UI.

## Packages

| Category | Package | Purpose |
| --- | --- | --- |
| Core | `@amaster.ai/pi-shared` | Shared runtime types and contracts: settings loader, session/event/artifact types, turn and subagent types. |
| Core | `@amaster.ai/pi-storage` | JSON-file and MySQL/Prisma persistence adapters for sessions, transcripts, events, memory, artifacts, subagents, and scheduled tasks. |
| Extension | `@amaster.ai/pi-attachments` | Attachment normalization, local/remote upload handling, document parsing, and model-readable attachment prompts. |
| Extension | `@amaster.ai/pi-telemetry` | Runtime traces, TTFT, token/cost accounting and diagnostics with Langfuse, Arize Phoenix and OpenTelemetry exporters. |
| Extension | `@amaster.ai/pi-task-scheduler` | Cron-based scheduled task management with LLM-callable tools. |
| Extension | `@amaster.ai/pi-goal` | Derives a goal from the conversation and keeps the agent working until the condition is met, with iteration/token backstops. |
| Extension | `@amaster.ai/pi-browser-use` | Browser automation via chrome-devtools-mcp, with opt-in live-session retention and cloud lifecycle adapters. |
| Extension | `@amaster.ai/pi-web-access` | Web search (including Cloudflare), URL content extraction, and image search across configurable providers. |
| Extension | `@amaster.ai/pi-computer-use` | Cross-platform computer-use tools for desktop automation. |
| Extension | `@amaster.ai/pi-channels` | Native messaging channels: Feishu, WeCom, and webhooks. |
| Extension | `@amaster.ai/pi-memory` | Persistent curated memory (`MEMORY.md` + `USER.md`) injected into the system prompt as a snapshot frozen between compactions. |
| Extension | `@amaster.ai/pi-security` | Resource-aware security policy engine and tool authorization. |
| Extension | `@amaster.ai/pi-teamwork` | Team collaboration and issue management via Multica. |
| Extension | `@amaster.ai/pi-image-gen` | Image generation via OpenAI gpt-image, Google Nano Banana, Alibaba Qwen-Image, OpenRouter, and custom providers. |
| Extension | `@amaster.ai/pi-video-gen` | Direct video-model clips, mixed-shot batch rendering with recovery, and local concat, FFmpeg timeline or editable HyperFrames (default) / Remotion composition. Includes subtitles, QC and bundled FFmpeg runtimes. |
| Extension | `@amaster.ai/pi-lark` | Lark/Feishu workspace integration through lark-cli, including calendar, docs, drive, sheets, Base, tasks, mail, wiki, and IM skills. |
| Extension | `@amaster.ai/pi-wecom` | WeCom workspace integration through wecom-cli, including contacts, messages, meetings, schedules, todos, docs, and smart sheets. |
| Extension | `@amaster.ai/pi-dingtalk` | DingTalk workspace integration through dws CLI, including calendar, docs, chat, todos, sheets, AI tables, approvals, mail, wiki, and meeting minutes. |

Core packages provide types and persistence used by every host application. Extension packages declare their Pi runtime entry point in the `pi.extensions` field of `package.json`, and Pi loads it from there.

Every package is ESM-only and published under the `@amaster.ai` npm scope.

## Extension Previews

<table>
  <tr>
    <td><strong>@amaster.ai/pi-attachments</strong><br><img src="./packages/pi-attachments/preview.png" alt="pi-attachments preview" width="260"></td>
    <td><strong>@amaster.ai/pi-telemetry</strong><br><img src="./packages/pi-telemetry/preview-observability.png" alt="pi-telemetry preview" width="260"></td>
    <td><strong>@amaster.ai/pi-task-scheduler</strong><br><img src="./packages/pi-task-scheduler/preview.png" alt="pi-task-scheduler preview" width="260"></td>
  </tr>
  <tr>
    <td><strong>@amaster.ai/pi-browser-use</strong><br><img src="./packages/pi-browser-use/preview.png" alt="pi-browser-use preview" width="260"></td>
    <td><strong>@amaster.ai/pi-computer-use</strong><br><img src="./packages/pi-computer-use/preview.png" alt="pi-computer-use preview" width="260"></td>
    <td><strong>@amaster.ai/pi-channels</strong><br><img src="./packages/pi-channels/preview.png" alt="pi-channels preview" width="260"></td>
  </tr>
  <tr>
    <td><strong>@amaster.ai/pi-memory</strong><br><img src="./packages/pi-memory/preview.png" alt="pi-memory preview" width="260"></td>
    <td><strong>@amaster.ai/pi-security</strong><br><img src="./packages/pi-security/preview.png" alt="pi-security preview" width="260"></td>
    <td><strong>@amaster.ai/pi-teamwork</strong><br><img src="./packages/pi-teamwork/preview.png" alt="pi-teamwork preview" width="260"></td>
  </tr>
  <tr>
    <td><strong>@amaster.ai/pi-image-gen</strong><br><img src="./packages/pi-image-gen/preview.png" alt="pi-image-gen preview" width="260"></td>
    <td><strong>@amaster.ai/pi-web-access</strong><br><img src="./packages/pi-web-access/preview.png" alt="pi-web-access preview" width="260"></td>
    <td><strong>@amaster.ai/pi-memory-mem0</strong><br><img src="./packages/pi-memory-mem0/preview.png" alt="pi-memory-mem0 preview" width="260"></td>
  </tr>
  <tr>
    <td><strong>@amaster.ai/pi-lark</strong><br><img src="./packages/pi-lark/preview.png" alt="pi-lark preview" width="260"></td>
    <td><strong>@amaster.ai/pi-wecom</strong><br><img src="./packages/pi-wecom/preview.png" alt="pi-wecom preview" width="260"></td>
    <td><strong>@amaster.ai/pi-dingtalk</strong><br><img src="./packages/pi-dingtalk/preview.png" alt="pi-dingtalk preview" width="260"></td>
  </tr>
  <tr>
    <td><strong>@amaster.ai/pi-goal</strong><br><img src="./packages/pi-goal/preview.png" alt="pi-goal preview" width="260"></td>
    <td><strong>@amaster.ai/pi-video-gen</strong><br><img src="./packages/pi-video-gen/preview.png" alt="pi-video-gen preview" width="260"></td>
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

## Pi CLI and Pi Roam

Each package declares a CLI entry in `pi.extensions` and a native Roam plugin in `chord.plugins`. Install either host independently. For Roam 1.12, install a dual-host release on the Roam server and register that package directory.

```sh
npm install --prefix "$HOME/.pi/roam-packages" @amaster.ai/pi-memory
pi-roam plugin install "$HOME/.pi/roam-packages/node_modules/@amaster.ai/pi-memory"
pi-roam apply
```

If you already installed the same package with `pi install` on that machine, use its directory from `pi list` in the second command and skip the npm install. Roam does not load the CLI extension or require the CLI SDK.

The worker registers tools and hooks with Roam. For example, `memory_read` becomes `pi_memory__tools__memory_read`. Command-only actions take an `args` string. The plugin switch controls the group. Model calls use the catalog granted to the Roam task. Roam starts no CLI session. Tools that operate external programs, including browser and computer control, still need their drivers.

Select a working folder on a local or remote machine (including SSH) and grant Work. For the 15 shared extensions, Roam uses `MachineProcesses` to run the bundled feature with `node` (Node.js 24+ on the machine’s PATH). The machine needs a writable home directory. It needs neither Pi CLI nor another plugin installation. Settings, environment variables, files, network requests and external programs belong to that machine. Project settings remain untrusted. Optional drivers and embedded Mem0 dependencies go in `~/.pi/roam-packages/node_modules` on that machine. See the package READMEs for setup.

Each enabled shared extension keeps up to 16 conversation processes. At capacity it reclaims the least recently used idle process. Active runs, pending approvals and retained background work keep their slots. Scheduler and Channels check the remaining conversation locations in the background, closing idle probes and waiting for capacity when all 16 slots are pinned. A task in a waiting location may start late. Registered tools alone do not keep a worker alive. If a background process exits unexpectedly, the worker retries startup after 500 ms, doubling the delay up to 30 seconds. It never replays the interrupted request. The worker releases it on shutdown, loss of access or a location change. Image and video run on the selected machine per request. Use trusted machines because plugin inputs, including conversation content for relevant hooks, are processed there.

### Extension development

Extensions using the shared Work runtime have three entry files under `src/`.

| File | Responsibility |
| --- | --- |
| `index.ts` | Register the Pi CLI extension through `cliFeatureHost`. |
| `feature.ts` | Share tools, commands and lifecycle handlers through `FeatureHost` and `FeatureContext`. |
| `roam.ts` | Export `profile` and `registerFeature`. Re-export the shared registration unless the plugin needs a `WorkHost` adapter. |

For example, the attachments plugin uses the following Roam entry.

```ts
import type { RoamProfile } from '@amaster.ai/pi-shared';

export { registerFeature } from './feature.js';

export const profile = { images: true } satisfies RoamProfile;
```

The build reads the profile statically without running the entry. Use literal booleans, strings and string arrays. Set `models` to the name of the one tool needing the model catalog or to `true` for lifecycle access. Include model producers in the telemetry profile. A contract test checks coverage. Keep each command parser and authorization mapping in its owning package’s `src/command-policy.ts`. List the package in the [security profile](packages/pi-security/src/roam.ts) and in its own profile if it tracks writes. The build copies only explicitly listed policies, without loading sibling extensions. The build bundles the Roam registration and its dependencies into `dist/roam`. The worker uses Roam's `thingHarness`, `agentTool`, `GenerationTask` and `ToolTask` APIs. In `packages/shared/roam/extension`, `pool.ts` owns process lifetime, `machine.ts` handles transport, `hooks.ts` maps lifecycle events and `session.ts` dispatches them on Work. Listeners run in registration order. Input and system prompt changes flow to later listeners. A policy denial stops dispatch. Keep host-specific startup, flags and CLI-only dependencies outside the common feature.

### Verify packed plugins

After `pnpm build`, pack every extension into one directory. Use Node 26.15.1 and the Roam 1.12.0 npm package and set `PI_ROAM_ROOT` to the installed `@earendil-works/pi-roam` directory.

```sh
runtime="$(mktemp -d)"
npm install --prefix "$runtime" --no-save @earendil-works/pi-roam@1.12.0
export PI_ROAM_ROOT="$runtime/node_modules/@earendil-works/pi-roam"
packs="$(mktemp -d)"
for pkg in packages/pi-*; do pnpm --dir "$pkg" pack --pack-destination "$packs" || exit 1; done
node tests/roam-extensions.check.mjs "$PI_ROAM_ROOT" "$packs"
# POSIX remote fixture with a separate pi-env daemon, home and working folder
node tests/roam-extensions.check.mjs "$PI_ROAM_ROOT" "$packs" --remote
node tests/roam-approval.check.mjs "$PI_ROAM_ROOT" "$packs"
# With FFmpeg and FFprobe on PATH
node --test tests/roam-media.check.mjs
```

The [Roam integration workflow](.github/workflows/roam-integration.yml) runs these checks on pushes and pull requests. The approval suite uses a server-owned worker, a signed-in test owner and a local Mem0 service. It checks file writes, repeated grants, permission revocation while a request is open and actual deletion requests. Approvals use Roam’s standard forms. A pending tool confirmation expires after five minutes. If the worker is replaced during a tool confirmation, start the tool again.

The integration check runs the CLI and Roam entries in a temporary home. It removes CLI peers before loading the worker and links only application dependencies such as browser and computer drivers. It drives a Pi CLI agent in RPC mode and a Roam server and worker with scripted models. It checks CLI tool completion events and compares results with Roam for the same inputs, including browser and computer tool activation, tracker queries, channel routing, memory, web, scheduling and media calls. It also checks office initialization and skill discovery, attachment bytes, goal evaluation and OTLP export. The suite fails if a package lacks a paired behavior check. It compares command output, generates an image with a fixture provider, restarts the worker to check memory state and verifies that a policy edit blocks both removal entry points. It verifies that both Mem0 input listeners run by checking recall and reading back captured messages from the fixture service on each host. It also stops a scheduler process with a pending job and checks delivery after recovery. The local test corrupts a temporary memory database and checks recovery after restoring it. The remote fixture uses another pi-env process on the test machine. It does not exercise SSH authentication or live providers.

## Consuming Packages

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

## License

Apache-2.0

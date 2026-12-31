# Pi extensions

Add tools and workflows to [Pi](https://github.com/earendil-works/pi) in the terminal or in Pi Roam. Each extension is a separate npm package. Install only the ones you need.

[Extensions](#packages) · [Installation](#pi-cli-and-pi-roam) · [Previews](#extension-previews) · [Development](#development) · [Contributors](#contributors)

![Pi extension repository](./preview.png)

## Packages

Choose an extension to see its setup, commands and examples. If you're building a host, see the [TypeScript libraries](#consuming-packages).

| Extension | What you can do |
| --- | --- |
| [`@amaster.ai/pi-attachments`](./packages/pi-attachments/) | Give Pi files, images and directories using `@` mentions. |
| [`@amaster.ai/pi-web-access`](./packages/pi-web-access/) | Search the web, extract page text and find images. |
| [`@amaster.ai/pi-browser-use`](./packages/pi-browser-use/) | Navigate websites and interact with pages in a browser. |
| [`@amaster.ai/pi-computer-use`](./packages/pi-computer-use/) | Control desktop applications with mouse and keyboard actions. |
| [`@amaster.ai/pi-goal`](./packages/pi-goal/) | Keep working toward a goal until a completion check passes or a budget runs out. |
| [`@amaster.ai/pi-task-scheduler`](./packages/pi-task-scheduler/) | Schedule recurring tasks with cron expressions. |
| [`@amaster.ai/pi-memory`](./packages/pi-memory/) | Keep project notes and user preferences in `MEMORY.md` and `USER.md`. |
| [`@amaster.ai/pi-memory-mem0`](./packages/pi-memory-mem0/) | Store and retrieve memories by meaning with Mem0. |
| [`@amaster.ai/pi-image-gen`](./packages/pi-image-gen/) | Generate images from prompts or edit them using reference images. |
| [`@amaster.ai/pi-video-gen`](./packages/pi-video-gen/) | Generate clips, resume batches and assemble footage into a film. |
| [`@amaster.ai/pi-channels`](./packages/pi-channels/) | Connect conversations to Feishu, WeCom and webhooks. |
| [`@amaster.ai/pi-lark`](./packages/pi-lark/) | Work with Lark and Feishu documents, calendars, messages and Base records. |
| [`@amaster.ai/pi-wecom`](./packages/pi-wecom/) | Manage WeCom contacts, messages, meetings, documents and smart sheets. |
| [`@amaster.ai/pi-dingtalk`](./packages/pi-dingtalk/) | Work with DingTalk chats, calendars, approvals and documents. |
| [`@amaster.ai/pi-teamwork`](./packages/pi-teamwork/) | Coordinate teammates and track issues in Multica. |
| [`@amaster.ai/pi-security`](./packages/pi-security/) | Control which tools can access specific resources. |
| [`@amaster.ai/pi-telemetry`](./packages/pi-telemetry/) | Trace requests, latency, token counts and costs with Langfuse, Phoenix or OpenTelemetry. |

## Pi CLI and Pi Roam

Use the package name from the table above. The commands below install `@amaster.ai/pi-attachments`, which lets you refer to a local file as `@README.md`.

### Pi CLI

```sh
pi install npm:@amaster.ai/pi-attachments
pi list
```

Check that `pi list` shows the package and its installation directory.

### Pi Roam

Run these commands on the machine hosting Pi Roam. If Pi CLI already has the package on that machine, skip the npm step and pass the directory from `pi list` to `pi-roam plugin install`.

```sh
npm install --prefix "$HOME/.pi/roam-packages" @amaster.ai/pi-attachments
pi-roam plugin install "$HOME/.pi/roam-packages/node_modules/@amaster.ai/pi-attachments"
pi-roam plugin list
```

Check that `pi-attachments` is on. Enable the plugin for your agent and grant **Work** on the selected machine. Keep the linked directory in place and run `pi-roam apply` after updating it.

## Extension Previews

<details>
<summary>Browse extension previews</summary>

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

</details>

## Development

### Requirements

Use Node.js 24 or later and pnpm 10.18.3 to build the repository. From the repository root, run the following commands to install dependencies and check your changes.

```sh
corepack enable
corepack install -g pnpm@10.18.3
pnpm install
pnpm run pr-check
```

For a focused test, run `pnpm exec vitest run packages/pi-attachments`. The root build and typecheck commands generate the [Prisma client](./packages/storage/prisma/schema.prisma) before compiling the workspace.

<details>
<summary>Package checks and integration tests</summary>

### Testing packaged extensions

The Package step in CI reuses the Build job’s output and runs `pnpm test:packages` to check published paths and bundled skills and import CLI entries from the archives. The publish workflow checks only the packages still due for release and publishes those archives in dependency order.

**Roam Integration** selects changed plugins and related authorization cases. Stage A packs and loads them together with `pi-telemetry`. Stage B asks the integration model for `READY`. Stage C runs one job per selected plugin, provider or platform scenario. Both integrations select all plugins for shared runtime, lockfile or setup-pi-build changes. Changes to build-typescript.mjs or check-packages.mjs alone select no plugins. Documentation-only changes outside skills skip the plugin matrix. In **Actions → Roam Integration → Run workflow**, choose a plugin such as `pi-goal` or use `all`.

Declare Roam command policy sources in `package.json` under `roamDependencies.commandPolicies` and observed model producers under `roamDependencies.producers`. The build embeds these lists in the Work profile. CI selects consumers when a mapped command policy or producer entry changes. Declare extensions bundled through public imports as workspace dev dependencies so changes to their source also select the consuming plugin. Keep test-only plugin combinations in [the authorization fixtures](tests/fixtures/roam-authorization.mjs).

CLI and Roam share the [scenario matrix](.github/scripts/integration-matrix.mjs), user prompts and expected results. Browser session lifecycle stays on CLI. Roam uses scripted responses for offline Work checks. Live scenarios use the gateway for model turns, check tool execution and results, and export to the same Phoenix project as CLI. Video composition uses a local timeline without a model. Roam uses its own session and trace IDs, so CLI subagent trace hierarchy assertions are specific to CLI.

</details>

### Integration gates

<details>
<summary>How CI handles fork approvals and live tests</summary>

Both Integration and Roam Integration use `pull_request`. Same-repository PRs run the selected live cases automatically. A separate `workflow_run` on the default branch checks the completed suite, its approval, smoke and gate jobs, and the current PR head before publishing a status. Neither test suite has status-write permission. Fork and Dependabot PRs run offline checks without repository secrets. The required `CLI integration gate` and `Roam integration gate` statuses track the reviewed run on that exact head commit.

For a non-draft fork PR, a successful offline **Integration** run automatically requests approval under **Actions → Reviewed fork integration**. Follow the pending gates from the PR to the approval request. Roam runs one Local E2E per selected plugin. Neither offline result satisfies the live gates.

Before approving the `fork-integration` environment, review the full revision shown in the run name, including build scripts, actions and dependencies. Both suites will receive integration credentials. After approval, the workflow checks that the PR is open and the head still matches, then runs both suites at the pinned SHA. Each smoke and extension check appears on the PR with a link to its job log. Roam skips local cases that passed in the latest successful offline suite on that fork revision. If that suite is missing, incomplete or failed, the reviewed run includes local checks. A new commit needs a new review.

To retry manually or test a Dependabot PR, select **Run workflow** on `master` and enter the PR number and full head SHA. Manual single-package runs do not satisfy the PR gates.

To run a local case, build and pack the workspace first. The example installs the latest Roam SDK. To reproduce a CI failure, use the Node.js and SDK versions from the [Roam integration workflow](.github/workflows/roam-integration.yml).

```sh
pnpm build
packs=$(mktemp -d)
pnpm test:packages "$packs"

npm install --prefix "$packs/sdk" --no-save @earendil-works/pi-roam
node .github/scripts/roam-e2e.mjs "$packs/sdk/node_modules/@earendil-works/pi-roam" "$packs" pi-goal
```

Media tests need ffmpeg and ffprobe. For computer use, run `node packages/pi-computer-use/scripts/fetch-driver.mjs` to install the verified native driver.

</details>

## Consuming Packages

Host applications can use these ESM packages directly.

| Package | Purpose |
| --- | --- |
| [`@amaster.ai/pi-shared`](./packages/shared/) | Load settings and share types for sessions, events, artifacts and agent turns. |
| [`@amaster.ai/pi-storage`](./packages/storage/) | Persist sessions, transcripts, memories and tasks in JSON files or MySQL. |

Install both libraries with pnpm.

```sh
pnpm add @amaster.ai/pi-shared @amaster.ai/pi-storage
```

Import the storage adapter and settings loader from their package entry points.

```ts
import { createRuntimeStorage } from "@amaster.ai/pi-storage";
import { JsonRuntimeStorage } from "@amaster.ai/pi-storage/json";
import { loadPiSettings } from "@amaster.ai/pi-shared/settings";
```

Pi loads an extension package from the entry declared in its `package.json` `pi.extensions` field. Host applications that import an extension directly can use the package's default export; `pi-goal`, `pi-memory`, `pi-security`, `pi-task-scheduler`, and `pi-telemetry` also expose it as an `./extension` subpath.

On Pi 0.99+, video, teamwork, curated memory, Mem0, and scheduler tools expose bounded structured results for codemode scripts. Scripts can consume IDs, complete memory entries/task prompts, media paths, and available QC metadata directly; see the corresponding package READMEs for result contracts.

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

# @amaster.ai/pi-memory

![pi-memory preview](https://raw.githubusercontent.com/TGYD-helige/pi/master/packages/pi-memory/preview.png)

Persistent curated memory for pi agents — `MEMORY.md` (the agent's own notes) and `USER.md` (what the agent knows about the user). The extension loads both files at session start and injects a sanitized snapshot into the system prompt. Writes are durable on disk immediately and visible through `memory_read` right away; the system-prompt snapshot refreshes after successful context compaction or in a new session.

Modeled after hermes' default `MemoryStore` mechanism (no provider/manager abstraction).

## Storage

- Location: `<agentDir>/memories/MEMORY.md` and `<agentDir>/memories/USER.md`
- Entries separated by `\n§\n`
- Atomic writes via temp-file + rename
- Read-modify-write protected by `proper-lockfile`
- **Drift detection**: if the on-disk file contains content that wouldn't round-trip through the parser/serializer (or any single entry exceeds the per-store char limit), the mutation is refused and a `.bak.<unix-ts>` snapshot is taken for the user to recover from.

## Safety

Every write — and every system-prompt snapshot build — runs the content through the bundled `threat-patterns` scanner at the `strict` scope. Patterns cover prompt injection, role hijack, C2 framework names, exfiltration, persistence (SSH backdoor, agent-config edits), and invisible unicode.

| Action               | On match                                                                                                  |
|----------------------|-----------------------------------------------------------------------------------------------------------|
| `memory_add` / `memory_replace` | Reject with the matched pattern id; live state and disk unchanged.                              |
| Snapshot build (load) | Replace the entry with `[BLOCKED: <filename> entry contained threat pattern(s): <ids>...]`. The poisoned content **never** enters the system prompt. Live state keeps the original so `memory_read` / `memory_remove` can recover. |

## Tools

Four LLM-callable tools (separate, not action-multiplexed):

| Tool             | Purpose                                                                  |
|------------------|--------------------------------------------------------------------------|
| `memory_add`     | Append a new entry. Exact duplicates are successful no-ops; empty, over-limit, and threat content is rejected. |
| `memory_replace` | Update an existing entry by short unique substring (`oldText`).          |
| `memory_remove`  | Delete an entry by short unique substring (`oldText`).                   |
| `memory_read`    | Return live entries, count, and `<percent>% — <chars>/<limit>` usage string. |

`target` is `'memory'` (the agent's own notes) or `'user'` (user profile facts).

## Defaults

| Store    | Char limit |
|----------|------------|
| MEMORY   | 2200       |
| USER     | 1375       |

These are total chars after `§`-joining all entries. The limit is enforced at write time, and at load time as a drift signal (single-entry overflow).

## Integration Modes

### Mode 1: Extension auto-discovery (standalone / CLI)

When installed as a dependency with the `pi.extensions` field declared in `package.json`, the runtime auto-discovers and loads the extension. The extension creates its own `MemoryStore` with file-based storage at `<agentDir>/memories/` — fully self-contained.

```
pi.extensions → session_start → initialize store → register tools
              → before_agent_start → append frozen snapshot to systemPrompt
              → session_compact → reload MEMORY.md/USER.md for the next agent run
              → session_shutdown → release
```

- **Storage**: `<agentDir>/memories/MEMORY.md` and `<agentDir>/memories/USER.md`
- **Lifecycle**: capture a fresh system-prompt snapshot for new and forked sessions, restore it on resume or reload, and refresh it after successful compaction
- **Status command**: `/memory status` shows entry counts per file
- **LLM tools**: `memory_add`, `memory_replace`, `memory_remove`, `memory_read`

Configure via the `pi-memory` settings key:

Project `.pi/settings.json` values are loaded only after project trust is accepted and are not environment-interpolated. User and agent settings retain environment interpolation.

```json
{
  "pi-memory": {
    "dataDir": "/custom/memory/path",
    "memoryCharLimit": 4000,
    "userCharLimit": 2000
  }
}
```

### Mode 2: Dependency import (host-controlled)

When the host process owns the `MemoryStore` (e.g. shared across agents, test fixtures, custom storage path), construct the store yourself and register tools directly:

```ts
import { MemoryStore, createMemoryTools } from "@amaster.ai/pi-memory";

const store = new MemoryStore({
  dir: "/var/lib/pi/agent-42/memories",
  memoryCharLimit: 4000,
});
await store.loadFromDisk();

// ToolDefinition[] — wire into your tool registry directly
const tools = createMemoryTools(store);

// System prompt fragment (rebuilt by loadFromDisk; freeze it for the session)
const promptBlock = store.formatAllForSystemPrompt();
```

You can also pass a pre-built store into the extension via `injectedConfig` to keep the extension lifecycle but use your own storage:

```ts
import memoryExtension from "@amaster.ai/pi-memory";

memoryExtension(pi, { store });
```

## Drift recovery

If `memory_add` / `memory_replace` / `memory_remove` returns `success: false` with `driftBackup: ".../MEMORY.md.bak.<ts>"`, the on-disk file no longer round-trips through the parser. This usually means a patch tool / shell append / manual edit / concurrent session wrote raw content that broke the `§`-delimited structure.

To recover:

1. Open the `.bak.<ts>` snapshot and identify content not yet captured as clean entries.
2. Add each missing entry via `memory_add`.
3. Either delete the original `MEMORY.md` (the next add will recreate it) or rewrite it as a clean `§`-delimited list.

The drift guard exists to prevent silent data loss — never bypass it by deleting `.bak.<ts>` snapshots blindly.

## Prompt snapshot

`loadFromDisk()` refreshes live entries from disk and rebuilds the sanitized system-prompt block. A new or forked session captures that block and persists it in the Pi session; resume and reload restore a saved block after validating it again. Invalid saved blocks fall back to a newly sanitized disk snapshot. The same bytes are reused across agent runs until successful context compaction, while session-tree navigation selects the snapshot saved on that branch. Subsequent `add` / `replace` / `remove` calls update **live state** and disk, but not the frozen prompt snapshot. Why:

- Reusing the same system prompt preserves the provider's prefix-cache opportunity across agent runs in the session.
- Tool responses always reflect live state, so the model still sees its own writes — just via tool-result tail, not system-prompt head.
- The prompt snapshot picks up changes after successful `session_compact` or in a new session. A changed snapshot can still cause a cache miss at that boundary.

The extension bounds very large prompt snapshots when capturing them and reserves space for both files when both are present; the memory files and tool reads retain their full content.

## Lifecycle reference

| Hook                  | Behavior                                                                  |
|-----------------------|---------------------------------------------------------------------------|
| `session_start`       | Resolve `dataDir`, build `MemoryStore`, `loadFromDisk()`, capture a fresh snapshot for new/forked sessions or restore the saved one, register 4 tools, set status `memory: loaded`/`memory: empty`, and start a gated background dream. |
| `before_agent_start`  | Append the frozen snapshot to assembled `systemPrompt` (guidance only when empty). |
| `session_compact`     | Reload memory from disk and persist a changed snapshot for the next agent run. |
| `session_tree`        | Select the snapshot saved on the newly active branch. |
| `session_shutdown`    | Drop store references.                                                    |

## Dreaming (Background Memory Consolidation)

On session start, pi-memory checks whether enough Pi session history has accumulated and, when due, starts an isolated background agent that consolidates durable facts into memory. The default global memory store reads Pi sessions across all projects; an injected store or custom `dataDir` reads only the active session directory. It does not add a turn to the active conversation or install an operating-system scheduled task.

### How it works

1. **Session-start trigger** — The extension launches the check asynchronously after memory initialization, so the active session is not blocked.

2. **Gate and lock** — Each run checks whether enough time and turns have elapsed, then takes a cross-process lock so multiple Pi hosts cannot dream concurrently.

3. **Consolidation** — An agentic loop (using pi-agent-core) reviews recent Pi sessions and updates `MEMORY.md`/`USER.md` via the memory tools. Follows a 4-phase prompt: Orient → Gather recent signal → Consolidate → Verify and report.

When a correction needs verification, the consolidation agent can look up a turn shown in its current transcript preview. The lookup uses the same preview, with a smaller output limit when needed. An optional project-specific pass can also retrieve up to three results from explicitly approved tools. Each result must match a recorded call in the same turn by tool name and call ID. Results include text excerpts and success or failure. The lookup masks common credential patterns, omits recognized stack traces, and checks excerpts for injection patterns before returning them. The configured model provider processes the evidence.

### Review tool evidence drafts

The tool-evidence pass works on a private copy of memory. It saves proposed changes as a draft for the active project. The stored memory changes only after you approve a target.

- `/memory dream` shows the draft ID, the entries at the time of the scan, and the proposed entries for each pending target.
- `/memory dream apply <id> <memory|user>` approves one target. If that file has changed since the proposal was generated, review current memory before editing.
- `/memory dream discard <id>` discards the remaining proposal. After applying every proposed target or discarding the draft, the next eligible startup can continue the project's evidence scan.

### Configuration

Add to `settings.json` under the `pi-memory` key:

```json
{
  "pi-memory": {
    "dreaming": {
      "enabled": true,
      "minHoursSinceLastRun": 24,
      "minTurnsSinceLastRun": 5,
      "model": {
        "provider": "openai",
        "model": "gpt-4.1-mini"
      }
    }
  }
}
```

All fields are optional with sensible defaults. The `model` field accepts any provider/model pair known to Pi, including built-in models, `models.json` entries and providers registered by extensions. Without `model`, dreaming uses `openai/gpt-4.1-mini` when its credentials are available and otherwise the active session model. `minSessionsSinceLastRun` is accepted as a deprecated alias for `minTurnsSinceLastRun`.

Tool-result evidence is off by default. To enable it, set `dreaming.toolEvidenceTools` to an array of exact tool names in user or agent settings, for example `["check_runtime"]` if you have that tool. In the same settings, specify the exact destination with `dreaming.model`. Dreaming selects its model using the model settings above. Tool evidence is available when that model matches the approved provider and model. The pass checks permission again before sending each model request. Project settings cannot grant tool-evidence permission. Approve tools only if their result text can be shared with that provider.

Tool-result evidence comes only from regular files in the active project session directory. Each project keeps its own evidence checkpoint. The first eligible visit can process bounded historical turns even if the global transcript pass already reviewed them. The evidence pass uses its own `minHoursSinceLastRun` interval and a two-minute deadline. It continues unfinished pages at the next startup and can propose a correction from one eligible turn. Adding an approved tool applies to history the project has yet to scan with evidence enabled. A pending draft pauses further evidence processing for that project.

Set `"enabled": false` to disable background dreaming.

Dreaming is opportunistic: it runs while a Pi host is active and catches up on the next session start. It does not run while every Pi host is closed.

## Structured results (Pi 0.99+)

`memory_read`, `memory_add`, `memory_replace`, and `memory_remove` declare `outputSchema` and return their live store results as `structuredContent`. Codemode receives entries and usage directly; writes also expose `success`, `target`, and `entryCount`. Failed writes set `isError: true` and preserve available `error.code`, `error.message`, `matches`, `currentEntries`, `usage`, and drift-remediation fields. Entry text remains the existing substring reference used by replace/remove; no new entry-ID format is introduced. See the [tool error migration guide](../../README.md#tool-error-migration) for existing scripts and older Pi versions.

```javascript
const result = await tools.memory_read({ target: "memory" });
if (result.error || result.truncated) throw new Error("Read a complete memory result before updating");
const entry = result.entries.find(e => e.includes("TypeScript"));
if (entry) text(await tools.memory_replace({ target: "memory", oldText: entry, newContent: "Project uses strict TypeScript" }));
```

Structured output is limited to 12 KiB and top-level lists to 100 complete records. `truncated: true` indicates omitted records; `total` retains the original count where available. Oversized records with an `id` retain that complete ID and small scalar metadata, omit large fields, and carry `truncated: true` both on the record and envelope; callers must check that flag before reusing content for an update. Oversized results without a record ID return a typed output-limit error instead of clipped paths or content. A write may already have completed when that happens: inspect saved state before retrying. Readable text and renderer details are independently bounded.

Background turn extraction keeps only a bounded recent-message buffer and drains each batch after scheduling it. The serialized review context is capped at 4,000 characters, including a single oversized message; processed history is not retained in the extraction buffer.

Dreaming checks model availability before discovering history and filters files by modification time. The transcript pass reads at most 32 eligible session files per page, and the tool-evidence pass reads at most 16. Each pass reads oldest first. A persisted cursor resumes remaining pages at the next startup without advancing the completed-scan watermark early. Reads begin with a 256 KiB tail and can expand to 8 MiB to follow the active branch. Each file contributes at most five recent eligible turns. The consolidation prompt has an 8,000-character budget shared across the selected sessions. History discovery uses a 5-second budget. Session cancellation stops discovery and consolidation. Dangling history links and files removed during discovery are skipped. Malformed session history, permission errors, and I/O errors leave the affected checkpoint unchanged. Preserve existing facts when the selected history provides insufficient evidence.

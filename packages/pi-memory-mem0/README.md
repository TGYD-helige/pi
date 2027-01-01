# @amaster.ai/pi-memory-mem0

![pi-memory-mem0 preview](https://raw.githubusercontent.com/TGYD-helige/pi/master/packages/pi-memory-mem0/preview.png)

Semantic memory extension powered by [Mem0](https://mem0.ai), with Platform, embedded, and self-hosted backends and three memory modes (hybrid, active, passive).

## How It Works

**Passive side**: after each conversation turn, the user + assistant messages are automatically sent to Mem0 for fact extraction and storage. When you send a prompt, a semantic search is prefetched in the background and relevant memories are recalled before the agent starts — **zero effort required**.

The active side exposes one `mem0_memory` tool for scoped retrieval, read-only inspections and individual corrections across Platform, embedded and self-hosted Mem0.

Safety boundaries:

- **Recall channel**: recalled memories are injected as a custom message delivered on the user channel — never into the system prompt. Each entry is wrapped as `[UNTRUSTED MEMORY DATA]` (JSON-quoted), and entries matching prompt-injection patterns are replaced with `[BLOCKED UNTRUSTED MEMORY: ...]`.
- **Recall trigger**: automatic recall is consumed when a user prompt starts a run. Custom-message runs triggered by another extension do not consume pending recall.
- **Project namespacing**: memories are scoped to `userId:project:<cwd-hash>` by default, so one project's memories are not visible in another. Set `userIdScope: "exact"` when one identity must be shared across projects.
- **Credential redaction**: private keys, bearer tokens, and `api_key=…`-style values are redacted before anything is stored.
- **Platform mode disclosure**: in `platform` mode the captured turns leave your machine and are processed by Mem0 Cloud. Use `embedded` or `self-hosted` mode to keep memory traffic off third-party infrastructure.

## Modes

### Backend Modes

| Mode | Vector Store | Persistence | Dependencies | Use Case |
|------|-------------|-------------|--------------|----------|
| `platform` | Mem0 Cloud | Cloud-managed | `MEM0_API_KEY` | Quick start, multi-device sync |
| `embedded` | Mem0 OSS vector store | Vector-store managed | LLM + Embedding API | Data privacy, no Mem0 Cloud |
| `self-hosted` | Mem0 OSS REST server | Server-managed | Server URL, optional API key | Shared infrastructure |

### Memory Modes

Memory behavior has three independent controls. Each control is optional and falls back to the selected `memoryMode` preset when omitted.

#### Independent Behavior Controls

| Setting | Controls |
|---------|----------|
| `autoCapture` | Automatically send each user + assistant turn to Mem0 for extraction and storage |
| `autoRecall` | Automatically search Mem0 and inject matching memories before the agent starts |
| `toolEnabled` | Register the model-callable `mem0_memory` tool for scoped inspection, search and changes |

`toolEnabled` affects only the model-callable tool. The user-facing `/mem0` command remains available while the provider is active.

`topK` is the shared result limit for automatic recall and `mem0_memory` search. It must be an integer greater than `0`; use `autoRecall: false`, not `topK: 0`, to disable automatic recall.

#### Presets and Overrides

`memoryMode` remains a convenient preset for the three controls:

| `memoryMode` | Auto capture | Auto recall | `mem0_memory` tool | Use Case |
|--------------|--------------|-------------|--------------------|----------|
| `hybrid` (default) | ✅ | ✅ | ✅ | Automatic memory plus agent-driven lookup |
| `active` | ❌ | ❌ | ✅ | No background traffic; the agent decides every read/write |
| `passive` | ✅ | ✅ | ❌ | Zero tool surface; fully automatic memory |

Explicit controls override the preset independently. Unset controls continue to inherit their preset values, so a partial override does not replace the entire mode.

```json
{
  "pi-memory-mem0": {
    "memoryMode": "hybrid",
    "autoRecall": false
  }
}
```

This keeps the `hybrid` defaults for `autoCapture` and `toolEnabled`, while the explicit `autoRecall: false` disables automatic injection. The agent can still search through `mem0_memory` on demand.

The same rule works with any preset. For example, this starts from `passive` and enables only the tool override:

```json
{
  "pi-memory-mem0": {
    "memoryMode": "passive",
    "toolEnabled": true
  }
}
```

#### Recall Frequency

`recallFrequency` controls how often automatic recall runs when `autoRecall` resolves to `true`:

| Value | Behavior |
|-------|----------|
| `"user-input"` (default) | Search once for each user input and inject the matching memories before that agent run |
| `"session"` | Search only for the first user input in each persistent session |

Session frequency counts the first search attempt even when it returns no matches or times out. The marker is stored in the Pi session, so switching away and resuming the same session does not search again. `/new` and `/fork` create new session IDs and each search once.

When `autoRecall` is `false`, no automatic search is started and `recallFrequency` has no runtime effect. It does not affect manual `mem0_memory` or `/mem0 search` calls.

## Architecture (Embedded Mode)

```
User ←→ Agent ←→ Mem0 OSS Memory
                        ↕
            Mem0 OSS Vector Store (source of truth)
```

- **Vector search**: `mem0ai` OSS `MemoryVectorStore`. Despite the provider name `memory`, it is backed by SQLite; `dbPath` selects an in-process SQLite database or a SQLite file.
- **LLM extraction**: Configured provider extracts facts from conversations
- **Persistence**: The default `dbPath` is `<home>/memories/mem0-vectors.db`, so Mem0 writes vectors and payloads directly to a durable SQLite file. No second snapshot is maintained.
- **Provider mapping**: Custom providers are automatically mapped to mem0-compatible providers (e.g. `openai`) via the pi model registry's `api` field.
- **Observation date**: `add()` accepts an optional `observedAt` (Date or string). In embedded mode it grounds mem0's extraction prompt so relative time references ("yesterday", "last week") resolve against the conversation's date rather than the system clock — important when ingesting historical conversations. Omit it and mem0 falls back to the current date (correct for live turns). The self-hosted OSS REST API does not support `observedAt`: this provider rejects dated writes before sending rather than silently reinterpreting historical dates.

## Quick Start

Store configuration in user/agent settings or in a trusted project's `.pi/settings.json`. Project settings are ignored when trust is declined and do not expand `${ENV_VAR}`; the environment-backed examples below therefore belong in user or agent settings.

### Platform Mode

```json
{
  "pi-memory-mem0": {
    "mode": "platform",
    "apiKey": "${MEM0_API_KEY}",
    "userId": "${USER}"
  }
}
```

### Embedded Mode (Recommended)

Reuses API keys and base URLs from Pi's configured model providers. Embedded defaults require OpenAI access for embeddings and DeepSeek access for extraction. The SDK also accepts `OPENAI_API_KEY` and `DEEPSEEK_API_KEY`.

```json
{
  "pi-memory-mem0": {
    "mode": "embedded",
    "userId": "${USER}"
  }
}
```

Defaults to OpenAI `text-embedding-3-small` for embeddings and DeepSeek `deepseek-flash` with thinking disabled for extraction. An explicit `oss.llm` keeps its configured provider and model. Existing embedded configurations without `oss.llm` now send extraction requests to DeepSeek. Set an explicit LLM to keep extraction on your chosen provider.

To use Jina embeddings, point the OpenAI-compatible embedder at Jina and use a distinct vector database. Vectors from different embedding models cannot share an index. Existing memories stay in their original database and can be re-embedded separately.

```json
{
  "pi-memory-mem0": {
    "mode": "embedded",
    "oss": {
      "embedder": {
        "provider": "openai",
        "config": {
          "apiKey": "${JINA_API_KEY}",
          "baseURL": "https://api.jina.ai/v1",
          "model": "jina-embeddings-v5-text-small"
        }
      },
      "vectorStore": {
        "provider": "memory",
        "config": { "dbPath": "/path/to/mem0-jina-vectors.db", "dimension": 1024 }
      }
    }
  }
}
```

Use `oss.customInstructions` to refine Mem0's fact extraction, for example to keep memories in a specific language:

```json
{
  "pi-memory-mem0": {
    "mode": "embedded",
    "oss": {
      "customInstructions": "Always record memories in Simplified Chinese."
    }
  }
}
```

These instructions affect only Mem0's extraction model, not pi's system prompt. Recalled memories remain untrusted model input, so only configure extraction instructions from a trusted source.

Embedded initialization starts in the background so session startup does not wait for SDK warmup. Concurrent memory operations share initialization. Cancelling a waiter leaves other callers running. After a failure, the next operation can retry initialization after one second. Repeated failures double the delay up to 30 seconds. The plugin never replays the caller’s write. Failed configuration reads are retried with fresh provider settings. A failed SDK warmup reuses the existing client and its database handles. Restart the session to change an already constructed client’s credentials. Automatic recalls whose readiness wait expires do not start a late SDK search after initialization completes.

Existing settings with `mode: "open-source"` continue to load as `embedded`, but `open-source` is not part of the supported configuration interface. New settings should use `embedded`.

### Self-Hosted Mode

Calls the OSS REST server directly. The server uses `/memories` and `/search`, not the Mem0 Platform `/v1` paths.

```json
{
  "pi-memory-mem0": {
    "mode": "self-hosted",
    "baseUrl": "${MEM0_BASE_URL}",
    "apiKey": "${MEM0_API_KEY}",
    "userId": "${PAPERCLIP_COMPANY_ID}",
    "agentId": "${PAPERCLIP_AGENT_ID}",
    "userIdScope": "exact"
  }
}
```

### Custom Provider

When your model registry defines a custom provider with `api: "openai-completions"`, you can use it directly:

```json
{
  "pi-memory-mem0": {
    "mode": "embedded",
    "oss": {
      "llm": {
        "provider": "my-provider",
        "config": { "model": "deepseek-v4-pro" }
      },
      "embedder": {
        "provider": "my-provider",
        "config": { "model": "text-embedding-v4" }
      }
    }
  }
}
```

The extension automatically:
1. Resolves API key from the model registry
2. Injects `baseUrl` from the registry
3. Maps `api: "openai-completions"` → mem0 provider `"openai"`

### Extra OpenAI Request Parameters (Embedded)

The extension supports `oss.llm.config.extraBody` for the `openai` and `deepseek` LLM providers. Parameters are merged into both extraction and chat request bodies, including when the extension is installed outside this workspace.

```json
{
  "pi-memory-mem0": {
    "mode": "embedded",
    "oss": {
      "llm": {
        "provider": "openai",
        "config": {
          "model": "qwen3.8-flash",
          "apiKey": "${DASHSCOPE_API_KEY}",
          "baseURL": "https://dashscope.aliyuncs.com/compatible-mode/v1",
          "extraBody": {
            "enable_thinking": false,
            "temperature": 0
          }
        }
      }
    }
  }
}
```

`extraBody` must be an object. It cannot override `model`, `messages`, `tools`, `tool_choice`, `response_format`, or `stream`; these fields belong to Mem0's request protocol. Use API field names such as `max_tokens`, `reasoning_effort`, or `chat_template_kwargs` inside `extraBody`. Endpoint support depends on the selected model and provider.

Workspace installs use the SDK patch. The packaged extension forwards the same fields when the installed SDK lacks the patch.

### Fully Local (Ollama)

```json
{
  "pi-memory-mem0": {
    "mode": "embedded",
    "userId": "${USER}",
    "oss": {
      "llm": {
        "provider": "ollama",
        "config": { "model": "llama3", "url": "http://localhost:11434" }
      },
      "embedder": {
        "provider": "ollama",
        "config": { "model": "nomic-embed-text", "url": "http://localhost:11434" }
      }
    },
    "useRegistryKeys": false
  }
}
```

### External Vector Store (e.g. Qdrant)

The Qdrant JavaScript client is installed with this extension; a running Qdrant server is still required.

For production workloads that need a dedicated vector database:

```json
{
  "pi-memory-mem0": {
    "mode": "embedded",
    "oss": {
      "vectorStore": {
        "provider": "qdrant",
        "config": { "url": "http://localhost:6333" }
      }
    }
  }
}
```

Supported vector store providers: `memory` (default), `qdrant`, `redis`, `pgvector`, `supabase`.

The configured vector store always owns persistence. To request an intentionally ephemeral SQLite database, set the `memory` provider's `config.dbPath` to `":memory:"`; no snapshot fallback is created.

## Configuration Reference

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `mode` | `"platform"` \| `"embedded"` \| `"self-hosted"` | `"platform"` | Operating mode |
| `memoryMode` | `"hybrid"` \| `"active"` \| `"passive"` | `"hybrid"` | Preset for capture, recall, and tool behavior |
| `autoCapture` | boolean | selected preset | Override automatic conversation capture |
| `autoRecall` | boolean | selected preset | Override automatic recall injection |
| `toolEnabled` | boolean | selected preset | Override `mem0_memory` tool registration |
| `recallFrequency` | `"user-input"` \| `"session"` | `"user-input"` | Recall on each user input or only the first user input per persistent session; ignored when `autoRecall` is false |
| `apiKey` | string | — | Platform or self-hosted API key. Supports `${MEM0_API_KEY}` |
| `baseUrl` | string | `https://api.mem0.ai` | Platform override; required for self-hosted mode |
| `requestTimeoutMs` | positive integer | `30000` interactive / `120000` capture | Self-hosted request timeout and automatic-capture wait budget across backends |
| `userId` | string | `$USER` or `"default-user"` | Memory scoping identifier |
| `agentId` | string | — | Optional agent scope. Supports environment interpolation |
| `userIdScope` | `"project"` \| `"exact"` | `"project"` | Append the cwd hash or use `userId` verbatim |
| `topK` | integer greater than `0` | `5` | Max results for automatic recall and `mem0_memory` search; use `autoRecall: false` to disable automatic recall |
| `useRegistryKeys` | boolean | `true` | Whether OSS mode resolves keys from pi registry |
| `oss.customInstructions` | string | — | Additional Mem0 fact-extraction instructions; does not modify pi's system prompt |
| `oss.llm` | object | DeepSeek `deepseek-flash` | OSS extraction model |
| `oss.embedder` | object | OpenAI text-embedding-3-small | OSS embedding model |
| `oss.vectorStore` | object | `memory` at `<home>/memories/mem0-vectors.db` | Custom vector store config |
| `oss.historyStore` | object | SQLite at `<home>/memories/mem0-history.db` | Custom mem0 history store config |
| `oss.historyDbPath` | string | `<home>/memories/mem0-history.db` | Shortcut for SQLite history DB path |
| `oss.disableHistory` | boolean | `false` | Disable mem0 operation history |

Embedded and self-hosted modes read and write the exact `userId` + `agentId` scope; Platform mode reads the user and agent entity scopes with OR because Mem0 Platform stores them as separate records. Existing memories with a null `agent_id` are not backfilled automatically.

## Data Storage

| Mode | Vector Data | History |
|------|-------------|---------|
| Platform | Mem0 Cloud | Cloud-managed |
| Embedded (default paths) | `<home>/memories/mem0-vectors.db` | `<home>/memories/mem0-history.db` |
| Embedded (`memory`, `dbPath: ":memory:"`) | Process-local SQLite; lost on restart | `<home>/memories/mem0-history.db` |
| Embedded (Qdrant) | Qdrant server | `<home>/memories/mem0-history.db` |
| Self-hosted | Remote server | Remote server |

The `home` directory is resolved via `resolveHome()` from `@amaster.ai/pi-shared/settings` (defaults to `~/.pi/agent`).

## Provider Mapping

When a provider name doesn't match mem0's built-in list, the extension uses the model registry's `api` field to map it:

| Registry `api` field | Mapped to mem0 provider |
|---------------------|------------------------|
| `openai-completions`, `openai-responses` | `openai` |
| `anthropic-messages` | `anthropic` |
| `azure-*` | `azure_openai` |
| `google-*`, `gemini-*` | `gemini` |

This happens transparently — just configure the provider name as it appears in your `models.json`.

## Installation Notes

The default Embedded configuration depends on `better-sqlite3` (native addon, transitive dependency of `mem0ai`) for both the vector store and history. This remains true for `dbPath: ":memory:"`: it changes where SQLite stores pages, not which vector-store implementation is used.

**For pi-agent users**: pi-agent's `package.json` includes `better-sqlite3` in `pnpm.onlyBuiltDependencies` — it compiles automatically during `pnpm install`. No extra steps needed.

**For standalone users**: If your project's pnpm config blocks build scripts, add to your root `package.json`:

```json
{
  "pnpm": {
    "onlyBuiltDependencies": ["better-sqlite3"]
  }
}
```

If `better-sqlite3` fails to load (for example, because of a Node ABI mismatch), the default `memory` vector store cannot start. An external vector store can still be used with history disabled or configured to a working provider.

## Tools

When `toolEnabled` resolves to true, the agent can call `mem0_memory`. Use `stats` first for an audit, then page through `list` and `duplicates`. A read-only inspection never edits or removes memories. Automatic turn capture remains independently controlled by `autoCapture`.

| Action | Example input | Result |
| --- | --- | --- |
| `stats` | `{"action":"stats","contains":"TASK-"}` | Matching count, earliest and latest creation timestamps when available, counts with expiry, agent and run IDs |
| `list`, `get_all` | `{"action":"list","limit":10,"offset":0}` | Matching records sorted by ID |
| `duplicates` | `{"action":"duplicates","show_expired":true}` | Groups of identical normalized text, extra copies and paged members with group numbers and IDs |
| `search` | `{"action":"search","query":"build","threshold":0.3,"limit":8}` | Ranked candidates, always partial |
| `get` | `{"action":"get","memory_id":"m1"}` | Current scoped record |
| `history` | `{"action":"history","memory_id":"m1","limit":5}` | Stored changes with event, previous text, replacement and timestamps when available |
| `update` | `{"action":"update","memory_id":"m1","content":"Use pnpm."}` | Replaces the text and returns `updatedId` |
| `add` | `{"action":"add","content":"Use pnpm."}` | Saves a durable fact |
| `delete` | `{"action":"delete","memory_id":"m1"}` | Removes an individual memory |

### Scope and coverage

The session supplies the user and optional agent. Platform reads their union. Embedded and self-hosted reads require all configured IDs. `get`, `history` and `update` verify ownership on the current record before proceeding. History therefore requires a readable current record and a backend that captured history. Only selected event fields are returned. Read the current record before editing and verify it after an uncertain write.

`list`, `get_all`, `stats` and `duplicates` accept `contains` (case-sensitive text), `run_id`, `metadata` (exact string values up to 256 characters on `category`, `issue_id`, `project_id`, `source`), `show_expired` (default false), `created_after` (inclusive) and `created_before` (exclusive). Use YYYY-MM-DD or ISO timestamps with a time zone. Entries without a valid creation date cannot match a creation interval. The scan includes expired rows before applying visibility and filters. Duplicate grouping uses NFC, lowercase and collapsed whitespace within the visible selection. Similar meanings and outdated business facts require separate review. This preview never authorizes a delete.

`search` accepts the same filters except the creation interval, plus `threshold` from 0 through 1 and `limit` from 1 through 100. Without a limit, the tool uses configured `topK` and the command uses 10. Embedded and REST pass substring filters to the store. Platform filters substrings on the ranked candidates. The plugin reapplies the limit, expiry and matching filters locally, including the threshold when scores are available. Backend filter support varies. Use `stats` for counts.

| Backend | Scan coverage |
| --- | --- |
| Platform | Reads pages of 200, checks count consistency, and refuses scans over 10,000 rows or 50 pages. |
| Embedded | Requests one extra record and inspects at most 10,000. The default SQLite store supports complete scans below that boundary. Other stores report unverified coverage. |
| Self-hosted | Reads one scoped REST window. At 1,000 rows, `complete` is false and `reason` is `self_hosted_list_limit`. No global entity query or direct database access is used. |

Check `complete` before claiming a total. `scanned` counts source rows and `matched` counts rows passing the filters in that scan. On partial scans `total` is null and statistics and duplicate groups cover only those rows. `groups` counts repeated groups and `duplicatesFound` counts extra copies. Per-page `returnedCount` can be smaller than `limit` to fit the output budget. Pass `nextOffset` back as `offset` with the same filters until it is null. This ends the available window only. List, duplicate member and history pages default to 20 rows and accept 1–100. Each call reads fresh data, so concurrent changes can shift offsets. History reads are limited to 10,000 events. Platform and self-hosted reads reject individual record and history responses over 1 MiB and list or search responses over 16 MiB. A session change discards pending inspection results.

In Roam, updates share the deletion lock from ownership verification until the write settles. A cancelled Embedded SDK call can keep running. Wait for it to finish before retrying the same read or editing the record again. Read the current value before retrying an update with an unknown outcome.

Platform writes are asynchronous: `mem0_memory` add and `/mem0 add` report that the write was accepted and is processing in the background. This does not confirm extraction has completed; memories may not be searchable yet, so do not retry an accepted write. Synchronous backends report returned memories or an explicitly empty extraction result; both legacy result arrays and `{ results: [...] }` envelopes are supported, including memory text in `data.memory`. Explicit `FAILED` statuses are reported as write failures. A response without an extraction result or a pending status is reported as an unknown write outcome.

## Commands

```
/mem0 status          # Show current status
/mem0 search <query>  # Semantic search
/mem0 search --json {"query":"build","threshold":0.3,"limit":8}
/mem0 profile         # Alias for get_all
/mem0 get_all
/mem0 stats {"contains":"TASK-"}
/mem0 list {"limit":10,"offset":0,"metadata":{"category":"work"}}
/mem0 duplicates      # Read-only groups, optional JSON filters
/mem0 get <id>
/mem0 history <id> {"limit":5}
/mem0 update <id> <replacement text>
/mem0 add <text>      # Store a memory manually
/mem0 dedup           # Preview exact duplicates in the current scope
/mem0 dedup --apply   # Confirm and remove exact duplicates
/mem0 delete <id>     # Remove a memory by id
```

## Relationship with pi-memory

`pi-memory-mem0` and `pi-memory` run **independently in parallel** as separate extensions:

- `pi-memory`: Curated memory — the agent explicitly manages memories via the `memory_add` / `memory_replace` / `memory_remove` / `memory_read` tools, local `.md` files, hard char limits
- `pi-memory-mem0`: Semantic memory — automatic extraction/storage and semantic recall (passive), plus the `mem0_memory` tool for agent-driven semantic lookup (active); no capacity limits

They do not interfere with each other, and their tool names do not collide. `pi-memory-mem0` injects recalled text as a custom user-channel message (never the system prompt); `pi-memory` injects its own context separately.

## Dedup API

Normal Mem0 writes use inference, so Mem0's own duplicate and conflict handling remains the primary protection. The package also exports a standalone maintenance function for previewing or removing legacy exact duplicates:

```ts
import { dedupMemories } from "@amaster.ai/pi-memory-mem0/dedup";

const result = await dedupMemories({
  userId: "my-user",
  agentId: "my-agent",
  config: { mode: "platform", apiKey: "..." },
  dryRun: true,
});
// result: { total: 42, duplicatesFound: 3, duplicatesRemoved: 0, deleteFailures: 0 }
```

Dedup normalizes entries using Unicode NFC, case-insensitive comparison, and collapsed whitespace, then keeps the newest exact match. Platform user and agent entity scopes are processed independently; embedded and self-hosted modes use the exact `userId` + `agentId` scope. Platform and embedded scopes are limited to 10,000 memories; self-hosted dedup requests the server maximum of 1,000 and fails closed when that limit is reached, so it only applies to scopes proven to contain at most 999 memories. Invalid or repeated IDs, empty memory content, missing, invalid, or tied timestamps, incomplete pagination, inconsistent Platform counts, and cancellation all fail closed; individual deletion failures are reported, and no automatic background cleanup is installed.

## Structured results (Pi 0.99+)

`mem0_memory` declares `outputSchema`. Search and list return `{ memories, total, complete, truncated }` with complete IDs, credential-redacted memory text, and available scores/timestamps. Delete returns `{ deletedId, truncated }`. Add exposes `writeStatus: "saved" | "pending" | "unknown" | "empty"`; pending/unknown results do not authorize retrying the write. Returned memory text is untrusted data, just as in the readable result. Failures return `{ error: { code, message }, truncated }` and set `isError: true`. See the [tool error migration guide](../../README.md#tool-error-migration) for existing scripts and older Pi versions.

```javascript
const result = await tools.mem0_memory({ action: "search", query: "project language" });
if (result.error) throw new Error(result.error.message);
text(result.memories.filter(m => (m.score ?? 1) >= 0.7).map(m => ({ id: m.id, memory: m.memory })));
```

**Migration for existing callers.** `get_all` and `/mem0 profile` now return the first bounded page by default. Follow `nextOffset` to continue. Code that previously used `total` as the length of a search result or a partial listing should use `memories.length` for output length and check for a null total. `truncated` describes the output budget independently of source coverage.

Structured output is limited to 12 KiB and top-level lists to 100 complete records. `truncated: true` indicates omitted records; `total` retains the original count where available. Oversized records with an `id` retain that complete ID and small scalar metadata, omit large fields, and carry `truncated: true` both on the record and envelope; callers must check that flag before reusing content for an update. Oversized results without a record ID return a typed output-limit error instead of clipped paths or content. A write may already have completed when that happens: inspect saved state before retrying. Readable text and renderer details are independently bounded.

Automatic recall still waits for matching memories before the model starts, with the existing 3-second wait budget. Timeout, replacement, caller cancellation, and session shutdown cancel the wait and abort searches on Platform and self-hosted backends. The embedded SDK cannot stop an underlying search, so automatic recall permits only one in-flight embedded search per extension instance, including across session transitions and skips new recalls until it settles; late results are not injected into another prompt. Skipped searches do not consume the session recall allowance or write its session marker. In embedded mode, timed-out, cancelled, or failed recalls also leave the session allowance available for a later prompt; a completed search consumes it even when no memories match.

On Roam, each capture configuration has a separate outbox in the conversation. For embedded capture using the Work model registry, changing the extraction or embedding endpoint or API selects a separate outbox after restart. Switching back restores its pending turns. Rotating a registry key alone keeps the same outbox. Older embedded snapshots without a recorded registry destination are not replayed automatically. Review the original conversation before manually resubmitting those turns. Previously overwritten turns cannot be recovered from the outbox.

Automatic capture uses a bounded outbox persisted as redacted custom Pi session entries before sending. It keeps up to 16 turns of at most 64,000 combined characters, sends one write at a time, and warns when a new capture exceeds either limit; the original conversation remains in session history. Background writes default to a 120-second budget, configurable through `requestTimeoutMs`, and are cancelled at session shutdown. A slow uncancellable embedded extraction continues holding its single-flight slot after that budget; a confirmed late success drains the next queued turn instead of pausing capture. Embedded writes cannot be stopped, so their raw operations remain single-flight across session transitions without blocking shutdown. Unconfirmed writes remain in the originating session and replay when that session is resumed with the same backend configuration and identity, using their original observation dates on Platform and embedded backends. Self-hosted OSS lacks an observation-date API: new same-UTC-day turns use its normal current-date API, while restored or cross-day turns are visibly archived for manual recovery rather than sent with a false date. Pi CLI references the original session entry and turn indices. Roam saves the redacted turns and observation times in the deferred archive before replacing the outbox snapshot. Direct dated writes remain unsupported. An ambiguous failure pauses capture until resume; replay is at least once and can duplicate a write that the server accepted before cancellation. Starting a different session does not replay another session’s outbox.

### Failure diagnostics

Failed recall produces a bounded “Memory recall unavailable” context notice, distinct from a successful search with no matches. Failed embedded warmup remains eligible for a later recall. Self-hosted transport failures retain safe error categories; invalid JSON is reported separately.

## Pi Roam

```sh
pi-roam plugin install npm:@amaster.ai/pi-memory-mem0
pi-roam plugin list
```

Grant **Work** on the selected machine (local or remote). It needs Node.js 24+ on PATH as `node`. Settings, files and subprocesses use that machine. Pi CLI is optional.

Pass the command text after `/mem0` as `args` to `pi_memory_mem0__tools__mem0`, or send the action object to `pi_memory_mem0__tools__mem0_memory`. For example, `{ "args": "stats" }` and `{ "action": "stats" }` inspect the same scope. Both Roam deletion tools look up the requested ID directly. The returned ID and ownership must match the configured scope. Platform accepts the user or agent entity. Embedded and self-hosted modes require every configured filter. A missing or unverifiable record is refused. Individual lookups do not require a full scan.

Use `dedup --apply` for an admin approval in Roam. Only the reviewed batch can be deleted. After approval, Roam checks every candidate against the same `mem0_memory` delete policies as an individual deletion. It then rereads the records and verifies that each approved duplicate still matches the same surviving record and normalized text. If any check fails, no memories in the batch are deleted. Roam sessions sharing a Pi home reject overlapping Mem0 deletions from the final scope check through the last delete. Preview and approval do not hold the lock.

A timed-out delete may still take effect on the server. Before sending a delete, Roam creates empty marker files named by the hashes of the target IDs in `roam/pi-memory-mem0/deletions/` under the Pi home. It clears this attempt’s markers once it knows the result. A timeout or worker interruption can leave a marker even if the server never received the request. Dedup refuses a batch that would keep a marked record as the only copy. Check the backend before retrying. After a forced process exit, allow 10 seconds for the deletion lock to expire. Once the record disappears, a new preview can select a different survivor. If the record remains, review those duplicates manually.

Mem0 deletes records individually. Avoid concurrent changes through Pi CLI, other Pi homes or external clients during cleanup. If the worker restarts while waiting, request a fresh preview and approval.

Recall and automatic capture use the selected machine’s configuration. Session recall markers and pending capture records persist across worker restarts in `roam/pi-memory-mem0/sessions.sqlite` under the Pi home. For self-hosted capture, the `deferred` table holds the redacted turns for manual recovery because the active snapshot is replaced after archiving. CLI branch navigation is unavailable.

When `toolEnabled` is false, the Roam command tool accepts only `status`. Use the Pi CLI slash command for manual maintenance while model access is disabled. Automatic capture and recall follow their own settings.

For both Platform and embedded OSS modes, install `mem0ai` on the selected machine with `npm install --prefix "$HOME/.pi/roam-packages" mem0ai@3.3.1`.

For embedded Qdrant, install its optional client in the same directory on the Work machine, including when Work runs remotely. Use `npm install --prefix "$HOME/.pi/roam-packages" mem0ai@3.3.1 "@qdrant/js-client-rest@~1.18.0"`. The SDK uses `client.search()`, which was removed in 1.19.

With `useRegistryKeys` enabled (the default), embedded Mem0 reads provider settings from the selected Work machine’s Pi config directory. Set `providers.<name>.baseUrl`, `api` and `apiKey` in `models.json`. A stored `api_key` entry in `auth.json` takes precedence. Use `$NAME` or `${NAME}` to reference a Work environment variable. An explicit key bypasses registry lookup for that role. With a registry key, a role’s explicit `baseURL` takes precedence over the registry URL on the same origin. For a different origin or an explicit URL without a registered origin, configure a dedicated key in that role. If a registry read fails, repair the file and retry in the same conversation. Restart the worker after changing credentials on an initialized client.

For embedded DeepSeek and OpenAI, pending turns are isolated by the effective endpoints, including the `DEEPSEEK_API_BASE` and `OPENAI_BASE_URL` fallbacks. Switching back to the original endpoint resumes its pending turns. Older snapshots without a verifiable fallback endpoint are not automatically replayed.

Roam does not forward server credentials to Work. CLI-only dynamic providers, OAuth sessions and shell-command key sources are unavailable to embedded Mem0. Configure an equivalent provider on Work or use the self-hosted backend.

# Pi Security

![pi-security preview](https://raw.githubusercontent.com/TGYD-helige/pi/master/packages/pi-security/preview.png)

`@amaster.ai/pi-security` provides a sandbox-aware security policy engine and a Pi extension entry point.

The core engine classifies tool calls into resources (files, shell commands, network access), assesses risk, and applies profile rules to decide whether a call is allowed, denied, or requires human approval. Profiles are built from two orthogonal axes — **sandbox** (what tools are exposed) and **approval** (when to ask the user) — inspired by Codex.

## Pi extension

Install the extension entry point `@amaster.ai/pi-security/extension` and load the `pi-security` settings key through Pi `SettingsManager`:

```json
{
  "pi-security": {
    "enabled": true,
    "profile": "default",
    "approvals": {
      "allowSessionGrants": true
    }
  }
}
```

### Persistent audit log (optional)

Set `auditFile` under `pi-security` to append one redacted JSON line per authorization decision (allow, deny, or an `ask` resolved to a final decision). When `auditFile` is omitted, no audit file is created and in-memory behavior is unchanged.

```json
{
  "pi-security": {
    "profile": "default",
    "auditFile": "~/.pi/agent/audit/security.jsonl",
    "auditMaxBytes": 5242880,
    "auditMaxFiles": 3
  }
}
```

- `auditFile`: absolute path or `~/` path. Empty, relative, or otherwise invalid values are reported as configuration errors and block authorization (fail-closed) instead of silently disabling the configured audit.
- `auditMaxBytes`: positive integer, default 5 MiB. Before appending, the current file is rotated to `.1` (shifting up to `auditMaxFiles` retained files and deleting older ones) when the next record would exceed the limit. A single record larger than the limit is still written as one complete JSON line and does not trigger a rotation loop.
- `auditMaxFiles`: positive integer, default 3. The current file plus `.1`…`.auditMaxFiles` are retained.
- Files are created with mode `0600` and parent directories with restricted permissions; startup never truncates an existing file. Size checks, rotation, and append are serialized with a cross-process lock file (`.lock`), so concurrent writers cannot overwrite rotated history or interleave partial lines; stale locks from dead processes are recovered, and lock timeouts fail closed.
- Credential redaction covers any `Authorization` scheme (`Basic`, `Digest`, `Token`, `Bearer`, etc.), single/double/JSON-quoted and escaped assignments, URL credentials, common token prefixes, and private key blocks across decision reasons, risk reasons, and non-secret resource targets.
- On write/rotation/permission/lock failure, the tool call is blocked with a visible, non-sensitive error; later calls resume logging once storage is writable.

Record format (`schemaVersion: 1`) includes `createdAt`, `sessionId`, `conversationId`, optional `traceId`, `toolCallId`, `toolName`, `decision` (`kind` and bounded `reason`), `risk` (`level`, bounded `reasons`), `matchedRuleIds`, optional `approvalId`, and sanitized `resources` (`kind`, `operation`, `scope`, `sensitivity`, optional redacted/truncated target). Raw `bash` commands, full tool arguments, prompts/messages, file contents, and secrets are never persisted: shell resources omit targets, `secret`/`credential` resources omit targets, and other target summaries are credential-redacted and bounded to 200 characters. The in-memory ring buffer and `/pi-security-audit` stay per-session; `/pi-security-status` reports persistent audit status; `session_shutdown` does not delete the audit file.

The extension listens to Pi `tool_call` and `user_bash` events. It does not register an LLM-callable tool that can bypass policy. Human approvals are requested through Pi UI primitives when UI is available; non-interactive contexts fail closed when a rule requires approval.

## Built-in profiles

Profiles are derived from a `sandbox` × `approval` matrix. Pick one as a starting point and override either axis in your own profiles.

| Profile        | Sandbox            | Approval     | Use case                                                |
|----------------|--------------------|--------------|---------------------------------------------------------|
| `read-only`    | `read-only`        | `never`      | Read-only inspection, no modifications                  |
| `default`      | `workspace-write`  | `on-request` | Workspace edits with approval for writes (recommended)  |
| `auto`         | `workspace-write`  | `on-failure` | Autonomous edits, only ask when risk is high            |
| `full-access`  | `full-access`      | `never`      | Trusted automation, no gating (use with care)           |

### Sandbox modes

| Mode               | Allowed tools                                  | Denied tools          |
|--------------------|------------------------------------------------|-----------------------|
| `read-only`        | `read`, `ls`, `find`, `grep`                   | `write`, `edit`, `bash` |
| `workspace-write`  | `read`, `ls`, `find`, `grep`, `write`, `edit`, `bash` | —                     |
| `full-access`      | `*` (all tools)                                | —                     |

Tool names align with the pi-coding-agent built-in tools: `bash`, `read`, `write`, `edit`, `ls`, `find`, `grep`.

### Approval modes

| Mode          | Behavior                                                                  |
|---------------|---------------------------------------------------------------------------|
| `never`       | No approval prompts (deny rules still apply, e.g. for secrets).           |
| `on-failure`  | Ask only on high/critical risk operations.                                |
| `on-request`  | Ask on workspace writes/deletes (in addition to high-risk ops).           |
| `untrusted`   | Ask on workspace writes plus high-risk ops; default decision is also ask. |

Baseline secret protection (denying `.ssh/`, `.env`, `*.pem`, `*.key`, etc.) is always enabled for the file tools (`read`, `ls`, `find`, `grep`, `write`, `edit`), regardless of profile. `bash` commands are not checked for the paths they reference, so a shell command can still read these files; use the `read-only` mode (which denies `bash`) or an OS-level sandbox when shell access to secrets must be prevented.

## Custom profiles

Profiles can be defined in three places. Higher-priority sources override lower-priority ones with the same name:

1. **Trusted project**: `<cwd>/.pi/policy/<name>.json` (highest priority when project trust is accepted)
2. **Agent**: `<agentDir>/policy/<name>.json`
3. **User**: `~/.pi/agent/policy/<name>.json`
4. **Settings**: under `pi-security.security.profiles` in `pi.json`

Each JSON file defines a single profile; the filename (without `.json`) is the profile name. Project policies are ignored when project trust is declined or unavailable.

### JSON config examples

Ready-to-copy samples live under [`examples/`](./examples) and are exercised by the test suite:

- [`examples/reviewer.json`](./examples/reviewer.json) — a project-level file policy. For a trusted project, drop it into `<project>/.pi/policy/reviewer.json`. Starts from `read-only`, opens to `workspace-write`, asks on `bash`, denies external network.
- [`examples/auto-review.settings.json`](./examples/auto-review.settings.json) — a `pi.json` snippet that defines a custom `auto-review` profile inline. Extends `default` and asks before package-manager installs (`npm/pnpm/yarn/pip install|add`) via `argsRegex`.

### Profile schema

```ts
type SecurityProfileConfig = {
  extends?: string;                   // built-in profile name or another custom profile
  sandbox?: 'read-only' | 'workspace-write' | 'full-access';
  approval?: 'never' | 'on-failure' | 'on-request' | 'untrusted';
  rules?: SecurityRule[];             // appended after parent rules
  defaultDecision?: SecurityDecision; // overrides parent default for unmatched tools
};
```

### Rule schema

Rules are evaluated in priority order (descending); the first match wins.

```ts
type SecurityRule = {
  id: string;
  priority?: number;                  // default 300 for user rules
  tools?: string[];                   // tool name patterns ('*', 'mcp_*', 'bash')
  sources?: ToolSource[];             // 'builtin' | 'mcp' | 'runtime'
  triggers?: Array<'user' | 'agent' | 'scheduler'>;
  senderTrusts?: Array<'owner' | 'trusted' | 'untrusted'>;
  args?: Record<string, string>;      // exact/glob match against args
  argsRegex?: Record<string, string>; // regex match against args
  resources?: ('file' | 'shell' | 'network')[];
  operations?: ('read' | 'write' | 'execute' | 'delete' | 'connect' | 'search')[];
  scopes?: ('workspace' | 'home' | 'system' | 'external' | 'unknown')[];
  sensitivity?: ('normal' | 'source' | 'config' | 'secret' | 'credential')[];
  risk?: ('low' | 'medium' | 'high' | 'critical')[];
  decision: { kind: 'allow' } | { kind: 'deny'; reason: string } | { kind: 'ask'; reason: string; prompt?: string };
};
```

## Commands

- `/pi-security-status` shows the active profile, audit count, and in-session grants.
- `/pi-security-audit [limit]` shows recent authorization decisions without raw sensitive output.
- `/pi-security-reset` clears in-session approval grants.

## Trust model

This module is an execution gate, not a filesystem sandbox by itself. Deny and approval decisions are enforceable because they run before Pi tool execution; sandbox enforcement still depends on the runtime that executes the tool.

Sensitive paths such as SSH keys, `.env`, credentials, tokens, private keys, and `secrets/` directories are denied by baseline policy for file tools across all profiles. Shell commands are assessed as commands, not parsed for file paths, so this baseline does not stop `bash` from reading those paths. Audit entries include tool names, resource summaries, risk level, and decision metadata, but they should not include plaintext secrets.

The extension refreshes inline settings and file policies asynchronously for each authorization decision, rechecks trust after awaited reads, and clears session grants when effective configuration or trust changes. Policy changes, deletion, and project trust changes apply to the next decision; authorization profiles are not held in a TTL cache. Policy loading accepts at most 128 JSON files, 128 KiB per file, 2 MiB combined, and 1,024 directory entries across layers. Settings files are limited to 1 MiB each. Limits, malformed configuration, and read errors block authorization with a visible error instead of dropping policy.

Configuration refresh has one 5-second deadline covering queue waits, settings, policies, and trust-triggered reloads, and accepts caller cancellation. Concurrent callers with the same authority scope admitted before a read starts share that fresh read, each with independent cancellation and deadline. Callers arriving after the read starts require a new refresh. Native filesystem operations that cannot be stopped remain tracked until they settle; subsequent reads wait within their own budget, preventing repeated stalled I/O without caching authorization snapshots. Timeout or cancellation blocks execution, removes waiting listeners, and prevents late reads from publishing configuration or starting further I/O.

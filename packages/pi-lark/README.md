# @amaster.ai/pi-lark

![pi-lark preview](https://raw.githubusercontent.com/TGYD-helige/pi/master/packages/pi-lark/preview.png)

Pi extension for [Lark/Feishu](https://www.feishu.cn/) workspace — calendar, docs, drive, sheets, tasks, mail and more via [lark-cli](https://github.com/larksuite/cli).

## Features

- Uses `lark-cli` from `PATH` first and auto-installs a local copy if needed
- Initializes credentials from pi settings (non-interactive)
- Injects lark-cli skills into the agent session (calendar, IM, docs, drive, sheets, tasks, mail, wiki, etc.)

## Configuration

Add to `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json`:

Project settings are loaded only after project trust is accepted. For environment-backed credentials, use user or agent settings because project settings do not expand `${ENV_VAR}`.

```json
{
  "pi-lark": {
    "appId": "cli_xxx",
    "appSecret": "your_app_secret",
    "domain": "feishu"
  }
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `appId` | Yes | App ID from [Feishu Open Platform](https://open.feishu.cn/) |
| `appSecret` | Yes | App Secret |
| `domain` | No | `"feishu"` (default) or `"lark"` (international) |

Both hosts select and update the matching app in the machine’s lark-cli config and preserve existing users, other apps and unrelated fields. An unreadable or malformed file is left untouched. Repair the file before restarting the session.

### Shared profiles and rollback

The default app belongs to the lark-cli configuration directory. Starting or restarting another session can switch that default for commands from an earlier session. Skills do not pin the app. When sessions use different apps, give each app a separate `LARKSUITE_CLI_CONFIG_DIR` in the environment of both the extension and its lark-cli commands. Keep credentials and sign-in data private to that environment.

Before downgrading, stop the sessions and securely back up `config.json` (the target file if it is a symlink). Older pi-lark versions can replace the file with one app and an empty users list. Use a separate directory for the older version. If an older version overwrites a shared file, stop it and restore the backup with restricted permissions, or configure each app and sign in again. Upgrading alone cannot restore deleted records.

## Skills Provided

27 skills from lark-cli covering:

- `lark-calendar` — Events, agenda, free/busy, room booking
- `lark-im` — Messages, group chats, search
- `lark-doc` — Create, read, update documents
- `lark-drive` — Upload, download, manage files
- `lark-sheets` — Spreadsheet CRUD
- `lark-base` — Tables, records, views, dashboards
- `lark-task` — Tasks, subtasks, reminders
- `lark-mail` — Email send, read, search
- `lark-wiki` — Knowledge spaces and nodes
- `lark-contact` — User search, profiles
- And more...

## CLI Reference

- Repository: https://github.com/larksuite/cli
- Install: `npm install -g @larksuite/cli`
- Docs: https://github.com/larksuite/cli#readme

## Pi Roam

On the Pi Roam 1.12 server, register the package directory shown by `pi list` using `pi-roam plugin install /path/to/@amaster.ai/pi-lark`, then run `pi-roam apply`. To install without Pi CLI, run:

```sh
npm install --prefix "$HOME/.pi/roam-packages" @amaster.ai/pi-lark
pi-roam plugin install "$HOME/.pi/roam-packages/node_modules/@amaster.ai/pi-lark"
pi-roam apply
```

Grant Work on the selected machine (local or remote). It needs Node.js 24+ on PATH as `node`. Settings, files and subprocesses use that machine. Pi CLI is optional.

The session initializes lark-cli with machine settings and includes discovered skill names, descriptions and paths in the request. Complete interactive sign-in on that machine. There is no native Roam skill picker.

# P4Deck Plugin SDK & Market Index Reference

## 1. `window.p4deck` Host Bridge API

### `context` (Requires `"context:read"`)
- `await window.p4deck.context.get()`
  Returns `{ server, user, client, cwd, stream, mode, p4Version, contextGeneration, theme: "dark" | "light", locale }`.
- `window.p4deck.context.onChanged((ctx) => void)`
  Fires when the active P4 profile, workspace, or theme changes.

### `selection` (Requires `"selection:read"`)
- `await window.p4deck.selection.getTarget()`
  Returns `{ kind: "changelist" | "file" | "none", changeId: number | null, changelist?: ChangelistSummary, depotPath?: string, locked: boolean }`.
- `window.p4deck.selection.onTargetChanged((target) => void)`
  Fires in real time (`<16ms`) when the user clicks a changelist row in `Submitted` / `Pending` or a file in `Files` (unless `Lock Target` is active).
- `await window.p4deck.selection.setLocked(locked: boolean)`

### `cache` (Requires `"cache:read"`)
- `await window.p4deck.cache.getSnapshot(domain)`
  `domain`: `"pending" | "submitted" | "workspaces" | "streams" | "streamGraph" | "branchMappings"`.
  Reads directly from P4Deck's in-memory/IndexedDB `appCache` with 0ms latency.

### `p4` (Requires `"p4:read"`)
- `await window.p4deck.p4.describe(changeId: number)`
- `await window.p4deck.p4.queryTagged(subcommand: string, args: string[])`
  - **Allowed `subcommand` values**: `describe`, `changes`, `fstat`, `filelog`, `integrated`, `interchanges`, `streams`, `branches`, `where`, `files`, `print`, `fixes`, `jobs`, `info`.
  - **Blocked arguments**: `-i` and `\0` are rejected.
  - **Execution**: Runs via `P4Runner` with `-ztag -Mj` under a dedicated 2-permit plugin semaphore and `CredentialRedactor`.
  - **Returns**: `{ subcommand, records: Record<string, unknown>[], warnings: string[], operationId: string }`.

### `siteBridge` & `net` & `storage`
- `await window.p4deck.siteBridge.openAuth(site?: string)` (Requires `"siteBridge:https://<host>"`)
  Opens a Tauri `WebviewWindow` sharing the app's WebView2 profile so the user can complete corporate SSO login.
- `await window.p4deck.siteBridge.invoke(site: string, service: string, method: string, params?: unknown)`
  Executes same-origin API probes in the background `WebviewWindow` and returns `{ ok, status, data, error }`.
  When `error === "authExpired"`, fall back to `window.p4deck.storage.get("snapshot:" + key)` and prompt the user to refresh their session.
- `await window.p4deck.net.fetch(url: string, options?: { method?: string; headers?: Record<string, string>; body?: string })` (Requires `"net:https://<host>/*"`)
- `await window.p4deck.storage.get(key: string)` / `await window.p4deck.storage.set(key: string, value: unknown)` (Requires `"storage:local"`)

### `commands`
- `await window.p4deck.commands.inspectChangelist(changeId: number)` — Opens P4Deck's native Change Details dialog.
- `await window.p4deck.commands.openDiff({ depotPath, revision, previousRevision })` — Opens P4Deck's native Diff tab.
- `await window.p4deck.commands.copyText(text: string)` — Writes text to the system clipboard.
- `await window.p4deck.commands.openExternalUrl(url: string)` — Opens an `https://` URL.

---

## 2. Custom Plugin Market Index (`format: 1`)

Host a static `index.json` file alongside `.zip` plugin archives (up to 512 files / 64 MiB uncompressed per archive):

```json
{
  "format": 1,
  "title": {
    "en": "Team Plugin Market",
    "zh-CN": "项目组插件市场",
    "en-US": "Team Plugin Market"
  },
  "description": {
    "en": "Custom P4Deck plugins for our project.",
    "zh-CN": "项目组自研 P4Deck 扩展插件源。",
    "en-US": "Custom P4Deck plugins for our project."
  },
  "metadata": {
    "categories": {
      "branch": { "title": { "en": "Branch & CI", "zh-CN": "分支与流水线", "en-US": "Branch & CI" } }
    },
    "labels": {
      "verified": { "title": { "en": "Verified", "zh-CN": "项目组维护", "en-US": "Verified" } }
    },
    "sortKeys": {}
  },
  "plugins": [
    {
      "id": "dev.example.team.tool",
      "name": "p4deck-plugin-example",
      "title": { "en": "Example Tool", "zh-CN": "示例扩展工具", "en-US": "Example Tool" },
      "description": { "en": "Short description.", "zh-CN": "简短功能描述。", "en-US": "Short description." },
      "author": "@team",
      "metadata": {
        "category": "branch",
        "keywords": ["branch", "ci"],
        "labels": ["verified"]
      },
      "versions": [
        {
          "version": "1.0.0",
          "publishTimestamp": 1766570000,
          "engines": { "p4deck": ">=0.1.18" },
          "source": {
            "type": "archive",
            "url": "https://plugins.example.internal/p4deck-plugin-example-1.0.0.zip"
          }
        }
      ]
    }
  ]
}
```

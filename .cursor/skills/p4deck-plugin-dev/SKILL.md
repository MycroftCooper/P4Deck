---
name: p4deck-plugin-dev
description: Build, migrate, validate, and package extension plugins and custom MarketIndex (format 1) catalogs for P4Deck. Use when creating a new P4Deck plugin, migrating an external Perforce/CI/asset tool into P4Deck, using the window.p4deck SDK, or setting up a team plugin market index.json.
---

# P4Deck Plugin Development

## Critical Repository Rule

- **Keep company/project-specific plugins OUTSIDE the P4Deck repository**: Never place plugins containing internal company URLs, project codenames, or proprietary rules inside the `P4Deck` git tree. Create them in an external sibling directory (e.g. `../p4deck-plugin-<name>`) and load them via P4Deck's **Extensions & Plugins (`扩展插件`)** page or a custom market `index.json`.

## Development Workflow

Copy this checklist and track progress:

```text
Task Progress:
- [ ] Step 1: Scaffold external plugin directory (`package.json`, `README.md`, `ui/index.html`, `ui/styles.css`, `ui/app.js`)
- [ ] Step 2: Declare permissions, activation rules, and panel/menu contributions in `package.json#p4deck`
- [ ] Step 3: Implement UI and wire `window.p4deck` SDK (`context`, `selection`, `cache`, `p4`, `siteBridge`, `net`, `storage`, `commands`)
- [ ] Step 4: Validate with `node scripts/check-plugin.mjs <plugin-dir>`
- [ ] Step 5: (Optional) Package `.zip` archive and generate `market/index.json` (format 1)
```

---

## Step 1: Plugin Directory Layout

```text
p4deck-plugin-example/
├── package.json        # Contains "p4deck" manifest block
├── README.md           # Rendered in P4Deck's plugin detail view
├── selftest.mjs        # Offline self-test script
├── market/             # Optional team market index & zip archive
│   └── index.json
└── ui/
    ├── index.html      # Panel entry (relative CSS/JS are auto-inlined by host)
    ├── styles.css      # Uses --p4deck-* theme variables
    └── app.js          # Consumes window.p4deck SDK
```

## Step 2: `package.json` Manifest Template

```json
{
  "name": "p4deck-plugin-example",
  "version": "1.0.0",
  "private": true,
  "p4deck": {
    "id": "dev.example.team.tool",
    "name": {
      "zh-CN": "示例扩展工具",
      "en-US": "Example Extension Tool"
    },
    "version": "1.0.0",
    "author": "@team",
    "description": {
      "zh-CN": "在 P4Deck 内追踪分支状态或检查项目资产。",
      "en-US": "Trace branch status or inspect project assets inside P4Deck."
    },
    "activation": {
      "serverGlob": "*",
      "streamGlob": "//*"
    },
    "permissions": [
      "context:read",
      "selection:read",
      "cache:read",
      "p4:read",
      "storage:local",
      "net:https://*.example.internal/*",
      "siteBridge:https://ci.example.internal"
    ],
    "auth": {
      "label": {
        "zh-CN": "浏览器登录 / 更新会话",
        "en-US": "Browser sign-in / refresh session"
      },
      "urls": ["https://ci.example.internal/login"]
    },
    "contributes": {
      "panels": [
        {
          "id": "main",
          "title": { "zh-CN": "示例工具", "en-US": "Example Tool" },
          "entry": "./ui/index.html",
          "scope": "changelist",
          "singleton": true
        }
      ],
      "contextMenus": [
        {
          "id": "open-from-submitted",
          "slot": "submitted.changelist",
          "title": { "zh-CN": "在示例工具中打开", "en-US": "Open in Example Tool" },
          "panelId": "main"
        }
      ],
      "externalTools": []
    }
  }
}
```

## Step 3: Sandbox & Theme Rules for `ui/`

1. **Theme CSS Variables**: P4Deck automatically injects `:root` variables into the plugin iframe. Always style containers and text with:
   - `var(--p4deck-bg)` (canvas background)
   - `var(--p4deck-panel-bg)` (card/surface background)
   - `var(--p4deck-text)` (primary text)
   - `var(--p4deck-muted)` (secondary text)
   - `var(--p4deck-border)` (borders)
   - `var(--p4deck-accent)` (brand/highlight color)
2. **No `<form>` Submit Reliance**: The plugin runs inside `<iframe sandbox="allow-scripts">` (without `allow-forms` or `allow-same-origin`). Chromium suppresses `<form>` `submit` events inside `sandbox="allow-scripts"`. Always bind `click` on buttons and `keydown` (`e.key === "Enter"`) on inputs directly.
3. **Scrollable Flex Containers**: Set `html, body { min-height: 100%; overflow-x: hidden; overflow-y: auto; }` so narrow split panes (`<780px`) scroll cleanly without overlapping interactive SVG/Canvas nodes.
4. **Relative Asset Confinement**: All `<link rel="stylesheet" href="./...">` and `<script src="./...">` in `ui/index.html` must stay inside the plugin directory without `..` segments.

## Step 4: Validate Immediately

Run the static validator from the P4Deck repository root:

```bash
node scripts/check-plugin.mjs /path/to/p4deck-plugin-example
```

Only proceed when `check-plugin.mjs` outputs `PASS`.

## Additional Resources

- For complete `window.p4deck` SDK signatures, read-only P4 subcommand allowlists, and `MarketIndex (format: 1)` schemas, see [reference.md](reference.md).
- For the full Chinese developer guide, see [../../ForAIDoc/Coder/插件开发与市场接入指南.md](../../ForAIDoc/Coder/插件开发与市场接入指南.md).

#!/usr/bin/env node
// P4Deck 插件开发者 CLI 校验工具（PLG-09）
// 用法: node scripts/check-plugin.mjs <plugin-dir> [more-dirs...]

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const VALID_STATIC_PERMISSIONS = new Set([
  "context:read",
  "selection:read",
  "cache:read",
  "p4:read",
  "storage:local",
  "sidecar:exec",
]);

const VALID_PANEL_SCOPES = new Set(["global", "changelist", "file"]);
const VALID_MENU_SLOTS = new Set([
  "submitted.changelist",
  "pending.changelist",
  "workspace.file",
  "depot.file",
]);

export function isValidPluginId(id) {
  return (
    typeof id === "string" && id.length > 0 && /^[A-Za-z0-9._-]+$/.test(id)
  );
}

export function isSafeRelativePath(rawPath) {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(trimmed)) return false;
  const normalized = trimmed.replace(/\\/g, "/");
  for (const segment of normalized.split("/")) {
    if (segment === "..") return false;
  }
  return true;
}

export function isValidPermission(perm) {
  if (typeof perm !== "string" || !perm.trim()) return false;
  const p = perm.trim();
  if (VALID_STATIC_PERMISSIONS.has(p)) return true;
  if (p.startsWith("net:")) {
    const pattern = p.slice("net:".length).trim();
    return (
      pattern.startsWith("https://") ||
      pattern.startsWith("http://127.0.0.1") ||
      pattern.startsWith("http://localhost")
    );
  }
  if (p.startsWith("siteBridge:")) {
    const origin = p.slice("siteBridge:".length).trim();
    try {
      const url = new URL(origin);
      return url.protocol === "https:" && Boolean(url.hostname);
    } catch {
      return false;
    }
  }
  return false;
}

function hasLocalizedText(val) {
  if (typeof val === "string") return val.trim().length > 0;
  if (val && typeof val === "object") {
    const zh = typeof val["zh-CN"] === "string" ? val["zh-CN"].trim() : "";
    const en = typeof val["en-US"] === "string" ? val["en-US"].trim() : "";
    return zh.length > 0 || en.length > 0;
  }
  return false;
}

function isExternalOrDataUri(uri) {
  const lower = String(uri || "")
    .trim()
    .toLowerCase();
  return (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("//")
  );
}

function resolveConfinedPath(rawRef, baseDir, realPluginDir) {
  const cleanRef = String(rawRef || "")
    .split(/[?#]/)[0]
    .trim();
  if (!isSafeRelativePath(cleanRef)) {
    return {
      ok: false,
      error: `Asset path '${rawRef}' is not a safe relative path (must not contain '..' or leading slash).`,
    };
  }
  const candidatePrimary = path.resolve(baseDir, cleanRef);
  const candidateFallback = path.resolve(realPluginDir, cleanRef);
  const chosen =
    fs.existsSync(candidatePrimary) && fs.statSync(candidatePrimary).isFile()
      ? candidatePrimary
      : fs.existsSync(candidateFallback) &&
          fs.statSync(candidateFallback).isFile()
        ? candidateFallback
        : null;

  if (!chosen) {
    return {
      ok: false,
      error: `Referenced file '${rawRef}' does not exist inside plugin directory.`,
    };
  }

  const realChosen = fs.realpathSync(chosen);
  const relToRoot = path.relative(realPluginDir, realChosen);
  if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
    return {
      ok: false,
      error: `Referenced file '${rawRef}' escapes plugin directory.`,
    };
  }
  return { ok: true, path: realChosen };
}

function inspectHtmlInlineAssets(
  htmlFilePath,
  realPluginDir,
  errors,
  checkedAssets,
) {
  const entryDir = path.dirname(htmlFilePath);
  const html = fs.readFileSync(htmlFilePath, "utf8");

  // 1) 检查 <link rel="stylesheet" href="...">
  const linkTags = html.match(/<link\b[^>]*>/gi) || [];
  for (const tag of linkTags) {
    if (!/\brel\s*=\s*["']stylesheet["']/i.test(tag)) continue;
    const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const href = hrefMatch[1];
    if (isExternalOrDataUri(href)) continue;
    const resolved = resolveConfinedPath(href, entryDir, realPluginDir);
    if (!resolved.ok) {
      errors.push(resolved.error);
    } else {
      checkedAssets.push(
        path.relative(realPluginDir, resolved.path).replace(/\\/g, "/"),
      );
    }
  }

  // 2) 检查 <script src="..."></script>
  const scriptTags = html.match(/<script\b[^>]*>\s*<\/script>/gi) || [];
  for (const tag of scriptTags) {
    const srcMatch = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    if (!srcMatch) continue;
    const src = srcMatch[1];
    if (isExternalOrDataUri(src)) continue;
    const resolved = resolveConfinedPath(src, entryDir, realPluginDir);
    if (!resolved.ok) {
      errors.push(resolved.error);
    } else {
      checkedAssets.push(
        path.relative(realPluginDir, resolved.path).replace(/\\/g, "/"),
      );
    }
  }
}

/**
 * 校验单个插件目录
 * @param {string} targetDir
 */
export function validatePluginDirectory(targetDir) {
  const resolvedDir = path.resolve(targetDir);
  const errors = [];
  const checkedAssets = [];

  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    return {
      ok: false,
      directory: resolvedDir,
      pluginId: null,
      errors: [
        `Plugin directory '${resolvedDir}' does not exist or is not a directory.`,
      ],
      checkedAssets,
    };
  }

  const realPluginDir = fs.realpathSync(resolvedDir);
  const packageJsonPath = path.join(realPluginDir, "package.json");
  const dedicatedManifestPath = path.join(realPluginDir, "p4deck-plugin.json");

  let manifest = null;
  let pkgJson = null;

  if (fs.existsSync(packageJsonPath)) {
    try {
      pkgJson = JSON.parse(
        fs.readFileSync(packageJsonPath, "utf8").replace(/^\uFEFF/, ""),
      );
      if (
        pkgJson &&
        typeof pkgJson.p4deck === "object" &&
        pkgJson.p4deck !== null
      ) {
        manifest = pkgJson.p4deck;
      }
    } catch (err) {
      errors.push(`Invalid JSON in package.json: ${err.message}`);
    }
  }

  if (!manifest && fs.existsSync(dedicatedManifestPath)) {
    try {
      manifest = JSON.parse(
        fs.readFileSync(dedicatedManifestPath, "utf8").replace(/^\uFEFF/, ""),
      );
    } catch (err) {
      errors.push(`Invalid JSON in p4deck-plugin.json: ${err.message}`);
    }
  }

  if (!manifest || typeof manifest !== "object") {
    errors.push(
      "Missing 'p4deck' manifest object in package.json (or p4deck-plugin.json).",
    );
    return {
      ok: false,
      directory: resolvedDir,
      pluginId: null,
      errors,
      checkedAssets,
    };
  }

  const pluginId = typeof manifest.id === "string" ? manifest.id.trim() : "";
  if (!isValidPluginId(pluginId)) {
    errors.push(`Invalid or missing 'p4deck.id': '${manifest.id ?? ""}'.`);
  }

  if (!hasLocalizedText(manifest.name ?? pkgJson?.name)) {
    errors.push(
      "Missing or empty 'p4deck.name' (string or { 'zh-CN', 'en-US' }).",
    );
  }

  const version = String(manifest.version ?? pkgJson?.version ?? "").trim();
  if (!version) {
    errors.push("Missing 'p4deck.version' (or package.json 'version').");
  }

  if (!Array.isArray(manifest.permissions)) {
    errors.push("'p4deck.permissions' must be an array of permission strings.");
  } else {
    for (const perm of manifest.permissions) {
      if (!isValidPermission(perm)) {
        errors.push(`Invalid permission declaration: '${perm}'.`);
      }
    }
  }

  if (manifest.auth !== undefined && manifest.auth !== null) {
    if (typeof manifest.auth !== "object") {
      errors.push("'p4deck.auth' must be an object when provided.");
    } else {
      if (!hasLocalizedText(manifest.auth.label)) {
        errors.push(
          "'p4deck.auth.label' is required when 'auth' is configured.",
        );
      }
      if (
        !Array.isArray(manifest.auth.urls) ||
        manifest.auth.urls.length === 0
      ) {
        errors.push(
          "'p4deck.auth.urls' must be a non-empty array of https:// URLs.",
        );
      } else {
        for (const authUrl of manifest.auth.urls) {
          try {
            const parsed = new URL(String(authUrl));
            if (parsed.protocol !== "https:") {
              errors.push(`Auth URL '${authUrl}' must use https:// scheme.`);
            }
          } catch {
            errors.push(`Invalid auth URL '${authUrl}'.`);
          }
        }
      }
    }
  }

  const contributes =
    manifest.contributes && typeof manifest.contributes === "object"
      ? manifest.contributes
      : {};
  const panels = Array.isArray(contributes.panels) ? contributes.panels : [];
  const contextMenus = Array.isArray(contributes.contextMenus)
    ? contributes.contextMenus
    : [];
  const externalTools = Array.isArray(contributes.externalTools)
    ? contributes.externalTools
    : [];

  if (
    panels.length === 0 &&
    contextMenus.length === 0 &&
    externalTools.length === 0
  ) {
    errors.push(
      "Plugin must contribute at least one panel, contextMenu, or externalTool in 'p4deck.contributes'.",
    );
  }

  const panelIds = new Set();
  for (const panel of panels) {
    if (!panel || typeof panel !== "object") {
      errors.push("Invalid panel entry in 'p4deck.contributes.panels'.");
      continue;
    }
    const pid = typeof panel.id === "string" ? panel.id.trim() : "";
    if (!pid) {
      errors.push("Panel is missing 'id'.");
    } else if (panelIds.has(pid)) {
      errors.push(`Duplicate panel id '${pid}'.`);
    } else {
      panelIds.add(pid);
    }

    if (!hasLocalizedText(panel.title)) {
      errors.push(`Panel '${pid || "<unnamed>"}' is missing 'title'.`);
    }

    if (!VALID_PANEL_SCOPES.has(String(panel.scope || ""))) {
      errors.push(
        `Panel '${pid || "<unnamed>"}' has invalid scope '${panel.scope}'. Expected one of: global, changelist, file.`,
      );
    }

    const entry = typeof panel.entry === "string" ? panel.entry.trim() : "";
    if (!isSafeRelativePath(entry)) {
      errors.push(
        `Panel '${pid || "<unnamed>"}' entry '${panel.entry ?? ""}' is not a safe relative path.`,
      );
    } else {
      const resolvedEntry = resolveConfinedPath(
        entry,
        realPluginDir,
        realPluginDir,
      );
      if (!resolvedEntry.ok) {
        errors.push(`Panel '${pid || "<unnamed>"}': ${resolvedEntry.error}`);
      } else {
        checkedAssets.push(
          path.relative(realPluginDir, resolvedEntry.path).replace(/\\/g, "/"),
        );
        inspectHtmlInlineAssets(
          resolvedEntry.path,
          realPluginDir,
          errors,
          checkedAssets,
        );
      }
    }
  }

  const toolIds = new Set(
    externalTools
      .filter((t) => t && typeof t.id === "string")
      .map((t) => t.id.trim()),
  );

  for (const menu of contextMenus) {
    if (!menu || typeof menu !== "object") {
      errors.push(
        "Invalid contextMenu entry in 'p4deck.contributes.contextMenus'.",
      );
      continue;
    }
    const mid = typeof menu.id === "string" ? menu.id.trim() : "";
    if (!mid) {
      errors.push("Context menu item is missing 'id'.");
    }
    if (!VALID_MENU_SLOTS.has(String(menu.slot || ""))) {
      errors.push(
        `Context menu '${mid || "<unnamed>"}' has invalid slot '${menu.slot}'.`,
      );
    }
    if (!hasLocalizedText(menu.title)) {
      errors.push(`Context menu '${mid || "<unnamed>"}' is missing 'title'.`);
    }
    const refPanel = menu.panelId || menu.action?.panelId || "";
    const refTool = menu.externalToolId || menu.action?.externalToolId || "";
    if (!refPanel && !refTool) {
      errors.push(
        `Context menu '${mid || "<unnamed>"}' must reference either 'panelId' or 'externalToolId'.`,
      );
    }
    if (refPanel && !panelIds.has(refPanel)) {
      errors.push(
        `Context menu '${mid || "<unnamed>"}' references unknown panelId '${refPanel}'.`,
      );
    }
    if (refTool && !toolIds.has(refTool)) {
      errors.push(
        `Context menu '${mid || "<unnamed>"}' references unknown externalToolId '${refTool}'.`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    directory: resolvedDir,
    pluginId,
    version,
    panels: panels.length,
    contextMenus: contextMenus.length,
    permissions: Array.isArray(manifest.permissions)
      ? manifest.permissions.length
      : 0,
    checkedAssets,
    errors,
  };
}

function runCli() {
  const args = process.argv.slice(2);
  const jsonOutput = args.includes("--json");
  const targets = args.filter((arg) => !arg.startsWith("--"));
  if (targets.length === 0) {
    process.stderr.write(
      "Usage: node scripts/check-plugin.mjs <plugin-dir> [--json]\n",
    );
    process.exitCode = 1;
    return;
  }
  const dirsToCheck = targets;

  const results = dirsToCheck.map((dir) => validatePluginDirectory(dir));
  const allOk = results.every((r) => r.ok);

  if (jsonOutput) {
    process.stdout.write(
      `${JSON.stringify({ ok: allOk, results }, null, 2)}\n`,
    );
  } else {
    for (const res of results) {
      if (res.ok) {
        process.stdout.write(
          `PASS ${res.pluginId}@${res.version} (${res.directory}) — panels=${res.panels}, menus=${res.contextMenus}, permissions=${res.permissions}, assets=[${res.checkedAssets.join(", ")}]\n`,
        );
      } else {
        process.stderr.write(`FAIL ${res.directory}\n`);
        for (const err of res.errors) {
          process.stderr.write(`  - ${err}\n`);
        }
      }
    }
  }

  if (!allOk) {
    process.exitCode = 1;
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runCli();
}

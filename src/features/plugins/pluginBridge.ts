import { backend } from "../../infrastructure/backend";
import { appCache } from "../../shared/cache/appCache";
import {
  SNAPSHOT_DOMAINS,
  serverScope,
  workspaceScope,
  type SnapshotDomain,
} from "../../shared/cache/policy";
import type {
  ChangelistSummary,
  LocalizedPluginText,
  RuntimeInfo,
} from "../../shared/contracts";
import { storage } from "../../shared/lib/storage";

export interface PluginHostContext {
  server: string;
  user: string;
  client: string;
  cwd?: string;
  stream?: string;
  mode: RuntimeInfo["mode"];
  p4Version: string;
  contextGeneration: number;
  theme: "dark" | "light";
  locale: string;
}

export interface PluginSelectionTarget {
  kind?: "changelist" | "file" | "none";
  changeId: number | null;
  changelist?: ChangelistSummary | null;
  depotPath?: string | null;
  revision?: number | null;
  locked?: boolean;
}

export interface PluginDiffRequest {
  depotPath: string;
  changeId?: number;
  revision?: number;
  previousRevision?: number;
}

export interface PluginRpcMessage {
  __p4deckPluginRpc: true;
  id: string;
  method: string;
  params?: unknown;
}

export interface PluginReplyMessage {
  __p4deckPluginReply: true;
  id: string;
  result?: unknown;
  error?: string;
}

export interface PluginEventMessage {
  __p4deckPluginEvent: true;
  event: "targetChanged" | "contextChanged";
  payload: unknown;
}

export function localizedPluginText(
  text: LocalizedPluginText | undefined,
  zh: boolean,
): string {
  if (!text) return "";
  return (
    (zh ? text["zh-CN"] : text["en-US"]) || text["zh-CN"] || text["en-US"] || ""
  );
}

export function pluginStorageKey(
  pluginId: string,
  server: string,
  key: string,
): string {
  const safeServer = (server || "default").trim() || "default";
  return `p4deck.plugin.storage.${pluginId}.${safeServer}.${key}`;
}

export function buildPluginHostContext(
  runtime: RuntimeInfo,
  theme: "dark" | "light",
  locale: string,
  stream?: string,
): PluginHostContext {
  return {
    server: runtime.context.server,
    user: runtime.context.user,
    client: runtime.context.client,
    cwd: runtime.context.cwd,
    stream,
    mode: runtime.mode,
    p4Version: runtime.p4Version,
    contextGeneration: runtime.contextGeneration,
    theme,
    locale,
  };
}

export function readPluginCacheSnapshot(
  domain: string,
  runtime?: RuntimeInfo,
): unknown {
  if (!SNAPSHOT_DOMAINS.includes(domain as SnapshotDomain)) {
    return null;
  }
  const entries = appCache.getQueriesData({ queryKey: ["snapshot", domain] });
  if (runtime) {
    const preferredScopes = new Set([
      serverScope(runtime),
      workspaceScope(runtime),
    ]);
    for (const [key, data] of entries) {
      if (
        data !== undefined &&
        Array.isArray(key) &&
        typeof key[2] === "string" &&
        preferredScopes.has(key[2])
      ) {
        return data;
      }
    }
  }
  for (const [, data] of entries) {
    if (data !== undefined) {
      return data;
    }
  }
  return null;
}

function serializeForInlineScript(value: unknown): string {
  return JSON.stringify(value ?? null).replace(/</g, "\\u003c");
}

export function injectBridgeIntoHtml(
  rawHtml: string,
  theme: "dark" | "light",
  locale: string,
  initialContext: unknown,
  initialTarget: unknown,
): string {
  const isDark = theme === "dark";
  const cssVars = isDark
    ? [
        "color-scheme: dark;",
        "--p4deck-bg: #0f141c;",
        "--p4deck-panel-bg: #161d27;",
        "--p4deck-text: #e6edf3;",
        "--p4deck-muted: #8b949e;",
        "--p4deck-border: #2a3441;",
        "--p4deck-accent: #388bfd;",
      ].join(" ")
    : [
        "color-scheme: light;",
        "--p4deck-bg: #f6f8fa;",
        "--p4deck-panel-bg: #ffffff;",
        "--p4deck-text: #1f2328;",
        "--p4deck-muted: #59636e;",
        "--p4deck-border: #d0d7de;",
        "--p4deck-accent: #0969da;",
      ].join(" ");

  const serializedContext = serializeForInlineScript(initialContext);
  const serializedTarget = serializeForInlineScript(initialTarget);
  const serializedTheme = serializeForInlineScript(theme);
  const serializedLocale = serializeForInlineScript(locale);

  const injectedBlock = `<style data-p4deck-theme-vars>:root { ${cssVars} }</style>
<script data-p4deck-bridge>
(function () {
  var currentContext = ${serializedContext};
  var currentTarget = ${serializedTarget};
  var contextListeners = new Set();
  var targetListeners = new Set();
  var pending = new Map();
  var seq = 0;

  if (document && document.documentElement) {
    document.documentElement.setAttribute("data-p4deck-theme", ${serializedTheme});
    document.documentElement.setAttribute("data-p4deck-locale", ${serializedLocale});
  }

  function rpc(method, params) {
    return new Promise(function (resolve, reject) {
      var id = "p4deck-rpc-" + (++seq);
      pending.set(id, { resolve: resolve, reject: reject });
      window.parent.postMessage(
        {
          __p4deckPluginRpc: true,
          id: id,
          method: method,
          params: params === undefined ? {} : params,
        },
        "*"
      );
    });
  }

  window.addEventListener("message", function (event) {
    var data = event && event.data;
    if (!data || typeof data !== "object") return;
    if (data.__p4deckPluginReply && typeof data.id === "string") {
      var entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      if (data.error) {
        entry.reject(new Error(String(data.error)));
      } else {
        entry.resolve(data.result);
      }
      return;
    }
    if (data.__p4deckPluginEvent && typeof data.event === "string") {
      if (data.event === "contextChanged") {
        currentContext = data.payload;
        contextListeners.forEach(function (cb) {
          try {
            cb(currentContext);
          } catch (_err) {}
        });
      } else if (data.event === "targetChanged") {
        currentTarget = data.payload;
        targetListeners.forEach(function (cb) {
          try {
            cb(currentTarget);
          } catch (_err) {}
        });
      }
    }
  });

  window.p4deck = {
    context: {
      get: function () {
        return rpc("context.get", {}).then(function (ctx) {
          if (ctx !== undefined) currentContext = ctx;
          return currentContext;
        });
      },
      onChanged: function (cb) {
        if (typeof cb === "function") {
          contextListeners.add(cb);
          try {
            cb(currentContext);
          } catch (_err) {}
        }
        return function () {
          contextListeners.delete(cb);
        };
      },
    },
    selection: {
      getTarget: function () {
        return rpc("selection.getTarget", {}).then(function (target) {
          if (target !== undefined) currentTarget = target;
          return currentTarget;
        });
      },
      onTargetChanged: function (cb) {
        if (typeof cb === "function") {
          targetListeners.add(cb);
          try {
            cb(currentTarget);
          } catch (_err) {}
        }
        return function () {
          targetListeners.delete(cb);
        };
      },
      setLocked: function (locked) {
        return rpc("selection.setLocked", { locked: Boolean(locked) });
      },
    },
    cache: {
      getSnapshot: function (domain) {
        return rpc("cache.getSnapshot", { domain: domain });
      },
    },
    p4: {
      describe: function (changeId) {
        return rpc("p4.describe", { changeId: changeId });
      },
      queryTagged: function (subcommand, args) {
        return rpc("p4.queryTagged", {
          subcommand: subcommand,
          args: Array.isArray(args) ? args : [],
        });
      },
    },
    siteBridge: {
      invoke: function (site, service, method, params) {
        return rpc("siteBridge.invoke", {
          site: site,
          service: service,
          method: method,
          params: params,
        });
      },
      openAuth: function (site) {
        return rpc("siteBridge.openAuth", { site: site });
      },
    },
    net: {
      fetch: function (url, options) {
        return rpc(
          "net.fetch",
          Object.assign({ url: url }, options && typeof options === "object" ? options : {})
        );
      },
    },
    storage: {
      get: function (key) {
        return rpc("storage.get", { key: key });
      },
      set: function (key, value) {
        return rpc("storage.set", { key: key, value: value });
      },
    },
    commands: {
      inspectChangelist: function (changeId) {
        return rpc("commands.inspectChangelist", { changeId: changeId });
      },
      openDiff: function (req) {
        return rpc("commands.openDiff", req);
      },
      copyText: function (text) {
        return rpc("commands.copyText", { text: text });
      },
      openExternalUrl: function (url) {
        return rpc("commands.openExternalUrl", { url: url });
      },
    },
  };
})();
</script>`;

  if (/<head[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(
      /<head[^>]*>/i,
      (match) => `${match}\n${injectedBlock}`,
    );
  }
  if (/<html[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(
      /<html[^>]*>/i,
      (match) => `${match}\n<head>${injectedBlock}</head>`,
    );
  }
  return `<head>${injectedBlock}</head>\n${rawHtml}`;
}

export interface PluginRpcHandlerEnv {
  pluginId: string;
  runtime: RuntimeInfo;
  getContext: () => PluginHostContext;
  getTarget: () => PluginSelectionTarget | null;
  setLocked: (locked: boolean) => void;
  onInspectChangelist?: (changeId: number) => void;
  onOpenDiff?: (request: PluginDiffRequest) => void;
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

export async function handlePluginRpcRequest(
  method: string,
  params: unknown,
  env: PluginRpcHandlerEnv,
): Promise<unknown> {
  const payload = asObject(params);
  switch (method) {
    case "context.get":
      return env.getContext();

    case "selection.getTarget":
      return env.getTarget();

    case "selection.setLocked": {
      const locked = Boolean(payload.locked);
      env.setLocked(locked);
      return { locked, target: env.getTarget() };
    }

    case "cache.getSnapshot": {
      const domain = typeof payload.domain === "string" ? payload.domain : "";
      return readPluginCacheSnapshot(domain, env.runtime);
    }

    case "p4.describe": {
      const rawChange =
        typeof params === "number" || typeof params === "string"
          ? params
          : payload.changeId;
      const changeId = Number(rawChange);
      if (!Number.isFinite(changeId) || changeId <= 0) {
        throw new Error("Invalid changelist number for p4.describe.");
      }
      return backend.runPluginP4Readonly({
        pluginId: env.pluginId,
        subcommand: "describe",
        args: ["-s", String(Math.trunc(changeId))],
      });
    }

    case "p4.queryTagged": {
      const subcommand =
        typeof payload.subcommand === "string" ? payload.subcommand.trim() : "";
      const args = Array.isArray(payload.args)
        ? payload.args.map((item) => String(item))
        : [];
      return backend.runPluginP4Readonly({
        pluginId: env.pluginId,
        subcommand,
        args,
      });
    }

    case "siteBridge.invoke": {
      return backend.invokePluginBridge({
        pluginId: env.pluginId,
        kind: "siteBridge",
        site: typeof payload.site === "string" ? payload.site : "",
        service: typeof payload.service === "string" ? payload.service : "",
        method: typeof payload.method === "string" ? payload.method : "",
        params: payload.params,
      });
    }

    case "siteBridge.openAuth": {
      return backend.invokePluginBridge({
        pluginId: env.pluginId,
        kind: "openAuth",
        site: typeof payload.site === "string" ? payload.site : undefined,
      });
    }

    case "net.fetch": {
      const headers =
        payload.headers && typeof payload.headers === "object"
          ? (payload.headers as Record<string, string>)
          : undefined;
      return backend.invokePluginBridge({
        pluginId: env.pluginId,
        kind: "netFetch",
        url: typeof payload.url === "string" ? payload.url : "",
        method: typeof payload.method === "string" ? payload.method : undefined,
        headers,
        body: typeof payload.body === "string" ? payload.body : undefined,
      });
    }

    case "storage.get": {
      const key =
        typeof payload.key === "string" ? payload.key : String(params ?? "");
      const storageKey = pluginStorageKey(
        env.pluginId,
        env.runtime.context.server,
        key,
      );
      const raw = storage.getItem(storageKey);
      if (raw === null) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }

    case "storage.set": {
      const key = typeof payload.key === "string" ? payload.key : "";
      const storageKey = pluginStorageKey(
        env.pluginId,
        env.runtime.context.server,
        key,
      );
      if (payload.value === undefined) {
        storage.removeItem(storageKey);
      } else {
        storage.setItem(storageKey, JSON.stringify(payload.value));
      }
      return { ok: true };
    }

    case "commands.inspectChangelist": {
      const rawChange =
        typeof params === "number" || typeof params === "string"
          ? params
          : payload.changeId;
      const changeId = Number(rawChange);
      if (Number.isFinite(changeId) && changeId > 0) {
        env.onInspectChangelist?.(Math.trunc(changeId));
      }
      return { ok: true };
    }

    case "commands.openDiff": {
      const depotPath =
        typeof payload.depotPath === "string" ? payload.depotPath : "";
      if (depotPath) {
        env.onOpenDiff?.({
          depotPath,
          changeId:
            typeof payload.changeId === "number" ? payload.changeId : undefined,
          revision:
            typeof payload.revision === "number" ? payload.revision : undefined,
          previousRevision:
            typeof payload.previousRevision === "number"
              ? payload.previousRevision
              : undefined,
        });
      }
      return { ok: true };
    }

    case "commands.copyText": {
      const text =
        typeof payload.text === "string" ? payload.text : String(params ?? "");
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      return { ok: true };
    }

    case "commands.openExternalUrl": {
      const url =
        typeof payload.url === "string" ? payload.url : String(params ?? "");
      if (url && typeof backend.openExternalUrl === "function") {
        await backend.openExternalUrl(url);
      }
      return { ok: true };
    }

    default:
      throw new Error(`Unsupported plugin RPC method: ${method}`);
  }
}

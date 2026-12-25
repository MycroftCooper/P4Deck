import { useCallback, useEffect, useState } from "react";
import { backend } from "../../infrastructure/backend";
import type {
  ConfigurePluginRequest,
  MarketIndexSummary,
  MarketSearchQuery,
  MarketSearchResult,
  PluginDescriptor,
  PluginDetailDocument,
  PluginOverview,
} from "../../shared/contracts";
import { tFor } from "../../shared/i18n";
import { localizedPluginText } from "./pluginBridge";

export const PLUGIN_UPDATED_EVENT = "p4deck:plugins-updated";

const DEFAULT_OVERVIEW: PluginOverview = {
  plugins: [],
  userDirectories: [],
  teamRelativePath: "Tools/P4DeckPlugins",
  marketIndexes: [],
};

export interface ChangelistPluginAction {
  pluginId: string;
  panelId: string;
  label: string;
}

export function getSubmittedChangelistPluginActions(
  overview: PluginOverview,
  zh: boolean,
): ChangelistPluginAction[] {
  const locale = zh ? "zh-CN" : "en-US";
  if (overview.plugins.length === 0) {
    return [];
  }

  const actions: ChangelistPluginAction[] = [];
  const seen = new Set<string>();

  for (const plugin of overview.plugins) {
    if (!plugin.enabled || !plugin.activeForCurrentServer) continue;
    for (const panel of plugin.contributes.panels) {
      if (panel.scope === "changelist") {
        const key = `${plugin.id}:${panel.id}`;
        if (!seen.has(key)) {
          seen.add(key);
          actions.push({
            pluginId: plugin.id,
            panelId: panel.id,
            label:
              localizedPluginText(panel.title, zh) ||
              tFor(locale, "plugins.panel.default.title"),
          });
        }
      }
    }
    for (const menu of plugin.contributes.contextMenus) {
      if (menu.slot === "submitted.changelist" && menu.panelId) {
        const key = `${plugin.id}:${menu.panelId}`;
        if (!seen.has(key)) {
          seen.add(key);
          actions.push({
            pluginId: plugin.id,
            panelId: menu.panelId,
            label:
              localizedPluginText(menu.title, zh) ||
              tFor(locale, "plugins.panel.default.title"),
          });
        }
      }
    }
  }

  return actions;
}

function normalizeOverview(
  value: PluginOverview | undefined | null,
): PluginOverview {
  if (!value || !Array.isArray(value.plugins)) {
    return DEFAULT_OVERVIEW;
  }
  return {
    plugins: value.plugins,
    userDirectories: Array.isArray(value.userDirectories)
      ? value.userDirectories
      : [],
    teamRelativePath:
      typeof value.teamRelativePath === "string"
        ? value.teamRelativePath
        : DEFAULT_OVERVIEW.teamRelativePath,
    marketIndexes: Array.isArray(value.marketIndexes)
      ? value.marketIndexes
      : [],
  };
}

function broadcastPluginOverview(overview: PluginOverview) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<PluginOverview>(PLUGIN_UPDATED_EVENT, {
        detail: overview,
      }),
    );
  }
}

export function usePlugins(contextKey?: string) {
  const [overview, setOverview] = useState<PluginOverview>(DEFAULT_OVERVIEW);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    if (typeof backend.listPlugins !== "function") {
      return DEFAULT_OVERVIEW;
    }
    setLoading(true);
    setError("");
    try {
      const result = normalizeOverview(await backend.listPlugins());
      setOverview(result);
      return result;
    } catch (cause) {
      setError(String(cause));
      return DEFAULT_OVERVIEW;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, contextKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onUpdated = (event: Event) => {
      const custom = event as CustomEvent<PluginOverview>;
      if (custom.detail) {
        setOverview(normalizeOverview(custom.detail));
      } else {
        void refresh();
      }
    };
    window.addEventListener(PLUGIN_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(PLUGIN_UPDATED_EVENT, onUpdated);
  }, [refresh]);

  const configure = useCallback(async (request: ConfigurePluginRequest) => {
    if (typeof backend.configurePlugin !== "function") {
      return DEFAULT_OVERVIEW;
    }
    setLoading(true);
    setError("");
    try {
      const next = normalizeOverview(await backend.configurePlugin(request));
      setOverview(next);
      broadcastPluginOverview(next);
      return next;
    } catch (cause) {
      setError(String(cause));
      throw cause;
    } finally {
      setLoading(false);
    }
  }, []);

  const setPluginEnabled = useCallback(
    (pluginId: string, enabled: boolean) =>
      configure({ action: "setEnabled", pluginId, enabled }),
    [configure],
  );

  const addDirectory = useCallback(
    (directory: string) =>
      configure({ action: "addDirectory", directory: directory.trim() }),
    [configure],
  );

  const removeDirectory = useCallback(
    (directory: string) => configure({ action: "removeDirectory", directory }),
    [configure],
  );

  const setTeamRelativePath = useCallback(
    (relativePath: string) =>
      configure({
        action: "setTeamRelativePath",
        relativePath: relativePath.trim(),
      }),
    [configure],
  );

  const addMarketIndex = useCallback(
    (indexUrl: string) =>
      configure({ action: "addMarketIndex", indexUrl: indexUrl.trim() }),
    [configure],
  );

  const removeMarketIndex = useCallback(
    (indexUrl: string) => configure({ action: "removeMarketIndex", indexUrl }),
    [configure],
  );

  const installPlugin = useCallback(
    (options: { spec: string; pluginId?: string; version?: string }) =>
      configure({
        action: "installPlugin",
        spec: options.spec.trim(),
        pluginId: options.pluginId,
        version: options.version,
      }),
    [configure],
  );

  const uninstallPlugin = useCallback(
    (pluginId: string) => configure({ action: "uninstallPlugin", pluginId }),
    [configure],
  );

  const openAuth = useCallback(async (pluginId: string, site?: string) => {
    if (typeof backend.invokePluginBridge !== "function") return;
    return backend.invokePluginBridge({
      pluginId,
      kind: "openAuth",
      site,
    });
  }, []);

  const readPluginDetail = useCallback(
    async (
      pluginId: string,
      locale?: string,
    ): Promise<PluginDetailDocument> => {
      if (typeof backend.invokePluginBridge !== "function") {
        return { status: "none" };
      }
      try {
        const res = await backend.invokePluginBridge({
          pluginId,
          kind: "readPluginDetail",
          locale,
        });
        if (res?.ok && res.data && typeof res.data === "object") {
          const doc = res.data as PluginDetailDocument;
          if (doc.status === "found" && typeof doc.markdown === "string") {
            return doc;
          }
        }
        return { status: "none" };
      } catch {
        return { status: "none" };
      }
    },
    [],
  );

  const searchMarket = useCallback(
    async (
      indexUrl: string,
      marketQuery?: MarketSearchQuery,
    ): Promise<MarketSearchResult | null> => {
      if (typeof backend.invokePluginBridge !== "function") {
        return null;
      }
      try {
        const res = await backend.invokePluginBridge({
          pluginId: "host.market",
          kind: "searchMarket",
          indexUrl,
          marketQuery,
        });
        if (res?.ok && res.data && typeof res.data === "object") {
          return res.data as MarketSearchResult;
        }
        return null;
      } catch (cause) {
        setError(String(cause));
        return null;
      }
    },
    [],
  );

  const activePlugins: PluginDescriptor[] = overview.plugins.filter(
    (plugin) => plugin.enabled && plugin.activeForCurrentServer,
  );

  const marketIndexes: MarketIndexSummary[] = overview.marketIndexes ?? [];

  return {
    overview,
    plugins: overview.plugins,
    activePlugins,
    userDirectories: overview.userDirectories,
    teamRelativePath: overview.teamRelativePath,
    marketIndexes,
    loading,
    error,
    refresh,
    configure,
    setPluginEnabled,
    addDirectory,
    removeDirectory,
    setTeamRelativePath,
    addMarketIndex,
    removeMarketIndex,
    installPlugin,
    uninstallPlugin,
    openAuth,
    readPluginDetail,
    searchMarket,
  };
}

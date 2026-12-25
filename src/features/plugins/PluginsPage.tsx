import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Database,
  FolderPlus,
  Globe,
  KeyRound,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { FixedPageHeader } from "../../app/docking/chrome";
import type { PageId } from "../../app/panels";
import type {
  MarketListingEntry,
  MarketSearchResult,
  PluginDescriptor,
  PluginDetailDocument,
  RuntimeInfo,
} from "../../shared/contracts";
import { tFor } from "../../shared/i18n";
import { PluginPanelHost } from "./PluginPanelHost";
import { localizedPluginText } from "./pluginBridge";
import { usePlugins } from "./usePlugins";

const FALLBACK_RUNTIME: RuntimeInfo = {
  mode: "mock",
  p4Version: "",
  contextGeneration: 0,
  context: {
    server: "",
    user: "",
    client: "",
  },
  connection: {
    state: "connected",
    message: "",
    recovery: "none",
    server: "",
  },
};

export interface PluginsPageProps {
  runtime?: RuntimeInfo;
  zh: boolean;
  onOpenPage?: (page: PageId) => void;
}

type ActiveTab = "installed" | "discover";
type DiscoverSort = "index" | "relevance" | "published";

export function PluginsPage({ runtime, zh }: PluginsPageProps) {
  const locale = zh ? "zh-CN" : "en-US";
  const contextKey = runtime
    ? `${runtime.context.server}:${runtime.context.client}:${runtime.contextGeneration}`
    : "default";

  const {
    plugins,
    marketIndexes,
    loading,
    error,
    refresh,
    setPluginEnabled,
    addMarketIndex,
    removeMarketIndex,
    installPlugin,
    uninstallPlugin,
    openAuth,
    readPluginDetail,
    searchMarket,
  } = usePlugins(contextKey);

  const [activeTab, setActiveTab] = useState<ActiveTab>("installed");
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const [detailDoc, setDetailDoc] = useState<PluginDetailDocument | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [activePanel, setActivePanel] = useState<{
    pluginId: string;
    panelId: string;
  } | null>(null);

  // Install modal state
  const [installModalOpen, setInstallModalOpen] = useState(false);
  const [installSpec, setInstallSpec] = useState("");
  const [guideExpanded, setGuideExpanded] = useState(false);

  // Discover & Sources modal state
  const [sourcesModalOpen, setSourcesModalOpen] = useState(false);
  const [newSourceUrl, setNewSourceUrl] = useState("");
  const [selectedIndexUrl, setSelectedIndexUrl] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<DiscoverSort>("index");
  const [marketResult, setMarketResult] = useState<MarketSearchResult | null>(
    null,
  );
  const [marketLoading, setMarketLoading] = useState(false);

  // Keep selectedIndexUrl synced with available marketIndexes
  useEffect(() => {
    if (marketIndexes.length === 0) {
      setSelectedIndexUrl("");
      setMarketResult(null);
      return;
    }
    if (
      !selectedIndexUrl ||
      !marketIndexes.some((idx) => idx.url === selectedIndexUrl)
    ) {
      setSelectedIndexUrl(marketIndexes[0].url);
    }
  }, [marketIndexes, selectedIndexUrl]);

  const activeIndexUrl =
    selectedIndexUrl &&
    marketIndexes.some((idx) => idx.url === selectedIndexUrl)
      ? selectedIndexUrl
      : (marketIndexes[0]?.url ?? "");

  const runMarketSearch = useCallback(
    async (refreshIndex = false) => {
      if (!activeIndexUrl) {
        setMarketResult(null);
        return;
      }
      setMarketLoading(true);
      try {
        const res = await searchMarket(activeIndexUrl, {
          text: searchQuery.trim() || undefined,
          category: selectedCategory,
          sort: sortBy,
          refresh: refreshIndex,
        });
        setMarketResult(res);
      } finally {
        setMarketLoading(false);
      }
    },
    [activeIndexUrl, searchMarket, searchQuery, selectedCategory, sortBy],
  );

  useEffect(() => {
    if (activeTab === "discover" && activeIndexUrl) {
      void runMarketSearch(false);
    }
  }, [activeTab, activeIndexUrl, runMarketSearch]);

  const selectedPlugin = useMemo(
    () => plugins.find((p) => p.id === selectedPluginId) ?? null,
    [plugins, selectedPluginId],
  );

  useEffect(() => {
    if (!selectedPluginId) {
      setDetailDoc(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    void readPluginDetail(selectedPluginId, locale)
      .then((doc) => {
        if (!cancelled) {
          setDetailDoc(doc);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setDetailLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedPluginId, locale, readPluginDetail]);

  const sourceLabel = (source: PluginDescriptor["source"]) => {
    if (source === "builtin") return tFor(locale, "plugins.source.builtin");
    if (source === "workspace") return tFor(locale, "plugins.source.workspace");
    return tFor(locale, "plugins.source.user");
  };

  const statusLabel = (plugin: PluginDescriptor) => {
    if (!plugin.enabled) return tFor(locale, "plugins.status.disabled");
    if (plugin.activeForCurrentServer)
      return tFor(locale, "plugins.status.active");
    return tFor(locale, "plugins.status.inactive.server");
  };

  const handleRefresh = () => {
    void refresh();
    if (activeTab === "discover" && activeIndexUrl) {
      void runMarketSearch(true);
    }
  };

  const handleInstallFromModal = async () => {
    const trimmed = installSpec.trim();
    if (!trimmed) return;
    await installPlugin({ spec: trimmed });
    setInstallSpec("");
    setInstallModalOpen(false);
  };

  const handleAddSource = async () => {
    const trimmed = newSourceUrl.trim();
    if (!trimmed) return;
    const wasEmpty = marketIndexes.length === 0;
    await addMarketIndex(trimmed);
    setSelectedIndexUrl(trimmed);
    setNewSourceUrl("");
    if (wasEmpty) {
      setSourcesModalOpen(false);
    }
  };

  const handleInstallFromMarket = async (entry: MarketListingEntry) => {
    const versionObj = entry.versions[0];
    const spec = versionObj?.installSpec || entry.name;
    const version = entry.defaultVersion || versionObj?.version;
    await installPlugin({
      spec,
      pluginId: entry.id,
      version,
    });
    await runMarketSearch(true);
  };

  const handleUninstall = async (pluginId: string) => {
    await uninstallPlugin(pluginId);
    setSelectedPluginId(null);
  };

  const categories = useMemo(
    () => Object.entries(marketResult?.metadata?.categories ?? {}),
    [marketResult],
  );

  return (
    <section
      className="workspaces-page plugins-page"
      data-testid="plugins-page"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        overflow: "hidden",
        color: "var(--text)",
      }}
    >
      <FixedPageHeader description={tFor(locale, "plugins.subtitle")}>
        {!selectedPluginId && (
          <>
            <button
              type="button"
              data-testid="plugins-refresh-btn"
              disabled={loading || marketLoading}
              onClick={handleRefresh}
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>{tFor(locale, "common.refresh")}</span>
            </button>
            <button
              type="button"
              className="primary"
              data-testid="plugins-open-install-modal-btn"
              onClick={() => setInstallModalOpen(true)}
              style={{ color: "var(--on-accent)" }}
            >
              <Plus size={14} aria-hidden="true" />
              <span>{tFor(locale, "plugins.install.button")}</span>
            </button>
          </>
        )}
      </FixedPageHeader>

      {/* Segmented Tabs Bar (Installed / Discover) */}
      <div
        className="plugins-page-tabs-bar"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "10px 24px",
          borderBottom: "1px solid var(--border)",
          background: "var(--panel-2)",
        }}
      >
        <div
          role="tablist"
          aria-label={tFor(locale, "plugins.title")}
          style={{
            display: "inline-flex",
            padding: "2px",
            borderRadius: "6px",
            background: "var(--panel-3)",
            border: "1px solid var(--border)",
            gap: "2px",
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "installed"}
            data-testid="plugins-tab-installed"
            className={activeTab === "installed" ? "primary" : "secondary"}
            onClick={() => {
              setActiveTab("installed");
              setSelectedPluginId(null);
            }}
            style={{
              borderRadius: "4px",
              padding: "5px 14px",
              fontSize: "12.5px",
              color:
                activeTab === "installed" ? "var(--on-accent)" : "var(--text)",
            }}
          >
            {tFor(locale, "plugins.tab.installed")}
            {plugins.length > 0 ? ` (${plugins.length})` : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "discover"}
            data-testid="plugins-tab-discover"
            className={activeTab === "discover" ? "primary" : "secondary"}
            onClick={() => {
              setActiveTab("discover");
              setSelectedPluginId(null);
            }}
            style={{
              borderRadius: "4px",
              padding: "5px 14px",
              fontSize: "12.5px",
              color:
                activeTab === "discover" ? "var(--on-accent)" : "var(--text)",
            }}
          >
            {tFor(locale, "plugins.tab.discover")}
          </button>
        </div>
        <span style={{ fontSize: "12px", color: "var(--muted)" }}>
          {tFor(locale, "plugins.subtitle")}
        </span>
      </div>

      {error ? (
        <div
          role="alert"
          className="workspace-load-error"
          style={{ margin: "12px 24px 0" }}
        >
          {error}
        </div>
      ) : null}

      {/* Main Content Area */}
      <div
        className="plugins-page-split"
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "hidden",
          display: "grid",
          gridTemplateColumns: activePanel
            ? "minmax(0, 1fr) minmax(380px, 46%)"
            : "minmax(0, 1fr)",
        }}
      >
        <div
          className="plugins-page-body"
          style={{
            overflowY: "auto",
            padding: "20px 24px",
            minWidth: 0,
          }}
        >
          {selectedPlugin ? (
            /* PackageDetail Secondary View */
            <div
              className="plugin-detail-view"
              data-testid={`plugin-detail-view-${selectedPlugin.id}`}
              style={{
                maxWidth: "880px",
                margin: "0 auto",
                display: "flex",
                flexDirection: "column",
                gap: "20px",
              }}
            >
              <div>
                <button
                  type="button"
                  className="secondary"
                  data-testid="plugin-detail-back-btn"
                  onClick={() => setSelectedPluginId(null)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  <ArrowLeft size={14} aria-hidden="true" />
                  <span>{tFor(locale, "plugins.back.list")}</span>
                </button>
              </div>

              <div
                className="plugin-detail-header"
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: "16px",
                  padding: "20px",
                  borderRadius: "8px",
                  border: "1px solid var(--border)",
                  background: "var(--panel)",
                  flexWrap: "wrap",
                }}
              >
                <div
                  style={{ display: "flex", gap: "16px", alignItems: "center" }}
                >
                  <div
                    style={{
                      width: "56px",
                      height: "56px",
                      borderRadius: "10px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      background: "var(--accent-soft)",
                      color: "var(--accent)",
                      flexShrink: 0,
                    }}
                  >
                    <Puzzle size={26} aria-hidden="true" />
                  </div>
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <h2 style={{ margin: 0, fontSize: "18px" }}>
                        {localizedPluginText(selectedPlugin.name, zh) ||
                          selectedPlugin.id}
                      </h2>
                      <span className="badge">v{selectedPlugin.version}</span>
                      <span className="badge">
                        {sourceLabel(selectedPlugin.source)}
                      </span>
                      <span className="badge">
                        {statusLabel(selectedPlugin)}
                      </span>
                    </div>
                    <div
                      style={{
                        fontSize: "12px",
                        opacity: 0.75,
                        display: "flex",
                        gap: "10px",
                        flexWrap: "wrap",
                      }}
                    >
                      <code>{selectedPlugin.id}</code>
                      {selectedPlugin.author ? (
                        <span>{selectedPlugin.author}</span>
                      ) : null}
                    </div>
                    {selectedPlugin.description ? (
                      <p style={{ margin: "2px 0 0", fontSize: "13px" }}>
                        {localizedPluginText(selectedPlugin.description, zh)}
                      </p>
                    ) : null}
                  </div>
                </div>

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    flexWrap: "wrap",
                  }}
                >
                  {selectedPlugin.enabled &&
                    selectedPlugin.contributes.panels.length > 0 && (
                      <button
                        type="button"
                        className="primary"
                        data-testid={`plugin-detail-open-panel-${selectedPlugin.id}`}
                        onClick={() =>
                          setActivePanel({
                            pluginId: selectedPlugin.id,
                            panelId: selectedPlugin.contributes.panels[0].id,
                          })
                        }
                      >
                        <span>{tFor(locale, "plugins.open.panel")}</span>
                      </button>
                    )}
                  {selectedPlugin.auth && (
                    <button
                      type="button"
                      className="secondary"
                      data-testid={`plugin-auth-${selectedPlugin.id}`}
                      title={
                        localizedPluginText(selectedPlugin.auth.label, zh) ||
                        tFor(locale, "plugins.auth.login")
                      }
                      onClick={() => void openAuth(selectedPlugin.id)}
                    >
                      <KeyRound size={14} aria-hidden="true" />
                      <span>{tFor(locale, "plugins.auth.login")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="secondary"
                    aria-pressed={selectedPlugin.enabled}
                    data-testid={`plugin-toggle-${selectedPlugin.id}`}
                    onClick={() =>
                      void setPluginEnabled(
                        selectedPlugin.id,
                        !selectedPlugin.enabled,
                      )
                    }
                  >
                    {tFor(
                      locale,
                      selectedPlugin.enabled
                        ? "plugins.disable"
                        : "plugins.enable",
                    )}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    data-testid={`plugin-uninstall-${selectedPlugin.id}`}
                    onClick={() => void handleUninstall(selectedPlugin.id)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>{tFor(locale, "plugins.uninstall")}</span>
                  </button>
                </div>
              </div>

              {/* Detail Readme Section */}
              <section
                style={{
                  padding: "16px 20px",
                  borderRadius: "8px",
                  border: "1px solid var(--border)",
                  background: "var(--panel)",
                }}
              >
                <h3 style={{ margin: "0 0 12px", fontSize: "14px" }}>
                  {tFor(locale, "plugins.detail.readme")}
                </h3>
                <div
                  data-testid="plugin-detail-readme"
                  style={{
                    whiteSpace: "pre-wrap",
                    fontSize: "13px",
                    lineHeight: 1.6,
                  }}
                >
                  {detailLoading
                    ? tFor(locale, "plugins.panel.loading")
                    : detailDoc?.status === "found" && detailDoc.markdown
                      ? detailDoc.markdown
                      : tFor(locale, "plugins.detail.no.readme")}
                </div>
              </section>

              {/* Components & Mount Points Section */}
              <section
                style={{
                  padding: "16px 20px",
                  borderRadius: "8px",
                  border: "1px solid var(--border)",
                  background: "var(--panel)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "10px",
                }}
              >
                <h3 style={{ margin: 0, fontSize: "14px" }}>
                  {tFor(locale, "plugins.detail.components")}
                </h3>
                <div style={{ fontSize: "12px", opacity: 0.85 }}>
                  <strong>{tFor(locale, "plugins.detail.source")}: </strong>
                  <code>{selectedPlugin.directory}</code>
                </div>
                {selectedPlugin.contributes.panels.length > 0 && (
                  <ul
                    style={{ margin: 0, paddingLeft: "18px", fontSize: "13px" }}
                  >
                    {selectedPlugin.contributes.panels.map((panel) => (
                      <li key={panel.id}>
                        <strong>{localizedPluginText(panel.title, zh)}</strong>{" "}
                        (<code>{panel.id}</code> · {panel.scope})
                      </li>
                    ))}
                  </ul>
                )}
                {selectedPlugin.contributes.contextMenus.length > 0 && (
                  <ul
                    style={{ margin: 0, paddingLeft: "18px", fontSize: "13px" }}
                  >
                    {selectedPlugin.contributes.contextMenus.map((menu) => (
                      <li key={menu.id}>
                        <strong>{localizedPluginText(menu.title, zh)}</strong> (
                        <code>{menu.slot}</code>)
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* Permissions Section */}
              <section
                style={{
                  padding: "16px 20px",
                  borderRadius: "8px",
                  border: "1px solid var(--border)",
                  background: "var(--panel)",
                }}
              >
                <h3
                  style={{
                    margin: "0 0 10px",
                    fontSize: "14px",
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  <ShieldCheck size={15} aria-hidden="true" />
                  <span>{tFor(locale, "plugins.permissions")}</span>
                </h3>
                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                  {selectedPlugin.permissions.map((perm) => (
                    <code key={perm} className="badge">
                      {perm}
                    </code>
                  ))}
                </div>
              </section>
            </div>
          ) : activeTab === "installed" ? (
            /* Installed Tab List View */
            <div
              style={{
                maxWidth: "880px",
                margin: "0 auto",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              <h2
                style={{
                  margin: "0 0 4px",
                  fontSize: "13px",
                  textTransform: "uppercase",
                  letterSpacing: "0.04em",
                  opacity: 0.7,
                }}
              >
                {tFor(locale, "plugins.installed.group")} ({plugins.length})
              </h2>

              {plugins.length === 0 ? (
                <div className="empty-state" role="status">
                  {tFor(locale, "plugins.empty")}
                </div>
              ) : (
                plugins.map((plugin) => {
                  const name =
                    localizedPluginText(plugin.name, zh) || plugin.id;
                  const desc = localizedPluginText(plugin.description, zh);
                  const toggleText = tFor(
                    locale,
                    plugin.enabled ? "plugins.disable" : "plugins.enable",
                  );

                  return (
                    <article
                      key={plugin.id}
                      className="plugin-card"
                      data-testid={`installed-plugin-card-${plugin.id}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "16px",
                        padding: "14px 16px",
                        borderRadius: "8px",
                        border: "1px solid var(--border)",
                        background: "var(--panel)",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "flex-start",
                          gap: "14px",
                          minWidth: 0,
                          flex: 1,
                        }}
                      >
                        <div
                          style={{
                            width: "48px",
                            height: "48px",
                            borderRadius: "8px",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            background: "var(--accent-soft)",
                            color: "var(--accent)",
                            flexShrink: 0,
                          }}
                        >
                          <Puzzle size={22} aria-hidden="true" />
                        </div>

                        <div
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            gap: "4px",
                            minWidth: 0,
                            flex: 1,
                          }}
                        >
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: "8px",
                              flexWrap: "wrap",
                            }}
                          >
                            <button
                              type="button"
                              data-testid={`open-plugin-detail-${plugin.id}`}
                              onClick={() => setSelectedPluginId(plugin.id)}
                              style={{
                                background: "none",
                                border: "none",
                                padding: 0,
                                font: "inherit",
                                fontWeight: 600,
                                fontSize: "15px",
                                color: "inherit",
                                cursor: "pointer",
                                textAlign: "left",
                              }}
                            >
                              {name}
                            </button>
                            <span className="badge">v{plugin.version}</span>
                            <span className="badge">
                              {sourceLabel(plugin.source)}
                            </span>
                            <span className="badge">{statusLabel(plugin)}</span>
                          </div>

                          {desc ? (
                            <p
                              style={{
                                margin: 0,
                                fontSize: "13px",
                                opacity: 0.82,
                                display: "-webkit-box",
                                WebkitLineClamp: 2,
                                WebkitBoxOrient: "vertical",
                                overflow: "hidden",
                              }}
                            >
                              {desc}
                            </p>
                          ) : null}

                          {plugin.validationErrors.length > 0 && (
                            <div
                              role="alert"
                              style={{
                                color: "var(--status-danger, #d1242f)",
                                fontSize: "12px",
                              }}
                            >
                              <strong>
                                {tFor(locale, "plugins.validation.errors")}
                                :{" "}
                              </strong>
                              <span>{plugin.validationErrors.join("; ")}</span>
                            </div>
                          )}
                        </div>
                      </div>

                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "8px",
                          flexShrink: 0,
                        }}
                      >
                        {plugin.enabled &&
                          plugin.contributes.panels.length > 0 && (
                            <button
                              type="button"
                              className="primary"
                              data-testid={`plugin-open-panel-${plugin.id}`}
                              onClick={() =>
                                setActivePanel({
                                  pluginId: plugin.id,
                                  panelId: plugin.contributes.panels[0].id,
                                })
                              }
                            >
                              <span>{tFor(locale, "plugins.open.panel")}</span>
                            </button>
                          )}
                        <button
                          type="button"
                          className="secondary"
                          aria-pressed={plugin.enabled}
                          data-testid={`plugin-toggle-${plugin.id}`}
                          onClick={() =>
                            void setPluginEnabled(plugin.id, !plugin.enabled)
                          }
                        >
                          {toggleText}
                        </button>
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          ) : (
            /* Discover Tab View */
            <div
              style={{
                maxWidth: "880px",
                margin: "0 auto",
                display: "flex",
                flexDirection: "column",
                gap: "16px",
              }}
            >
              {marketIndexes.length === 0 ? (
                <div
                  className="discover-empty-state"
                  data-testid="discover-empty-state"
                  style={{
                    padding: "48px 24px",
                    textAlign: "center",
                    borderRadius: "8px",
                    border: "1px dashed var(--border)",
                    background: "var(--panel)",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: "12px",
                  }}
                >
                  <Globe
                    size={36}
                    aria-hidden="true"
                    style={{ opacity: 0.6 }}
                  />
                  <h2 style={{ margin: 0, fontSize: "16px" }}>
                    {tFor(locale, "plugins.discover.empty.title")}
                  </h2>
                  <p
                    style={{
                      margin: 0,
                      maxWidth: "460px",
                      fontSize: "13px",
                      opacity: 0.78,
                    }}
                  >
                    {tFor(locale, "plugins.discover.empty.desc")}
                  </p>
                  <button
                    type="button"
                    className="primary"
                    data-testid="discover-add-first-source-btn"
                    onClick={() => setSourcesModalOpen(true)}
                  >
                    <Plus size={14} aria-hidden="true" />
                    <span>{tFor(locale, "plugins.discover.add.first")}</span>
                  </button>
                </div>
              ) : (
                <>
                  {/* Discover Toolbar */}
                  <div
                    className="discover-toolbar"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "10px",
                      flexWrap: "wrap",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <select
                        data-testid="discover-index-select"
                        aria-label={tFor(
                          locale,
                          "plugins.discover.sources.title",
                        )}
                        value={activeIndexUrl}
                        onChange={(e) => {
                          setSelectedIndexUrl(e.target.value);
                          setSelectedCategory(null);
                        }}
                        style={{
                          padding: "6px 10px",
                          borderRadius: "var(--radius-control, 4px)",
                          border: "1px solid var(--border)",
                          background: "var(--panel)",
                          color: "var(--text)",
                        }}
                      >
                        {marketIndexes.map((idx) => (
                          <option key={idx.url} value={idx.url}>
                            {localizedPluginText(idx.title, zh) || idx.url}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="secondary"
                        data-testid="discover-manage-sources-btn"
                        onClick={() => setSourcesModalOpen(true)}
                      >
                        <Database size={14} aria-hidden="true" />
                        <span>
                          {tFor(locale, "plugins.discover.manage.sources")}
                        </span>
                      </button>
                    </div>

                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        flex: 1,
                        justifyContent: "flex-end",
                        minWidth: "240px",
                      }}
                    >
                      <div
                        style={{
                          position: "relative",
                          display: "flex",
                          alignItems: "center",
                          flex: 1,
                          maxWidth: "300px",
                        }}
                      >
                        <Search
                          size={14}
                          aria-hidden="true"
                          style={{
                            position: "absolute",
                            left: "10px",
                            opacity: 0.6,
                            pointerEvents: "none",
                          }}
                        />
                        <input
                          type="search"
                          data-testid="discover-search-input"
                          placeholder={tFor(locale, "plugins.discover.search")}
                          aria-label={tFor(locale, "plugins.discover.search")}
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          style={{
                            width: "100%",
                            padding: "6px 10px 6px 30px",
                            borderRadius: "var(--radius-control, 4px)",
                            border: "1px solid var(--border)",
                            background: "var(--panel)",
                            color: "var(--text)",
                          }}
                        />
                      </div>

                      <select
                        data-testid="discover-sort-select"
                        aria-label={tFor(
                          locale,
                          "plugins.discover.sort.default",
                        )}
                        value={sortBy}
                        onChange={(e) =>
                          setSortBy(e.target.value as DiscoverSort)
                        }
                        style={{
                          padding: "6px 10px",
                          borderRadius: "var(--radius-control, 4px)",
                          border: "1px solid var(--border)",
                          background: "var(--panel)",
                          color: "var(--text)",
                        }}
                      >
                        <option value="index">
                          {tFor(locale, "plugins.discover.sort.default")}
                        </option>
                        <option value="relevance">
                          {tFor(locale, "plugins.discover.sort.relevance")}
                        </option>
                        <option value="published">
                          {tFor(locale, "plugins.discover.sort.published")}
                        </option>
                      </select>
                    </div>
                  </div>

                  {/* Category Pills */}
                  <div
                    className="discover-categories"
                    style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}
                  >
                    <button
                      type="button"
                      data-testid="discover-category-all"
                      className={
                        selectedCategory === null ? "primary" : "secondary"
                      }
                      onClick={() => setSelectedCategory(null)}
                    >
                      {tFor(locale, "plugins.discover.category.all")}
                    </button>
                    {categories.map(([catId, decl]) => (
                      <button
                        key={catId}
                        type="button"
                        data-testid={`discover-category-${catId}`}
                        className={
                          selectedCategory === catId ? "primary" : "secondary"
                        }
                        onClick={() => setSelectedCategory(catId)}
                      >
                        {localizedPluginText(decl.title, zh) || catId}
                      </button>
                    ))}
                  </div>

                  {/* Market Entries List */}
                  {!marketResult || marketResult.entries.length === 0 ? (
                    <div className="empty-state" role="status">
                      {tFor(locale, "plugins.discover.no.matches")}
                    </div>
                  ) : (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "12px",
                      }}
                    >
                      {marketResult.entries.map((entry) => {
                        const entryTitle =
                          localizedPluginText(entry.title, zh) || entry.name;
                        const entryDesc = localizedPluginText(
                          entry.description,
                          zh,
                        );
                        const version =
                          entry.defaultVersion ||
                          entry.versions[0]?.version ||
                          "1.0.0";
                        const isInstalled =
                          entry.installation.status === "installed" ||
                          plugins.some((p) => p.id === entry.id);
                        const isUpdate =
                          entry.installation.status === "update-available";

                        return (
                          <article
                            key={entry.id}
                            className="market-entry-card"
                            data-testid={`market-entry-card-${entry.id}`}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: "16px",
                              padding: "14px 16px",
                              borderRadius: "8px",
                              border: "1px solid var(--border)",
                              background: "var(--panel)",
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                alignItems: "flex-start",
                                gap: "14px",
                                minWidth: 0,
                                flex: 1,
                              }}
                            >
                              <div
                                style={{
                                  width: "48px",
                                  height: "48px",
                                  borderRadius: "8px",
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  background: "var(--accent-soft)",
                                  color: "var(--accent)",
                                  flexShrink: 0,
                                }}
                              >
                                <Puzzle size={22} aria-hidden="true" />
                              </div>

                              <div
                                style={{
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: "4px",
                                  minWidth: 0,
                                  flex: 1,
                                }}
                              >
                                <div
                                  style={{
                                    display: "flex",
                                    alignItems: "center",
                                    gap: "8px",
                                    flexWrap: "wrap",
                                  }}
                                >
                                  <strong style={{ fontSize: "15px" }}>
                                    {entryTitle}
                                  </strong>
                                  <span className="badge">v{version}</span>
                                  {entry.author ? (
                                    <small style={{ opacity: 0.75 }}>
                                      {entry.author}
                                    </small>
                                  ) : null}
                                  {entry.metadata.category ? (
                                    <span className="badge">
                                      {localizedPluginText(
                                        marketResult.metadata.categories?.[
                                          entry.metadata.category
                                        ]?.title,
                                        zh,
                                      ) || entry.metadata.category}
                                    </span>
                                  ) : null}
                                </div>

                                {entryDesc ? (
                                  <p
                                    style={{
                                      margin: 0,
                                      fontSize: "13px",
                                      opacity: 0.82,
                                    }}
                                  >
                                    {entryDesc}
                                  </p>
                                ) : null}
                              </div>
                            </div>

                            <div style={{ flexShrink: 0 }}>
                              {isInstalled && !isUpdate ? (
                                <button
                                  type="button"
                                  className="secondary"
                                  data-testid={`market-entry-installed-${entry.id}`}
                                  onClick={() => {
                                    setActiveTab("installed");
                                    setSelectedPluginId(entry.id);
                                  }}
                                >
                                  {tFor(
                                    locale,
                                    "plugins.discover.status.installed",
                                  )}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="primary"
                                  data-testid={`market-entry-install-${entry.id}`}
                                  onClick={() =>
                                    void handleInstallFromMarket(entry)
                                  }
                                >
                                  {isUpdate
                                    ? tFor(
                                        locale,
                                        "plugins.discover.status.update",
                                      )
                                    : tFor(
                                        locale,
                                        "plugins.discover.action.install",
                                      )}
                                </button>
                              )}
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
        {activePanel !== null && (
          <PluginPanelHost
            pluginId={activePanel.pluginId}
            panelId={activePanel.panelId}
            runtime={runtime ?? FALLBACK_RUNTIME}
            zh={zh}
            target={{ kind: "none", changeId: null }}
            onClose={() => setActivePanel(null)}
          />
        )}
      </div>

      {/* InstallPluginModal */}
      {installModalOpen && (
        <div
          className="modal-backdrop"
          data-testid="install-plugin-modal"
          role="dialog"
          aria-modal="true"
          aria-label={tFor(locale, "plugins.install.modal.title")}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(8, 24, 16, 0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1000,
          }}
        >
          <div
            className="workflow-dialog"
            style={{
              width: "100%",
              maxWidth: "520px",
              padding: "20px 24px",
              borderRadius: "var(--radius-dialog, 8px)",
              background: "var(--panel)",
              color: "var(--text)",
              border: "1px solid var(--border)",
              boxShadow: "var(--overlay-shadow)",
              display: "flex",
              flexDirection: "column",
              gap: "14px",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                paddingBottom: "10px",
                borderBottom: "1px solid var(--border)",
              }}
            >
              <h3 style={{ margin: 0, fontSize: "16px", color: "var(--text)" }}>
                {tFor(locale, "plugins.install.modal.title")}
              </h3>
              <button
                type="button"
                className="secondary workflow-dialog-close"
                aria-label={tFor(locale, "common.close")}
                onClick={() => setInstallModalOpen(false)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>

            <p style={{ margin: 0, fontSize: "13px", color: "var(--muted)" }}>
              {tFor(locale, "plugins.install.modal.desc")}
            </p>

            <label
              style={{ display: "flex", flexDirection: "column", gap: "6px" }}
            >
              <span
                style={{
                  fontSize: "12px",
                  fontWeight: 600,
                  color: "var(--text)",
                }}
              >
                {tFor(locale, "plugins.install.spec.label")}
              </span>
              <input
                type="text"
                data-testid="install-plugin-spec-input"
                placeholder={tFor(locale, "plugins.install.spec.placeholder")}
                value={installSpec}
                onChange={(e) => setInstallSpec(e.target.value)}
                style={{
                  padding: "7px 10px",
                  borderRadius: "var(--radius-control, 4px)",
                  border: "1px solid var(--border)",
                  background: "var(--panel-2)",
                  color: "var(--text)",
                }}
              />
            </label>

            <div>
              <button
                type="button"
                className="secondary"
                onClick={() => setGuideExpanded((v) => !v)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  fontSize: "12px",
                }}
              >
                {guideExpanded ? (
                  <ChevronDown size={14} aria-hidden="true" />
                ) : (
                  <ChevronRight size={14} aria-hidden="true" />
                )}
                <span>{tFor(locale, "plugins.install.guide.toggle")}</span>
              </button>
              {guideExpanded && (
                <ul
                  style={{
                    margin: "8px 0 0",
                    paddingLeft: "18px",
                    fontSize: "12px",
                    color: "var(--muted)",
                  }}
                >
                  <li>{tFor(locale, "plugins.install.guide.local")}</li>
                  <li>{tFor(locale, "plugins.install.guide.market")}</li>
                </ul>
              )}
            </div>

            <small style={{ fontSize: "12px", color: "var(--muted)" }}>
              {tFor(locale, "plugins.install.safety")}
            </small>

            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                gap: "8px",
                paddingTop: "12px",
                borderTop: "1px solid var(--border)",
              }}
            >
              <button
                type="button"
                className="secondary"
                onClick={() => setInstallModalOpen(false)}
              >
                {tFor(locale, "common.close")}
              </button>
              <button
                type="button"
                className="primary"
                data-testid="install-plugin-submit-btn"
                onClick={() => void handleInstallFromModal()}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                <FolderPlus size={14} aria-hidden="true" />
                <span>{tFor(locale, "plugins.install.run")}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SourcesModal */}
      {sourcesModalOpen && (
        <div
          className="modal-backdrop"
          data-testid="discover-sources-modal"
          role="dialog"
          aria-modal="true"
          aria-label={tFor(locale, "plugins.discover.sources.title")}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(8, 24, 16, 0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1000,
          }}
        >
          <div
            className="workflow-dialog"
            style={{
              width: "100%",
              maxWidth: "540px",
              padding: "20px 24px",
              borderRadius: "var(--radius-dialog, 8px)",
              background: "var(--panel)",
              color: "var(--text)",
              border: "1px solid var(--border)",
              boxShadow: "var(--overlay-shadow)",
              display: "flex",
              flexDirection: "column",
              gap: "14px",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                paddingBottom: "10px",
                borderBottom: "1px solid var(--border)",
              }}
            >
              <h3 style={{ margin: 0, fontSize: "16px", color: "var(--text)" }}>
                {tFor(locale, "plugins.discover.sources.title")}
              </h3>
              <button
                type="button"
                className="secondary workflow-dialog-close"
                aria-label={tFor(locale, "common.close")}
                onClick={() => setSourcesModalOpen(false)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>

            <p style={{ margin: 0, fontSize: "13px", color: "var(--muted)" }}>
              {tFor(locale, "plugins.discover.sources.desc")}
            </p>

            {marketIndexes.length > 0 && (
              <div
                style={{ display: "flex", flexDirection: "column", gap: "6px" }}
              >
                <strong style={{ fontSize: "12px", color: "var(--text)" }}>
                  {tFor(locale, "plugins.discover.sources.list")}
                </strong>
                <ul
                  style={{
                    listStyle: "none",
                    margin: 0,
                    padding: 0,
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  }}
                >
                  {marketIndexes.map((item, idx) => (
                    <li
                      key={item.url}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        padding: "8px 10px",
                        borderRadius: "6px",
                        background: "var(--panel-2)",
                        border: "1px solid var(--border)",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          minWidth: 0,
                        }}
                      >
                        <strong
                          style={{ fontSize: "13px", color: "var(--text)" }}
                        >
                          {localizedPluginText(item.title, zh) || item.url}
                        </strong>
                        <code
                          style={{ fontSize: "11px", color: "var(--muted)" }}
                        >
                          {item.url}
                        </code>
                      </div>
                      <button
                        type="button"
                        className="secondary"
                        data-testid={`remove-market-index-${idx}`}
                        aria-label={`${tFor(locale, "common.delete")} ${item.url}`}
                        onClick={() => void removeMarketIndex(item.url)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <label
              style={{ display: "flex", flexDirection: "column", gap: "6px" }}
            >
              <span
                style={{
                  fontSize: "12px",
                  fontWeight: 600,
                  color: "var(--text)",
                }}
              >
                {tFor(locale, "plugins.discover.source.url")}
              </span>
              <div style={{ display: "flex", gap: "8px" }}>
                <input
                  type="url"
                  data-testid="discover-source-url-input"
                  placeholder={tFor(
                    locale,
                    "plugins.discover.source.placeholder",
                  )}
                  value={newSourceUrl}
                  onChange={(e) => setNewSourceUrl(e.target.value)}
                  style={{
                    flex: 1,
                    padding: "7px 10px",
                    borderRadius: "var(--radius-control, 4px)",
                    border: "1px solid var(--border)",
                    background: "var(--panel-2)",
                    color: "var(--text)",
                  }}
                />
                <button
                  type="button"
                  className="primary"
                  data-testid="discover-source-add-btn"
                  onClick={() => void handleAddSource()}
                >
                  {tFor(locale, "plugins.discover.source.add")}
                </button>
              </div>
            </label>

            <small style={{ fontSize: "12px", color: "var(--muted)" }}>
              {tFor(locale, "plugins.discover.source.trust")}
            </small>
          </div>
        </div>
      )}
    </section>
  );
}

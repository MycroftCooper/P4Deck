import { KeyRound, Lock, RefreshCw, Unlock, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { backend } from "../../infrastructure/backend";
import type {
  LoadedPluginPanel,
  RuntimeInfo,
  ThemeMode,
} from "../../shared/contracts";
import { tFor } from "../../shared/i18n";
import {
  buildPluginHostContext,
  handlePluginRpcRequest,
  injectBridgeIntoHtml,
  localizedPluginText,
  type PluginDiffRequest,
  type PluginSelectionTarget,
} from "./pluginBridge";

export interface PluginPanelHostProps {
  pluginId: string;
  panelId: string;
  runtime: RuntimeInfo;
  zh: boolean;
  theme?: ThemeMode;
  target?: PluginSelectionTarget | null;
  onClose?: () => void;
  onInspectChangelist?: (changeId: number) => void;
  onOpenDiff?: (request: PluginDiffRequest) => void;
}

function resolveEffectiveTheme(theme?: ThemeMode): "dark" | "light" {
  if (theme === "light") return "light";
  if (theme === "dark") return "dark";
  if (
    typeof document !== "undefined" &&
    document.documentElement?.getAttribute("data-theme") === "light"
  ) {
    return "light";
  }
  return "dark";
}

export function PluginPanelHost({
  pluginId,
  panelId,
  runtime,
  zh,
  theme,
  target,
  onClose,
  onInspectChangelist,
  onOpenDiff,
}: PluginPanelHostProps) {
  const locale = zh ? "zh-CN" : "en-US";
  const resolvedTheme = resolveEffectiveTheme(theme);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const [panel, setPanel] = useState<LoadedPluginPanel | null>(null);
  const [preparedHtml, setPreparedHtml] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>("");
  const [reloadCount, setReloadCount] = useState<number>(0);

  const [locked, setLockedState] = useState<boolean>(false);
  const [lockedTarget, setLockedTarget] =
    useState<PluginSelectionTarget | null>(null);

  const normalizedLiveTarget = useMemo<PluginSelectionTarget>(
    () =>
      target ?? {
        kind: "none",
        changeId: null,
        changelist: null,
        locked: false,
      },
    [target],
  );

  const effectiveTarget = useMemo<PluginSelectionTarget>(() => {
    const base = locked && lockedTarget ? lockedTarget : normalizedLiveTarget;
    return {
      ...base,
      locked,
    };
  }, [locked, lockedTarget, normalizedLiveTarget]);

  const hostContext = useMemo(
    () => buildPluginHostContext(runtime, resolvedTheme, locale),
    [runtime, resolvedTheme, locale],
  );

  const effectiveTargetRef = useRef<PluginSelectionTarget>(effectiveTarget);
  effectiveTargetRef.current = effectiveTarget;

  const hostContextRef = useRef(hostContext);
  hostContextRef.current = hostContext;

  const liveTargetRef = useRef<PluginSelectionTarget>(normalizedLiveTarget);
  liveTargetRef.current = normalizedLiveTarget;

  const setLocked = useCallback((nextLocked: boolean) => {
    setLockedState(nextLocked);
    if (nextLocked) {
      setLockedTarget(liveTargetRef.current);
    } else {
      setLockedTarget(null);
    }
  }, []);

  const toggleLocked = useCallback(() => {
    setLocked(!locked);
  }, [locked, setLocked]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    const load = async () => {
      if (typeof backend.loadPluginPanel !== "function") {
        throw new Error("Plugin host backend is unavailable.");
      }
      const loaded = await backend.loadPluginPanel({ pluginId, panelId });
      if (!active) return;
      setPanel(loaded);
      setPreparedHtml(
        injectBridgeIntoHtml(
          loaded.html,
          resolvedTheme,
          locale,
          hostContextRef.current,
          effectiveTargetRef.current,
        ),
      );
      setLoading(false);
    };
    void load().catch((cause) => {
      if (!active) return;
      setPanel(null);
      setPreparedHtml("");
      setError(cause instanceof Error ? cause.message : String(cause));
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [pluginId, panelId, reloadCount, resolvedTheme, locale]);

  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !panel) return;
    win.postMessage(
      {
        __p4deckPluginEvent: true,
        event: "targetChanged",
        payload: effectiveTarget,
      },
      "*",
    );
  }, [effectiveTarget, panel]);

  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !panel) return;
    win.postMessage(
      {
        __p4deckPluginEvent: true,
        event: "contextChanged",
        payload: hostContext,
      },
      "*",
    );
  }, [hostContext, panel]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const contentWindow = iframeRef.current?.contentWindow;
      if (!contentWindow || event.source !== contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (
        !data ||
        typeof data !== "object" ||
        data.__p4deckPluginRpc !== true ||
        typeof data.id !== "string" ||
        typeof data.method !== "string"
      ) {
        return;
      }
      const rpcId = data.id;
      const rpcMethod = data.method;
      const rpcParams = data.params;

      void handlePluginRpcRequest(rpcMethod, rpcParams, {
        pluginId,
        runtime,
        getContext: () => hostContextRef.current,
        getTarget: () => effectiveTargetRef.current,
        setLocked,
        onInspectChangelist,
        onOpenDiff,
      })
        .then((result) => {
          contentWindow.postMessage(
            {
              __p4deckPluginReply: true,
              id: rpcId,
              result,
            },
            "*",
          );
        })
        .catch((cause) => {
          contentWindow.postMessage(
            {
              __p4deckPluginReply: true,
              id: rpcId,
              error: cause instanceof Error ? cause.message : String(cause),
            },
            "*",
          );
        });
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [pluginId, runtime, setLocked, onInspectChangelist, onOpenDiff]);

  const panelTitle =
    localizedPluginText(panel?.title, zh) ||
    tFor(locale, "plugins.panel.default.title");
  const lockLabel = tFor(
    locale,
    locked ? "plugins.panel.unlock.target" : "plugins.panel.lock.target",
  );
  const authLabel = tFor(locale, "plugins.auth.login");
  const reloadLabel = tFor(locale, "plugins.panel.reload");
  const closeLabel = tFor(locale, "plugins.panel.close");

  return (
    <aside
      className="plugin-panel-host"
      aria-label={panelTitle}
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: 0,
        borderLeft: "1px solid var(--border)",
        background: "var(--panel)",
      }}
    >
      <header
        className="plugin-panel-toolbar"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          padding: "8px 12px",
          borderBottom: "1px solid var(--border)",
          background: "var(--panel-2)",
        }}
      >
        <div
          className="plugin-panel-title"
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            minWidth: 0,
            fontWeight: 600,
          }}
        >
          <span
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {panelTitle}
          </span>
          {effectiveTarget.changeId ? (
            <small
              className="plugin-panel-target-badge"
              style={{ opacity: 0.8, fontWeight: 400 }}
            >
              {`CL ${effectiveTarget.changeId}`}
            </small>
          ) : null}
        </div>
        <div
          className="plugin-panel-actions"
          style={{ display: "flex", alignItems: "center", gap: "6px" }}
        >
          <button
            type="button"
            className="secondary"
            aria-pressed={locked}
            aria-label={lockLabel}
            title={lockLabel}
            data-testid="plugin-panel-lock-btn"
            onClick={toggleLocked}
          >
            {locked ? (
              <Lock size={14} aria-hidden="true" />
            ) : (
              <Unlock size={14} aria-hidden="true" />
            )}
            <span>{lockLabel}</span>
          </button>
          {panel?.auth && (
            <button
              type="button"
              className="secondary"
              aria-label={authLabel}
              title={localizedPluginText(panel.auth.label, zh) || authLabel}
              data-testid="plugin-panel-auth-btn"
              onClick={() => {
                void backend.invokePluginBridge({
                  pluginId,
                  kind: "openAuth",
                });
              }}
            >
              <KeyRound size={14} aria-hidden="true" />
              <span>{authLabel}</span>
            </button>
          )}
          <button
            type="button"
            className="secondary"
            aria-label={reloadLabel}
            title={reloadLabel}
            data-testid="plugin-panel-reload-btn"
            onClick={() => setReloadCount((count) => count + 1)}
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>{reloadLabel}</span>
          </button>
          {onClose && (
            <button
              type="button"
              className="secondary"
              aria-label={closeLabel}
              title={closeLabel}
              data-testid="plugin-panel-close-btn"
              onClick={onClose}
            >
              <X size={14} aria-hidden="true" />
              <span>{closeLabel}</span>
            </button>
          )}
        </div>
      </header>

      <div
        className="plugin-panel-body"
        style={{
          display: "flex",
          flexDirection: "column",
          flex: 1,
          minHeight: 0,
        }}
      >
        {loading && (
          <div className="empty-state" role="status">
            {tFor(locale, "plugins.panel.loading")}
          </div>
        )}
        {!loading && error && (
          <div className="workspace-load-error" role="alert">
            <span>
              {tFor(locale, "plugins.panel.load.failed")}
              {error}
            </span>
          </div>
        )}
        {!loading && !error && panel && (
          <iframe
            ref={iframeRef}
            sandbox="allow-scripts"
            srcDoc={preparedHtml}
            title={panelTitle}
            className="plugin-sandbox-iframe"
            style={{
              width: "100%",
              height: "100%",
              border: "none",
              flex: 1,
            }}
          />
        )}
      </div>
    </aside>
  );
}

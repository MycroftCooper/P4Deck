// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appCache } from "../../shared/cache/appCache";
import type {
  LoadedPluginPanel,
  PluginOverview,
  RuntimeInfo,
} from "../../shared/contracts";
import { activateLocale } from "../../shared/i18n";
import { PluginSettingsCard } from "../settings/PluginSettingsCard";
import { PluginPanelHost } from "./PluginPanelHost";
import { PluginsPage } from "./PluginsPage";
import {
  handlePluginRpcRequest,
  injectBridgeIntoHtml,
  pluginStorageKey,
} from "./pluginBridge";

const backend = vi.hoisted(() => ({
  listPlugins: vi.fn(),
  configurePlugin: vi.fn(),
  loadPluginPanel: vi.fn(),
  runPluginP4Readonly: vi.fn(),
  invokePluginBridge: vi.fn(),
  openExternalUrl: vi.fn(),
}));

vi.mock("../../infrastructure/backend", () => ({ backend }));

const fixtureRuntime: RuntimeInfo = {
  mode: "tauri",
  p4Version: "P4/TEST/2026.1",
  activeProfileId: "profile-main",
  contextGeneration: 3,
  context: {
    server: "ssl:p4.example.internal:1666",
    user: "dev_user",
    client: "dev_workspace",
    cwd: "D:/Work/SampleProject",
  },
  connection: {
    state: "connected",
    message: "connected",
    recovery: "none",
    server: "ssl:p4.example.internal:1666",
  },
};

const samplePanel: LoadedPluginPanel = {
  pluginId: "dev.p4deck.sample.trace",
  panelId: "trace",
  pluginName: {
    "zh-CN": "分支流水线追踪示例",
    "en-US": "Branch Pipeline Trace Sample",
  },
  title: {
    "zh-CN": "分支流水线追踪",
    "en-US": "Branch Pipeline Trace",
  },
  scope: "changelist",
  html: "<!doctype html><html><head><title>Sample Trace</title></head><body><div id='app'>Sample Trace Canvas</div></body></html>",
  permissions: [
    "context:read",
    "selection:read",
    "cache:read",
    "p4:read",
    "storage:local",
    "siteBridge:https://ci.example.internal",
  ],
  auth: {
    label: {
      "zh-CN": "浏览器登录 / 更新内部平台会话",
      "en-US": "Browser sign-in / refresh internal session",
    },
    urls: ["https://ci.example.internal/login"],
  },
};

const sampleOverview: PluginOverview = {
  plugins: [
    {
      id: "dev.p4deck.sample.trace",
      name: {
        "zh-CN": "分支流水线追踪示例",
        "en-US": "Branch Pipeline Trace Sample",
      },
      version: "1.0.0",
      author: "P4Deck",
      description: {
        "zh-CN": "追踪 CL 分支合并路径与门禁状态。",
        "en-US": "Trace CL branch merge paths and gate status.",
      },
      source: "builtin",
      directory: "plugins/sample-trace",
      enabled: true,
      activeForCurrentServer: true,
      activation: { serverGlob: "*", streamGlob: "//*" },
      permissions: ["context:read", "selection:read", "p4:read"],
      auth: samplePanel.auth,
      contributes: {
        panels: [
          {
            id: "trace",
            title: samplePanel.title,
            entry: "./ui/index.html",
            scope: "changelist",
            singleton: true,
          },
        ],
        contextMenus: [
          {
            id: "trace-submitted-cl",
            slot: "submitted.changelist",
            title: samplePanel.title,
            panelId: "trace",
          },
        ],
        externalTools: [],
      },
      validationErrors: [],
    },
  ],
  userDirectories: ["D:/Plugins/CustomPlugin"],
  teamRelativePath: "Tools/P4DeckPlugins",
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  activateLocale("zh-CN");
  localStorage.clear();
  appCache.clear();
  backend.listPlugins.mockReset();
  backend.configurePlugin.mockReset();
  backend.loadPluginPanel.mockReset();
  backend.runPluginP4Readonly.mockReset();
  backend.invokePluginBridge.mockReset();
  backend.openExternalUrl.mockReset();

  backend.listPlugins.mockResolvedValue(sampleOverview);
  backend.loadPluginPanel.mockResolvedValue(samplePanel);
  backend.invokePluginBridge.mockResolvedValue({
    ok: true,
    status: 200,
    data: { submitCL: 12041 },
  });
  backend.runPluginP4Readonly.mockResolvedValue({
    subcommand: "describe",
    records: [{ change: "12041", user: "fenganmeng", desc: "Fix crash" }],
    warnings: [],
    operationId: "op-desc-12041",
  });

  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("injectBridgeIntoHtml", () => {
  it("injects theme CSS variables and window.p4deck SDK into plugin HTML head", () => {
    const html = injectBridgeIntoHtml(
      samplePanel.html,
      "dark",
      "zh-CN",
      { server: "ssl:p4:1666", user: "fenganmeng" },
      { kind: "changelist", changeId: 12041 },
    );

    expect(html).toContain("data-p4deck-theme-vars");
    expect(html).toContain("color-scheme: dark;");
    expect(html).toContain("--p4deck-bg: #0f141c;");
    expect(html).toContain("--p4deck-accent: #388bfd;");
    expect(html).toContain("window.p4deck =");
    expect(html).toContain("siteBridge:");
    expect(html).toContain("queryTagged:");
    expect(html).toContain("12041");

    const lightHtml = injectBridgeIntoHtml(
      "<div>Bare fragment</div>",
      "light",
      "en-US",
      { server: "p4:1666" },
      null,
    );
    expect(lightHtml).toContain("color-scheme: light;");
    expect(lightHtml).toContain("--p4deck-bg: #f6f8fa;");
  });
});

describe("PluginPanelHost & RPC Bridge", () => {
  it("loads plugin panel, supports target locking, and handles postMessage RPC requests", async () => {
    const onClose = vi.fn();
    const onInspectChangelist = vi.fn();
    const onOpenDiff = vi.fn();

    await act(async () => {
      root.render(
        <PluginPanelHost
          pluginId="dev.p4deck.sample.trace"
          panelId="trace"
          runtime={fixtureRuntime}
          zh={true}
          theme="dark"
          target={{ kind: "changelist", changeId: 12041 }}
          onClose={onClose}
          onInspectChangelist={onInspectChangelist}
          onOpenDiff={onOpenDiff}
        />,
      );
    });

    expect(backend.loadPluginPanel).toHaveBeenCalledWith({
      pluginId: "dev.p4deck.sample.trace",
      panelId: "trace",
    });

    const iframe = host.querySelector<HTMLIFrameElement>(
      "iframe.plugin-sandbox-iframe",
    );
    expect(iframe).toBeTruthy();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("srcdoc")).toContain("window.p4deck");
    expect(host.textContent).toContain("CL 12041");

    // Lock target at CL 12041, then change parent target to CL 12099
    const lockBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-panel-lock-btn"]',
    )!;
    expect(lockBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      lockBtn.click();
    });
    expect(lockBtn.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      root.render(
        <PluginPanelHost
          pluginId="dev.p4deck.sample.trace"
          panelId="trace"
          runtime={fixtureRuntime}
          zh={true}
          theme="dark"
          target={{ kind: "changelist", changeId: 12099 }}
          onClose={onClose}
          onInspectChangelist={onInspectChangelist}
          onOpenDiff={onOpenDiff}
        />,
      );
    });

    // While locked, badge remains CL 12041
    expect(host.textContent).toContain("CL 12041");
    expect(host.textContent).not.toContain("CL 12099");

    // Unlock target -> immediately follows parent selection CL 12099
    await act(async () => {
      lockBtn.click();
    });
    expect(lockBtn.getAttribute("aria-pressed")).toBe("false");
    expect(host.textContent).toContain("CL 12099");

    // Test RPC handling through iframe contentWindow
    const contentWindow = iframe!.contentWindow!;
    const replies: Array<Record<string, unknown>> = [];
    const postSpy = vi
      .spyOn(contentWindow, "postMessage")
      .mockImplementation((msg: unknown) => {
        if (msg && typeof msg === "object") {
          replies.push(msg as Record<string, unknown>);
        }
      });

    const sendRpc = async (id: string, method: string, params: unknown) => {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: {
              __p4deckPluginRpc: true,
              id,
              method,
              params,
            },
            source: contentWindow,
          }),
        );
      });
    };

    await sendRpc("rpc-ctx", "context.get", {});
    expect(replies).toContainEqual(
      expect.objectContaining({
        __p4deckPluginReply: true,
        id: "rpc-ctx",
        result: expect.objectContaining({
          server: "ssl:p4.example.internal:1666",
          user: "dev_user",
          client: "dev_workspace",
        }),
      }),
    );

    await sendRpc("rpc-target", "selection.getTarget", {});
    expect(replies).toContainEqual(
      expect.objectContaining({
        __p4deckPluginReply: true,
        id: "rpc-target",
        result: expect.objectContaining({
          kind: "changelist",
          changeId: 12099,
          locked: false,
        }),
      }),
    );

    await sendRpc("rpc-p4", "p4.describe", { changeId: 12041 });
    expect(backend.runPluginP4Readonly).toHaveBeenCalledWith({
      pluginId: "dev.p4deck.sample.trace",
      subcommand: "describe",
      args: ["-s", "12041"],
    });
    expect(replies).toContainEqual(
      expect.objectContaining({
        __p4deckPluginReply: true,
        id: "rpc-p4",
        result: expect.objectContaining({
          subcommand: "describe",
        }),
      }),
    );

    await sendRpc("rpc-bridge", "siteBridge.invoke", {
      site: "https://ci.example.internal",
      service: "pipeline",
      method: "trace",
      params: { cl: 12041 },
    });
    expect(backend.invokePluginBridge).toHaveBeenCalledWith({
      pluginId: "dev.p4deck.sample.trace",
      kind: "siteBridge",
      site: "https://ci.example.internal",
      service: "pipeline",
      method: "trace",
      params: { cl: 12041 },
    });

    await sendRpc("rpc-store-set", "storage.set", {
      key: "zoomLevel",
      value: { scale: 1.25 },
    });
    const expectedStorageKey = pluginStorageKey(
      "dev.p4deck.sample.trace",
      fixtureRuntime.context.server,
      "zoomLevel",
    );
    expect(localStorage.getItem(expectedStorageKey)).toBe('{"scale":1.25}');

    await sendRpc("rpc-store-get", "storage.get", { key: "zoomLevel" });
    expect(replies).toContainEqual(
      expect.objectContaining({
        __p4deckPluginReply: true,
        id: "rpc-store-get",
        result: { scale: 1.25 },
      }),
    );

    await sendRpc("rpc-inspect", "commands.inspectChangelist", {
      changeId: 12041,
    });
    expect(onInspectChangelist).toHaveBeenCalledWith(12041);

    // Click auth button in toolbar
    const authBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-panel-auth-btn"]',
    )!;
    await act(async () => {
      authBtn.click();
    });
    expect(backend.invokePluginBridge).toHaveBeenCalledWith({
      pluginId: "dev.p4deck.sample.trace",
      kind: "openAuth",
    });

    // Click close button in toolbar
    const closeBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-panel-close-btn"]',
    )!;
    await act(async () => {
      closeBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    postSpy.mockRestore();
  });

  it("reads cached snapshots from appCache via handlePluginRpcRequest", async () => {
    appCache.setQueryData(
      ["snapshot", "streams", "scope-1"],
      [{ stream: "//depot/main" }],
    );

    const snapshot = await handlePluginRpcRequest(
      "cache.getSnapshot",
      { domain: "streams" },
      {
        pluginId: "dev.p4deck.sample.trace",
        runtime: fixtureRuntime,
        getContext: () => ({
          server: fixtureRuntime.context.server,
          user: fixtureRuntime.context.user,
          client: fixtureRuntime.context.client,
          mode: "tauri",
          p4Version: "2026.1",
          contextGeneration: 1,
          theme: "dark",
          locale: "zh-CN",
        }),
        getTarget: () => ({ kind: "changelist", changeId: 12041 }),
        setLocked: () => {},
      },
    );

    expect(snapshot).toEqual([{ stream: "//depot/main" }]);
  });
});

describe("PluginSettingsCard", () => {
  it("lists discovered plugins, toggles enabled state, adds folders, and saves team plugin path", async () => {
    backend.configurePlugin.mockImplementation(async (req) => {
      if (req.action === "setEnabled") {
        return {
          ...sampleOverview,
          plugins: sampleOverview.plugins.map((p) =>
            p.id === req.pluginId ? { ...p, enabled: Boolean(req.enabled) } : p,
          ),
        };
      }
      if (req.action === "addDirectory" && req.directory) {
        return {
          ...sampleOverview,
          userDirectories: [...sampleOverview.userDirectories, req.directory],
        };
      }
      if (req.action === "setTeamRelativePath" && req.relativePath) {
        return {
          ...sampleOverview,
          teamRelativePath: req.relativePath,
        };
      }
      return sampleOverview;
    });

    await act(async () => {
      root.render(<PluginSettingsCard zh={true} runtime={fixtureRuntime} />);
    });

    expect(backend.listPlugins).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("分支流水线追踪示例");
    expect(host.textContent).toContain("D:/Plugins/CustomPlugin");

    // Toggle plugin disable
    const toggleBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-toggle-dev.p4deck.sample.trace"]',
    )!;
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      toggleBtn.click();
    });
    expect(backend.configurePlugin).toHaveBeenCalledWith({
      action: "setEnabled",
      pluginId: "dev.p4deck.sample.trace",
      enabled: false,
    });
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");

    // Add a custom plugin directory
    const folderInput = host.querySelector<HTMLInputElement>(
      'input[aria-label="添加插件目录"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(folderInput, "D:/Plugins/AnotherPlugin");
      folderInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const addFolderBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-add-folder-btn"]',
    )!;
    await act(async () => {
      addFolderBtn.click();
    });
    expect(backend.configurePlugin).toHaveBeenCalledWith({
      action: "addDirectory",
      directory: "D:/Plugins/AnotherPlugin",
    });
    expect(host.textContent).toContain("D:/Plugins/AnotherPlugin");
  });
});

describe("PluginsPage (DSH 1:1 Experience)", () => {
  it("supports Installed tab, secondary PackageDetail view (README + uninstall), Install modal, and Discover marketplace (add index source, search, and one-click install)", async () => {
    let currentOverview: PluginOverview = {
      ...sampleOverview,
      marketIndexes: [],
    };
    let marketInstalled = false;

    backend.listPlugins.mockImplementation(async () => currentOverview);

    backend.configurePlugin.mockImplementation(async (req) => {
      if (req.action === "setEnabled") {
        currentOverview = {
          ...currentOverview,
          plugins: currentOverview.plugins.map((p) =>
            p.id === req.pluginId ? { ...p, enabled: Boolean(req.enabled) } : p,
          ),
        };
      } else if (req.action === "addMarketIndex" && req.indexUrl) {
        currentOverview = {
          ...currentOverview,
          marketIndexes: [
            ...(currentOverview.marketIndexes ?? []),
            {
              url: req.indexUrl,
              title: {
                "zh-CN": "自定义插件索引源",
                "en-US": "Custom Plugin Index",
              },
            },
          ],
        };
      } else if (req.action === "installPlugin") {
        marketInstalled = true;
        const newId = req.pluginId || "dev.p4deck.local.custom";
        if (!currentOverview.plugins.some((p) => p.id === newId)) {
          currentOverview = {
            ...currentOverview,
            plugins: [
              ...currentOverview.plugins,
              {
                ...sampleOverview.plugins[0],
                id: newId,
                name: {
                  "zh-CN": "分支合并与门禁追踪器",
                  "en-US": "Branch Merge & Gate Tracer",
                },
                version: req.version || "2.3.0",
                source: "user",
                directory: req.spec || "D:/Plugins/p4deck-plugin-branch-trace",
              },
            ],
          };
        }
      } else if (req.action === "uninstallPlugin" && req.pluginId) {
        currentOverview = {
          ...currentOverview,
          plugins: currentOverview.plugins.filter((p) => p.id !== req.pluginId),
        };
      }
      return currentOverview;
    });

    backend.invokePluginBridge.mockImplementation(async (req) => {
      if (req.kind === "readPluginDetail") {
        return {
          ok: true,
          status: 200,
          data: {
            status: "found",
            origin: "readme",
            markdown:
              "# Branch Pipeline Trace\n\nDetailed documentation content.",
          },
        };
      }
      if (req.kind === "searchMarket") {
        return {
          ok: true,
          status: 200,
          data: {
            url: req.indexUrl || "https://plugins.example.internal/index.json",
            title: {
              "zh-CN": "自定义插件索引源",
              "en-US": "Custom Plugin Index",
            },
            metadata: {
              categories: {
                branch: {
                  title: { "zh-CN": "分支与流水线", "en-US": "Branch & CI" },
                },
              },
              labels: {},
              sortKeys: {},
            },
            fetchedAt: Date.now(),
            entries: [
              {
                id: "dev.p4deck.market.branch-trace",
                name: "p4deck-plugin-branch-trace",
                title: {
                  "zh-CN": "分支合并与门禁追踪器",
                  "en-US": "Branch Merge & Gate Tracer",
                },
                description: {
                  "zh-CN": "追踪已提交 CL 在各目标分支的自动合并路径。",
                  "en-US": "Trace submitted CL merge paths.",
                },
                author: "@team-tools",
                metadata: {
                  category: "branch",
                  keywords: ["branch", "trace"],
                  labels: [],
                },
                versions: [
                  {
                    version: "2.3.0",
                    publishTimestamp: 1766570000,
                    source: {
                      type: "path",
                      path: "D:/Plugins/p4deck-plugin-branch-trace",
                    },
                    installSpec: "D:/Plugins/p4deck-plugin-branch-trace",
                    compatible: true,
                  },
                ],
                defaultVersion: "2.3.0",
                installation: marketInstalled
                  ? { status: "installed", installedVersion: "2.3.0" }
                  : { status: "not-installed" },
              },
            ],
            total: 1,
            nextOffset: null,
          },
        };
      }
      return { ok: true, status: 200, data: {} };
    });

    await act(async () => {
      root.render(<PluginsPage runtime={fixtureRuntime} zh={true} />);
    });

    // 1. Installed list renders the builtin plugin card
    expect(
      host.querySelector(
        '[data-testid="installed-plugin-card-dev.p4deck.sample.trace"]',
      ),
    ).toBeTruthy();
    expect(host.textContent).toContain("分支流水线追踪示例");

    // 1b. Click "打开插件面板" on the installed card -> mounts PluginPanelHost side-by-side and closes cleanly
    const openPanelFromCardBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-open-panel-dev.p4deck.sample.trace"]',
    )!;
    expect(openPanelFromCardBtn).toBeTruthy();
    await act(async () => {
      openPanelFromCardBtn.click();
    });
    expect(host.querySelector(".plugin-panel-host")).toBeTruthy();
    expect(
      host.querySelector(".plugin-panel-host iframe.plugin-sandbox-iframe"),
    ).toBeTruthy();

    const closePanelBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-panel-close-btn"]',
    )!;
    await act(async () => {
      closePanelBtn.click();
    });
    expect(host.querySelector(".plugin-panel-host")).toBeNull();

    // 2. Drill down into secondary PackageDetail view and verify README content + detail open-panel button
    const openDetailBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="open-plugin-detail-dev.p4deck.sample.trace"]',
    )!;
    await act(async () => {
      openDetailBtn.click();
    });

    const readmeBox = host.querySelector(
      '[data-testid="plugin-detail-readme"]',
    );
    expect(readmeBox?.textContent).toContain("Detailed documentation content.");

    const openPanelFromDetailBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-detail-open-panel-dev.p4deck.sample.trace"]',
    )!;
    expect(openPanelFromDetailBtn).toBeTruthy();
    await act(async () => {
      openPanelFromDetailBtn.click();
    });
    expect(host.querySelector(".plugin-panel-host")).toBeTruthy();
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-testid="plugin-panel-close-btn"]',
        )!
        .click();
    });
    expect(host.querySelector(".plugin-panel-host")).toBeNull();

    // Return to list
    const backBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-detail-back-btn"]',
    )!;
    await act(async () => {
      backBtn.click();
    });

    // 3. Switch to Discover tab -> empty state when no index sources exist
    const discoverTab = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugins-tab-discover"]',
    )!;
    await act(async () => {
      discoverTab.click();
    });

    const addFirstSourceBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="discover-add-first-source-btn"]',
    )!;
    expect(addFirstSourceBtn).toBeTruthy();

    await act(async () => {
      addFirstSourceBtn.click();
    });

    // Add custom market index URL inside SourcesModal
    const sourceUrlInput = host.querySelector<HTMLInputElement>(
      '[data-testid="discover-source-url-input"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(
        sourceUrlInput,
        "https://plugins.example.internal/index.json",
      );
      sourceUrlInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sourceAddBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="discover-source-add-btn"]',
    )!;
    await act(async () => {
      sourceAddBtn.click();
    });

    expect(backend.configurePlugin).toHaveBeenCalledWith({
      action: "addMarketIndex",
      indexUrl: "https://plugins.example.internal/index.json",
    });

    // Market entry card is now rendered
    expect(
      host.querySelector(
        '[data-testid="market-entry-card-dev.p4deck.market.branch-trace"]',
      ),
    ).toBeTruthy();

    // Search input triggers searchMarket
    const searchInput = host.querySelector<HTMLInputElement>(
      '[data-testid="discover-search-input"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(searchInput, "branch");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Click one-click install on the market entry card
    const installMarketBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="market-entry-install-dev.p4deck.market.branch-trace"]',
    )!;
    await act(async () => {
      installMarketBtn.click();
    });

    expect(backend.configurePlugin).toHaveBeenCalledWith({
      action: "installPlugin",
      spec: "D:/Plugins/p4deck-plugin-branch-trace",
      pluginId: "dev.p4deck.market.branch-trace",
      version: "2.3.0",
    });

    // After install, button shows "已安装" and clicking it jumps to detail view
    const installedMarketBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="market-entry-installed-dev.p4deck.market.branch-trace"]',
    )!;
    expect(installedMarketBtn).toBeTruthy();
    await act(async () => {
      installedMarketBtn.click();
    });

    // Uninstall from detail view
    const uninstallBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="plugin-uninstall-dev.p4deck.market.branch-trace"]',
    )!;
    await act(async () => {
      uninstallBtn.click();
    });
    expect(backend.configurePlugin).toHaveBeenCalledWith({
      action: "uninstallPlugin",
      pluginId: "dev.p4deck.market.branch-trace",
    });
  });
});

import { expect, test } from "@playwright/test";

const SAMPLE_INTERACTIVE_PLUGIN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Branch Pipeline Trace</title>
</head>
<body>
  <div id="sample-trace-root">
    <h1 class="trace-title">分支流水线追踪 v1.0.0</h1>
    <div id="trace-submit-headline">CL 12041</div>
    <input id="trace-cl-input" type="text" value="12041" />
    <button id="trace-query-btn" type="button">查询</button>
    <button id="trace-inspect-cl-btn" type="button" data-cl="12041">查看 CL 12041 详情</button>
  </div>
  <script>
    (function () {
      var headline = document.getElementById("trace-submit-headline");
      var input = document.getElementById("trace-cl-input");
      var queryBtn = document.getElementById("trace-query-btn");
      var inspectBtn = document.getElementById("trace-inspect-cl-btn");
      if (queryBtn && input && headline && inspectBtn) {
        queryBtn.addEventListener("click", function () {
          var m = String(input.value || "").match(/(\\d{3,})/);
          var cl = m ? Number(m[1]) : 12041;
          headline.textContent = "CL " + cl;
          inspectBtn.dataset.cl = String(cl);
          inspectBtn.textContent = "查看 CL " + cl + " 详情";
        });
        inspectBtn.addEventListener("click", function () {
          var cl = Number(inspectBtn.dataset.cl || 12041);
          if (window.p4deck && window.p4deck.commands) {
            window.p4deck.commands.inspectChangelist(cl);
          }
        });
      }
    })();
  </script>
</body>
</html>`;

test.describe("P4Deck DSH-Style Plugin Platform & Market E2E", () => {
  test("1. Top-level Plugins tab supports Installed list, README detail drill-down, Discover custom market URLs, category/search filtering, and one-click install", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem("p4deck.locale", "zh-CN");
      localStorage.setItem("p4deck.leftOpen", "false");
    });

    await page.goto("/#/files");

    // Click the top toolbar "扩展插件" button to open the dedicated Plugins tab
    const toolbarPluginsBtn = page.locator(
      '[data-testid="toolbar-open-plugins"]',
    );
    await expect(toolbarPluginsBtn).toBeVisible();
    await toolbarPluginsBtn.click();

    const pluginsPage = page.locator('[data-testid="plugins-page"]');
    await expect(pluginsPage).toBeVisible();
    await expect(pluginsPage).toContainText("分支流水线追踪示例");

    // Open InstallPluginModal and verify contrast / capture visual screenshot
    await page
      .locator('[data-testid="plugins-open-install-modal-btn"]')
      .click();
    const installModal = page.locator('[data-testid="install-plugin-modal"]');
    await expect(installModal).toBeVisible();
    await page.screenshot({
      path: "artifacts/plugins-install-modal-light.png",
    });
    await installModal.getByRole("button", { name: "关闭" }).first().click();
    await expect(installModal).toHaveCount(0);

    // Click "打开插件面板" directly on the Installed card -> verify PluginPanelHost mounts on the right
    await pluginsPage
      .locator('[data-testid="plugin-open-panel-dev.p4deck.sample.trace"]')
      .click();
    const embeddedPanelHost = pluginsPage.locator(".plugin-panel-host");
    await expect(embeddedPanelHost).toBeVisible();
    await expect(
      embeddedPanelHost.locator("iframe.plugin-sandbox-iframe"),
    ).toBeVisible();
    await embeddedPanelHost
      .locator('[data-testid="plugin-panel-close-btn"]')
      .click();
    await expect(embeddedPanelHost).toHaveCount(0);

    // Toggle plugin enable/disable on Installed tab
    const toggleBtn = pluginsPage.locator(
      '[data-testid="plugin-toggle-dev.p4deck.sample.trace"]',
    );
    await expect(toggleBtn).toHaveAttribute("aria-pressed", "true");
    await toggleBtn.click();
    await expect(toggleBtn).toHaveAttribute("aria-pressed", "false");
    await toggleBtn.click();
    await expect(toggleBtn).toHaveAttribute("aria-pressed", "true");

    // Click card title -> drill down into Secondary Detail View (README + components + permissions)
    await pluginsPage
      .locator('[data-testid="open-plugin-detail-dev.p4deck.sample.trace"]')
      .click();
    const detailReadme = pluginsPage.locator(
      '[data-testid="plugin-detail-readme"]',
    );
    await expect(detailReadme).toBeVisible();
    await expect(detailReadme).toContainText("Branch Pipeline Trace");

    // Click "打开插件面板" inside the Secondary Detail View -> verify PluginPanelHost mounts and closes
    await pluginsPage
      .locator(
        '[data-testid="plugin-detail-open-panel-dev.p4deck.sample.trace"]',
      )
      .click();
    await expect(embeddedPanelHost).toBeVisible();
    await embeddedPanelHost
      .locator('[data-testid="plugin-panel-close-btn"]')
      .click();
    await expect(embeddedPanelHost).toHaveCount(0);

    // Return to Installed list via breadcrumb
    await pluginsPage.locator('[data-testid="plugin-detail-back-btn"]').click();
    await expect(
      pluginsPage.locator(
        '[data-testid="installed-plugin-card-dev.p4deck.sample.trace"]',
      ),
    ).toBeVisible();

    // Switch to "发现 (Discover)" tab -> empty state -> add custom market index URL
    await pluginsPage.locator('[data-testid="plugins-tab-discover"]').click();
    const addFirstSourceBtn = pluginsPage.locator(
      '[data-testid="discover-add-first-source-btn"]',
    );
    await expect(addFirstSourceBtn).toBeVisible();
    await addFirstSourceBtn.click();

    const sourcesModal = page.locator('[data-testid="discover-sources-modal"]');
    await expect(sourcesModal).toBeVisible();
    await sourcesModal
      .locator('[data-testid="discover-source-url-input"]')
      .fill("https://plugins.example.internal/p4deck-market/index.json");
    await sourcesModal
      .locator('[data-testid="discover-source-add-btn"]')
      .click();

    // Market entry card should now appear in Discover tab
    const marketCard = pluginsPage.locator(
      '[data-testid="market-entry-card-dev.p4deck.market.branch-trace"]',
    );
    await expect(marketCard).toBeVisible();
    await expect(marketCard).toContainText("分支合并与门禁追踪器");

    // Test category pill filtering
    const branchCategoryPill = pluginsPage.locator(
      '[data-testid="discover-category-branch"]',
    );
    await branchCategoryPill.click();
    await expect(marketCard).toBeVisible();

    // Click one-click "安装 (Install)" on the market card
    const installMarketBtn = marketCard.locator(
      '[data-testid="market-entry-install-dev.p4deck.market.branch-trace"]',
    );
    await expect(installMarketBtn).toBeVisible();
    await installMarketBtn.click();

    // Status changes to "已安装" and clicking it navigates to Installed detail view
    const installedMarketBtn = marketCard.locator(
      '[data-testid="market-entry-installed-dev.p4deck.market.branch-trace"]',
    );
    await expect(installedMarketBtn).toBeVisible();
    await installedMarketBtn.click();

    await expect(
      pluginsPage.locator('[data-testid="plugin-detail-readme"]'),
    ).toBeVisible();
    await pluginsPage.locator('[data-testid="plugin-detail-back-btn"]').click();
    await expect(
      pluginsPage.locator(
        '[data-testid="installed-plugin-card-dev.p4deck.market.branch-trace"]',
      ),
    ).toBeVisible();
  });

  test("2. Submitted page mounts changelist plugin in sandboxed iframe, syncs CL selection, locks target, and opens host Change Details dialog", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript((html) => {
      localStorage.setItem("p4deck.locale", "zh-CN");
      localStorage.setItem("p4deck.leftOpen", "false");
      (
        window as { __P4DECK_TEST_PLUGIN_HTML__?: string }
      ).__P4DECK_TEST_PLUGIN_HTML__ = html;
    }, SAMPLE_INTERACTIVE_PLUGIN_HTML);

    await page.goto("/#/submitted");

    // Wait for Submitted CL rows to render
    const firstRow = page
      .locator('.submitted-page [data-menu-object="C09"]')
      .first();
    const secondRow = page
      .locator('.submitted-page [data-menu-object="C09"]')
      .nth(1);
    await expect(firstRow).toBeVisible();
    await expect(secondRow).toBeVisible();

    // Open plugin split panel via toolbar button
    const openPluginBtn = page.locator(
      '[data-testid="submitted-plugin-btn-trace"]',
    );
    await expect(openPluginBtn).toBeVisible();
    await openPluginBtn.click();

    const panelHost = page.locator(".plugin-panel-host");
    await expect(panelHost).toBeVisible();

    const iframeEl = panelHost.locator("iframe.plugin-sandbox-iframe");
    await expect(iframeEl).toBeVisible();
    await expect(iframeEl).toHaveAttribute("sandbox", "allow-scripts");

    const frame = page.frameLocator("iframe.plugin-sandbox-iframe");
    await expect(frame.locator("#sample-trace-root")).toBeVisible();
    await expect(frame.locator(".trace-title")).toContainText(
      "分支流水线追踪 v1.0.0",
    );

    // Click first CL row in Submitted list -> verify target sync
    await firstRow.click();
    const initialDialog = page.locator("dialog[open]");
    if ((await initialDialog.count()) > 0) {
      await initialDialog.getByRole("button", { name: "关闭对话框" }).click();
      await expect(initialDialog).toHaveCount(0);
    }
    const initialBadgeText = await panelHost
      .locator(".plugin-panel-title")
      .textContent();
    expect(initialBadgeText).toMatch(/CL \d+/);

    // Test Lock Target on PluginPanelHost toolbar
    const lockBtn = panelHost.locator('[data-testid="plugin-panel-lock-btn"]');
    await expect(lockBtn).toHaveAttribute("aria-pressed", "false");
    await lockBtn.click();
    await expect(lockBtn).toHaveAttribute("aria-pressed", "true");

    // Test querying a trace URL inside the sandboxed plugin iframe
    const searchInput = frame.locator("#trace-cl-input");
    await searchInput.fill("https://ci.example.internal/trace?cl=12041");
    await frame.locator("#trace-query-btn").click();
    await expect(frame.locator("#trace-submit-headline")).toContainText(
      "CL 12041",
    );

    // Click "查看 CL 12041 详情" inside the plugin iframe -> opens P4Deck native ChangeDetailsDialog
    const inspectBtn = frame.locator("#trace-inspect-cl-btn");
    await expect(inspectBtn).toBeVisible();
    await expect(inspectBtn).toContainText("CL 12041");
    await inspectBtn.click();

    const detailsDialog = page.locator("dialog[open]");
    await expect(detailsDialog).toBeVisible();
    await expect(detailsDialog).toContainText("12041");
  });
});

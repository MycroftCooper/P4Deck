// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
const listen = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));

import { tauriBackend } from "./tauriBackend";

beforeEach(() => {
  invoke.mockReset();
  listen.mockReset();
});

it("uses fixed native log commands and subscribes to log deletion across windows", async () => {
  await tauriBackend.openLogsFolder();
  expect(invoke).toHaveBeenLastCalledWith("open_logs_folder");
  await tauriBackend.deleteAllLogs();
  expect(invoke).toHaveBeenLastCalledWith("delete_all_logs", { request: {} });
  const callback = vi.fn();
  await tauriBackend.subscribeLogsCleared(callback);
  expect(listen).toHaveBeenLastCalledWith("logs-cleared", callback);
});

it("routes cancel-all to the runner instead of a particular task", async () => {
  await tauriBackend.cancelAllOperations();
  expect(invoke).toHaveBeenCalledExactlyOnceWith("cancel_all_operations");
});

it("routes configuration backup commands through narrow native commands", async () => {
  const create = {
    localStorage: [{ key: "p4deck.ui", value: '{"compact":true}' }],
  };
  invoke.mockResolvedValue({ backup: { fileName: "safe.json" } });
  await tauriBackend.createConfigBackup({ request: create, operationId: "op" });
  expect(invoke).toHaveBeenLastCalledWith("create_config_backup", {
    request: { request: create, operationId: "op" },
  });
  await tauriBackend.listConfigBackups();
  expect(invoke).toHaveBeenLastCalledWith("list_config_backups");
  const restore = { fileName: "safe.json", localStorage: create.localStorage };
  await tauriBackend.restoreConfigBackup({
    request: restore,
    operationId: "op",
  });
  expect(invoke).toHaveBeenLastCalledWith("restore_config_backup", {
    request: { request: restore, operationId: "op" },
  });
  await tauriBackend.openConfigBackupsFolder();
  expect(invoke).toHaveBeenLastCalledWith("open_config_backups_folder");
});

it("passes profile activation and workspace switch requests unchanged", async () => {
  invoke.mockResolvedValue({ profiles: [] });
  await tauriBackend.listConnectionProfiles();
  expect(invoke).toHaveBeenLastCalledWith("list_connection_profiles");
  await tauriBackend.getActiveConnectionProfile();
  expect(invoke).toHaveBeenLastCalledWith("get_active_connection_profile");
  const create = {
    expectedRevision: 4,
    name: "Work",
    context: { server: "p4:1666", user: "alice", client: "main" },
  };
  await tauriBackend.createConnectionProfile(create);
  expect(invoke).toHaveBeenLastCalledWith("create_connection_profile", {
    request: create,
  });
  const update = { ...create, expectedRevision: 5, id: "profile-id" };
  await tauriBackend.updateConnectionProfile(update);
  expect(invoke).toHaveBeenLastCalledWith("update_connection_profile", {
    request: update,
  });
  const remove = { expectedRevision: 6, id: "old-profile" };
  await tauriBackend.deleteConnectionProfile(remove);
  expect(invoke).toHaveBeenLastCalledWith("delete_connection_profile", {
    request: remove,
  });
  const activate = { expectedRevision: 5, id: "profile-id" };
  await tauriBackend.setActiveConnectionProfile(activate);
  expect(invoke).toHaveBeenLastCalledWith("set_active_connection_profile", {
    request: activate,
  });
  const workspace = { expectedGeneration: 9, client: "other-client" };
  await tauriBackend.switchWorkspace(workspace);
  expect(invoke).toHaveBeenLastCalledWith("switch_workspace", {
    request: workspace,
  });
});

it("passes draft-scoped connection browse and guarded create requests unchanged", async () => {
  const context = {
    server: "ssl:p4.example:1666",
    user: "new-user",
    client: "",
    cwd: "C:/work",
  };
  const directory = {
    context,
    requestGeneration: 7,
    operationId: "directory-7",
    prefix: "new",
  };
  invoke.mockResolvedValue({ items: [] });
  await tauriBackend.browseConnectionUsers(directory);
  expect(invoke).toHaveBeenLastCalledWith("browse_connection_users", {
    request: directory,
  });
  await tauriBackend.browseConnectionWorkspaces(directory);
  expect(invoke).toHaveBeenLastCalledWith("browse_connection_workspaces", {
    request: directory,
  });

  const userRequest = {
    context,
    requestGeneration: 7,
    operationId: "user-preflight-7",
    plan: {
      name: "new-user",
      fullName: "New User",
      email: "new-user@example.invalid",
    },
  };
  await tauriBackend.preflightCreateConnectionUser(userRequest);
  expect(invoke).toHaveBeenLastCalledWith("preflight_create_connection_user", {
    request: userRequest,
  });
  const workspaceRequest = {
    context,
    requestGeneration: 7,
    operationId: "workspace-preflight-7",
    plan: {
      name: "new-workspace",
      root: "C:/work/new-workspace",
      mapping: { kind: "stream" as const, stream: "//depot/main" },
      syncMode: "standard" as const,
    },
  };
  await tauriBackend.preflightCreateConnectionWorkspace(workspaceRequest);
  expect(invoke).toHaveBeenLastCalledWith(
    "preflight_create_connection_workspace",
    { request: workspaceRequest },
  );

  const confirmation = {
    token: "one-use-token",
    context,
    requestGeneration: 7,
    stateDigest: "connection-state-7",
    confirmed: true,
  };
  await tauriBackend.confirmCreateConnectionUser(confirmation);
  expect(invoke).toHaveBeenLastCalledWith("confirm_create_connection_user", {
    confirmation,
  });
  await tauriBackend.confirmCreateConnectionWorkspace(confirmation);
  expect(invoke).toHaveBeenLastCalledWith(
    "confirm_create_connection_workspace",
    { confirmation },
  );
});

it("passes only the narrow submitted-detail request through the Tauri adapter", async () => {
  const request = { changeId: 42, operationId: "detail-42" };
  invoke.mockResolvedValue({ changeId: 42 });
  await tauriBackend.getSubmittedChangeDetail(request);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(
    "get_submitted_change_detail",
    { request },
  );
  expect(JSON.stringify(invoke.mock.calls[0])).not.toContain('"files"');
});

it("passes a generation-bound Swarm request through the narrow opener command", async () => {
  const request = {
    url: "https://swarm.example/changes/42",
    expectedProfileId: "profile-a",
    expectedContextGeneration: 9,
  };
  invoke.mockResolvedValue(undefined);
  await tauriBackend.openSwarmLink(request);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("open_swarm_link", {
    request,
  });
});

it("passes typed sync preview and confirmation requests through narrow commands", async () => {
  const request = {
    paths: ["//depot/main/..."],
    revision: { kind: "change" as const, value: "42" },
    force: false,
    operationId: "sync-preview-42",
  };
  invoke.mockResolvedValue({ ready: true });
  await tauriBackend.previewSync(request);
  expect(invoke).toHaveBeenLastCalledWith("preview_sync", { request });
  const confirmation = {
    token: "one-use-token",
    target: {
      server: "server:1666",
      user: "alice",
      client: "main",
      workspace: "C:/work",
      contextGeneration: 7,
      paths: request.paths,
      revision: request.revision,
      force: false,
    },
    acknowledgeForce: false,
    operationId: "sync-42",
  };
  await tauriBackend.confirmSync(confirmation);
  expect(invoke).toHaveBeenLastCalledWith("confirm_sync", { confirmation });
});

it("routes one-click Get Latest through the narrow sync_latest command", async () => {
  const request = {
    paths: ["//depot/main/a.txt"],
    revision: { kind: "head" as const, value: "" },
    operationId: "get-latest-42",
  };
  invoke.mockResolvedValue({
    outcome: "succeeded",
    message: "ok",
    affectedPaths: request.paths,
    counts: {
      added: 0,
      updated: 1,
      deleted: 0,
      upToDate: 0,
      warnings: 0,
      conflicts: 0,
    },
    refreshWorkspace: true,
    refreshDepot: true,
  });
  const result = await tauriBackend.syncLatest(request);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("sync_latest", { request });
  expect(result.outcome).toBe("succeeded");
});

it("passes a generation-bound P4VFS inspection request through its narrow command", async () => {
  const request = {
    expectedContextGeneration: 7,
    operationId: "vfs-inspect-7",
  };
  invoke.mockResolvedValue({ mode: "virtual", ready: true });
  await tauriBackend.inspectP4Vfs(request);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("inspect_p4vfs", {
    request,
  });
});

it("passes immutable stream-switch preflight and confirmation payloads unchanged", async () => {
  const request = {
    targetStream: "//depot/开发 stream",
    mode: "viewOnly" as const,
    operationId: "stream-preview-42",
  };
  invoke.mockResolvedValue({ ready: true });
  await tauriBackend.preflightStreamSwitch(request);
  expect(invoke).toHaveBeenLastCalledWith("preflight_stream_switch", {
    request,
  });
  const confirmation = {
    token: "one-use-stream-token",
    target: {
      server: "server:1666",
      user: "alice",
      client: "main",
      workspace: "C:/work",
      activeProfileId: "profile-1",
      contextGeneration: 7,
      currentStream: "//depot/main",
      targetStream: request.targetStream,
      targetType: "development",
      targetParent: "//depot/main",
      mode: request.mode,
      clientSpecDigest: "client-digest",
      streamSpecDigest: "stream-digest",
      riskDigest: "risk-digest",
    },
    previewDigest: "preview-digest",
    acknowledgeWarnings: true,
    operationId: "stream-switch-42",
  };
  await tauriBackend.confirmStreamSwitch(confirmation);
  expect(invoke).toHaveBeenLastCalledWith("confirm_stream_switch", {
    confirmation,
  });
});

it("passes the generation-bound Stream Graph query through unchanged", async () => {
  const query = {
    operationId: "stream-graph-42",
    requestGeneration: 5,
    depotPrefix: "//depot/项目",
    text: "release 流",
    includeDeleted: true,
    pageSize: 50,
    cursor: "opaque-one-use-stream-cursor",
    refresh: true,
  };
  invoke.mockResolvedValue({ nodes: [], edges: [], simulated: false });
  await tauriBackend.queryStreamGraph(query);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("query_stream_graph", {
    query,
  });
});

it("passes narrow Branch Mapping list, detail, preview, preflight and confirmation payloads unchanged", async () => {
  const query = {
    operationId: "branch-list-42",
    requestGeneration: 8,
    nameFilter: "release 映射",
    owner: "alice",
    pageSize: 25,
    cursor: "opaque-one-use-branch-cursor",
  };
  invoke.mockResolvedValue({ items: [], simulated: false });
  await tauriBackend.queryBranchMappings(query);
  expect(invoke).toHaveBeenLastCalledWith("query_branch_mappings", { query });

  const detail = {
    operationId: "branch-detail-42",
    requestGeneration: 8,
    name: "release-map",
  };
  await tauriBackend.getBranchMappingDetail(detail);
  expect(invoke).toHaveBeenLastCalledWith("get_branch_mapping_detail", {
    query: detail,
  });

  const preview = {
    ...detail,
    direction: "reverse" as const,
    limit: 100,
  };
  await tauriBackend.previewBranchMappingImpact(preview);
  expect(invoke).toHaveBeenLastCalledWith("preview_branch_mapping_impact", {
    query: preview,
  });

  const request = {
    mode: "delete" as const,
    name: "release-map",
    operationId: "branch-preflight-42",
  };
  await tauriBackend.preflightBranchMappingMutation(request);
  expect(invoke).toHaveBeenLastCalledWith("preflight_branch_mapping_mutation", {
    request,
  });

  const confirmation = {
    token: "one-use-token",
    target: {
      activeProfileId: "profile-1",
      contextGeneration: 8,
      server: "ssl:1666",
      user: "alice",
      client: "main",
      mode: "delete" as const,
      name: "release-map",
      currentExists: true,
      currentDigest: "current-digest",
    },
    previewDigest: "preview-digest",
    acknowledgeDangerousDelete: true,
    operationId: "branch-confirm-42",
  };
  await tauriBackend.confirmBranchMappingMutation(confirmation);
  expect(invoke).toHaveBeenLastCalledWith("confirm_branch_mapping_mutation", {
    confirmation,
  });
});

it("passes the typed submitted query and opaque cursor through unchanged", async () => {
  const query = {
    operationId: "submitted-query-42",
    requestGeneration: 9,
    keyword: "修复",
    users: ["alice"],
    clients: ["unicode-client"],
    depotPath: "//depot/项目/...",
    stream: "//depot/项目",
    from: "2026-10-01T00:00:00+08:00",
    to: "2026-10-09T23:59:59+08:00",
    jobs: ["JOB-42"],
    hasJob: true,
    mergeClassifications: ["unknown" as const, "suspectedMerge" as const],
    hideReliableMerges: true,
    pageSize: 50,
    cursor: "opaque-v1-cursor",
  };
  invoke.mockResolvedValue({ items: [], hasMore: false });
  await tauriBackend.queryChangelists(query);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("query_changelists", {
    query,
  });
});

it("passes the narrow global search query through unchanged", async () => {
  const query = {
    operationId: "global-search-42",
    requestGeneration: 12,
    text: "你好 [asset]",
    kinds: [
      "workspaceFile" as const,
      "job" as const,
      "stream" as const,
      "shelf" as const,
    ],
    pageSize: 25,
    cursor: "opaque-global-cursor",
  };
  invoke.mockResolvedValue({ groups: [], hasMore: false, simulated: false });
  await tauriBackend.globalSearch(query);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("global_search", { query });
});

it("passes diagnostic filters unchanged and listens to the narrow alert event", async () => {
  const query = {
    state: "failed" as const,
    category: "submit" as const,
    from: "2026-10-01T00:00:00Z",
    to: "2026-10-09T00:00:00Z",
    keyword: "op-safe",
    cursor: "opaque-journal-cursor",
    limit: 50,
  };
  invoke.mockResolvedValue({ records: [] });
  await tauriBackend.queryOperationJournal(query);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("query_operation_journal", {
    query,
  });
  const callback = vi.fn();
  listen.mockResolvedValue(() => undefined);
  await tauriBackend.subscribeDiagnosticAlerts(callback);
  expect(listen).toHaveBeenCalledWith("diagnostic-alert", expect.any(Function));
  const handler = listen.mock.calls[0][1];
  handler({ payload: { operationId: "op-safe", level: "error" } });
  expect(callback).toHaveBeenCalledWith({
    operationId: "op-safe",
    level: "error",
  });
});

it("routes single-revision Undo preview and confirmation through dedicated commands", async () => {
  const request = {
    depotPath: "//depot/f.txt",
    revision: 17,
    changelistId: 901,
  };
  invoke.mockResolvedValue({});
  await tauriBackend.previewUndo(request);
  expect(invoke).toHaveBeenLastCalledWith("preview_undo", { request });
  const confirmation = { target: request, token: "reviewed" };
  await tauriBackend.confirmUndo(confirmation);
  expect(invoke).toHaveBeenLastCalledWith("confirm_undo", { confirmation });
});

it("serializes the strict revision graph envelope without routing tags", async () => {
  const request = {
    scope: {
      server: "mock",
      user: "u",
      client: "c",
      workspace: "",
      contextGeneration: 1,
      fileIdentity: "//mock/main/file",
    },
    revisionLimit: 100,
    cursor: "page-2",
    refresh: true,
    operationId: "graph-test",
  };
  await tauriBackend.getRevisionGraph(request);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("get_revision_graph", {
    request,
  });
  expect(JSON.parse(JSON.stringify(invoke.mock.calls[0][1]))).toEqual({
    request,
  });
});

it("detects and runs the external merge tool through narrow commands", async () => {
  invoke.mockResolvedValueOnce({
    available: true,
    executable: "C:\\Program Files\\Perforce\\p4merge.exe",
    source: "commonPath",
  });
  const info = await tauriBackend.detectExternalMergeTool();
  expect(invoke).toHaveBeenLastCalledWith("detect_external_merge_tool");
  expect(info).toEqual({
    available: true,
    executable: "C:\\Program Files\\Perforce\\p4merge.exe",
    source: "commonPath",
  });

  const request = { sessionId: "session-1", result: "reviewed\n" };
  invoke.mockResolvedValueOnce({
    status: "completed",
    result: "merged\n",
    exitCode: 0,
    operationIds: [],
  });
  const result = await tauriBackend.runExternalMerge(request);
  expect(invoke).toHaveBeenLastCalledWith("run_external_merge", { request });
  expect(result.status).toBe("completed");
  expect(result.result).toBe("merged\n");
});

it("routes read-only resolve stats through resolve_stats", async () => {
  const request = {
    depotPath: "//depot/a",
    baseDepotPath: "//depot/a",
    baseRevision: 2,
    sourceDepotPath: "//depot/a",
    sourceRevision: 3,
    targetPath: "C:/workspace/a",
  };
  invoke.mockResolvedValue({
    base: { revision: 2, change: 41 },
    source: { revision: 3, diffBlocks: 2 },
    target: { baseRevision: 2, diffBlocks: 4 },
    conflicts: 3,
  });
  const stats = await tauriBackend.resolveStats(request);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("resolve_stats", { request });
  expect(stats.conflicts).toBe(3);
});

it("routes plugin discovery, configuration, panel loading, readonly P4, and site bridge IPC commands", async () => {
  invoke.mockResolvedValueOnce({
    plugins: [],
    userDirectories: [],
    teamRelativePath: "Tools/P4DeckPlugins",
  });
  await tauriBackend.listPlugins();
  expect(invoke).toHaveBeenLastCalledWith("list_plugins");

  const configRequest = {
    action: "setEnabled" as const,
    pluginId: "dev.p4deck.sample.trace",
    enabled: false,
  };
  invoke.mockResolvedValueOnce({
    plugins: [],
    userDirectories: [],
    teamRelativePath: "Tools/P4DeckPlugins",
  });
  await tauriBackend.configurePlugin(configRequest);
  expect(invoke).toHaveBeenLastCalledWith("configure_plugin", {
    request: configRequest,
  });

  const panelRequest = {
    pluginId: "dev.p4deck.sample.trace",
    panelId: "trace",
  };
  invoke.mockResolvedValueOnce({
    pluginId: panelRequest.pluginId,
    panelId: panelRequest.panelId,
    pluginName: { "zh-CN": "分支追踪", "en-US": "Branch Trace" },
    title: { "zh-CN": "分支追踪", "en-US": "Branch Trace" },
    scope: "changelist",
    html: "<!doctype html><html><head></head><body></body></html>",
    permissions: ["p4:read"],
  });
  await tauriBackend.loadPluginPanel(panelRequest);
  expect(invoke).toHaveBeenLastCalledWith("load_plugin_panel", {
    request: panelRequest,
  });

  const p4Request = {
    pluginId: "dev.p4deck.sample.trace",
    subcommand: "describe",
    args: ["-s", "12041"],
  };
  invoke.mockResolvedValueOnce({
    subcommand: "describe",
    records: [{ change: "12041" }],
    warnings: [],
    operationId: "op-plugin-1",
  });
  await tauriBackend.runPluginP4Readonly(p4Request);
  expect(invoke).toHaveBeenLastCalledWith("run_plugin_p4_readonly", {
    request: p4Request,
  });

  const bridgeRequest = {
    pluginId: "dev.p4deck.sample.trace",
    kind: "siteBridge" as const,
    site: "https://ci.example.internal",
    service: "pipeline",
    method: "trace",
    params: { cl: 12041 },
  };
  invoke.mockResolvedValueOnce({
    ok: true,
    status: 200,
    data: { submitCL: 12041 },
  });
  await tauriBackend.invokePluginBridge(bridgeRequest);
  expect(invoke).toHaveBeenLastCalledWith("invoke_plugin_bridge", {
    request: bridgeRequest,
  });
});

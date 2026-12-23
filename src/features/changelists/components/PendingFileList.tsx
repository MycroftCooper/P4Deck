import { t, tFor } from "../../../shared/i18n";
import type { OpenedFileSelection, SelectedOpenedFile } from "../selectedFiles";
import { ColumnResizer } from "../../../app/context-menu/ColumnResizer";
import { useColumnWidths } from "../../../app/context-menu/useColumnWidths";
import { FileStatusIcon } from "../../files/components/FileStatusIcon";
import { nodeNeedsSync } from "../../files/fileActions";
import { useMenuEnvironment } from "../../../app/context-menu/environment";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { PendingFile, WorkspaceNode } from "../../../shared/contracts";
import { useFileMenu } from "../../../app/context-menu/useFileMenu";
import { useContextMenu } from "../../../app/context-menu/ContextMenu";
import { useRecordSelection } from "../../../app/context-menu/useRecordSelection";
import { copy, action } from "../../../app/context-menu/bindings";
import {
  CommandExecutionContext,
  useCommandFocus,
} from "../../../app/shell/CommandContext";
import {
  commandReason,
  shelfFileTarget,
} from "../../../app/shell/commandPolicy";
import { pendingFilePath, pendingLocalPath } from "../pendingFilePath";

const columnMinWidths = [28, 120, 140, 92, 84];

export function PendingFileList({
  files,
  changeId,
  shelf = false,
  refresh,
  onMove,
  onShelf,
  onInspect,
  onOpenFile,
  onDragFiles,
  onDragEnd,
  sharedSelection,
  onSubmitSelected,
  maxHeight = 360,
}: {
  sharedSelection?: {
    state: OpenedFileSelection;
    nodes: WorkspaceNode[];
    change(
      rows: readonly SelectedOpenedFile[],
      path: string,
      gesture?: {
        ctrlKey?: boolean;
        metaKey?: boolean;
        shiftKey?: boolean;
        context?: boolean;
      },
    ): readonly SelectedOpenedFile[];
    clear(): void;
    reportVisible?(changeId: number, rows: readonly SelectedOpenedFile[]): void;
  };
  onSubmitSelected?(files: readonly SelectedOpenedFile[]): void;
  files: PendingFile[];
  changeId: number;
  shelf?: boolean;
  refresh(): void;
  onMove?(paths: string[]): void;
  onShelf?(
    mode: "shelve" | "delete" | "unshelve",
    paths: string[],
    source?: HTMLElement,
  ): void;
  onInspect?(path: string, fresh?: boolean): void;
  onOpenFile?(file: PendingFile): void;
  onDragFiles?(paths: string[], event: DragEvent<HTMLElement>): void;
  onDragEnd?(): void;
  maxHeight?: number;
}) {
  const {
    runtime: { context, mode },
    commandBusy,
    preferences: { zh },
  } = useMenuEnvironment();
  const [pathOrder, setPathOrder] = useState<"asc" | "desc">("asc");
  const [statusFilter, setStatusFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const headerRef = useRef<HTMLDivElement>(null);
  const columns = useColumnWidths([28, 180, 350, 110, 90], columnMinWidths, {
    id: shelf ? "shelf-files" : "pending-files",
    gutter: 48,
    readWidths: () =>
      headerRef.current
        ? [...headerRef.current.children].map(
            (cell, index) =>
              cell.getBoundingClientRect().width ||
              [28, 180, 350, 110, 90][index],
          )
        : [28, 180, 350, 110, 90],
  });
  const columnLayout = columns.changed
    ? { widths: columns.widths, gutter: 0 }
    : null;
  const columnResizer = (index: number, label: string) => (
    <ColumnResizer resize={columns} index={index} label={label} />
  );
  const sourceRows = useMemo(
    () =>
      files.map((file) => {
        const path = pendingFilePath(file, context);
        const name = path.replace(/\\/g, "/").split("/").pop() || "";
        const dot = name.lastIndexOf(".");
        return {
          file,
          name,
          path,
          status: file.action.trim() || "unknown",
          extension:
            dot > 0 && dot < name.length - 1
              ? name.slice(dot).toLowerCase()
              : "",
        };
      }),
    [files, context.client, context.cwd],
  );
  const statuses = useMemo(
    () =>
      [
        ...new Set([
          ...sourceRows.map((row) => row.status),
          ...(statusFilter ? [statusFilter] : []),
        ]),
      ]
        .filter((status) => status !== "__resolve")
        .sort(),
    [sourceRows, statusFilter],
  );
  const types = useMemo(
    () =>
      [
        ...new Set([
          ...sourceRows.map((row) => row.extension),
          ...(typeFilter ? [typeFilter === "(none)" ? "" : typeFilter] : []),
        ]),
      ].sort(),
    [sourceRows, typeFilter],
  );
  const filteredRows = useMemo(() => {
    const collator = new Intl.Collator(zh ? "zh-CN" : "en", {
      numeric: true,
      sensitivity: "base",
    });
    const direction = pathOrder === "asc" ? 1 : -1;
    return sourceRows
      .filter(
        (row) =>
          (!statusFilter ||
            (statusFilter === "__resolve"
              ? row.file.resolve === "unresolved"
              : row.status === statusFilter)) &&
          (!typeFilter || (row.extension || "(none)") === typeFilter),
      )
      .sort(
        (left, right) =>
          direction *
          (collator.compare(left.path, right.path) ||
            collator.compare(left.file.depotPath, right.file.depotPath)),
      );
  }, [sourceRows, pathOrder, statusFilter, typeFilter, zh]);
  const nodes = useMemo(
    () =>
      filteredRows.map(({ file, path }): WorkspaceNode => ({
        id: file.depotPath,
        name: file.depotPath.split("/").pop()!,
        depotPath: file.depotPath,
        absolutePath: pendingLocalPath(file, context),
        relativePath: path,
        kind: "file",
        state:
          file.resolve === "unresolved"
            ? "conflicted"
            : (file.state ?? "controlled"),
        revision: file.revision,
        headRevision: file.headRevision,
        changelistId: changeId,
      })),
    [filteredRows, changeId, context],
  );
  const wholeChangelistIdFor = (targets: WorkspaceNode[]) => {
    if (shelf || !files.length) return undefined;
    const selectedPaths = new Set(
      targets.map((target) => target.depotPath).filter(Boolean),
    );
    const allPaths = new Set(files.map((file) => file.depotPath));
    return targets.length === selectedPaths.size &&
      selectedPaths.size === allPaths.size &&
      [...allPaths].every((path) => selectedPaths.has(path))
      ? changeId
      : undefined;
  };
  const localSelection = useRecordSelection(
    nodes,
    (node) => node.id,
    `${changeId}:${shelf}`,
  );
  const shared = shelf ? undefined : sharedSelection;
  useEffect(() => {
    shared?.reportVisible?.(
      changeId,
      nodes.map((node) => ({
        depotPath: node.depotPath!,
        originalChangeId: changeId,
      })),
    );
    return () => shared?.reportVisible?.(changeId, []);
  }, [shared?.reportVisible, changeId, nodes]);
  const toNodes = (files: readonly SelectedOpenedFile[]) =>
    files
      .map((file) =>
        shared?.nodes.find(
          (node) =>
            node.depotPath === file.depotPath &&
            node.changelistId === file.originalChangeId,
        ),
      )
      .filter((node): node is WorkspaceNode => !!node);
  const sharedTargets = (node: WorkspaceNode) =>
    shared!.state.files.some((file) => file.depotPath === node.depotPath)
      ? toNodes(shared!.state.files)
      : [node];
  const selectShared = (node: WorkspaceNode, gesture = {}) =>
    toNodes(
      shared!.change(
        nodes.map((row) => ({
          depotPath: row.depotPath!,
          originalChangeId: changeId,
        })),
        node.depotPath!,
        gesture,
      ),
    );
  const selection = shared
    ? {
        ...localSelection,
        isSelected: (node: WorkspaceNode) =>
          shared.state.files.some((file) => file.depotPath === node.depotPath),
        targets: sharedTargets,
        selectTargets: selectShared,
        contextTargets: (node: WorkspaceNode) =>
          selectShared(node, { context: true }),
        keyboardTargets: (
          node: WorkspaceNode,
          event: import("react").KeyboardEvent,
        ) => {
          if (
            event.target !== event.currentTarget ||
            !["Enter", " "].includes(event.key)
          )
            return false;
          event.preventDefault();
          event.stopPropagation();
          return selectShared(node, event);
        },
        clear: shared.clear,
      }
    : localSelection;
  const fileMenu = useFileMenu();
  const menu = useContextMenu();
  const focus = useCommandFocus();
  const execute = useContext(CommandExecutionContext);
  const shelfDiffAction = (path: string, baseline: "have" | "workspace") => {
    const target = shelfFileTarget(path, changeId, baseline);
    return action(
      (source) => execute("diff", target, source),
      commandReason("diff", target, commandBusy, mode === "tauri", zh),
    );
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const rowHeight = 30;
  const filtered = !!statusFilter || !!typeFilter;
  const effectiveMaxHeight = Number.isFinite(maxHeight)
    ? Math.max(rowHeight, maxHeight - (filtered ? 22 : 0))
    : Infinity;
  const getItemKey = useCallback((index: number) => nodes[index].id, [nodes]);
  const virtualizer = useVirtualizer({
    count: nodes.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 8,
    getItemKey,
    initialRect: {
      width: 480,
      height:
        maxHeight === 360
          ? 288
          : Math.min(
              effectiveMaxHeight,
              Math.max(288, nodes.length * rowHeight),
            ),
    },
  });
  const measuredRows = virtualizer.getVirtualItems();
  const fallbackRowCount =
    maxHeight === 360
      ? 24
      : Math.min(
          nodes.length,
          Math.ceil(
            Math.min(effectiveMaxHeight, nodes.length * rowHeight) / rowHeight,
          ) + 8,
        );
  const visibleRows = measuredRows.length
    ? measuredRows
    : Array.from(
        { length: Math.min(nodes.length, fallbackRowCount) },
        (_, index) => ({
          index,
          key: nodes[index].id,
          start: index * rowHeight,
          size: rowHeight,
          end: (index + 1) * rowHeight,
          lane: 0,
        }),
      );
  useEffect(() => {
    setActiveIndex(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [changeId, shelf, statusFilter, typeFilter, pathOrder]);
  useEffect(() => {
    setActiveIndex((index) => Math.min(index, Math.max(0, nodes.length - 1)));
  }, [nodes.length]);
  const focusIndex = (index: number) => {
    if (!nodes.length) return;
    const next = Math.max(0, Math.min(index, nodes.length - 1));
    setActiveIndex(next);
    virtualizer.scrollToIndex(next, { align: "auto" });
    const element = scrollRef.current;
    if (element) {
      const top = next * rowHeight;
      if (
        top < element.scrollTop ||
        top + rowHeight > element.scrollTop + element.clientHeight
      ) {
        element.scrollTop = top;
        element.dispatchEvent(new Event("scroll"));
      }
    }
    requestAnimationFrame(() =>
      scrollRef.current
        ?.querySelector<HTMLElement>(`[data-pending-file-index="${next}"]`)
        ?.focus(),
    );
  };
  const clearSelection = () => {
    selection.clear();
    focus({ type: "none" });
  };
  const focusSelection = (primary: WorkspaceNode, targets: WorkspaceNode[]) => {
    if (shelf) {
      const path = targets.length === 1 ? targets[0].depotPath : undefined;
      focus(path ? shelfFileTarget(path, changeId) : { type: "none" });
      return;
    }
    const targetNode =
      targets.find((target) => target.id === primary.id) ?? targets.at(-1);
    if (!targetNode) {
      focus({ type: "none" });
      return;
    }
    const wholeChangelistId = wholeChangelistIdFor(targets);
    focus({
      type: "file",
      node: targetNode,
      nodes: targets,
      ...(wholeChangelistId !== undefined ? { wholeChangelistId } : {}),
    });
  };
  const statusLabels: Record<string, string> = {
    add: tFor(zh ? "zh-CN" : "en-US", "pending.fileState.add"),
    edit: tFor(zh ? "zh-CN" : "en-US", "pending.fileState.edit"),
    delete: tFor(zh ? "zh-CN" : "en-US", "pending.fileState.delete"),
    branch: tFor(zh ? "zh-CN" : "en-US", "pending.fileState.branch"),
    integrate: tFor(zh ? "zh-CN" : "en-US", "pending.fileState.integrate"),
    "move/add": tFor(zh ? "zh-CN" : "en-US", "pending.fileState.moveAdd"),
    "move/delete": tFor(zh ? "zh-CN" : "en-US", "pending.fileState.moveDelete"),
    unknown: tFor(zh ? "zh-CN" : "en-US", "pending.fileState.unknown"),
  };
  const statusLabel = (value: string) => statusLabels[value] || value;
  return (
    <div className="pending-file-table-wrap">
      {filtered && (
        <div className="pending-file-tools">
          <span role="status">
            {nodes.length} / {files.length} {t("pending.files.3")}
          </span>
          <button
            type="button"
            onClick={() => {
              setStatusFilter("");
              setTypeFilter("");
              clearSelection();
            }}
          >
            {t("pending.clear.filters")}
          </button>
        </div>
      )}
      <div
        className="pending-file-table"
        role="grid"
        aria-label={shelf ? "Shelved files" : "Opened files"}
        aria-multiselectable="true"
        aria-rowcount={nodes.length + 1}
        aria-colcount={5}
        style={
          columnLayout
            ? ({
                "--pending-file-columns": columnLayout.widths
                  .map((width) => `${width}px`)
                  .join(" "),
                "--pending-file-min-width": `${columnLayout.widths.reduce((sum, width) => sum + width, 0) + 48 + columnLayout.gutter}px`,
              } as CSSProperties)
            : undefined
        }
      >
        <div className="pending-file-header-group" role="rowgroup">
          <div
            ref={headerRef}
            className="pending-file-header"
            role="row"
            aria-rowindex={1}
          >
            <div role="columnheader" aria-label={t("pending.file.status.icon")}>
              {columnResizer(0, "Icon")}
            </div>
            <div role="columnheader">
              {t("pending.file.name")}
              {columnResizer(1, t("pending.file.name"))}
            </div>
            <div
              role="columnheader"
              aria-sort={pathOrder === "asc" ? "ascending" : "descending"}
            >
              <button
                type="button"
                aria-label={t("pending.sort.by.path")}
                title={tFor(
                  zh ? "zh-CN" : "en-US",
                  pathOrder === "asc"
                    ? "pending.sort.switch.descending"
                    : "pending.sort.switch.ascending",
                )}
                onClick={() =>
                  setPathOrder((value) => (value === "asc" ? "desc" : "asc"))
                }
              >
                {t("pending.file.path")} {pathOrder === "asc" ? "↑" : "↓"}
              </button>
              {columnResizer(2, t("pending.file.path"))}
            </div>
            <div role="columnheader">
              <label>
                <select
                  aria-label={t("pending.filter.by.status")}
                  value={statusFilter}
                  onChange={(event) => {
                    setStatusFilter(event.target.value);
                    clearSelection();
                  }}
                >
                  <option value="">{t("pending.all.statuses")}</option>
                  <option value="__resolve">
                    {t("pending.needs.resolve")}
                  </option>
                  {statuses.map((status) => (
                    <option key={status} value={status}>
                      {statusLabel(status)}
                    </option>
                  ))}
                </select>
              </label>
              {columnResizer(3, t("pending.status"))}
            </div>
            <div role="columnheader">
              <label>
                <select
                  aria-label={t("pending.filter.by.type")}
                  value={typeFilter}
                  onChange={(event) => {
                    setTypeFilter(event.target.value);
                    clearSelection();
                  }}
                >
                  <option value="">{t("pending.all.types")}</option>
                  {types.map((extension) => (
                    <option
                      key={extension || "(none)"}
                      value={extension || "(none)"}
                    >
                      {extension || t("pending.no.extension")}
                    </option>
                  ))}
                </select>
              </label>
              {columnResizer(4, t("pending.type"))}
            </div>
          </div>
        </div>
        <div
          ref={scrollRef}
          className="pending-file-scroll"
          data-testid="pending-file-virtual-list"
          role="rowgroup"
          style={{
            height: Math.min(
              effectiveMaxHeight,
              Math.max(rowHeight, nodes.length * rowHeight),
            ),
          }}
        >
          <div
            className="pending-file-spacer"
            role="presentation"
            style={{
              height: virtualizer.getTotalSize() || nodes.length * rowHeight,
            }}
          >
            {visibleRows.map((row) => {
              const node = nodes[row.index];
              const index = row.index;
              const { file, name, path, extension, status } =
                filteredRows[index];
              // Only opened-for-edit rows can be brought up to date; unknown or
              // equal head revisions must not claim "needs get latest".
              const needsLatest =
                !shelf && node.state === "openedEdit" && nodeNeedsSync(node);
              const menuTargets = selection.targets(node);
              const wholeChangelistId = wholeChangelistIdFor(menuTargets);
              const menuProps = shelf
                ? menu(
                    selection.targets(node).length > 1 ? "C08" : "C07",
                    () => ({
                      ...Object.fromEntries(
                        ["删除此搁置文件…", "删除所选搁置文件…"].map(
                          (label) => [
                            label,
                            action(
                              (source) =>
                                onShelf?.(
                                  "delete",
                                  selection
                                    .targets(node)
                                    .map((n) => n.depotPath!),
                                  source,
                                ),
                              onShelf ? undefined : t("pending.not.connected"),
                            ),
                          ],
                        ),
                      ),
                      ...Object.fromEntries(
                        ["Unshelve 此文件…", "Unshelve 所选搁置文件…"].map(
                          (label) => [
                            label,
                            action(
                              (source) =>
                                onShelf?.(
                                  "unshelve",
                                  selection
                                    .targets(node)
                                    .map((n) => n.depotPath!),
                                  source,
                                ),
                              onShelf ? undefined : t("pending.not.connected"),
                            ),
                          ],
                        ),
                      ),
                      "复制 Depot 路径": copy(node.depotPath),
                      查看搁置内容: action(
                        () => onInspect?.(node.depotPath!),
                        onInspect ? undefined : t("pending.not.connected"),
                      ),
                      在新页签查看搁置内容: action(
                        () => onInspect?.(node.depotPath!, true),
                        onInspect ? undefined : t("pending.not.connected"),
                      ),
                      "C07-06": shelfDiffAction(file.depotPath, "workspace"),
                      "C07-07": shelfDiffAction(file.depotPath, "have"),
                      复制搁置来源标识: copy(`${node.depotPath}@=${changeId}`),
                      "复制 Depot 路径列表": copy(
                        selection
                          .targets(node)
                          .map((n) => n.depotPath)
                          .join("\n"),
                      ),
                      复制搁置来源标识列表: copy(
                        selection
                          .targets(node)
                          .map((n) => `${n.depotPath}@=${changeId}`)
                          .join("\n"),
                      ),
                      刷新: action(refresh),
                    }),
                    {
                      onOpen: () =>
                        focusSelection(node, selection.contextTargets(node)),
                    },
                  )
                : fileMenu(menuTargets, node, {
                    object: menuTargets.length > 1 ? "C05" : "C04",
                    refresh,
                    ...(wholeChangelistId !== undefined
                      ? { wholeChangelistId }
                      : {}),
                    bindings: {
                      提交选中文件: action(
                        () =>
                          onSubmitSelected?.(
                            selection.targets(node).map((row) => ({
                              depotPath: row.depotPath!,
                              originalChangeId: row.changelistId!,
                            })),
                          ),
                        onSubmitSelected
                          ? undefined
                          : t("pending.not.connected"),
                      ),
                      ...Object.fromEntries(
                        ["搁置此文件…", "搁置所选文件…"].map((label) => [
                          label,
                          action(
                            (source) =>
                              onShelf?.(
                                "shelve",
                                selection
                                  .targets(node)
                                  .map((n) => n.depotPath!),
                                source,
                              ),
                            onShelf &&
                              menuTargets.every(
                                (row) => row.changelistId === changeId,
                              )
                              ? undefined
                              : t("pending.not.connected"),
                          ),
                        ]),
                      ),
                      ...(onMove
                        ? {
                            "移到 CL…": action(() =>
                              onMove(
                                selection
                                  .targets(node)
                                  .map((n) => n.depotPath!),
                              ),
                            ),
                          }
                        : {}),
                    },
                    onOpen: () => {
                      focusSelection(node, selection.contextTargets(node));
                    },
                  });
              return (
                <div
                  key={node.id}
                  data-pending-file-index={index}
                  className={`pending-file ${shelf ? "shelf" : ""} ${selection.isSelected(node) ? "selected" : ""}`}
                  style={{
                    transform: `translateY(${row.start}px)`,
                    height: row.size,
                  }}
                  tabIndex={index === activeIndex ? 0 : -1}
                  role="row"
                  aria-selected={selection.isSelected(node)}
                  aria-rowindex={index + 2}
                  draggable={!shelf && !!onDragFiles}
                  aria-label={`${path}, ${statusLabel(status)}${!shelf && onDragFiles ? ", draggable" : ""}`}
                  {...menuProps}
                  onDragStart={(event) => {
                    if (shelf || !onDragFiles) return;
                    onDragFiles(
                      selection
                        .contextTargets(node)
                        .map((item) => item.depotPath!),
                      event,
                    );
                  }}
                  onDragEnd={onDragEnd}
                  onFocus={() => setActiveIndex(index)}
                  onKeyDown={(event) => {
                    menuProps.onKeyDown(event);
                    if (event.defaultPrevented) return;
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      focusIndex(index + 1);
                    } else if (event.key === "ArrowUp") {
                      event.preventDefault();
                      focusIndex(index - 1);
                    } else if (event.key === "Home") {
                      event.preventDefault();
                      focusIndex(0);
                    } else if (event.key === "End") {
                      event.preventDefault();
                      focusIndex(nodes.length - 1);
                    } else {
                      const targets = selection.keyboardTargets(node, event);
                      if (targets) focusSelection(node, targets);
                    }
                  }}
                  onClick={(event) => {
                    focusSelection(node, selection.selectTargets(node, event));
                  }}
                  onDoubleClick={() => {
                    if (shelf)
                      execute(
                        "diff",
                        shelfFileTarget(file.depotPath, changeId),
                      );
                    else onOpenFile?.(file);
                  }}
                >
                  <div role="gridcell">
                    <FileStatusIcon
                      facts={{
                        ...file,
                        scope: shelf ? "shelf" : "workspace",
                        badges: shelf
                          ? undefined
                          : [
                              file.lockOwnership === "ours"
                                ? {
                                    id: "locked" as const,
                                    owner: "self" as const,
                                  }
                                : file.lockOwnership === "other"
                                  ? {
                                      id: "globalLock" as const,
                                      owner: "other" as const,
                                      detail: file.lockOwner,
                                    }
                                  : undefined,
                              file.resolve === "unresolved"
                                ? {
                                    id: "resolve" as const,
                                  }
                                : undefined,
                              file.exclusiveOpen
                                ? {
                                    id: "exclusive" as const,
                                    detail: file.otherOpen?.join(", "),
                                  }
                                : undefined,
                            ].filter(
                              (value): value is NonNullable<typeof value> =>
                                !!value,
                            ),
                      }}
                      zh={zh}
                    />
                  </div>
                  <span
                    role="gridcell"
                    className="pending-file-name"
                    title={name}
                  >
                    {name}
                  </span>
                  <span
                    role="gridcell"
                    className="pending-file-path"
                    title={path}
                  >
                    {path}
                  </span>
                  <span
                    role="gridcell"
                    className="pending-file-status"
                    title={file.action}
                  >
                    {file.resolve === "unresolved"
                      ? `${statusLabel(status)} · ${t("pending.needs.resolve")}`
                      : statusLabel(status)}
                    {needsLatest ? ` · ${t("pending.needs.get.latest")}` : ""}
                  </span>
                  <span role="gridcell" className="pending-file-type">
                    {extension || t("pending.no.extension")}
                  </span>
                </div>
              );
            })}
          </div>
          {!nodes.length && (
            <p className="pending-file-empty" role="status">
              {filtered
                ? t("pending.no.matching.files")
                : t("pending.no.files")}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

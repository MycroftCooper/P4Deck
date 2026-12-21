import { t } from "../../../shared/i18n";
import { TableHeader } from "../../../app/context-menu/TableHeader";
import { useTableSort } from "../../../app/context-menu/useTableSort";
import { useColumnWidths } from "../../../app/context-menu/useColumnWidths";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useContextMenu } from "../../../app/context-menu/ContextMenu";
import { action, copy } from "../../../app/context-menu/bindings";
import {
  SyncDialog,
  type SyncDialogRequest,
} from "../../files/components/SyncDialog";
import { commandActions } from "../../../app/commands/actionCatalog";
import { invalidateData } from "../../../shared/cache/dataEffects";
import { useRecordSelection } from "../../../app/context-menu/useRecordSelection";
import { FileStatusIcon } from "../../files/components/FileStatusIcon";
import { useMenuEnvironment } from "../../../app/context-menu/environment";
import { swarmMenuAction } from "../../swarm/SwarmAction";

export interface RevisionFileTarget {
  depotPath: string;
  revision?: number;
  changeId: number;
  action?: string;
  fileType?: string;
}
/** Explicit revision targets. Never convert them into current-working-copy mutation targets. */
export function RevisionFileList({
  files,
  scope,
  demo,
  showFileType = false,
  outerScroll,
}: {
  showFileType?: boolean;
  outerScroll?: RefObject<HTMLDivElement | null>;
  files: RevisionFileTarget[];
  scope: string;
  demo: boolean;
}) {
  const menu = useContextMenu();
  const env = useMenuEnvironment();
  const {
    preferences: { zh },
  } = env;
  const fileComparators = useMemo(
    () => ({
      path: (a: RevisionFileTarget, b: RevisionFileTarget) =>
        a.depotPath.localeCompare(b.depotPath),
      type: (a: RevisionFileTarget, b: RevisionFileTarget) =>
        (a.fileType ?? "").localeCompare(b.fileType ?? ""),
      action: (a: RevisionFileTarget, b: RevisionFileTarget) =>
        (a.action ?? "").localeCompare(b.action ?? ""),
      revision: (a: RevisionFileTarget, b: RevisionFileTarget) =>
        (a.revision ?? 0) - (b.revision ?? 0),
    }),
    [],
  );
  const { sortedRows: sortedFiles, sort: fileSort } = useTableSort(
    files,
    fileComparators,
  );
  const selection = useRecordSelection(
    sortedFiles,
    (file) => `${file.depotPath}#${file.revision}`,
    scope,
  );
  const columns = useColumnWidths(
    [28, 440, 110, 100, 80],
    [28, 160, 80, 70, 60],
    { id: "revision-files", gutter: 32 },
  );
  const visibleColumns = [0, 1, ...(showFileType ? [2] : []), 3, 4];
  const columnStyle = {
    gridTemplateColumns: visibleColumns
      .map((index) => `${columns.widths[index]}px`)
      .join(" "),
    minWidth: visibleColumns.reduce(
      (sum, index) => sum + columns.widths[index],
      32,
    ),
  };
  const resize = {
    ...columns,
    style: columnStyle,
    widths: visibleColumns.map((index) => columns.widths[index]),
    minimums: visibleColumns.map((index) => columns.minimums[index]),
    handle: (index: number) => columns.handle(visibleColumns[index]),
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  // In an expanded CL, virtualize against the main list viewport, not an inner
  // scrollbar. Rows live below the sticky header inside the same scroll box,
  // so the scroll margin starts at the list's top edge plus that header.
  useLayoutEffect(() => {
    const outer = outerScroll?.current,
      inner = scrollRef.current;
    if (
      !outer ||
      !inner ||
      !outer.clientHeight ||
      !inner.getClientRects().length
    )
      return;
    const header = inner.querySelector<HTMLElement>(".workspace-head");
    const offset =
      inner.getBoundingClientRect().top -
      outer.getBoundingClientRect().top -
      outer.clientTop +
      outer.scrollTop +
      (header?.offsetHeight ?? 0);
    setScrollMargin((previous) =>
      Math.abs(previous - offset) < 0.5 ? previous : offset,
    );
  });
  const [activeIndex, setActiveIndex] = useState(0);
  const [syncRequest, setSyncRequest] = useState<SyncDialogRequest>();
  const virtualizer = useVirtualizer({
    count: sortedFiles.length,
    getScrollElement: () => outerScroll?.current ?? scrollRef.current,
    scrollMargin: outerScroll ? scrollMargin : 0,
    // Rows start below the sticky header inside the same scroll box.
    scrollPaddingStart: 34,
    estimateSize: () => 40,
    overscan: 8,
    initialRect: { width: 320, height: 240 },
  });
  const measuredRows = virtualizer.getVirtualItems();
  const visibleRows = measuredRows.length
    ? measuredRows
    : (() => {
        // Unmeasured fallback (first paint / jsdom): rows sit below the sticky
        // header, which is what `start` is offset by once the virtualizer boots.
        const base = outerScroll ? scrollMargin : 34;
        return Array.from(
          { length: Math.min(sortedFiles.length, 14) },
          (_, index) => ({
            index,
            key: `${sortedFiles[index].depotPath}#${sortedFiles[index].revision ?? "unknown"}`,
            start: base + index * 40,
            size: 40,
            end: base + (index + 1) * 40,
            lane: 0,
          }),
        );
      })();
  useEffect(() => {
    setActiveIndex(0);
  }, [scope]);
  const focusIndex = (index: number) => {
    if (!sortedFiles.length) return;
    const next = Math.max(0, Math.min(index, sortedFiles.length - 1));
    setActiveIndex(next);
    virtualizer.scrollToIndex(next, { align: "auto" });
    requestAnimationFrame(() =>
      scrollRef.current
        ?.querySelector<HTMLButtonElement>(`[data-file-index="${next}"]`)
        ?.focus(),
    );
  };
  return (
    <section
      className="revision-file-list"
      style={{ overflowX: "auto", minWidth: 0 }}
      aria-label={t("pending.submitted.files")}
    >
      {syncRequest && (
        <SyncDialog
          request={syncRequest}
          connectionKey={env.connectionKey}
          demo={demo}
          zh={zh}
          onDismiss={() => setSyncRequest(undefined)}
          onRefresh={() => invalidateData(commandActions.getRevision.effects)}
        />
      )}
      {demo && (
        <p className="preview-note">
          {t("pending.these.are.simulated.browser.mock")}
        </p>
      )}
      <div
        ref={scrollRef}
        className="revision-file-scroll"
        style={
          outerScroll
            ? {
                height: files.length * 40 + 2,
                minHeight: 0,
                contain: "layout style",
                flex: "none",
              }
            : undefined
        }
        data-testid="revision-file-virtual-list"
        role="listbox"
        aria-label={t("pending.submitted.files")}
        tabIndex={files.length ? -1 : 0}
      >
        <TableHeader
          className="workspace-head"
          resize={resize}
          sort={fileSort}
          columns={[
            { id: "icon", label: "", sortable: false },
            { id: "path", label: t("pending.path") },
            ...(showFileType ? [{ id: "type", label: t("pending.type") }] : []),
            { id: "action", label: t("pending.action") },
            { id: "revision", label: t("pending.revision") },
          ]}
        />
        <div
          className="revision-file-spacer"
          style={{
            height: `${outerScroll ? sortedFiles.length * 40 : virtualizer.getTotalSize() || sortedFiles.length * 40}px`,
          }}
        >
          {visibleRows.map((row) => {
            const file = sortedFiles[row.index];
            const exactRevision =
              file.revision === undefined
                ? undefined
                : `${file.depotPath}#${file.revision}`;
            const menuProps = menu(
              selection.targets(file).length > 1 ? "C11" : "C10",
              () => ({
                "复制 Depot 路径": copy(file.depotPath),
                复制精确修订标识: copy(exactRevision),
                "复制所属 CL 编号": copy(file.changeId),
                文件历史: action(() =>
                  env.openFilePage("history", {
                    id: file.depotPath,
                    name: file.depotPath.split("/").pop() || file.depotPath,
                    kind: "file",
                    absolutePath: "",
                    relativePath: file.depotPath,
                    depotPath: file.depotPath,
                    state: "controlled",
                  }),
                ),
                修订图: action(() =>
                  env.openFilePage("revgraph", {
                    id: file.depotPath,
                    name: file.depotPath.split("/").pop() || file.depotPath,
                    kind: "file",
                    absolutePath: "",
                    relativePath: file.depotPath,
                    depotPath: file.depotPath,
                    state: "controlled",
                  }),
                ),
                在工作区中定位: action(() =>
                  env.navigate({
                    id: file.depotPath,
                    name: file.depotPath.split("/").pop() || file.depotPath,
                    kind: "file",
                    absolutePath: "",
                    relativePath: file.depotPath,
                    depotPath: file.depotPath,
                    state: "controlled",
                  }),
                ),
                "在 Depot 中定位": action(() =>
                  env.navigate({
                    id: file.depotPath,
                    name: file.depotPath.split("/").pop() || file.depotPath,
                    kind: "file",
                    absolutePath: "",
                    relativePath: file.depotPath,
                    depotPath: file.depotPath,
                    state: "controlled",
                  }),
                ),
                查看此修订: action(() =>
                  env.openFilePage("preview", {
                    id: file.depotPath,
                    name: file.depotPath.split("/").pop() || file.depotPath,
                    kind: "file",
                    absolutePath: "",
                    relativePath: file.depotPath,
                    depotPath: file.depotPath,
                    revision: file.revision,
                    state: "controlled",
                  }),
                ),
                在新页签查看此修订: action(() =>
                  env.openFilePage(
                    "preview",
                    {
                      id: file.depotPath,
                      name: file.depotPath.split("/").pop() || file.depotPath,
                      kind: "file",
                      absolutePath: "",
                      relativePath: file.depotPath,
                      depotPath: file.depotPath,
                      revision: file.revision,
                      state: "controlled",
                    },
                    true,
                  ),
                ),
                与上一修订比较: action(
                  () =>
                    env.openComparison?.(file.depotPath, {
                      left: (file.revision ?? 2) - 1,
                      right: file.revision ?? 2,
                    }),
                  file.revision !== undefined &&
                    file.revision > 1 &&
                    env.openComparison
                    ? undefined
                    : t("browse.select.valid.revisions"),
                ),
                与工作副本比较: action(
                  () =>
                    env.openComparison?.(file.depotPath, {
                      left: file.revision ?? 1,
                      right: { kind: "workspace" },
                    }),
                  file.revision !== undefined &&
                    file.revision > 0 &&
                    env.openComparison
                    ? undefined
                    : t("browse.select.valid.revisions"),
                ),
                "获取此修订…": action(
                  (source) =>
                    setSyncRequest({
                      nodes: [
                        {
                          id: file.depotPath,
                          name:
                            file.depotPath.split("/").pop() || file.depotPath,
                          kind: "file",
                          absolutePath: "",
                          relativePath: file.depotPath,
                          depotPath: file.depotPath,
                          state: "controlled",
                        },
                      ],
                      revisionMode: "choose",
                      fixedRevision: file.revision,
                      scopeLabel: exactRevision ?? file.depotPath,
                      source: source ?? null,
                    }),
                  file.revision !== undefined && file.revision > 0
                    ? undefined
                    : t("browse.connection.file.revision"),
                ),
                "在 Swarm 中打开": swarmMenuAction(env.runtime, zh, {
                  kind: "file",
                  depotPath: file.depotPath,
                  revision: file.revision,
                }),
                "复制 Depot 路径列表": copy(
                  selection
                    .targets(file)
                    .map((f) => f.depotPath)
                    .join("\n"),
                ),
                复制精确修订标识列表: copy(
                  selection
                    .targets(file)
                    .map((f) =>
                      f.revision === undefined
                        ? f.depotPath
                        : `${f.depotPath}#${f.revision}`,
                    )
                    .join("\n"),
                ),
              }),
              {
                title: `${demo ? t("pending.simulated.prefix") : ""}${exactRevision ?? file.depotPath}`,
                onOpen: () => selection.context(file),
              },
            );
            return (
              <button
                key={`${file.depotPath}#${file.revision ?? "unknown"}`}
                data-file-index={row.index}
                role="option"
                tabIndex={row.index === activeIndex ? 0 : -1}
                className={selection.isSelected(file) ? "selected" : ""}
                style={{
                  // Inline so no shared stylesheet can turn the row into flex
                  // and silently drop the column tracks it shares with the header.
                  display: "grid",
                  transform: `translateY(${row.start - scrollMargin}px)`,
                  height: `${row.size}px`,
                  ...columnStyle,
                }}
                aria-selected={selection.isSelected(file)}
                {...menuProps}
                onFocus={() => setActiveIndex(row.index)}
                onClick={(event) => selection.select(file, event)}
                onKeyDown={(event) => {
                  menuProps.onKeyDown(event);
                  if (event.defaultPrevented) return;
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    focusIndex(row.index + 1);
                  } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    focusIndex(row.index - 1);
                  } else if (event.key === "Home") {
                    event.preventDefault();
                    focusIndex(0);
                  } else if (event.key === "End") {
                    event.preventDefault();
                    focusIndex(sortedFiles.length - 1);
                  } else {
                    selection.keyboard(file, event);
                  }
                }}
              >
                <FileStatusIcon facts={{ scope: "revision" }} zh={zh} />
                <span
                  title={`${file.depotPath}${file.fileType ? ` · ${file.fileType}` : ""}`}
                >
                  {file.depotPath}
                </span>
                {showFileType && (
                  <small title={t("pending.file.type")}>
                    {file.fileType || "—"}
                  </small>
                )}
                <small title={t("pending.action")}>{file.action || "—"}</small>
                <small title={t("pending.revision")}>
                  {file.revision === undefined ? "#?" : `#${file.revision}`}
                </small>
              </button>
            );
          })}
        </div>
        {!files.length && <p>{t("pending.this.change.contains.no.files")}</p>}
      </div>
    </section>
  );
}

import { t } from "../../shared/i18n";
import { ColumnResizer } from "./ColumnResizer";
import type { useColumnWidths } from "./useColumnWidths";
import { useContextMenu } from "./ContextMenu";
import type { MenuBindings } from "./model";

export interface MenuColumn {
  id: string;
  label: string;
  sortable?: boolean;
}

export interface TableSortController {
  columnId?: string;
  direction?: "asc" | "desc";
  onSort(columnId: string, direction: "asc" | "desc"): void;
  onClear(): void;
}

/** Lists actual columns even before each table's layout/sort controller exists.
 * No checked item pretends to be configurable until it has a real controller. */
export function tableMenuBindings(
  columns: MenuColumn[],
  column?: MenuColumn,
  sort?: TableSortController,
): MenuBindings {
  const canSortColumn = Boolean(sort && column && column.sortable !== false);
  const sortReason = column
    ? t("contextMenu.sortingNotConnected", { column: column.label })
    : t("shell.choose.a.column.sorting.not.connected");
  return {
    按此列升序: canSortColumn // i18n-exempt: inventory label
      ? {
          run: () => sort!.onSort(column!.id, "asc"),
          checked: sort!.columnId === column!.id && sort!.direction === "asc",
        }
      : { reason: sortReason },
    按此列降序: canSortColumn // i18n-exempt: inventory label
      ? {
          run: () => sort!.onSort(column!.id, "desc"),
          checked: sort!.columnId === column!.id && sort!.direction === "desc",
        }
      : { reason: sortReason },
    清除排序: sort // i18n-exempt: inventory label
      ? sort.columnId
        ? { run: sort.onClear }
        : { reason: t("shell.sorting.not.enabled") }
      : { reason: t("shell.sorting.not.enabled") },
    "显示列 › 各可选列": {
      children: columns.map((value) => ({
        id: `T08:column:${value.id}`,
        label: value.label,
        checked: true,
        reason: t("shell.currently.visible.column.configuration.not.connected"),
      })),
    },
    重置列宽: { reason: t("shell.fixed.column.widths") },
    重置表格布局: {
      reason: t("shell.default.layout.already.in.use"),
    },
  };
}

export function TableHeader({
  className,
  columns,
  resize,
  sort,
}: {
  className: string;
  columns: MenuColumn[];
  resize?: ReturnType<typeof useColumnWidths>;
  sort?: TableSortController;
}) {
  const menu = useContextMenu();
  const cycleSort = (column: MenuColumn) => {
    if (!sort || column.sortable === false) return;
    if (sort.columnId !== column.id) {
      sort.onSort(column.id, "asc");
    } else if (sort.direction === "asc") {
      sort.onSort(column.id, "desc");
    } else {
      sort.onClear();
    }
  };
  return (
    <div
      className={`${className}${resize ? " resizable-columns" : ""}`}
      data-table-id={resize?.id}
      style={resize?.style}
      tabIndex={0}
      {...menu("T08", () => ({
        ...tableMenuBindings(columns, undefined, sort),
        ...(resize ? { 重置列宽: { run: resize.reset } } : {}), // i18n-exempt: inventory label
      }))}
    >
      {columns.map((column, index) => {
        const activeDir =
          sort?.columnId === column.id ? sort.direction : undefined;
        const sortable = Boolean(sort && column.sortable !== false);
        return (
          <span
            key={column.id}
            tabIndex={0}
            aria-sort={
              activeDir === "asc"
                ? "ascending"
                : activeDir === "desc"
                  ? "descending"
                  : undefined
            }
            onClick={(event) => {
              if (!sortable) return;
              if (
                (event.target as HTMLElement | null)?.closest(".column-resizer")
              )
                return;
              cycleSort(column);
            }}
            {...menu(
              "T08",
              () => ({
                ...tableMenuBindings(columns, column, sort),
                ...(resize ? { 重置列宽: { run: resize.reset } } : {}), // i18n-exempt: inventory label
              }),
              {
                title: column.label,
              },
            )}
          >
            {column.label}
            {activeDir === "asc" ? " ▲" : activeDir === "desc" ? " ▼" : ""}
            {resize && (
              <ColumnResizer
                resize={resize}
                index={index}
                label={column.label}
              />
            )}
          </span>
        );
      })}
    </div>
  );
}

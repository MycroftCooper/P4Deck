import { useMemo, useState } from "react";
import type { TableSortController } from "./TableHeader";

export interface TableSortState {
  columnId: string;
  direction: "asc" | "desc";
}

export function useTableSort<T>(
  rows: readonly T[],
  comparators: Readonly<Record<string, (left: T, right: T) => number>>,
): {
  sortedRows: T[];
  sort: TableSortController;
} {
  const [state, setState] = useState<TableSortState>();
  const sortedRows = useMemo(() => {
    if (!state) return [...rows];
    const compare = comparators[state.columnId];
    if (!compare) return [...rows];
    const sign = state.direction === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => sign * compare(a, b));
  }, [rows, state, comparators]);

  const sort: TableSortController = useMemo(
    () => ({
      columnId: state?.columnId,
      direction: state?.direction,
      onSort: (columnId, direction) => setState({ columnId, direction }),
      onClear: () => setState(undefined),
    }),
    [state],
  );

  return { sortedRows, sort };
}

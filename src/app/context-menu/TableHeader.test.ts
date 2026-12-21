import { expect, it } from "vitest";
import { tableMenuBindings } from "./TableHeader";
import { buildMenu } from "./model";

it("expands actual columns with stable IDs instead of a placeholder", () => {
  const columns = [
    { id: "name", label: "File" },
    { id: "revision", label: "Revision" },
  ];
  const items = buildMenu("T08", tableMenuBindings(columns, columns[1]));
  const display = items.find((item) => item.children)!;
  expect(display.label).toBe("显示列");
  expect(display.children?.map((item) => item.id)).toEqual([
    "T08:column:name",
    "T08:column:revision",
  ]);
  expect(
    display.children?.every((item) => item.checked && item.reason && !item.run),
  ).toBe(true);
  // Sorting and layout items are still unconnected, so they are not offered: the
  // menu lists the column inventory only.
  expect(items.map((item) => item.label)).toEqual(["显示列"]);
});

it("wires ascending, descending, and clear sort bindings when a sort controller is provided", () => {
  const columns = [
    { id: "name", label: "File" },
    { id: "revision", label: "Revision" },
  ];
  const calls: [string, string][] = [];
  const items = buildMenu(
    "T08",
    tableMenuBindings(columns, columns[1], {
      columnId: "revision",
      direction: "asc",
      onSort: (col, dir) => calls.push([col, dir]),
      onClear: () => calls.push(["clear", ""]),
    }),
  );
  const asc = items.find((item) => item.label === "按此列升序")!;
  const desc = items.find((item) => item.label === "按此列降序")!;
  const clear = items.find((item) => item.label === "清除排序")!;
  expect(asc.checked).toBe(true);
  expect(desc.checked).toBe(false);
  desc.run?.();
  clear.run?.();
  expect(calls).toEqual([
    ["revision", "desc"],
    ["clear", ""],
  ]);
});

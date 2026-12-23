import { expect, it } from "vitest";
import type {
  PendingChange,
  PendingChangeMutationResult,
} from "../../../shared/contracts";
import {
  allocatePendingListHeights,
  mergePendingMutation,
} from "./PendingPage";

const change = (id: number, description = `CL ${id}`): PendingChange => ({
  id,
  description,
  user: "tester",
  client: "workspace",
  status: "pending",
  jobs: [],
  files: [],
  shelvedFiles: [],
});
const result = (
  affectedChanges: number[],
  refreshedChanges: PendingChange[],
): PendingChangeMutationResult => ({
  operation: {
    operationId: "op",
    exitCode: 0,
    durationMs: 1,
    events: [],
  },
  affectedChanges,
  affectedPaths: [],
  refreshedChanges,
});

it("merges only affected create/edit changelists and preserves unrelated objects", () => {
  const original = [change(0), change(10), change(5)];
  const unrelated = original[2];
  const created = mergePendingMutation(
    original,
    result([20], [change(20, "Created")]),
  );
  const edited = mergePendingMutation(
    created,
    result([10], [{ ...change(10, "Edited"), jobs: ["JOB-1"] }]),
  );
  expect(edited.map((item) => item.id)).toEqual([0, 20, 10, 5]);
  expect(edited.find((item) => item.id === 10)).toMatchObject({
    description: "Edited",
    jobs: ["JOB-1"],
  });
  expect(edited.find((item) => item.id === 5)).toBe(unrelated);
});

it("removes an affected changelist absent from the authoritative refresh", () => {
  expect(
    mergePendingMutation(
      [change(0), change(10), change(5)],
      result([10], []),
    ).map((item) => item.id),
  ).toEqual([0, 5]);
});

it("replaces both source and target snapshots after a move", () => {
  const moved = mergePendingMutation(
    [change(0), change(10), change(5)],
    result(
      [0, 10],
      [
        { ...change(0), files: [] },
        {
          ...change(10),
          files: [{ depotPath: "//depot/a", action: "edit" }],
        },
      ],
    ),
  );
  expect(moved.find((item) => item.id === 10)?.files).toHaveLength(1);
  expect(moved.find((item) => item.id === 5)?.description).toBe("CL 5");
});

it("keeps the previous snapshots when the authoritative refresh failed", () => {
  const original = [change(0), change(10)];
  const incomplete = {
    ...result([0, 10], []),
    refreshError: "server unreachable",
  };
  expect(mergePendingMutation(original, incomplete)).toBe(original);
});

it("prioritizes the active expanded CL while water-filling leftover space into other expanded CLs", () => {
  const files = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      depotPath: `//depot/f-${index}.lua`,
      action: "edit",
    }));
  const smallDefault = { ...change(0), files: files(2) }; // needs 60px
  const largeA = { ...change(10), files: files(41) }; // needs 1230px
  const largeB = { ...change(20), files: files(30) }; // needs 900px

  // Expanding a small CL (Default, 2 files) alongside a large CL (10, 41 files):
  // even when Default is active, leftover space flows to CL 10 so CL 10 stays expanded.
  const withSmallActive = allocatePendingListHeights(
    [smallDefault, largeA],
    new Set([0, 10]),
    new Set(),
    0,
    1050,
  );
  expect(withSmallActive.get(0)?.openedMaxHeight).toBe(60);
  expect(withSmallActive.get(10)?.openedMaxHeight).toBe(776);

  // Two large CLs expanded: the active CL gets the main budget while the other compacts to 180px.
  const aActive = allocatePendingListHeights(
    [largeA, largeB],
    new Set([10, 20]),
    new Set(),
    10,
    1050,
  );
  expect(aActive.get(10)?.openedMaxHeight).toBe(656);
  expect(aActive.get(10)?.isActive).toBe(true);
  expect(aActive.get(20)?.openedMaxHeight).toBe(180);
  expect(aActive.get(20)?.isCompacted).toBe(true);

  // Switching active CL to 20 swaps the primary height budget to 20.
  const bActive = allocatePendingListHeights(
    [largeA, largeB],
    new Set([10, 20]),
    new Set(),
    20,
    1050,
  );
  expect(bActive.get(10)?.openedMaxHeight).toBe(180);
  expect(bActive.get(20)?.openedMaxHeight).toBe(656);
  expect(bActive.get(20)?.isActive).toBe(true);
});

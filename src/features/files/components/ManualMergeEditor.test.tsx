// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { backend } from "../../../infrastructure/backend";
const closeGuard = vi.hoisted(() => ({
  state: vi.fn((_state: string, _scope?: string) => () => {}),
}));
vi.mock("../../../app/closeGuard", () => ({
  useUnsavedEditor: closeGuard.state,
}));
import type {
  ExternalMergeResult,
  ManualMergeSession,
} from "../../../shared/contracts";
import {
  ManualMergeEditor,
  manualMergeBlocksForTest,
  resolveManualMergeBlock,
} from "./ManualMergeEditor";
import {
  buildHighlightedSegments,
  computeIntraLineDiffRanges,
} from "./mergeLineHighlight";
import { setLocale } from "../../../shared/i18n";

const conflict = (id: number, yours: string, theirs: string, eol = "\n") =>
  `<<<<<<< P4DECK YOURS:${id}${eol}${yours}${eol}======= P4DECK${eol}${theirs}${eol}>>>>>>> P4DECK THEIRS:${id}${eol}`;

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
};

const session = (id: string, result: string): ManualMergeSession => ({
  sessionId: id,
  activeProfileId: id,
  target: {
    kind: "resolve",
    server: "ssl:server:1666",
    user: "user",
    client: "client",
    workspace: "C:\\workspace",
    contextGeneration: 1,
    depotPaths: ["//depot/file.txt"],
  },
  depotPath: "//depot/file.txt",
  localPath: "C:\\workspace\\file.txt",
  baseSource: { depotPath: "//depot/file.txt", revision: 1 },
  theirsSource: { depotPath: "//depot/file.txt", revision: 3 },
  fileSnapshot: { size: result.length, modifiedMs: 1, contentDigest: id },
  resolveDigest: id,
  base: "base\n",
  theirs: "theirs\n",
  yours: "yours\n",
  result,
  encoding: "UTF-8",
  lineEnding: "LF",
  hadBom: false,
  unresolvedBlocks: 0,
  expiresAt: Date.now() + 60_000,
  operationIds: [],
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  // Components translate through the module-level locale.
  setLocale("en-US");
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it("compares the merge result against disk Yours, then advances the baseline only after successful save", async () => {
  vi.spyOn(backend, "openManualMerge").mockResolvedValue(
    session("save", "merged\n"),
  );
  vi.spyOn(backend, "cancelOperation").mockResolvedValue(undefined);
  vi.spyOn(backend, "validateManualMerge").mockResolvedValue({
    valid: true,
    unresolvedBlocks: 0,
    resultDigest: "digest",
    token: "token",
    expiresAt: Date.now() + 60000,
    message: "ok",
  });
  vi.spyOn(backend, "confirmManualMergeSave").mockResolvedValue({
    outcome: "succeeded",
    message: "saved",
    resultDigest: "digest",
    resolveExpiresAt: 0,
    operationId: "synthetic-save",
    refresh: {
      pendingChanges: false,
      workspaceStatus: false,
      depotPaths: [],
      reason: "synthetic",
    },
  });
  await act(async () =>
    root.render(
      <ManualMergeEditor
        depotPath="//synthetic/file"
        connectionKey="save"
        zh={false}
      />,
    ),
  );
  expect(closeGuard.state.mock.lastCall?.[0]).toBe("dirty");
  const click = async (text: string) =>
    act(async () =>
      [...host.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === text)!
        .click(),
    );
  await click("Confirm atomic save");
  expect(closeGuard.state.mock.lastCall?.[0]).toBe("clean");
});

it("resolves only the selected block when surrounding text repeats", () => {
  const value = `same\n${conflict(1, "left", "right")}same\n${conflict(2, "left", "right")}`;
  const next = resolveManualMergeBlock(value, 1, "theirs");
  expect(manualMergeBlocksForTest(next)).toHaveLength(1);
  expect(next).toContain("<<<<<<< P4DECK YOURS:1");
  expect(next).toContain("same\nright\n");
});

it("supports CRLF and accept both without touching another block", () => {
  const value = `${conflict(1, "ours", "theirs", "\r\n")}${conflict(2, "a", "b", "\r\n")}`;
  const next = resolveManualMergeBlock(value, 0, "both");
  expect(next.startsWith("ours\r\ntheirs\r\n")).toBe(true);
  expect(manualMergeBlocksForTest(next).map((block) => block.id)).toEqual([
    "2",
  ]);
});

it("cancels the old group and ignores a late load after connection drift", async () => {
  const first = deferred<ManualMergeSession>();
  const second = deferred<ManualMergeSession>();
  vi.spyOn(backend, "openManualMerge")
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise);
  const cancel = vi.spyOn(backend, "cancelOperation").mockResolvedValue();

  await act(async () => {
    root.render(
      <ManualMergeEditor
        depotPath="//depot/file.txt"
        connectionKey="connection-a"
        zh={false}
      />,
    );
  });
  await act(async () => {
    root.render(
      <ManualMergeEditor
        depotPath="//depot/file.txt"
        connectionKey="connection-b"
        zh={false}
      />,
    );
  });
  await act(async () => second.resolve(session("latest", "LATEST\n")));
  expect(
    (host.querySelector('[aria-label="Result"]') as HTMLTextAreaElement).value,
  ).toBe("LATEST\n");

  await act(async () => first.resolve(session("stale", "STALE\n")));
  expect(
    (host.querySelector('[aria-label="Result"]') as HTMLTextAreaElement).value,
  ).toBe("LATEST\n");
  expect(cancel).toHaveBeenCalledTimes(1);
});

const externalButton = () =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    ["Merge with P4Merge", "Waiting for P4Merge…"].includes(
      button.textContent ?? "",
    ),
  )!;

const renderEditor = async (connectionKey: string) => {
  await act(async () =>
    root.render(
      <ManualMergeEditor
        depotPath="//depot/file.txt"
        connectionKey={connectionKey}
        zh={false}
      />,
    ),
  );
};

it("runs P4Merge with the editor result, fills Result, and never saves automatically", async () => {
  vi.spyOn(backend, "detectExternalMergeTool").mockResolvedValue({
    available: true,
    executable: "C:\\Program Files\\Perforce\\p4merge.exe",
    source: "commonPath",
    reason:
      "P4MERGE points to a non-.exe wrapper (for example .bat/.cmd); set P4MERGE to p4merge.exe.",
  });
  vi.spyOn(backend, "openManualMerge").mockResolvedValue(
    session("p4merge", "draft result\n"),
  );
  vi.spyOn(backend, "cancelOperation").mockResolvedValue(undefined);
  const save = vi.spyOn(backend, "confirmManualMergeSave");
  const pending = deferred<ExternalMergeResult>();
  const run = vi
    .spyOn(backend, "runExternalMerge")
    .mockReturnValue(pending.promise);
  await renderEditor("p4merge");

  expect(externalButton().disabled).toBe(false);
  // A skipped Windows `.bat` wrapper still lets the fallback executable win,
  // and the reason stays visible instead of being dropped silently.
  expect(host.textContent).toContain("non-.exe wrapper");
  await act(async () => externalButton().click());
  await act(async () => {});
  expect(run).toHaveBeenCalledWith({
    sessionId: "p4merge",
    result: "draft result\n",
  });
  expect(externalButton().textContent).toBe("Waiting for P4Merge…");
  expect(externalButton().disabled).toBe(true);

  await act(async () =>
    pending.resolve({
      status: "completed",
      result: "merged by p4merge\n",
      exitCode: 0,
      operationIds: [],
    }),
  );
  await act(async () => {});
  expect(
    (host.querySelector('[aria-label="Result"]') as HTMLTextAreaElement).value,
  ).toBe("merged by p4merge\n");
  expect(host.textContent).toContain(
    "Read back the P4Merge result; review it before validate/save",
  );
  expect(save).not.toHaveBeenCalled();
});

it("disables the P4Merge button and shows the detection reason when unavailable", async () => {
  vi.spyOn(backend, "detectExternalMergeTool").mockResolvedValue({
    available: false,
    reason:
      "P4Merge was not found in P4MERGE, the common install locations, or PATH",
  });
  vi.spyOn(backend, "openManualMerge").mockResolvedValue(
    session("no-tool", "draft\n"),
  );
  vi.spyOn(backend, "cancelOperation").mockResolvedValue(undefined);
  const run = vi.spyOn(backend, "runExternalMerge");
  await renderEditor("no-tool");

  expect(externalButton().disabled).toBe(true);
  expect(host.textContent).toContain("P4Merge was not found");
  await act(async () => externalButton().click());
  expect(run).not.toHaveBeenCalled();
});

it("keeps Result intact and reports unchanged and failed P4Merge outcomes", async () => {
  vi.spyOn(backend, "detectExternalMergeTool").mockResolvedValue({
    available: true,
    executable: "p4merge",
    source: "path",
  });
  vi.spyOn(backend, "openManualMerge").mockResolvedValue(
    session("outcomes", "original\n"),
  );
  vi.spyOn(backend, "cancelOperation").mockResolvedValue(undefined);
  const run = vi
    .spyOn(backend, "runExternalMerge")
    .mockResolvedValueOnce({
      status: "unchanged",
      exitCode: 0,
      operationIds: [],
    })
    .mockResolvedValueOnce({
      status: "failed",
      exitCode: 2,
      reason: "P4Merge exited with code 2",
      operationIds: [],
    });
  await renderEditor("outcomes");

  await act(async () => externalButton().click());
  await act(async () => {});
  expect(run).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("P4Merge did not change the result");

  await act(async () => externalButton().click());
  await act(async () => {});
  expect(run).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("P4Merge exited with code 2");
  expect(
    (host.querySelector('[aria-label="Result"]') as HTMLTextAreaElement).value,
  ).toBe("original\n");
});

it("renders UGit-style top two-pane chunks, resolves via chunk checkboxes, and preserves manual edits", async () => {
  vi.spyOn(backend, "detectExternalMergeTool").mockResolvedValue({
    available: false,
  });
  const open = vi.spyOn(backend, "openManualMerge").mockResolvedValue({
    ...session(
      "chunks-session",
      `line1\n${conflict(1, "yours1\n", "theirs1\n")}line3\n${conflict(2, "yours2\n", "theirs2\n")}`,
    ),
    base: "line1\nbase1\nline3\nbase2\n",
    theirs: "line1\ntheirs1\nline3\ntheirs2\n",
    yours: "line1\nyours1\nline3\nyours2\n",
    unresolvedBlocks: 2,
    mergeEngine: "p4-merge3",
    chunks: [
      {
        id: 1,
        kind: "common",
        base: "line1\n",
        theirs: "line1\n",
        yours: "line1\n",
        baseRange: [1, 2],
        theirsRange: [1, 2],
        yoursRange: [1, 2],
      },
      {
        id: 2,
        kind: "conflict",
        base: "base1\n",
        theirs: "theirs1\n",
        yours: "yours1\n",
        baseRange: [2, 3],
        theirsRange: [2, 3],
        yoursRange: [2, 3],
      },
      {
        id: 3,
        kind: "common",
        base: "line3\n",
        theirs: "line3\n",
        yours: "line3\n",
        baseRange: [3, 4],
        theirsRange: [3, 4],
        yoursRange: [3, 4],
      },
      {
        id: 4,
        kind: "conflict",
        base: "base2\n",
        theirs: "theirs2\n",
        yours: "yours2\n",
        baseRange: [4, 5],
        theirsRange: [4, 5],
        yoursRange: [4, 5],
      },
    ],
  });
  vi.spyOn(backend, "cancelOperation").mockResolvedValue(undefined);
  await renderEditor("chunks-session");

  expect(host.textContent).toContain("p4-merge3");
  expect(host.textContent).toContain("Conflict #1");
  expect(host.textContent).toContain("Conflict #2");
  const chunk2 = host.querySelector('[data-chunk-id="2"]')!;
  const useTheirsBtn = [
    ...chunk2.querySelectorAll<HTMLButtonElement>("button"),
  ].find((b) => b.textContent?.includes("Use Theirs"))!;
  await act(async () => useTheirsBtn.click());

  const resultArea = host.querySelector(
    '[aria-label="Result"]',
  ) as HTMLTextAreaElement;
  expect(resultArea.value).toContain("line1\ntheirs1\nline3\n");
  expect(manualMergeBlocksForTest(resultArea.value)).toHaveLength(1);

  // Resolve remaining conflict with Left + Right
  const chunk4 = host.querySelector('[data-chunk-id="4"]')!;
  const useLeftRightBtn = [
    ...chunk4.querySelectorAll<HTMLButtonElement>("button"),
  ].find((b) => b.textContent?.includes("Left + Right"))!;
  await act(async () => useLeftRightBtn.click());
  expect(resultArea.value).toBe("line1\ntheirs1\nline3\ntheirs2\nyours2\n");
  expect(manualMergeBlocksForTest(resultArea.value)).toHaveLength(0);

  // Switching whitespace mode re-queries openManualMerge with whitespaceMode
  const wsSelect = host.querySelector(
    'select[aria-label="Whitespace mode"]',
  ) as HTMLSelectElement;
  await act(async () => {
    wsSelect.value = "ignoreWhitespaceChanges";
    wsSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(open).toHaveBeenLastCalledWith(
    expect.objectContaining({
      depotPath: "//depot/file.txt",
      whitespaceMode: "ignoreWhitespaceChanges",
    }),
  );
});

it("highlights syntax tokens and intra-line word differences in conflict rows", async () => {
  const ranges = computeIntraLineDiffRanges(
    "const count = 42; // theirs",
    "const count = 99; // yours",
  );
  expect(ranges.left).toEqual([
    { start: 14, end: 16 },
    { start: 21, end: 27 },
  ]);
  expect(ranges.right).toEqual([
    { start: 14, end: 16 },
    { start: 21, end: 26 },
  ]);

  const segs = buildHighlightedSegments(
    "const count = 42; // theirs",
    ranges.left,
  );
  expect(segs.some((s) => s.syntax === "keyword" && s.text === "const")).toBe(
    true,
  );
  expect(
    segs.some((s) => s.syntax === "number" && s.diffChanged && s.text === "42"),
  ).toBe(true);
  expect(segs.some((s) => s.syntax === "comment" && s.diffChanged)).toBe(true);
});

it("folds long unchanged common chunks to 3 leading + 3 trailing lines and expands on click", async () => {
  vi.spyOn(backend, "detectExternalMergeTool").mockResolvedValue({
    available: false,
  });
  const twelveLines = Array.from(
    { length: 12 },
    (_, i) => `unchanged line ${i + 1}\n`,
  ).join("");
  vi.spyOn(backend, "openManualMerge").mockResolvedValue({
    ...session("fold-session", twelveLines),
    base: twelveLines,
    theirs: twelveLines,
    yours: twelveLines,
    chunks: [
      {
        id: 1,
        kind: "common",
        base: twelveLines,
        theirs: twelveLines,
        yours: twelveLines,
        baseRange: [1, 13],
        theirsRange: [1, 13],
        yoursRange: [1, 13],
      },
    ],
  });
  vi.spyOn(backend, "cancelOperation").mockResolvedValue(undefined);
  await renderEditor("fold-session");

  expect(host.querySelectorAll(".manual-merge-aligned-row")).toHaveLength(6);
  const foldBtn = host.querySelector<HTMLButtonElement>(
    ".manual-merge-fold-bar button, button.manual-merge-fold-bar",
  )!;
  expect(foldBtn.textContent).toContain("Expand 6 unchanged lines");
  await act(async () => foldBtn.click());
  expect(host.querySelectorAll(".manual-merge-aligned-row")).toHaveLength(12);
});

it("restores chunk button decisions on Undo/Redo and does not glue chunks missing trailing newline", async () => {
  vi.spyOn(backend, "detectExternalMergeTool").mockResolvedValue({
    available: false,
  });
  vi.spyOn(backend, "openManualMerge").mockResolvedValue({
    ...session(
      "no-eof-session",
      `${conflict(1, "yoursNoEof", "theirsNoEof")}\ntail\n`,
    ),
    base: "baseNoEof\ntail\n",
    theirs: "theirsNoEof\ntail\n",
    yours: "yoursNoEof\ntail\n",
    chunks: [
      {
        id: 1,
        kind: "conflict",
        base: "baseNoEof",
        theirs: "theirsNoEof",
        yours: "yoursNoEof",
        baseRange: [1, 2],
        theirsRange: [1, 2],
        yoursRange: [1, 2],
      },
      {
        id: 2,
        kind: "common",
        base: "tail\n",
        theirs: "tail\n",
        yours: "tail\n",
        baseRange: [2, 3],
        theirsRange: [2, 3],
        yoursRange: [2, 3],
      },
    ],
  });
  vi.spyOn(backend, "cancelOperation").mockResolvedValue(undefined);
  await renderEditor("no-eof-session");

  const chunk1 = host.querySelector('[data-chunk-id="1"]')!;
  const useTheirsBtn = [
    ...chunk1.querySelectorAll<HTMLButtonElement>("button"),
  ].find((b) => b.textContent?.includes("Use Theirs"))!;
  await act(async () => useTheirsBtn.click());

  const resultArea = host.querySelector(
    '[aria-label="Result"]',
  ) as HTMLTextAreaElement;
  expect(resultArea.value).toBe("theirsNoEof\ntail\n");
  expect(chunk1.className).toContain("decision-theirs");

  const undoBtn = host.querySelector<HTMLButtonElement>(
    'button[aria-label="Undo"]',
  )!;
  await act(async () => undoBtn.click());
  expect(chunk1.className).toContain("decision-unresolved");

  const redoBtn = host.querySelector<HTMLButtonElement>(
    'button[aria-label="Redo"]',
  )!;
  await act(async () => redoBtn.click());
  expect(chunk1.className).toContain("decision-theirs");
  expect(resultArea.value).toBe("theirsNoEof\ntail\n");
});

it("supports DeltaView-style inline chunk editing and Shift-click gutter append without breaking other chunks", async () => {
  vi.spyOn(backend, "detectExternalMergeTool").mockResolvedValue({
    available: false,
  });
  vi.spyOn(backend, "openManualMerge").mockResolvedValue({
    ...session(
      "deltaview-inline-session",
      `${conflict(1, "yoursA\n", "theirsA\n")}${conflict(2, "yoursB\n", "theirsB\n")}`,
    ),
    base: "baseA\nbaseB\n",
    theirs: "theirsA\ntheirsB\n",
    yours: "yoursA\nyoursB\n",
    unresolvedBlocks: 2,
    chunks: [
      {
        id: 1,
        kind: "conflict",
        base: "baseA\n",
        theirs: "theirsA\n",
        yours: "yoursA\n",
        baseRange: [1, 2],
        theirsRange: [1, 2],
        yoursRange: [1, 2],
      },
      {
        id: 2,
        kind: "conflict",
        base: "baseB\n",
        theirs: "theirsB\n",
        yours: "yoursB\n",
        baseRange: [2, 3],
        theirsRange: [2, 3],
        yoursRange: [2, 3],
      },
    ],
  });
  vi.spyOn(backend, "cancelOperation").mockResolvedValue(undefined);
  await renderEditor("deltaview-inline-session");

  const chunk1 = host.querySelector('[data-chunk-id="1"]')!;
  const editBtn = [
    ...chunk1.querySelectorAll<HTMLButtonElement>("button"),
  ].find((b) => b.textContent?.includes("Edit chunk"))!;
  await act(async () => editBtn.click());

  const inlineArea = chunk1.querySelector(
    "textarea.merge-inline-chunk-textarea",
  ) as HTMLTextAreaElement;
  expect(inlineArea).toBeTruthy();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    setter?.call(inlineArea, "customMergedLineA");
    inlineArea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const applyBtn = [
    ...chunk1.querySelectorAll<HTMLButtonElement>("button"),
  ].find((b) => b.textContent === "Apply")!;
  await act(async () => applyBtn.click());

  expect(chunk1.className).toContain("decision-edited");

  // Now use gutter arrow + Shift-click on chunk 2: first click takes Theirs, Shift-click Yours appends it
  const chunk2 = host.querySelector('[data-chunk-id="2"]')!;
  const leftArrow = chunk2.querySelector<HTMLButtonElement>(
    ".manual-merge-gutter.is-left button.merge-gutter-arrow",
  )!;
  await act(async () => leftArrow.click());
  expect(chunk2.className).toContain("decision-theirs");

  const rightArrow = chunk2.querySelector<HTMLButtonElement>(
    ".manual-merge-gutter.is-right button.merge-gutter-arrow",
  )!;
  await act(async () => {
    rightArrow.dispatchEvent(
      new MouseEvent("click", { bubbles: true, shiftKey: true }),
    );
  });
  expect(chunk2.className).toContain("decision-theirsYours");

  const resultArea = host.querySelector(
    '[aria-label="Result"]',
  ) as HTMLTextAreaElement;
  expect(resultArea.value).toBe("customMergedLineA\ntheirsB\nyoursB\n");
});

it("runs validate, atomic save, and P4 resolve in a single click on 'Mark resolved and verify' when conflicts are 0", async () => {
  const callOrder: string[] = [];
  vi.spyOn(backend, "detectExternalMergeTool").mockResolvedValue({
    available: false,
  });
  vi.spyOn(backend, "openManualMerge").mockResolvedValue(
    session("one-click-resolve", "clean merged result\n"),
  );
  vi.spyOn(backend, "cancelOperation").mockResolvedValue(undefined);
  const validateSpy = vi
    .spyOn(backend, "validateManualMerge")
    .mockImplementation(async () => {
      callOrder.push("validate");
      return {
        valid: true,
        unresolvedBlocks: 0,
        resultDigest: "digest-one-click",
        token: "val-token-1",
        expiresAt: Date.now() + 60_000,
        message: "validated",
      };
    });
  const saveSpy = vi
    .spyOn(backend, "confirmManualMergeSave")
    .mockImplementation(async () => {
      callOrder.push("save");
      return {
        outcome: "succeeded",
        message: "saved to disk",
        resultDigest: "digest-one-click",
        resolveToken: "res-token-1",
        resolveExpiresAt: Date.now() + 60_000,
        operationId: "op-save-1",
        refresh: {
          pendingChanges: false,
          workspaceStatus: false,
          depotPaths: ["//depot/file.txt"],
          reason: "manualMergeSave",
        },
      };
    });
  const resolveSpy = vi
    .spyOn(backend, "confirmManualMergeResolve")
    .mockImplementation(async () => {
      callOrder.push("resolve");
      return {
        outcome: "succeeded",
        message: "resolved in P4",
        operationIds: ["op-resolve-1"],
        files: [],
        refresh: {
          pendingChanges: true,
          workspaceStatus: true,
          depotPaths: ["//depot/file.txt"],
          reason: "manualMergeResolve",
        },
      };
    });
  const onFinished = vi.fn();

  await act(async () =>
    root.render(
      <ManualMergeEditor
        depotPath="//depot/file.txt"
        connectionKey="one-click-resolve"
        zh={false}
        onFinished={onFinished}
      />,
    ),
  );

  const primaryBtn = [
    ...host.querySelectorAll<HTMLButtonElement>("button"),
  ].find((button) => button.textContent === "Mark resolved and verify")!;
  expect(primaryBtn).toBeTruthy();
  expect(primaryBtn.disabled).toBe(false);

  await act(async () => {
    primaryBtn.click();
  });

  expect(callOrder).toEqual(["validate", "save", "resolve"]);
  expect(validateSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: "one-click-resolve",
      result: "clean merged result\n",
    }),
  );
  expect(saveSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      token: "val-token-1",
      sessionId: "one-click-resolve",
      resultDigest: "digest-one-click",
    }),
  );
  expect(resolveSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      token: "res-token-1",
      sessionId: "one-click-resolve",
      resultDigest: "digest-one-click",
      acknowledge: true,
    }),
  );
  expect(onFinished).toHaveBeenCalledTimes(1);
  expect(onFinished).toHaveBeenCalledWith(
    expect.objectContaining({
      outcome: "succeeded",
      message: "resolved in P4",
    }),
  );
});

it("reuses existing saveResult.resolveToken when 'Mark resolved and verify' is clicked after 'Confirm atomic save'", async () => {
  vi.spyOn(backend, "detectExternalMergeTool").mockResolvedValue({
    available: false,
  });
  vi.spyOn(backend, "openManualMerge").mockResolvedValue(
    session("save-then-resolve", "clean merged result\n"),
  );
  vi.spyOn(backend, "cancelOperation").mockResolvedValue(undefined);
  const validateSpy = vi
    .spyOn(backend, "validateManualMerge")
    .mockResolvedValue({
      valid: true,
      unresolvedBlocks: 0,
      resultDigest: "digest-two-step",
      token: "val-token-2",
      expiresAt: Date.now() + 60_000,
      message: "validated",
    });
  const saveSpy = vi
    .spyOn(backend, "confirmManualMergeSave")
    .mockResolvedValue({
      outcome: "succeeded",
      message: "saved only",
      resultDigest: "digest-two-step",
      resolveToken: "res-token-2",
      resolveExpiresAt: Date.now() + 60_000,
      operationId: "op-save-2",
      refresh: {
        pendingChanges: false,
        workspaceStatus: false,
        depotPaths: ["//depot/file.txt"],
        reason: "manualMergeSave",
      },
    });
  const resolveSpy = vi
    .spyOn(backend, "confirmManualMergeResolve")
    .mockResolvedValue({
      outcome: "succeeded",
      message: "resolved after save",
      operationIds: ["op-resolve-2"],
      files: [],
      refresh: {
        pendingChanges: true,
        workspaceStatus: true,
        depotPaths: ["//depot/file.txt"],
        reason: "manualMergeResolve",
      },
    });
  const onFinished = vi.fn();

  await act(async () =>
    root.render(
      <ManualMergeEditor
        depotPath="//depot/file.txt"
        connectionKey="save-then-resolve"
        zh={false}
        onFinished={onFinished}
      />,
    ),
  );

  const saveBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Confirm atomic save",
  )!;
  const resolveBtn = [
    ...host.querySelectorAll<HTMLButtonElement>("button"),
  ].find((button) => button.textContent === "Mark resolved and verify")!;

  await act(async () => {
    saveBtn.click();
  });
  expect(validateSpy).toHaveBeenCalledTimes(1);
  expect(saveSpy).toHaveBeenCalledTimes(1);
  expect(resolveSpy).not.toHaveBeenCalled();
  expect(saveBtn.disabled).toBe(true);
  expect(resolveBtn.disabled).toBe(false);

  await act(async () => {
    resolveBtn.click();
  });
  expect(validateSpy).toHaveBeenCalledTimes(1);
  expect(saveSpy).toHaveBeenCalledTimes(1);
  expect(resolveSpy).toHaveBeenCalledTimes(1);
  expect(resolveSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      token: "res-token-2",
      sessionId: "save-then-resolve",
      resultDigest: "digest-two-step",
      acknowledge: true,
    }),
  );
  expect(onFinished).toHaveBeenCalledTimes(1);
});

it("disables bottom save/resolve buttons while an inline chunk edit is open and re-enables them with the new content after Apply", async () => {
  vi.spyOn(backend, "detectExternalMergeTool").mockResolvedValue({
    available: false,
  });
  vi.spyOn(backend, "openManualMerge").mockResolvedValue({
    ...session("inline-edit-save-guard", conflict(1, "yoursA\n", "theirsA\n")),
    base: "baseA\n",
    theirs: "theirsA\n",
    yours: "yoursA\n",
    unresolvedBlocks: 1,
    chunks: [
      {
        id: 1,
        kind: "conflict",
        base: "baseA\n",
        theirs: "theirsA\n",
        yours: "yoursA\n",
        baseRange: [1, 2],
        theirsRange: [1, 2],
        yoursRange: [1, 2],
      },
    ],
  });
  vi.spyOn(backend, "cancelOperation").mockResolvedValue(undefined);
  const validateSpy = vi
    .spyOn(backend, "validateManualMerge")
    .mockResolvedValue({
      valid: true,
      unresolvedBlocks: 0,
      resultDigest: "digest-inline",
      token: "token-inline",
      expiresAt: Date.now() + 60_000,
      message: "validated",
    });
  vi.spyOn(backend, "confirmManualMergeSave").mockResolvedValue({
    outcome: "succeeded",
    message: "saved",
    resultDigest: "digest-inline",
    resolveToken: "resolve-inline",
    resolveExpiresAt: Date.now() + 60_000,
    operationId: "op-inline-save",
    refresh: {
      pendingChanges: false,
      workspaceStatus: false,
      depotPaths: ["//depot/file.txt"],
      reason: "manualMergeSave",
    },
  });
  vi.spyOn(backend, "confirmManualMergeResolve").mockResolvedValue({
    outcome: "succeeded",
    message: "resolved",
    operationIds: ["op-inline-resolve"],
    files: [],
    refresh: {
      pendingChanges: true,
      workspaceStatus: true,
      depotPaths: ["//depot/file.txt"],
      reason: "manualMergeResolve",
    },
  });

  await renderEditor("inline-edit-save-guard");

  const chunk1 = host.querySelector('[data-chunk-id="1"]')!;
  const leftArrow = chunk1.querySelector<HTMLButtonElement>(
    ".manual-merge-gutter.is-left button.merge-gutter-arrow",
  )!;
  await act(async () => leftArrow.click());

  const saveBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "Confirm atomic save",
  )!;
  const resolveBtn = [
    ...host.querySelectorAll<HTMLButtonElement>("button"),
  ].find((b) => b.textContent === "Mark resolved and verify")!;
  expect(saveBtn.disabled).toBe(false);
  expect(resolveBtn.disabled).toBe(false);

  // Start re-editing the resolved chunk: bottom buttons must be disabled until Apply/Cancel.
  const editBtn = [
    ...chunk1.querySelectorAll<HTMLButtonElement>("button"),
  ].find((b) => b.textContent?.includes("Edit chunk"))!;
  await act(async () => editBtn.click());
  expect(saveBtn.disabled).toBe(true);
  expect(resolveBtn.disabled).toBe(true);

  const inlineArea = chunk1.querySelector(
    "textarea.merge-inline-chunk-textarea",
  ) as HTMLTextAreaElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    setter?.call(inlineArea, "updatedInlineContent");
    inlineArea.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const applyBtn = [
    ...chunk1.querySelectorAll<HTMLButtonElement>("button"),
  ].find((b) => b.textContent === "Apply")!;
  await act(async () => applyBtn.click());
  expect(saveBtn.disabled).toBe(false);
  expect(resolveBtn.disabled).toBe(false);

  await act(async () => resolveBtn.click());
  expect(validateSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      result: "updatedInlineContent\n",
    }),
  );
});

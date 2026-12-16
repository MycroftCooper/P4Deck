import { appCache } from "../../../shared/cache/appCache";
// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { PageRenderer } from "../../../app/PageRenderer";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  DiffResult,
  RevisionGraph,
  RuntimeInfo,
} from "../../../shared/contracts";
import {
  FileReviewPage,
  reviewGcTime,
  reviewStaleTime,
  type ReviewKind,
} from "./FileReviewPage";
import { CACHE_POLICY } from "../../../shared/cache/policy";
import { PageRefreshSlotContext } from "../../../app/docking/chrome";
import { setLocale } from "../../../shared/i18n";

const backend = vi.hoisted(() => ({
  getDiff: vi.fn(),
  getRevisionGraph: vi.fn(),
  cancelOperation: vi.fn(async () => undefined),
}));
vi.mock("../../../infrastructure/backend", () => ({ backend }));

const runtime: RuntimeInfo = {
  mode: "tauri",
  p4Version: "P4/TEST",
  activeProfileId: "profile-a",
  contextGeneration: 7,
  context: {
    server: "fixture:1666",
    user: "tester",
    client: "workspace",
    cwd: "C:/workspace",
  },
  connection: {
    state: "connected",
    message: "ok",
    recovery: "none",
    server: "fixture:1666",
  },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function graph(
  labels: string[],
  overrides: Partial<RevisionGraph> = {},
): RevisionGraph {
  return {
    nodes: labels.map((label, index) => ({
      id: label,
      depotPath: `//depot/${label}.txt`,
      revision: index + 2,
      changelistId: index + 10,
      action: "edit",
      fileType: "text",
      label,
      x: 40 + index * 100,
      y: 70,
      missing: false,
    })),
    edges: [],
    hasMore: false,
    partial: false,
    truncated: false,
    operationIds: [],
    ...overrides,
  };
}

function diff(text: string): DiffResult {
  const side = (label: string) => ({
    reference: { kind: "head" as const },
    label,
    depotPath: "//depot/file.txt",
    exists: true,
    binary: false,
  });
  return {
    path: "//depot/file.txt",
    left: side("left"),
    right: side("right"),
    unified: `--- left\n+++ right\n@@ -0,0 +1 @@\n+${text}\n`,
    stats: { additions: 1, deletions: 0, hunks: 1 },
    binary: false,
    unsupported: false,
    identical: false,
    truncated: false,
    partial: false,
    operationIds: [],
  };
}

function renderer() {
  return host.querySelector<HTMLElement>("diffs-container");
}

function shadowText() {
  return renderer()?.shadowRoot?.textContent ?? "";
}

function sideColumn(side: "left" | "right") {
  return renderer()?.shadowRoot?.querySelector<HTMLElement>(
    side === "left" ? "code[data-deletions]" : "code[data-additions]",
  );
}

/** The shadow renderer highlights asynchronously; wait for the expected text. */
async function waitForShadowText(text: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (shadowText().includes(text)) return true;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  return false;
}

/** Incomplete diffs default to the raw patch, so watch the whole page text. */
async function waitForText(text: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (host.textContent?.includes(text)) return true;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  return false;
}

let host: HTMLDivElement;
let root: Root;

async function render(
  kind: ReviewKind,
  target: string,
  nextRuntime: RuntimeInfo = runtime,
  extra: Partial<ComponentProps<typeof FileReviewPage>> = {},
) {
  await act(async () => {
    root.render(
      <FileReviewPage
        {...extra}
        kind={kind}
        target={target}
        locked={false}
        onTargetChange={() => undefined}
        runtime={nextRuntime}
        zh={false}
      />,
    );
    await Promise.resolve();
  });
}

function button(text: string) {
  return [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) =>
    item.textContent?.includes(text),
  )!;
}

async function click(element: Element) {
  await act(async () =>
    element.dispatchEvent(new MouseEvent("click", { bubbles: true })),
  );
}

beforeEach(() => {
  // Components translate through the module-level locale.
  setLocale("en-US");
  appCache.clear();
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  backend.getDiff.mockReset();
  backend.getRevisionGraph.mockReset();
  backend.cancelOperation.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it.each(["diff", "revgraph"] as const)(
  "renders an accessible icon-only %s refresh in the path slot",
  async (kind) => {
    const slot = document.createElement("span");
    document.body.append(slot);
    backend.getDiff.mockResolvedValue(diff("content"));
    backend.getRevisionGraph.mockResolvedValue(graph(["file"]));
    try {
      await act(async () => {
        root.render(
          <PageRefreshSlotContext.Provider value={slot}>
            <FileReviewPage
              kind={kind}
              target="//depot/file.txt"
              locked={false}
              onTargetChange={() => undefined}
              runtime={runtime}
              zh={false}
            />
          </PageRefreshSlotContext.Provider>,
        );
      });
      const refresh = slot.querySelector<HTMLButtonElement>(
        'button[aria-label="Refresh"]',
      )!;
      expect(refresh.title).toBe("Refresh");
      expect(refresh.textContent).toBe("");
      expect(refresh.disabled).toBe(false);
      const read = kind === "diff" ? backend.getDiff : backend.getRevisionGraph;
      const before = read.mock.calls.length;
      await click(refresh);
      expect(read.mock.calls.length).toBe(before + 1);
    } finally {
      slot.remove();
    }
  },
);

it("renders source lines on their own side through the split diff renderer", async () => {
  const result = diff("");
  result.unified =
    "--- left\n+++ right\n@@ -8,3 +8,4 @@\n shared before\n-old value\n+new value\n+extra line\n shared after\n";
  result.leftText =
    "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nshared before\nold value\nshared after\n";
  result.rightText =
    "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nshared before\nnew value\nextra line\nshared after\n";
  backend.getDiff.mockResolvedValue(result);
  await render("diff", "//depot/file.txt");
  expect(await waitForShadowText("old value")).toBe(true);
  const left = sideColumn("left");
  const right = sideColumn("right");
  expect(left).toBeTruthy();
  expect(right).toBeTruthy();
  expect(left!.textContent).toContain("old value");
  expect(left!.textContent).not.toContain("new value");
  expect(left!.textContent).not.toContain("extra line");
  expect(right!.textContent).toContain("new value");
  expect(right!.textContent).toContain("extra line");
  expect(right!.textContent).not.toContain("old value");
  expect(backend.getDiff).toHaveBeenCalledTimes(1);
});

it("shows missing final newlines on the affected side", async () => {
  const result = diff("");
  result.unified =
    "--- left\n+++ right\n@@ -1 +1 @@\n-same\n+same\n\\ No newline at end of file\n";
  backend.getDiff.mockResolvedValue(result);
  await render("diff", "//depot/file.txt");
  // No full texts: the raw patch shows first, then the structured view.
  expect(await waitForText("No newline at end of file")).toBe(true);
  await click(
    host.querySelector<HTMLButtonElement>(
      'button[aria-label="Structured view"]',
    )!,
  );
  expect(await waitForShadowText("No newline at end of file")).toBe(true);
  const left = sideColumn("left");
  const right = sideColumn("right");
  expect(left?.querySelector("[data-no-newline]")).toBeNull();
  expect(right?.querySelector("[data-no-newline]")?.textContent).toBe(
    "No newline at end of file",
  );
});

it("keeps identical and binary results out of the text renderer", async () => {
  backend.getDiff.mockResolvedValueOnce({
    ...diff(""),
    unified: "",
    identical: true,
  });
  await render("diff", "//depot/same.txt");
  expect(host.textContent).toContain("Both sides are identical");
  expect(renderer()).toBeNull();

  backend.getDiff.mockResolvedValueOnce({
    ...diff(""),
    unified: "",
    binary: true,
    reason: "Binary file",
  });
  await render("diff", "//depot/image.bin");
  expect(host.textContent).toContain("Binary file");
  expect(renderer()).toBeNull();
});

it("hides an old path immediately, cancels it, and ignores its late graph result", async () => {
  const first = deferred<RevisionGraph>();
  const second = deferred<RevisionGraph>();
  backend.getRevisionGraph
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise);
  await render("revgraph", "//depot/a.txt");
  const firstOperation = backend.getRevisionGraph.mock.calls[0][0].operationId;
  await render("revgraph", "//depot/b.txt");
  expect(host.textContent).not.toContain("A-OLD");
  expect(backend.cancelOperation).toHaveBeenCalledWith(firstOperation);
  await act(async () => second.resolve(graph(["B-LATEST"])));
  expect(host.textContent).toContain("B-LATEST");
  await act(async () => first.resolve(graph(["A-OLD"])));
  expect(host.textContent).not.toContain("A-OLD");
  expect(host.textContent).toContain("B-LATEST");
});

it("keeps two FIFO candidates with different roles and routes exact cross-file revisions without inline diff", async () => {
  backend.getRevisionGraph.mockResolvedValue(
    graph(["NODE-A", "NODE-B", "NODE-C"]),
  );
  const open = vi.fn();
  await render("revgraph", "//depot/root.txt", runtime, {
    onCompareRevisions: open,
  });
  for (const checkbox of host.querySelectorAll<HTMLInputElement>(
    '.graph-lane-picker input[type="checkbox"]',
  )) {
    if (!checkbox.checked) await click(checkbox);
  }
  const node = (name: string) =>
    [...host.querySelectorAll<SVGGElement>('g[role="button"]')].find((n) =>
      n.textContent?.includes(name),
    )!;
  await click(node("NODE-A"));
  expect(button("Compare selected revisions").disabled).toBe(true);
  await click(node("NODE-B"));
  await click(node("NODE-C"));
  expect(node("NODE-A").getAttribute("aria-pressed")).toBe("false");
  expect(node("NODE-B").classList.contains("compare-first")).toBe(true);
  expect(node("NODE-C").classList.contains("compare-last")).toBe(true);
  await click(button("Compare selected revisions"));
  expect(open).toHaveBeenCalledWith("//depot/NODE-B.txt", {
    left: 3,
    right: 4,
    rightPath: "//depot/NODE-C.txt",
  });
  expect(backend.getDiff).not.toHaveBeenCalled();
  expect(host.querySelector(".graph-node-diff")).toBeNull();
  expect(
    button("Compare selected revisions").closest(".review-toolbar"),
  ).toBeTruthy();
  await click(node("NODE-B"));
  expect(button("Compare selected revisions").disabled).toBe(true);
});
it("sends both explicit revision paths to the diff backend", async () => {
  backend.getDiff.mockResolvedValue(diff("exact"));
  await render("diff", "//depot/main/file.txt", runtime, {
    comparison: { left: 17, right: 3, rightPath: "//depot/branch/file.txt" },
  });
  expect(backend.getDiff).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: expect.objectContaining({ fileIdentity: "//depot/main/file.txt" }),
      left: { kind: "revision", revision: 17 },
      right: { kind: "revision", revision: 3 },
      rightFileIdentity: "//depot/branch/file.txt",
    }),
  );
});

it("loads the selected shelf and baseline when the same file is compared again", async () => {
  const path = "//depot/main/文件 @#%.txt";
  const props = {
    page: "diff",
    runtime,
    connectionKey: "fixture",
    preferences: { zh: false },
    changeTarget: vi.fn(),
  } as unknown as ComponentProps<typeof PageRenderer>;
  backend.getDiff.mockResolvedValue(diff("shelved text"));
  for (const [kind, changeId] of [
    ["have", 42],
    ["workspace", 43],
  ] as const) {
    const comparison = {
      left: { kind },
      right: { kind: "shelf" as const, changeId },
    };
    await act(async () =>
      root.render(
        <PageRenderer
          {...props}
          target={{ target: path, locked: true, comparison }}
        />,
      ),
    );
    const request = backend.getDiff.mock.lastCall?.[0];
    expect(request).toMatchObject({
      scope: { fileIdentity: path },
      ...comparison,
    });
    expect(request.rightFileIdentity).toBeUndefined();
    expect(
      host.querySelector<HTMLInputElement>(
        'input[aria-label$="shelf changelist"]',
      )?.value,
    ).toBe(String(changeId));
  }
});

it("cancels load-more on path drift and preserves trusted graph on failure or repeated cursor", async () => {
  const page = deferred<RevisionGraph>();
  backend.getRevisionGraph
    .mockResolvedValueOnce(
      graph(["BASE"], { hasMore: true, nextCursor: "cursor-1" }),
    )
    .mockImplementationOnce(() => page.promise)
    .mockResolvedValueOnce(graph(["NEW-PATH"]));
  await render("revgraph", "//depot/a.txt");
  await act(async () => Promise.resolve());
  await click(button("Expand more"));
  const pageOperation = backend.getRevisionGraph.mock.calls[1][0].operationId;
  await render("revgraph", "//depot/b.txt");
  await act(async () => Promise.resolve());
  expect(backend.cancelOperation).toHaveBeenCalledWith(pageOperation);
  await act(async () => page.resolve(graph(["OLD-PAGE"])));
  expect(host.textContent).toContain("NEW-PATH");
  expect(host.textContent).not.toContain("OLD-PAGE");

  backend.getRevisionGraph
    .mockResolvedValueOnce(
      graph(["SAFE-BASE"], { hasMore: true, nextCursor: "same" }),
    )
    .mockResolvedValueOnce(
      graph(["SAFE-BASE", "PAGE"], { hasMore: true, nextCursor: "same" }),
    );
  await render("revgraph", "//depot/c.txt");
  await act(async () => Promise.resolve());
  await click(button("Expand more"));
  await act(async () => Promise.resolve());
  expect(host.textContent).toContain("SAFE-BASE");
  expect(host.textContent).toContain("repeated cursor");
  expect(button("Expand more")).toBeUndefined();
});

it("serializes page and placeholder expansion without duplicates", async () => {
  const pageRequest = deferred<RevisionGraph>();
  const expandRequest = deferred<RevisionGraph>();
  const initial = graph(["BASE"], { hasMore: true, nextCursor: "cursor-1" });
  initial.nodes.push({
    id: "PLACEHOLDER",
    depotPath: "//depot/branch.txt",
    revision: 3,
    changelistId: 0,
    action: "referenced",
    fileType: "",
    label: "PLACEHOLDER",
    x: 20,
    y: 180,
    missing: true,
  });
  backend.getRevisionGraph
    .mockResolvedValueOnce(initial)
    .mockImplementationOnce(() => pageRequest.promise)
    .mockImplementationOnce(() => expandRequest.promise);
  await render("revgraph", "//depot/root.txt");
  await act(async () => Promise.resolve());
  for (const checkbox of host.querySelectorAll<HTMLInputElement>(
    '.graph-lane-picker input[type="checkbox"]',
  )) {
    if (!checkbox.checked) await click(checkbox);
  }
  const placeholder = [
    ...host.querySelectorAll<SVGGElement>('g[role="button"]'),
  ].find((node) => node.textContent?.includes("PLACEHOLDER"))!;
  await click(placeholder);
  await click(button("Expand more"));
  expect(button("Expand selected reference").disabled).toBe(true);
  await act(async () => pageRequest.resolve(graph(["BASE", "PAGE"])));
  await click(button("Expand selected reference"));
  const expanded = graph(["EXPANDED"]);
  expanded.nodes.push({
    ...initial.nodes[1],
    missing: false,
    changelistId: 33,
  });
  await act(async () => expandRequest.resolve(expanded));
  expect(host.textContent).toContain("BASE");
  expect(host.textContent).toContain("PAGE");
  expect(host.textContent).toContain("EXPANDED");
  expect(
    [...host.querySelectorAll<SVGGElement>('g[role="button"]')].filter((node) =>
      node.getAttribute("aria-label")?.startsWith("PLACEHOLDER"),
    ),
  ).toHaveLength(1);
});

it("keeps the trusted graph when a continuation page fails", async () => {
  backend.getRevisionGraph
    .mockResolvedValueOnce(
      graph(["TRUSTED"], { hasMore: true, nextCursor: "cursor-1" }),
    )
    .mockRejectedValueOnce(new Error("PAGE FAILED"));
  await render("revgraph", "//depot/root.txt");
  await act(async () => Promise.resolve());
  await click(button("Expand more"));
  await act(async () => Promise.resolve());
  expect(host.textContent).toContain("TRUSTED");
  expect(host.textContent).toContain("PAGE FAILED");
  expect(button("Expand more")).toBeTruthy();
});

it("cancels selector and generation owners; a late old error cannot hide the new diff", async () => {
  const first = deferred<DiffResult>();
  const second = deferred<DiffResult>();
  const third = deferred<DiffResult>();
  backend.getDiff
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise)
    .mockImplementationOnce(() => third.promise);
  await render("diff", "//depot/a.txt");
  const selector = host.querySelector<HTMLSelectElement>(
    'select[aria-label="Left reference"]',
  )!;
  await act(async () => {
    selector.value = "head";
    selector.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => second.resolve(diff("SELECTOR LATEST")));
  await act(async () => first.reject(new Error("SELECTOR OLD ERROR")));
  expect(await waitForText("SELECTOR LATEST")).toBe(true);
  expect(host.textContent).not.toContain("SELECTOR OLD ERROR");

  await render("diff", "//depot/a.txt", {
    ...runtime,
    activeProfileId: "profile-b",
    contextGeneration: 8,
  });
  expect(host.textContent).not.toContain("SELECTOR LATEST");
  await act(async () => third.resolve(diff("GENERATION LATEST")));
  expect(await waitForText("GENERATION LATEST")).toBe(true);
  expect(host.textContent).not.toContain("SELECTOR LATEST");
});

it("cancels the active backend operation when unmounted", async () => {
  backend.getRevisionGraph.mockReturnValue(new Promise(() => undefined));
  await render("revgraph", "//depot/a.txt");
  const operationId = backend.getRevisionGraph.mock.calls[0][0].operationId;
  await act(async () => root.unmount());
  expect(backend.cancelOperation).toHaveBeenCalledWith(operationId);
  root = createRoot(host);
});

it("initializes a historical Diff with the supplied revisions, never have/workspace", async () => {
  backend.getDiff.mockResolvedValue(diff("HISTORY PAIR"));
  await act(async () =>
    root.render(
      <FileReviewPage
        kind="diff"
        target="//depot/file.txt"
        comparison={{ left: 7, right: 8 }}
        locked
        onTargetChange={() => undefined}
        runtime={runtime}
        zh={false}
      />,
    ),
  );
  expect(backend.getDiff).toHaveBeenCalled();
  for (const [request] of backend.getDiff.mock.calls) {
    expect(request.left).toEqual({ kind: "revision", revision: 7 });
    expect(request.right).toEqual({ kind: "revision", revision: 8 });
  }
});

it("passes explicit historical revisions through the real PageRenderer to backend and controls", async () => {
  backend.getDiff.mockResolvedValue(diff("EXPLICIT 17 TO 42"));
  const props = {
    page: "diff",
    target: {
      target: "//depot/exact.txt",
      locked: true,
      comparison: { left: 17, right: 42 },
    },
    runtime,
    connectionKey: "fixture-connection",
    preferences: { zh: false },
    changeTarget: vi.fn(),
  } as unknown as ComponentProps<typeof PageRenderer>;
  await act(async () => root.render(<PageRenderer {...props} />));
  expect(backend.getDiff).toHaveBeenCalled();
  for (const [request] of backend.getDiff.mock.calls) {
    expect(request.scope.fileIdentity).toBe("//depot/exact.txt");
    expect(request.left).toEqual({ kind: "revision", revision: 17 });
    expect(request.right).toEqual({ kind: "revision", revision: 42 });
  }
  expect(
    [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].map(
      (input) => input.value,
    ),
  ).toContain("17");
  expect(
    [...host.querySelectorAll<HTMLInputElement>('input[type="number"]')].map(
      (input) => input.value,
    ),
  ).toContain("42");
  await act(async () =>
    root.render(
      <PageRenderer
        {...props}
        selectedFile={{ depotPath: "//depot/unrelated.txt" } as never}
      />,
    ),
  );
  for (const [request] of backend.getDiff.mock.calls)
    expect(request.scope.fileIdentity).toBe("//depot/exact.txt");
});

it("focus mode and lane controls never fetch; explicit target reads share cache", async () => {
  const initial = graph(["source"]);
  const target = graph(["target"]);
  backend.getRevisionGraph
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce(target);
  await render("revgraph", "//depot/source.txt");
  expect(backend.getRevisionGraph).toHaveBeenCalledTimes(1);
  const mode = host.querySelector<HTMLSelectElement>(
    ".graph-focus-controls select",
  )!;
  await act(async () => {
    mode.value = "sources";
    mode.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click(button("Solo"));
  await click(button("Restore query focus"));
  expect(backend.getRevisionGraph).toHaveBeenCalledTimes(1);
  await act(async () => {
    mode.value = "target";
    mode.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const input = host.querySelector<HTMLInputElement>(
    ".graph-target-input input",
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, "//depot/target.txt");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(button("Read target"));
  expect(backend.getRevisionGraph).toHaveBeenCalledTimes(2);
  expect(backend.getRevisionGraph.mock.calls[1][0].scope.fileIdentity).toBe(
    "//depot/target.txt",
  );
  await click(button("Read target"));
  expect(backend.getRevisionGraph).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain("does not prove absence");
});

it("does not present a failed graph request as zero revisions", async () => {
  backend.getRevisionGraph.mockRejectedValue(
    new Error("invalid graph request"),
  );
  await render("revgraph", "//mock/failed/file.txt");
  expect(host.textContent).toContain(
    "Revision count unavailable (read failed)",
  );
  expect(host.querySelector(".review-toolbar")?.textContent).not.toContain(
    "0 revisions",
  );
});

it("keeps a revision-pair diff for the immutable lifetime and everything else for the target one", () => {
  const revision = { kind: "revision", revision: 7 } as const;
  const workspace = { kind: "workspace" } as const;
  expect(reviewGcTime("diff", revision, revision)).toBe(
    CACHE_POLICY.immutable.gcTime,
  );
  expect(reviewGcTime("diff", workspace, revision)).toBe(
    CACHE_POLICY.target.gcTime,
  );
  expect(reviewGcTime("revgraph", revision, revision)).toBe(
    CACHE_POLICY.target.gcTime,
  );
  // A content-addressed diff is also treated as never stale by the view itself.
  expect(reviewStaleTime("diff", revision, revision)).toBe(
    CACHE_POLICY.immutable.staleTime,
  );
});

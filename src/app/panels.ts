import { tFor } from "../shared/i18n";
import type { MsgKey } from "../shared/i18n";
import type {
  GlobalSearchTarget,
  RevisionReference,
} from "../shared/contracts";

/**
 * Every page title is a catalog key, never a translated string: the authoring
 * side only names the key, and `pageLabels` resolves it for the requested
 * locale. Anything that renders a label goes through there, so a raw key can
 * never reach the activity bar or a page header.
 */
export const pageDefinitions = {
  files: { key: "changes.columns.files", scope: "global", target: "depot" },
  search: { key: "shell.search", scope: "global", target: "depot" },
  pending: { key: "changes.pending", scope: "global", target: "depot" },
  submitted: { key: "changes.submitted", scope: "global", target: "depot" },
  workspaces: {
    key: "changes.columns.workspace",
    scope: "global",
    target: "depot",
  },
  history: { key: "nav.history", scope: "file", target: "depot" },
  streams: { key: "nav.streams", scope: "global", target: "depot" },
  streamgraph: { key: "shell.stream.graph", scope: "global", target: "depot" },
  branchmappings: {
    key: "shell.branch.mappings",
    scope: "global",
    target: "depot",
  },
  terminal: { key: "nav.terminal", scope: "global", target: "depot" },
  p4log: { key: "shell.p4.log", scope: "global", target: "depot" },
  diff: { key: "common.diff", scope: "file", target: "depot" },
  merge: { key: "files.manual.merge", scope: "file", target: "depot" },
  shelf: { key: "shell.shelf.detail", scope: "file", target: "depot" },
  revgraph: { key: "files.revGraph", scope: "file", target: "depot" },
  settings: { key: "shell.settings", scope: "global", target: "depot" },
  plugins: { key: "plugins.title", scope: "global", target: "depot" },
  preview: { key: "shell.preview", scope: "file", target: "local" },
} as const satisfies Record<
  string,
  { key: MsgKey; scope: "global" | "file"; target: "depot" | "local" }
>;
export type PageId = keyof typeof pageDefinitions;
export type FilePageId = {
  [K in PageId]: (typeof pageDefinitions)[K]["scope"] extends "file"
    ? K
    : never;
}[PageId];
export const pageIds = Object.keys(pageDefinitions) as PageId[];
/**
 * Resolves every page title through the catalog for the requested locale.
 *
 * The locale is passed explicitly (`tFor`) rather than read from the module
 * global (`t`): preferences activate the global in an effect, so during the
 * render that follows a locale switch the global can still be one locale
 * behind. The caller's `zh` is the authority.
 */
export function pageLabels(zh: boolean): Record<PageId, string> {
  const locale = zh ? "zh-CN" : "en-US";
  return Object.fromEntries(
    pageIds.map((id) => [id, tFor(locale, pageDefinitions[id].key)]),
  ) as Record<PageId, string>;
}
export function targetForPage(page: PageId, depot?: string, local?: string) {
  return pageDefinitions[page].target === "local"
    ? (local ?? depot)
    : (depot ?? local);
}
export interface ShelfComparison {
  left: Extract<RevisionReference, { kind: "have" | "workspace" | "head" }>;
  right: Extract<RevisionReference, { kind: "shelf" }>;
  rightPath?: never;
}
export interface RevisionWorkspaceComparison {
  left: number;
  right: { kind: "workspace" };
  rightPath?: never;
}
export type RevisionComparison =
  | { left: number; right: number; rightPath?: string }
  | ShelfComparison
  | RevisionWorkspaceComparison;
export function isShelfComparison(
  value: RevisionComparison,
): value is ShelfComparison {
  return typeof value.right === "object" && value.right?.kind === "shelf";
}
export function isRevisionWorkspaceComparison(
  value: RevisionComparison,
): value is RevisionWorkspaceComparison {
  return typeof value.right === "object" && value.right?.kind === "workspace";
}
export interface PanelTarget {
  comparison?: RevisionComparison;
  target: string;
  locked: boolean;
}
export function isDepotFilePath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    /^\/\/[^/]+\/.+/.test(path) &&
    !/[\r\n\0]/.test(path) &&
    !path.includes("...") &&
    !path.endsWith("/")
  );
}
function normalizeComparison(
  value: RevisionComparison | undefined,
  path: string,
): RevisionComparison | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { left, right, rightPath } = value;
  if (isShelfComparison(value)) {
    const { kind } = value.left ?? {};
    const { changeId } = value.right;
    if (
      !isDepotFilePath(path) ||
      rightPath !== undefined ||
      !["have", "workspace", "head"].includes(kind) ||
      !Number.isSafeInteger(changeId) ||
      changeId <= 0
    )
      return undefined;
    return { left: { kind }, right: { kind: "shelf", changeId } };
  }
  if (isRevisionWorkspaceComparison(value)) {
    if (
      !isDepotFilePath(path) ||
      rightPath !== undefined ||
      typeof left !== "number" ||
      !Number.isSafeInteger(left) ||
      left <= 0
    )
      return undefined;
    return { left, right: { kind: "workspace" } };
  }
  if (
    typeof left !== "number" ||
    !Number.isSafeInteger(left) ||
    left <= 0 ||
    typeof right !== "number" ||
    !Number.isSafeInteger(right) ||
    right <= 0
  )
    return undefined;
  if (rightPath) {
    if (
      !isDepotFilePath(rightPath) ||
      /[#@*]/.test(rightPath) ||
      (rightPath === path && left === right)
    )
      return undefined;
    return { left, right, rightPath };
  }
  return right > left ? { left, right } : undefined;
}
export function normalizePanelTarget(value: unknown): PanelTarget {
  if (!value || typeof value !== "object") return { target: "", locked: false };
  const params = value as Partial<PanelTarget>;
  const target = typeof params.target === "string" ? params.target : "";
  const comparison = normalizeComparison(params.comparison, target);
  return {
    target,
    locked: params.locked === true,
    ...(comparison ? { comparison } : {}),
  };
}
export const isMultiPage = (page: PageId): page is FilePageId =>
  pageDefinitions[page].scope === "file";
// The activity rail contains primary global pages. Settings is anchored
// separately, Terminal and P4 Log stay in the always-visible tool strip, and
// Stream Graph / Branch Mappings are reached from the Streams page.
export const activityPageIds = pageIds.filter(
  (
    page,
  ): page is Exclude<
    PageId,
    | FilePageId
    | "settings"
    | "plugins"
    | "terminal"
    | "p4log"
    | "streamgraph"
    | "branchmappings"
  > =>
    page !== "settings" &&
    page !== "plugins" &&
    page !== "terminal" &&
    page !== "p4log" &&
    page !== "streamgraph" &&
    page !== "branchmappings" &&
    !isMultiPage(page),
);
export function panelKind(id: string): PageId | undefined {
  const kind = id.split("--")[0];
  return isPage(kind) ? kind : undefined;
}
export function reusablePanel<
  T extends { id: string; params?: Partial<PanelTarget> },
>(panels: T[], kind: PageId, target?: string): T | undefined {
  const matches = panels.filter(
    (p) =>
      panelKind(p.id) === kind &&
      !(kind === "diff" && target !== undefined && p.params?.comparison),
  );
  return isMultiPage(kind)
    ? (matches.find(
        (p) => target !== undefined && p.params?.target === target,
      ) ??
        matches.find((p) => !p.params?.locked) ??
        (target === undefined ? matches[0] : undefined))
    : matches[0];
}
export function isPage(value: string): value is PageId {
  return (pageIds as readonly string[]).includes(value);
}

export function pageForSearchTarget(
  target: GlobalSearchTarget,
): "submitted" | "pending" | "files" | "streams" | "shelf" | undefined {
  switch (target.type) {
    case "submittedChange":
      return "submitted";
    case "pendingChange":
      return "pending";
    case "workspaceFile":
    case "depotFile":
      return "files";
    case "stream":
      return "streams";
    case "shelf":
      return "shelf";
    case "job":
      return undefined;
  }
}
export function readPages(raw: string | null): PageId[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? "null");
    if (Array.isArray(parsed))
      return [
        ...new Set(
          parsed.filter(
            (value): value is PageId =>
              typeof value === "string" && isPage(value),
          ),
        ),
      ];
  } catch {
    /* Use default layout for invalid saved state. */
  }
  return [...pageIds];
}

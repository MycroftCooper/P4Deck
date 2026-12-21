import { t, tFor } from "../../../shared/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CornerDownLeft,
  Redo2,
  RotateCcw,
  Search,
  Undo2,
  UnfoldVertical,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { requestGuardedClose, useUnsavedEditor } from "../../../app/closeGuard";
import { detachedPage } from "../../../app/docking/types";
import { backend } from "../../../infrastructure/backend";
import { messages } from "../../../shared/i18n";
import type {
  ExternalMergeToolInfo,
  ManualMergeChunk,
  ManualMergeSaveResult,
  ManualMergeSession,
  ManualMergeOpenRequest,
  ManualMergeValidation,
  ManualMergeWhitespaceMode,
  WorkflowResult,
} from "../../../shared/contracts";
import { DialogNotice } from "../../../app/dialogs/Dialog";
import { publishWorkflowResult } from "../../changelists/workflowRefresh";
import {
  beginMergeIntent,
  lifecycleOf,
  mergeRemaining,
  mergeResolveSucceeded,
  mergeSaveCommitted,
  settleMergeIntent,
  unwrapMergeLegacy,
} from "../../actions/mergeResolveLifecycle";
import {
  buildHighlightedSegments,
  computeIntraLineDiffRanges,
} from "./mergeLineHighlight";
import {
  blocks,
  computeChunkResultRanges,
  defaultDecisionForChunk,
  deriveChunksFromSession,
  resolveManualMergeBlock,
  resolveManualMergeBlockById,
  sliceCommonChunkIndices,
  splitDisplayLines,
  synthesizeFromChunks,
  type ChunkDecision,
} from "./manualMergeModel";

export {
  resolveManualMergeBlock,
  type ChunkDecision,
} from "./manualMergeModel";
export const manualMergeBlocksForTest = blocks;

const defaultOpenSession = (request: ManualMergeOpenRequest) =>
  backend.openManualMerge(request);
const defaultCancelOperation = (operationId: string) =>
  backend.cancelOperation(operationId);

function localizeManualMergeError(
  raw: unknown,
  locale: "zh-CN" | "en-US",
): string {
  const text = String(raw);
  const unsupported =
    /This resolve record is not a supported unresolved text-content conflict \(status=([^,]+),\s*type=([^,]+),\s*sources=(\d+)\)/i.exec(
      text,
    );
  if (unsupported) {
    const [, status, kind] = unsupported;
    if (status === "missing" && kind === "missing") {
      return tFor(locale, "files.merge.error.no.longer.unresolved");
    }
    return tFor(locale, "files.merge.error.not.supported.conflict", {
      p1: status,
      p2: kind,
    });
  }
  if (
    text.includes(
      "Binary, symlink, delete, and move resolves stay on the existing resolve choices",
    )
  ) {
    return tFor(locale, "files.merge.error.binary.or.move");
  }
  if (
    text.includes("Perforce did not provide an authoritative base revision")
  ) {
    return tFor(locale, "files.merge.error.missing.base");
  }
  if (
    text.includes("Perforce did not provide an authoritative incoming revision")
  ) {
    return tFor(locale, "files.merge.error.missing.theirs");
  }
  return text;
}

function renderAlignedMergeRow(
  chunk: ManualMergeChunk,
  rowIdx: number,
  tLine: string | undefined,
  yLine: string | undefined,
  withIntraDiff: boolean,
  resultLineIndex?: number,
) {
  const intra = withIntraDiff
    ? computeIntraLineDiffRanges(tLine, yLine)
    : { left: [], right: [] };
  const tSegments =
    tLine !== undefined ? buildHighlightedSegments(tLine, intra.left) : [];
  const ySegments =
    yLine !== undefined ? buildHighlightedSegments(yLine, intra.right) : [];
  const tNum = tLine !== undefined ? chunk.theirsRange[0] + rowIdx : "";
  const yNum = yLine !== undefined ? chunk.yoursRange[0] + rowIdx : "";
  return (
    <div
      key={rowIdx}
      className="manual-merge-aligned-row"
      data-result-line={resultLineIndex}
    >
      <div
        className={`manual-merge-cell is-theirs ${
          tLine === undefined ? "is-pad" : ""
        }`}
      >
        <span className="manual-merge-lineno">{tNum}</span>
        <span className="manual-merge-code">
          {tSegments.map((seg, sIdx) => (
            <span
              key={sIdx}
              className={
                [
                  seg.syntax !== "plain" ? `merge-tok-${seg.syntax}` : "",
                  seg.diffChanged ? "merge-word-diff is-theirs" : "",
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
            >
              {seg.text}
            </span>
          ))}
        </span>
      </div>
      <div
        className={`manual-merge-cell is-yours ${
          yLine === undefined ? "is-pad" : ""
        }`}
      >
        <span className="manual-merge-lineno">{yNum}</span>
        <span className="manual-merge-code">
          {ySegments.map((seg, sIdx) => (
            <span
              key={sIdx}
              className={
                [
                  seg.syntax !== "plain" ? `merge-tok-${seg.syntax}` : "",
                  seg.diffChanged ? "merge-word-diff is-yours" : "",
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
            >
              {seg.text}
            </span>
          ))}
        </span>
      </div>
    </div>
  );
}

export function ManualMergeEditor({
  depotPath,
  connectionKey,
  zh,
  onFinished,
  onBack,
  openSession = defaultOpenSession,
  cancelOperation = defaultCancelOperation,
}: {
  depotPath: string;
  connectionKey: string;
  zh: boolean;
  onFinished?(result: WorkflowResult): void;
  onBack?(): void;
  openSession?(
    request: ManualMergeOpenRequest,
  ): Promise<ManualMergeSession | unknown>;
  cancelOperation?(operationId: string): Promise<unknown>;
}) {
  const copy = messages[zh ? "zh-CN" : "en-US"];
  const locale = zh ? "zh-CN" : "en-US";
  const [session, setSession] = useState<ManualMergeSession>();
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [blockIndex, setBlockIndex] = useState(0);
  const [search, setSearch] = useState("");
  const [searchFrom, setSearchFrom] = useState(0);
  const [validation, setValidation] = useState<ManualMergeValidation>();
  const [saveResult, setSaveResult] = useState<ManualMergeSaveResult>();
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const [externalTool, setExternalTool] = useState<ExternalMergeToolInfo>();
  const [externalBusy, setExternalBusy] = useState(false);
  const [externalNotice, setExternalNotice] = useState<{
    text: string;
    error: boolean;
  }>();
  const [whitespaceMode, setWhitespaceMode] =
    useState<ManualMergeWhitespaceMode>("default");
  const [showBase, setShowBase] = useState(false);
  const [expandAllContext, setExpandAllContext] = useState(false);
  const [expandedChunks, setExpandedChunks] = useState<Record<number, boolean>>(
    {},
  );
  const [decisions, setDecisions] = useState<Record<number, ChunkDecision>>({});
  const [manualOverride, setManualOverride] = useState(false);
  const decisionHistory = useRef<
    Array<{
      decisions: Record<number, ChunkDecision>;
      manualOverride: boolean;
    }>
  >([]);
  const epoch = useRef(0);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const chunkRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const operationRoot = useRef(`manual-merge-${Date.now()}-${Math.random()}`);
  const activeConnection = useRef(connectionKey);
  activeConnection.current = connectionKey;
  const result = history[historyIndex] ?? "";
  const [savedBaseline, setSavedBaseline] = useState<string>();
  useUnsavedEditor(
    !session || savedBaseline === undefined
      ? "unknown"
      : result !== savedBaseline
        ? "dirty"
        : "clean",
    `${connectionKey}:${depotPath}`,
    "manualMerge",
  );
  const conflicts = useMemo(() => blocks(result), [result]);
  const chunks = useMemo(
    () => (session ? deriveChunksFromSession(session) : []),
    [session],
  );
  const conflictChunks = useMemo(
    () => chunks.filter((c) => c.kind === "conflict"),
    [chunks],
  );
  const changeChunks = useMemo(
    () => chunks.filter((c) => c.kind !== "common"),
    [chunks],
  );
  const [activeChangeIndex, setActiveChangeIndex] = useState(0);
  const topScrollRef = useRef<HTMLDivElement>(null);
  const resultGutterRef = useRef<HTMLDivElement>(null);
  const resultHighlightRef = useRef<HTMLPreElement>(null);
  const activeScrollDriver = useRef<"top" | "bottom" | null>(null);
  const scrollDriverTimer = useRef<number | undefined>(undefined);
  const armScrollDriver = (driver: "top" | "bottom") => {
    activeScrollDriver.current = driver;
    if (scrollDriverTimer.current !== undefined) {
      window.clearTimeout(scrollDriverTimer.current);
    }
    scrollDriverTimer.current = window.setTimeout(() => {
      if (activeScrollDriver.current === driver) {
        activeScrollDriver.current = null;
      }
    }, 250);
  };
  const resultLines = useMemo(
    () => result.replace(/\r\n/g, "\n").split("\n"),
    [result],
  );
  const resultLineCount = useMemo(
    () => Math.max(1, resultLines.length),
    [resultLines.length],
  );
  const chunkResultRanges = useMemo(
    () => computeChunkResultRanges(chunks, decisions),
    [chunks, decisions],
  );
  const rangeByChunkId = useMemo(
    () => new Map(chunkResultRanges.map((r) => [r.chunkId, r])),
    [chunkResultRanges],
  );
  const resultLineRegions = useMemo(() => {
    if (manualOverride) return new Map<number, { cls: string; tag?: string }>();
    const map = new Map<number, { cls: string; tag?: string }>();
    let conflictSeq = 0;
    for (const r of chunkResultRanges) {
      if (r.kind === "conflict") conflictSeq += 1;
      if (r.kind === "common") continue;
      const cls =
        r.decision === "unresolved"
          ? "is-region-conflict"
          : r.decision === "theirs"
            ? "is-region-theirs"
            : r.decision === "yours"
              ? "is-region-yours"
              : "is-region-both";
      const tag =
        r.kind === "conflict"
          ? `${tFor(locale, "files.merge.conflict.tag", { p1: conflictSeq })} · ${r.decision}`
          : r.decision === "theirs"
            ? "← Theirs"
            : r.decision === "yours"
              ? "← Yours"
              : "← Both";
      for (let i = 0; i < r.lineCount; i += 1) {
        const pos =
          i === 0
            ? r.lineCount === 1
              ? "is-region-single"
              : "is-region-start"
            : i === r.lineCount - 1
              ? "is-region-end"
              : "is-region-mid";
        map.set(r.startLine + i, {
          cls: `${cls} ${pos}`,
          tag: i === 0 ? tag : undefined,
        });
      }
    }
    return map;
  }, [chunkResultRanges, locale, manualOverride]);

  useEffect(() => {
    const currentEpoch = ++epoch.current;
    const currentOperationRoot = `manual-merge-${Date.now()}-${Math.random()}`;
    operationRoot.current = currentOperationRoot;
    const sameTargetSession =
      session?.target.depotPaths[0] === depotPath &&
      activeConnection.current === connectionKey;
    const previousBaseline = savedBaseline;
    const previousDraft =
      sameTargetSession && manualOverride && result !== savedBaseline
        ? result
        : undefined;
    const preserveDraftOnWhitespaceChange = previousDraft !== undefined;
    if (!preserveDraftOnWhitespaceChange) {
      setSession(undefined);
      setSavedBaseline(undefined);
      setHistory([]);
      setHistoryIndex(-1);
      setBlockIndex(0);
      setValidation(undefined);
      setSaveResult(undefined);
      setDecisions({});
      setManualOverride(false);
    }
    setMessage("");
    setExternalTool(undefined);
    setExternalBusy(false);
    setExternalNotice(undefined);
    setExpandedChunks({});
    setBusy(true);
    void backend
      .detectExternalMergeTool()
      .then((info) => {
        if (
          currentEpoch === epoch.current &&
          activeConnection.current === connectionKey
        )
          setExternalTool(info);
      })
      .catch(() => {
        if (
          currentEpoch === epoch.current &&
          activeConnection.current === connectionKey
        )
          setExternalTool({ available: false });
      });
    const openOperationId = crypto.randomUUID();
    beginMergeIntent({
      kind: "manualMergeSession",
      operationId: openOperationId,
      targetKey: connectionKey,
    });
    const req: ManualMergeOpenRequest =
      whitespaceMode === "default"
        ? { depotPath, operationId: openOperationId }
        : { depotPath, operationId: openOperationId, whitespaceMode };
    void openSession(req as never)
      .then((raw: unknown) => {
        settleMergeIntent(openOperationId);
        if (
          currentEpoch !== epoch.current ||
          activeConnection.current !== connectionKey
        )
          return;
        const lifecycle = lifecycleOf(raw);
        if (
          lifecycle &&
          lifecycle.state !== "legacy" &&
          lifecycle.state !== "intent"
        ) {
          setMessage(lifecycle.message);
          return;
        }
        const value =
          unwrapMergeLegacy<ManualMergeSession>(raw) ??
          (raw as ManualMergeSession);
        setSession(value);
        const initialChunks = deriveChunksFromSession(value);
        const initialDecisions: Record<number, ChunkDecision> = {};
        for (const c of initialChunks) {
          initialDecisions[c.id] = defaultDecisionForChunk(c);
        }
        if (preserveDraftOnWhitespaceChange && previousDraft !== undefined) {
          setSavedBaseline(previousBaseline ?? value.yours);
          setValidation(undefined);
          setSaveResult(undefined);
        } else {
          setDecisions(initialDecisions);
          setManualOverride(false);
          setActiveChangeIndex(0);
          setSavedBaseline(value.yours);
          decisionHistory.current = [
            { decisions: initialDecisions, manualOverride: false },
          ];
          setHistory([value.result]);
          setHistoryIndex(0);
        }
        setMessage("");
        queueMicrotask(() => {
          const firstTarget =
            initialChunks.find((c) => c.kind === "conflict") ??
            initialChunks.find((c) => c.kind !== "common");
          if (firstTarget) {
            chunkRefs.current[firstTarget.id]?.scrollIntoView({
              block: "center",
            });
            scrollResultToChunk(firstTarget.id, initialDecisions);
          }
        });
      })
      .catch((cause) => {
        settleMergeIntent(openOperationId);
        if (
          currentEpoch === epoch.current &&
          activeConnection.current === connectionKey
        )
          setMessage(localizeManualMergeError(cause, locale));
      })
      .finally(() => {
        if (
          currentEpoch === epoch.current &&
          activeConnection.current === connectionKey
        )
          setBusy(false);
      });
    return () => {
      ++epoch.current;
      if (scrollDriverTimer.current !== undefined) {
        window.clearTimeout(scrollDriverTimer.current);
      }
      void cancelOperation(currentOperationRoot);
    };
  }, [cancelOperation, connectionKey, depotPath, openSession, whitespaceMode]);

  const commit = (
    value: string,
    isManualEdit = false,
    nextDecisions: Record<number, ChunkDecision> = decisions,
  ) => {
    const next = [...history.slice(0, historyIndex + 1), value];
    const nextSnapshots = [
      ...decisionHistory.current.slice(0, historyIndex + 1),
      { decisions: nextDecisions, manualOverride: isManualEdit },
    ];
    let retainedCharacters = next.reduce(
      (total, item) => total + item.length,
      0,
    );
    while (next.length > 1 && retainedCharacters > 16 * 1024 * 1024) {
      retainedCharacters -= next.shift()!.length;
      nextSnapshots.shift();
    }
    decisionHistory.current = nextSnapshots;
    setHistory(next);
    setHistoryIndex(next.length - 1);
    if (isManualEdit) setManualOverride(true);
    setValidation(undefined);
    setSaveResult(undefined);
  };

  const restoreHistoryStep = (targetIdx: number) => {
    setHistoryIndex(targetIdx);
    const snap = decisionHistory.current[targetIdx];
    if (snap) {
      setDecisions(snap.decisions);
      setManualOverride(snap.manualOverride);
    }
    setValidation(undefined);
    setSaveResult(undefined);
  };

  const scrollResultToChunk = (
    chunkId: number,
    activeDecisions: Record<number, ChunkDecision> = decisions,
  ) => {
    const area = textarea.current;
    if (!area) return;
    armScrollDriver("top");
    const ranges = computeChunkResultRanges(chunks, activeDecisions);
    const found = ranges.find((r) => r.chunkId === chunkId);
    const lineOffset = found ? found.startLine : 0;
    const targetTop = Math.max(0, (lineOffset - 3) * 20);
    area.scrollTop = targetTop;
    if (resultGutterRef.current) {
      resultGutterRef.current.scrollTop = targetTop;
    }
    if (resultHighlightRef.current) {
      resultHighlightRef.current.scrollTop = targetTop;
    }
  };

  const handleTopScroll = () => {
    if (activeScrollDriver.current === "bottom") return;
    armScrollDriver("top");
    const topEl = topScrollRef.current;
    const area = textarea.current;
    if (!topEl || !area || chunks.length === 0) return;
    const topRect = topEl.getBoundingClientRect();
    const probeClientY = topRect.top + 36;
    const rows = topEl.querySelectorAll<HTMLElement>(
      ".manual-merge-aligned-row[data-result-line]",
    );
    let targetLine: number | undefined;
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom >= probeClientY) {
        const parsed = Number(row.dataset.resultLine);
        if (Number.isFinite(parsed)) {
          targetLine = parsed;
          break;
        }
      }
    }
    if (targetLine !== undefined) {
      const targetScrollTop = Math.max(0, (targetLine - 1) * 20);
      if (Math.abs(area.scrollTop - targetScrollTop) > 1) {
        area.scrollTop = targetScrollTop;
      }
      if (resultGutterRef.current) {
        resultGutterRef.current.scrollTop = targetScrollTop;
      }
      if (resultHighlightRef.current) {
        resultHighlightRef.current.scrollTop = targetScrollTop;
      }
    }
  };

  const handleResultScroll = (event: React.UIEvent<HTMLTextAreaElement>) => {
    const scrollTop = event.currentTarget.scrollTop;
    const scrollLeft = event.currentTarget.scrollLeft;
    if (resultGutterRef.current) {
      resultGutterRef.current.scrollTop = scrollTop;
    }
    if (resultHighlightRef.current) {
      resultHighlightRef.current.scrollTop = scrollTop;
      resultHighlightRef.current.scrollLeft = scrollLeft;
    }
    if (activeScrollDriver.current === "top") return;
    armScrollDriver("bottom");
    const topEl = topScrollRef.current;
    if (!topEl || chunkResultRanges.length === 0) return;
    const targetLine = Math.floor(scrollTop / 20);
    const rows = topEl.querySelectorAll<HTMLElement>(
      ".manual-merge-aligned-row[data-result-line]",
    );
    let bestRow: HTMLElement | undefined;
    for (const row of rows) {
      const line = Number(row.dataset.resultLine);
      if (Number.isFinite(line) && line >= targetLine) {
        bestRow = row;
        break;
      }
      bestRow = row;
    }
    if (bestRow) {
      const topRect = topEl.getBoundingClientRect();
      const rowRect = bestRow.getBoundingClientRect();
      const nextTopScroll = Math.max(
        0,
        topEl.scrollTop + (rowRect.top - topRect.top) - 24,
      );
      if (Math.abs(topEl.scrollTop - nextTopScroll) > 1) {
        topEl.scrollTop = nextTopScroll;
      }
    }
  };

  const applyChunkDecision = (
    chunk: ManualMergeChunk,
    decision: ChunkDecision,
  ) => {
    if (!session) return;
    const nextDecisions = { ...decisions, [chunk.id]: decision };
    setDecisions(nextDecisions);
    let nextResult = result;
    if (!manualOverride) {
      nextResult = synthesizeFromChunks(
        chunks,
        nextDecisions,
        session.lineEnding,
      );
      commit(nextResult, false, nextDecisions);
    } else if (chunk.kind === "conflict" && decision !== "unresolved") {
      const conflictIdx = conflictChunks.findIndex((c) => c.id === chunk.id);
      if (conflictIdx >= 0) {
        nextResult = resolveManualMergeBlockById(
          result,
          conflictIdx + 1,
          decision === "theirs"
            ? "theirs"
            : decision === "yours"
              ? "yours"
              : decision === "theirsYours"
                ? "theirsYours"
                : "yoursTheirs",
        );
        commit(nextResult, true, nextDecisions);
      }
    }
    scrollResultToChunk(chunk.id, nextDecisions);
  };

  const acceptAllConflicts = (decision: "theirs" | "yours") => {
    if (!session) return;
    const nextDecisions = { ...decisions };
    for (const c of conflictChunks) {
      nextDecisions[c.id] = decision;
    }
    setDecisions(nextDecisions);
    if (!manualOverride) {
      commit(
        synthesizeFromChunks(chunks, nextDecisions, session.lineEnding),
        false,
        nextDecisions,
      );
    } else {
      let updated = result;
      while (blocks(updated).length > 0) {
        updated = resolveManualMergeBlock(updated, 0, decision);
      }
      commit(updated, true, nextDecisions);
    }
    setBlockIndex(0);
  };

  const findNext = () => {
    if (!search || !textarea.current) return;
    let index = result
      .toLocaleLowerCase()
      .indexOf(search.toLocaleLowerCase(), searchFrom);
    if (index < 0)
      index = result.toLocaleLowerCase().indexOf(search.toLocaleLowerCase());
    if (index >= 0) {
      textarea.current.focus();
      textarea.current.setSelectionRange(index, index + search.length);
      setSearchFrom(index + Math.max(1, search.length));
    }
  };

  const navigateBlock = (next: number) => {
    const block = conflicts[next];
    if (!block) return;
    setBlockIndex(next);
    const conflictNum = Number(block.id);
    const targetChunk = conflictChunks[conflictNum - 1];
    if (targetChunk) {
      const changeIdx = changeChunks.findIndex((c) => c.id === targetChunk.id);
      if (changeIdx >= 0) setActiveChangeIndex(changeIdx);
      chunkRefs.current[targetChunk.id]?.scrollIntoView({
        block: "center",
      });
      scrollResultToChunk(targetChunk.id);
    }
    queueMicrotask(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(block.start, block.end);
    });
  };

  const navigateChange = (next: number) => {
    const targetChunk = changeChunks[next];
    if (!targetChunk) return;
    setActiveChangeIndex(next);
    chunkRefs.current[targetChunk.id]?.scrollIntoView({
      block: "center",
    });
    scrollResultToChunk(targetChunk.id);
  };

  const save = async () => {
    if (!session || busy || externalBusy) return;
    const requestEpoch = epoch.current;
    const requestConnection = connectionKey;
    setBusy(true);
    setMessage("");
    try {
      let currentValidation = validation;
      if (!currentValidation?.valid || !currentValidation.token) {
        const validateOpId = crypto.randomUUID();
        beginMergeIntent({
          kind: "manualMergeSession",
          operationId: validateOpId,
          targetKey: connectionKey,
        });
        try {
          const vRaw: unknown = await backend.validateManualMerge({
            sessionId: session.sessionId,
            result,
            operationId: validateOpId,
          });
          settleMergeIntent(validateOpId);
          if (
            requestEpoch !== epoch.current ||
            requestConnection !== activeConnection.current
          )
            return;
          const vLifecycle = lifecycleOf(vRaw);
          const vValue = unwrapMergeLegacy<ManualMergeValidation>(vRaw);
          if (
            vLifecycle &&
            vLifecycle.state !== "legacy" &&
            vLifecycle.state !== "intent"
          ) {
            setMessage(vLifecycle.message);
            return;
          }
          if (!vValue) {
            setMessage(t("files.no.recognizable.validation.result"));
            return;
          }
          setValidation(vValue);
          if (!vValue.valid || !vValue.token) {
            setMessage(vValue.message);
            return;
          }
          currentValidation = vValue;
        } catch (cause) {
          settleMergeIntent(validateOpId);
          throw cause;
        }
      }
      const operationId = crypto.randomUUID();
      beginMergeIntent({
        kind: "manualMergeSave",
        operationId,
        targetKey: connectionKey,
      });
      try {
        const raw: unknown = await backend.confirmManualMergeSave({
          token: currentValidation.token!,
          sessionId: session.sessionId,
          resultDigest: currentValidation.resultDigest,
          operationId,
        });
        settleMergeIntent(operationId);
        if (
          requestEpoch !== epoch.current ||
          requestConnection !== activeConnection.current
        )
          return;
        const lifecycle = lifecycleOf(raw);
        const value = unwrapMergeLegacy<ManualMergeSaveResult>(raw);
        if (!value) {
          setMessage(t("files.no.recognizable.save.result"));
          return;
        }
        const committed = lifecycle
          ? mergeSaveCommitted(lifecycle)
          : value.outcome === "succeeded";
        setSaveResult(
          committed
            ? value
            : { ...value, outcome: "unknown", resolveToken: undefined },
        );
        if (committed) setSavedBaseline(result);
        setValidation(undefined);
        setMessage(
          lifecycle && !committed
            ? `${lifecycle.message} · ${t("files.local.save.is.not.proven")}`
            : value.message,
        );
        if (committed)
          await publishWorkflowResult(
            {
              outcome: value.outcome,
              message: value.message,
              operationIds: [value.operationId],
              files: [],
              refresh: value.refresh,
            },
            session.target,
            connectionKey,
          );
      } catch (cause) {
        settleMergeIntent(operationId);
        throw cause;
      }
    } catch (cause) {
      if (
        requestEpoch === epoch.current &&
        requestConnection === activeConnection.current
      ) {
        setValidation(undefined);
        setMessage(String(cause));
      }
    } finally {
      if (
        requestEpoch === epoch.current &&
        requestConnection === activeConnection.current
      )
        setBusy(false);
    }
  };

  const resolve = async () => {
    if (!session || !saveResult?.resolveToken || busy || externalBusy) return;
    const requestEpoch = epoch.current;
    const requestConnection = connectionKey;
    const operationId = crypto.randomUUID();
    beginMergeIntent({
      kind: "manualMergeResolve",
      operationId,
      targetKey: connectionKey,
    });
    setBusy(true);
    setMessage("");
    try {
      const raw: unknown = await backend.confirmManualMergeResolve({
        token: saveResult.resolveToken,
        sessionId: session.sessionId,
        resultDigest: saveResult.resultDigest,
        acknowledge: true,
        operationId,
      });
      settleMergeIntent(operationId);
      if (
        requestEpoch !== epoch.current ||
        requestConnection !== activeConnection.current
      )
        return;
      const lifecycle = lifecycleOf(raw);
      const value =
        unwrapMergeLegacy<WorkflowResult>(raw) ?? (raw as WorkflowResult);
      if (
        lifecycle &&
        lifecycle.state !== "legacy" &&
        !mergeResolveSucceeded(lifecycle)
      ) {
        const remaining = mergeRemaining(lifecycle);
        setMessage(
          `${lifecycle.message}${
            remaining.length
              ? ` · ${t("files.still.unresolved.unproven")}: ${remaining.map((f) => f.depotPath).join(", ")}`
              : ""
          }`,
        );
        return;
      }
      setMessage(value.message);
      await publishWorkflowResult(value, session.target, connectionKey);
      onFinished?.(value);
      if (detachedPage && isTauri()) {
        void requestGuardedClose("window").catch(() => undefined);
      }
    } catch (cause) {
      settleMergeIntent(operationId);
      if (
        requestEpoch === epoch.current &&
        requestConnection === activeConnection.current
      )
        setMessage(String(cause));
    } finally {
      if (
        requestEpoch === epoch.current &&
        requestConnection === activeConnection.current
      )
        setBusy(false);
    }
  };

  const runExternalMergeTool = async () => {
    if (!session || busy || externalBusy || !externalTool?.available) return;
    const requestEpoch = epoch.current;
    const requestConnection = connectionKey;
    setExternalBusy(true);
    setExternalNotice({ text: copy.externalMergeRunning, error: false });
    try {
      const value = await backend.runExternalMerge({
        sessionId: session.sessionId,
        result,
      });
      if (
        requestEpoch !== epoch.current ||
        requestConnection !== activeConnection.current
      )
        return;
      if (value.status === "completed" && value.result !== undefined) {
        commit(value.result);
        setExternalNotice({ text: copy.externalMergeCompleted, error: false });
      } else if (value.status === "unchanged") {
        setExternalNotice({ text: copy.externalMergeUnchanged, error: false });
      } else if (value.status === "timeout") {
        setExternalNotice({
          text: value.reason ?? copy.externalMergeTimeout,
          error: true,
        });
      } else if (value.status === "notInstalled") {
        setExternalNotice({
          text: value.reason ?? copy.externalMergeNotInstalled,
          error: true,
        });
      } else if (value.status === "cancelled") {
        setExternalNotice({
          text: value.reason ?? copy.externalMergeCancelled,
          error: true,
        });
      } else {
        const detail = value.reason ?? copy.externalMergeFailed;
        const exit =
          value.exitCode === undefined ? "" : ` · exit ${value.exitCode}`;
        setExternalNotice({
          text: `${copy.externalMergeFailed}: ${detail}${exit}`,
          error: true,
        });
      }
    } catch (cause) {
      if (
        requestEpoch === epoch.current &&
        requestConnection === activeConnection.current
      )
        setExternalNotice({ text: String(cause), error: true });
    } finally {
      if (
        requestEpoch === epoch.current &&
        requestConnection === activeConnection.current
      )
        setExternalBusy(false);
    }
  };

  if (!session)
    return (
      <DialogNotice error={!!message}>
        {message || t("files.loading.authoritative.merge.inputs")}
      </DialogNotice>
    );

  return (
    <section
      className="manual-merge"
      aria-label={t("files.manual.merge.editor")}
    >
      <div className="manual-merge-toolbar">
        {onBack && (
          <button
            type="button"
            className="merge-pill-btn"
            disabled={busy || externalBusy}
            onClick={onBack}
          >
            ← {t("files.back.to.resolve.summary")}
          </button>
        )}
        <div className="merge-tool-group">
          <span
            role="status"
            className={`merge-conflict-pill ${conflicts.length > 0 ? "is-danger" : "is-clean"}`}
          >
            {t("files.unresolved")}: {conflicts.length}
          </span>
          <button
            type="button"
            className="merge-icon-btn"
            aria-label={t("files.previous.conflict")}
            title={t("files.previous.conflict")}
            disabled={blockIndex <= 0}
            onClick={() => navigateBlock(blockIndex - 1)}
          >
            <ArrowUp size={14} />
          </button>
          <button
            type="button"
            className="merge-icon-btn"
            aria-label={t("files.next.conflict")}
            title={t("files.next.conflict")}
            disabled={blockIndex >= conflicts.length - 1}
            onClick={() => navigateBlock(blockIndex + 1)}
          >
            <ArrowDown size={14} />
          </button>
        </div>

        {changeChunks.length > 0 && (
          <div className="merge-tool-group">
            <span className="manual-merge-change-count">
              {tFor(locale, "files.merge.changes.count", {
                p1: Math.min(activeChangeIndex + 1, changeChunks.length),
                p2: changeChunks.length,
              })}
            </span>
            <button
              type="button"
              className="merge-icon-btn"
              aria-label={t("files.merge.prev.change")}
              title={t("files.merge.prev.change")}
              disabled={activeChangeIndex <= 0}
              onClick={() => navigateChange(activeChangeIndex - 1)}
            >
              <ArrowUp size={14} />
            </button>
            <button
              type="button"
              className="merge-icon-btn"
              aria-label={t("files.merge.next.change")}
              title={t("files.merge.next.change")}
              disabled={activeChangeIndex >= changeChunks.length - 1}
              onClick={() => navigateChange(activeChangeIndex + 1)}
            >
              <ArrowDown size={14} />
            </button>
          </div>
        )}

        {conflictChunks.length > 0 && (
          <div className="merge-tool-group">
            <button
              type="button"
              className="merge-pill-btn is-theirs"
              disabled={busy || externalBusy || conflicts.length === 0}
              onClick={() => acceptAllConflicts("theirs")}
            >
              {t("files.accept.all.theirs")}
            </button>
            <button
              type="button"
              className="merge-pill-btn is-yours"
              disabled={busy || externalBusy || conflicts.length === 0}
              onClick={() => acceptAllConflicts("yours")}
            >
              {t("files.accept.all.yours")}
            </button>
          </div>
        )}

        <div className="merge-tool-group merge-search-box">
          <Search size={13} aria-hidden="true" />
          <input
            aria-label={t("files.search.result")}
            placeholder={t("files.search.result")}
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setSearchFrom(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") findNext();
            }}
          />
          <button
            type="button"
            className="merge-icon-btn"
            aria-label={t("files.find.next")}
            title={t("files.find.next")}
            disabled={!search}
            onClick={findNext}
          >
            <CornerDownLeft size={13} />
          </button>
        </div>

        <div className="merge-tool-group merge-toolbar-right">
          <select
            aria-label="Whitespace mode"
            value={whitespaceMode}
            disabled={busy || externalBusy}
            onChange={(event) =>
              setWhitespaceMode(event.target.value as ManualMergeWhitespaceMode)
            }
          >
            <option value="default">
              {t("files.merge.whitespace.default")}
            </option>
            <option value="ignoreWhitespaceChanges">
              {t("files.merge.whitespace.ignore.changes")}
            </option>
            <option value="ignoreAllWhitespace">
              {t("files.merge.whitespace.ignore.all")}
            </option>
            <option value="ignoreLineEndings">
              {t("files.merge.whitespace.ignore.eol")}
            </option>
          </select>
          <button
            type="button"
            className="merge-icon-btn"
            aria-label={t("browse.expand.all")}
            title={t("browse.expand.unchanged.context")}
            aria-pressed={expandAllContext}
            onClick={() => setExpandAllContext((v) => !v)}
          >
            <UnfoldVertical size={14} />
          </button>
          <label className="manual-merge-toggle">
            <input
              type="checkbox"
              checked={showBase}
              onChange={(event) => setShowBase(event.target.checked)}
            />
            Base
          </label>
          <button
            type="button"
            className="merge-icon-btn"
            aria-label={t("files.undo")}
            title={t("files.undo")}
            disabled={historyIndex <= 0 || busy || externalBusy}
            onClick={() => restoreHistoryStep(historyIndex - 1)}
          >
            <Undo2 size={14} />
          </button>
          <button
            type="button"
            className="merge-icon-btn"
            aria-label={t("files.redo")}
            title={t("files.redo")}
            disabled={
              historyIndex >= history.length - 1 || busy || externalBusy
            }
            onClick={() => restoreHistoryStep(historyIndex + 1)}
          >
            <Redo2 size={14} />
          </button>
        </div>
      </div>

      <div className="manual-merge-workbench">
        <div className="manual-merge-top-pane">
          <div className="manual-merge-pane-headers">
            <div className="manual-merge-pane-title is-theirs">
              <span className="merge-side-pill is-theirs">Theirs</span>
              <strong>{t("files.source.depot.2")}</strong>
              <span>
                {session.theirsSource.depotPath}#{session.theirsSource.revision}
              </span>
            </div>
            <div className="manual-merge-pane-title is-yours">
              <span className="merge-side-pill is-yours">Yours</span>
              <strong>{t("files.target.local.2")}</strong>
              <span>{session.localPath}</span>
              <small className="merge-meta-tag">
                {session.encoding}
                {session.hadBom ? "+BOM" : ""} · {session.lineEnding}
                {session.mergeEngine ? ` · ${session.mergeEngine}` : ""}
              </small>
            </div>
          </div>
          <div
            ref={topScrollRef}
            className="manual-merge-chunks-scroll"
            onWheel={() => armScrollDriver("top")}
            onPointerDown={() => armScrollDriver("top")}
            onScroll={handleTopScroll}
          >
            {chunks.map((chunk) => {
              const tLines = splitDisplayLines(chunk.theirs);
              const yLines = splitDisplayLines(chunk.yours);
              const bLines = splitDisplayLines(chunk.base);
              const rowCount = Math.max(tLines.length, yLines.length, 1);
              const conflictOrder =
                chunk.kind === "conflict"
                  ? conflictChunks.findIndex((c) => c.id === chunk.id) + 1
                  : 0;
              const decision =
                decisions[chunk.id] ?? defaultDecisionForChunk(chunk);
              const isConflict = chunk.kind === "conflict";
              const isAutoDiff =
                chunk.kind === "theirs" ||
                chunk.kind === "yours" ||
                chunk.kind === "both";
              const withIntraDiff = isConflict || isAutoDiff;
              const isExpanded =
                expandAllContext || Boolean(expandedChunks[chunk.id]);
              const commonSlice =
                chunk.kind === "common"
                  ? sliceCommonChunkIndices(rowCount, isExpanded)
                  : undefined;
              const chunkRange = rangeByChunkId.get(chunk.id);
              const resultLineForRow = (rowIdx: number) => {
                if (!chunkRange) return undefined;
                return (
                  chunkRange.startLine +
                  Math.min(rowIdx, Math.max(0, chunkRange.lineCount - 1))
                );
              };
              const leftSelected =
                decision === "theirs" ||
                decision === "theirsYours" ||
                decision === "yoursTheirs" ||
                decision === "both";
              const rightSelected =
                decision === "yours" ||
                decision === "theirsYours" ||
                decision === "yoursTheirs" ||
                decision === "both";

              return (
                <div
                  key={chunk.id}
                  ref={(node) => {
                    chunkRefs.current[chunk.id] = node;
                  }}
                  className={`manual-merge-chunk is-${chunk.kind} decision-${decision}`}
                  data-chunk-id={chunk.id}
                  data-chunk-kind={chunk.kind}
                >
                  {(isConflict || isAutoDiff) && (
                    <div className="manual-merge-split-bar">
                      <div className="merge-split-half is-theirs">
                        <span className="manual-merge-chunk-badge">
                          {isConflict
                            ? tFor(locale, "files.merge.conflict.tag", {
                                p1: conflictOrder,
                              })
                            : chunk.kind === "theirs"
                              ? t("files.merge.auto.theirs")
                              : chunk.kind === "yours"
                                ? t("files.merge.auto.yours")
                                : t("files.merge.auto.both")}
                        </span>
                        <button
                          type="button"
                          className={`merge-side-accept is-theirs ${leftSelected ? "is-active" : ""}`}
                          disabled={busy || externalBusy}
                          onClick={() => applyChunkDecision(chunk, "theirs")}
                        >
                          <span className="merge-check-box">
                            {leftSelected && <Check size={11} />}
                          </span>
                          {t("files.merge.use.theirs")}
                        </button>
                      </div>
                      <div className="merge-split-center">
                        <button
                          type="button"
                          className={`merge-combo-chip ${
                            decision === "theirsYours" ? "is-active" : ""
                          }`}
                          disabled={busy || externalBusy}
                          onClick={() =>
                            applyChunkDecision(chunk, "theirsYours")
                          }
                        >
                          {t("files.merge.use.theirs.yours")}
                        </button>
                        <button
                          type="button"
                          className={`merge-combo-chip ${
                            decision === "yoursTheirs" ? "is-active" : ""
                          }`}
                          disabled={busy || externalBusy}
                          onClick={() =>
                            applyChunkDecision(chunk, "yoursTheirs")
                          }
                        >
                          {t("files.merge.use.yours.theirs")}
                        </button>
                        {isConflict && decision !== "unresolved" && (
                          <button
                            type="button"
                            className="merge-combo-chip is-reset"
                            disabled={busy || externalBusy}
                            onClick={() =>
                              applyChunkDecision(chunk, "unresolved")
                            }
                          >
                            <RotateCcw size={11} />
                            {t("files.merge.reset.conflict")}
                          </button>
                        )}
                      </div>
                      <div className="merge-split-half is-yours">
                        <button
                          type="button"
                          className={`merge-side-accept is-yours ${rightSelected ? "is-active" : ""}`}
                          disabled={busy || externalBusy}
                          onClick={() => applyChunkDecision(chunk, "yours")}
                        >
                          <span className="merge-check-box">
                            {rightSelected && <Check size={11} />}
                          </span>
                          {t("files.merge.use.yours")}
                        </button>
                      </div>
                    </div>
                  )}
                  {showBase && (isConflict || isAutoDiff) && (
                    <div className="manual-merge-base-drawer">
                      <strong>
                        Base ({session.baseSource.depotPath}#
                        {session.baseSource.revision} · L{chunk.baseRange[0]}
                        {chunk.baseRange[1] > chunk.baseRange[0]
                          ? `-${chunk.baseRange[1] - 1}`
                          : ""}
                        ):
                      </strong>
                      <pre>
                        {bLines.length
                          ? bLines.map((bLine, bIdx) => (
                              <div key={bIdx}>
                                {buildHighlightedSegments(bLine, []).map(
                                  (seg, sIdx) => (
                                    <span
                                      key={sIdx}
                                      className={
                                        seg.syntax !== "plain"
                                          ? `merge-tok-${seg.syntax}`
                                          : undefined
                                      }
                                    >
                                      {seg.text}
                                    </span>
                                  ),
                                )}
                              </div>
                            ))
                          : "∅"}
                      </pre>
                    </div>
                  )}
                  <div className="manual-merge-chunk-rows">
                    {commonSlice ? (
                      <>
                        {commonSlice.headIndices.map((rowIdx) =>
                          renderAlignedMergeRow(
                            chunk,
                            rowIdx,
                            tLines[rowIdx],
                            yLines[rowIdx],
                            false,
                            resultLineForRow(rowIdx),
                          ),
                        )}
                        {commonSlice.hiddenCount > 0 && (
                          <div className="manual-merge-fold-bar">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedChunks((prev) => ({
                                  ...prev,
                                  [chunk.id]: true,
                                }))
                              }
                            >
                              {tFor(locale, "files.merge.expand.lines", {
                                p1: commonSlice.hiddenCount,
                              })}
                            </button>
                          </div>
                        )}
                        {commonSlice.tailIndices.map((rowIdx) =>
                          renderAlignedMergeRow(
                            chunk,
                            rowIdx,
                            tLines[rowIdx],
                            yLines[rowIdx],
                            false,
                            resultLineForRow(rowIdx),
                          ),
                        )}
                        {isExpanded && commonSlice.headIndices.length > 8 && (
                          <div className="manual-merge-fold-bar">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedChunks((prev) => ({
                                  ...prev,
                                  [chunk.id]: false,
                                }))
                              }
                            >
                              {t("files.merge.collapse.lines")}
                            </button>
                          </div>
                        )}
                      </>
                    ) : (
                      Array.from({ length: rowCount }, (_, rowIdx) =>
                        renderAlignedMergeRow(
                          chunk,
                          rowIdx,
                          tLines[rowIdx],
                          yLines[rowIdx],
                          withIntraDiff,
                          resultLineForRow(rowIdx),
                        ),
                      )
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="manual-merge-bottom-pane">
          <div className="manual-merge-result-header">
            <strong>Result</strong>
            {manualOverride && (
              <span className="manual-merge-manual-badge">
                {t("files.merge.manual.edited")}
              </span>
            )}
          </div>
          <div className="manual-merge-result-body">
            <div
              ref={resultGutterRef}
              className="manual-merge-result-gutter"
              aria-hidden="true"
            >
              {Array.from({ length: resultLineCount }, (_, idx) => {
                const region = resultLineRegions.get(idx);
                return (
                  <div
                    key={idx}
                    className={
                      region ? `result-gutter-line ${region.cls}` : undefined
                    }
                  >
                    {idx + 1}
                  </div>
                );
              })}
            </div>
            <div className="manual-merge-result-stack">
              <pre
                ref={resultHighlightRef}
                className="manual-merge-result-highlight"
                aria-hidden="true"
              >
                {resultLines.map((line, lIdx) => {
                  const isMarker =
                    line.startsWith("<<<<<<< P4DECK") ||
                    line.startsWith("======= P4DECK") ||
                    line.startsWith(">>>>>>> P4DECK");
                  const region = resultLineRegions.get(lIdx);
                  return (
                    <div
                      key={lIdx}
                      className={`manual-merge-result-line ${
                        isMarker ? "is-conflict-marker" : ""
                      } ${region ? region.cls : ""}`}
                    >
                      {region?.tag && (
                        <span className="result-region-tag">{region.tag}</span>
                      )}
                      {buildHighlightedSegments(line, []).map((seg, sIdx) => (
                        <span
                          key={sIdx}
                          className={
                            seg.syntax !== "plain"
                              ? `merge-tok-${seg.syntax}`
                              : undefined
                          }
                        >
                          {seg.text}
                        </span>
                      ))}
                      {"\n"}
                    </div>
                  );
                })}
              </pre>
              <textarea
                ref={textarea}
                className="manual-merge-result-editor"
                value={result}
                aria-label="Result"
                spellCheck={false}
                readOnly={externalBusy}
                onWheel={() => armScrollDriver("bottom")}
                onPointerDown={() => armScrollDriver("bottom")}
                onScroll={handleResultScroll}
                onChange={(event) => commit(event.target.value, true)}
                onKeyDown={(event) => {
                  if (
                    (event.ctrlKey || event.metaKey) &&
                    event.key.toLowerCase() === "f"
                  ) {
                    event.preventDefault();
                    (
                      event.currentTarget
                        .closest(".manual-merge")
                        ?.querySelector("input") as HTMLInputElement | null
                    )?.focus();
                  }
                  if (
                    (event.ctrlKey || event.metaKey) &&
                    event.key.toLowerCase() === "z"
                  ) {
                    event.preventDefault();
                    if (event.shiftKey && historyIndex < history.length - 1)
                      restoreHistoryStep(historyIndex + 1);
                    else if (!event.shiftKey && historyIndex > 0)
                      restoreHistoryStep(historyIndex - 1);
                  }
                  if (
                    (event.ctrlKey || event.metaKey) &&
                    event.key.toLowerCase() === "y"
                  ) {
                    event.preventDefault();
                    if (historyIndex < history.length - 1)
                      restoreHistoryStep(historyIndex + 1);
                  }
                }}
              />
            </div>
          </div>
        </div>
      </div>
      <div className="manual-merge-actions">
        <button
          className="merge-pill-btn"
          disabled={busy || externalBusy || !externalTool?.available}
          title={
            externalTool?.available
              ? (externalTool.executable ?? copy.externalMerge)
              : (externalTool?.reason ?? copy.externalMergeUnavailable)
          }
          onClick={() => void runExternalMergeTool()}
        >
          {externalBusy ? copy.externalMergeRunning : copy.externalMerge}
        </button>
        {!externalTool && (
          <span className="manual-merge-external-hint">
            {copy.externalMergeDetecting}
          </span>
        )}
        {externalTool && !externalTool.available && (
          <span className="manual-merge-external-hint">
            {externalTool.reason ?? copy.externalMergeUnavailable}
          </span>
        )}
        {externalTool?.available && externalTool.reason && (
          <span className="manual-merge-external-hint">
            {externalTool.reason}
          </span>
        )}
        <button
          className="merge-primary-btn"
          disabled={
            busy || externalBusy || conflicts.length > 0 || !!saveResult
          }
          onClick={() => void save()}
        >
          {t("files.confirm.atomic.save")}
        </button>
        {saveResult?.resolveToken && (
          <button
            className="merge-primary-btn"
            disabled={busy || externalBusy}
            onClick={() => void resolve()}
          >
            {t("files.mark.resolved.and.verify")}
          </button>
        )}
      </div>
      {externalNotice && (
        <DialogNotice error={externalNotice.error}>
          {externalNotice.text}
        </DialogNotice>
      )}
      {saveResult?.backupPath && (
        <p className="workflow-context">
          {t("files.recoverable.backup")}: {saveResult.backupPath}
        </p>
      )}
      {message && (
        <DialogNotice error={!validation?.valid && !saveResult}>
          {message}
        </DialogNotice>
      )}
    </section>
  );
}

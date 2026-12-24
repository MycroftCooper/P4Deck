import { t, tFor } from "../../../shared/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  CheckCircle2,
  Code2,
  CornerDownLeft,
  GitFork,
  GitMerge,
  Pencil,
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
  appendChunkSide,
  blocks,
  classifyChunkEdit,
  computeChunkResultRanges,
  defaultDecisionForChunk,
  deriveChunksFromSession,
  initialInlineEditorTextForChunk,
  mergedDisplayLinesForChunk,
  normalizeChunkState,
  resolveManualMergeBlock,
  resolveManualMergeBlockById,
  sliceCommonChunkIndices,
  splitDisplayLines,
  synthesizeFromChunks,
  type ChunkDecision,
  type ChunkState,
  type ChunkStateMap,
} from "./manualMergeModel";

export {
  resolveManualMergeBlock,
  type ChunkDecision,
  type ChunkState,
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

function renderTokens(
  line: string | undefined,
  diffRanges: Array<{ start: number; end: number }> = [],
  sideClass?: "is-theirs" | "is-yours",
) {
  if (line === undefined) return null;
  const segments = buildHighlightedSegments(line, diffRanges);
  return segments.map((seg, sIdx) => (
    <span
      key={sIdx}
      className={
        [
          seg.syntax !== "plain" ? `merge-tok-${seg.syntax}` : "",
          seg.diffChanged && sideClass ? `merge-word-diff ${sideClass}` : "",
        ]
          .filter(Boolean)
          .join(" ") || undefined
      }
    >
      {seg.text}
    </span>
  ));
}

function badgeInfoForChunk(
  chunk: ManualMergeChunk,
  state: ChunkState,
): { label: string; tone: "danger" | "warning" | "success" } | null {
  const isChange = chunk.kind !== "common";
  if (!isChange && state.decision !== "edited") return null;
  if (state.decision === "unresolved") {
    return { label: "conflict", tone: "danger" };
  }
  if (state.decision === "edited") {
    return { label: "edited", tone: "success" };
  }
  if (!state.userChosen && chunk.kind !== "conflict") {
    return { label: "auto", tone: "warning" };
  }
  switch (state.decision) {
    case "theirs":
      return { label: "theirs", tone: "success" };
    case "yours":
    case "both":
      return { label: "yours", tone: "success" };
    case "theirsYours":
      return { label: "left + right", tone: "success" };
    case "yoursTheirs":
      return { label: "right + left", tone: "success" };
    case "base":
      return { label: "base", tone: "success" };
    default:
      return null;
  }
}

function statusTextForChunk(
  chunk: ManualMergeChunk,
  state: ChunkState,
): { text: string; tone: "danger" | "warning" | "success" } {
  if (state.decision === "unresolved") {
    return { text: t("files.merge.status.unresolved"), tone: "danger" };
  }
  if (state.decision === "edited") {
    return { text: t("files.merge.status.edited"), tone: "success" };
  }
  if (!state.userChosen && chunk.kind !== "conflict") {
    return { text: t("files.merge.status.auto"), tone: "warning" };
  }
  switch (state.decision) {
    case "theirs":
      return { text: t("files.merge.status.theirs"), tone: "success" };
    case "yours":
    case "both":
      return { text: t("files.merge.status.yours"), tone: "success" };
    case "theirsYours":
      return { text: t("files.merge.status.theirs.yours"), tone: "success" };
    case "yoursTheirs":
      return { text: t("files.merge.status.yours.theirs"), tone: "success" };
    case "base":
      return { text: t("files.merge.status.base"), tone: "success" };
    default:
      return { text: t("files.merge.status.auto"), tone: "warning" };
  }
}

function sideDiffersFromMerged(
  mergedLines: string[],
  isPlaceholder: boolean,
  sideLines: string[],
): boolean {
  if (isPlaceholder) return true;
  if (mergedLines.length !== sideLines.length) return true;
  for (let i = 0; i < mergedLines.length; i += 1) {
    if (mergedLines[i] !== sideLines[i]) return true;
  }
  return false;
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
  const [showRawResult, setShowRawResult] = useState(false);
  const [expandAllContext, setExpandAllContext] = useState(false);
  const [expandedChunks, setExpandedChunks] = useState<Record<number, boolean>>(
    {},
  );
  const [decisions, setDecisions] = useState<ChunkStateMap>({});
  const [manualOverride, setManualOverride] = useState(false);
  const [selectedChunkId, setSelectedChunkId] = useState<number>();
  const [editingChunkId, setEditingChunkId] = useState<number>();
  const [editingDraft, setEditingDraft] = useState("");
  const inlineEditorRef = useRef<HTMLTextAreaElement>(null);
  const decisionHistory = useRef<
    Array<{
      decisions: ChunkStateMap;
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
  const unresolvedCount = conflicts.length;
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
  const autoMergedCount = useMemo(
    () => Math.max(0, changeChunks.length - conflictChunks.length),
    [changeChunks.length, conflictChunks.length],
  );
  const [activeChangeIndex, setActiveChangeIndex] = useState(0);
  const topScrollRef = useRef<HTMLDivElement>(null);

  const chunkResultRanges = useMemo(
    () => computeChunkResultRanges(chunks, decisions),
    [chunks, decisions],
  );
  const rangeByChunkId = useMemo(
    () => new Map(chunkResultRanges.map((r) => [r.chunkId, r])),
    [chunkResultRanges],
  );

  const selectedChunk = useMemo(
    () =>
      chunks.find((c) => c.id === selectedChunkId) ??
      conflictChunks[blockIndex] ??
      changeChunks[activeChangeIndex] ??
      chunks[0],
    [
      activeChangeIndex,
      blockIndex,
      changeChunks,
      chunks,
      conflictChunks,
      selectedChunkId,
    ],
  );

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
      setEditingChunkId(undefined);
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
        const initialDecisions: ChunkStateMap = {};
        for (const c of initialChunks) {
          initialDecisions[c.id] = {
            decision: defaultDecisionForChunk(c),
            userChosen: false,
          };
        }
        const firstTarget =
          initialChunks.find((c) => c.kind === "conflict") ??
          initialChunks.find((c) => c.kind !== "common") ??
          initialChunks[0];
        setSelectedChunkId(firstTarget?.id);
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
          if (firstTarget) {
            chunkRefs.current[firstTarget.id]?.scrollIntoView({
              block: "center",
            });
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
      void cancelOperation(currentOperationRoot);
    };
  }, [cancelOperation, connectionKey, depotPath, openSession, whitespaceMode]);

  const commit = (
    value: string,
    isManualEdit = false,
    nextDecisions: ChunkStateMap = decisions,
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
    setEditingChunkId(undefined);
    setHistoryIndex(targetIdx);
    const snap = decisionHistory.current[targetIdx];
    if (snap) {
      setDecisions(snap.decisions);
      setManualOverride(snap.manualOverride);
    }
    setValidation(undefined);
    setSaveResult(undefined);
  };

  const applyChunkState = (
    chunk: ManualMergeChunk,
    nextState: ChunkState,
  ): string => {
    if (!session) return result;
    setEditingChunkId(undefined);
    setSelectedChunkId(chunk.id);
    const nextDecisions: ChunkStateMap = {
      ...decisions,
      [chunk.id]: nextState,
    };
    setDecisions(nextDecisions);
    let nextResult = result;
    if (!manualOverride) {
      nextResult = synthesizeFromChunks(
        chunks,
        nextDecisions,
        session.lineEnding,
      );
      commit(nextResult, false, nextDecisions);
    } else if (
      chunk.kind === "conflict" &&
      nextState.decision !== "unresolved" &&
      nextState.decision !== "edited" &&
      nextState.decision !== "base"
    ) {
      const conflictIdx = conflictChunks.findIndex((c) => c.id === chunk.id);
      if (conflictIdx >= 0) {
        nextResult = resolveManualMergeBlockById(
          result,
          conflictIdx + 1,
          nextState.decision === "theirs"
            ? "theirs"
            : nextState.decision === "yours"
              ? "yours"
              : nextState.decision === "theirsYours"
                ? "theirsYours"
                : "yoursTheirs",
        );
        commit(nextResult, true, nextDecisions);
      }
    }
    return nextResult;
  };

  const applyChunkDecision = (
    chunk: ManualMergeChunk,
    decision: ChunkDecision,
  ) => {
    applyChunkState(chunk, {
      decision,
      userChosen: decision !== defaultDecisionForChunk(chunk),
    });
  };

  const handleGutterClick = (
    chunk: ManualMergeChunk,
    side: "theirs" | "yours",
    shiftKey: boolean,
  ) => {
    if (shiftKey) {
      const nextState = appendChunkSide(chunk, decisions[chunk.id], side);
      applyChunkState(chunk, nextState);
    } else {
      applyChunkDecision(chunk, side);
    }
  };

  const startInlineEdit = (chunk: ManualMergeChunk) => {
    if (busy || externalBusy) return;
    setSelectedChunkId(chunk.id);
    setEditingChunkId(chunk.id);
    setEditingDraft(
      initialInlineEditorTextForChunk(chunk, decisions[chunk.id]),
    );
    queueMicrotask(() => {
      inlineEditorRef.current?.focus();
    });
  };

  const commitInlineEdit = (chunk: ManualMergeChunk): string => {
    if (editingChunkId !== chunk.id) return result;
    const classified = classifyChunkEdit(chunk, editingDraft);
    return applyChunkState(chunk, classified);
  };

  const cancelInlineEdit = () => {
    setEditingChunkId(undefined);
  };

  const acceptAllConflicts = (decision: "theirs" | "yours") => {
    if (!session) return;
    setEditingChunkId(undefined);
    const nextDecisions: ChunkStateMap = { ...decisions };
    for (const c of conflictChunks) {
      nextDecisions[c.id] = { decision, userChosen: true };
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
    if (!search) return;
    const q = search.toLocaleLowerCase();
    // Jump to matching chunk in the 3-way view if found
    const matchingChunk = chunks.find(
      (c) =>
        c.theirs.toLocaleLowerCase().includes(q) ||
        c.yours.toLocaleLowerCase().includes(q) ||
        c.base.toLocaleLowerCase().includes(q),
    );
    if (matchingChunk) {
      setSelectedChunkId(matchingChunk.id);
      chunkRefs.current[matchingChunk.id]?.scrollIntoView({ block: "center" });
    }
    if (!textarea.current) return;
    let index = result.toLocaleLowerCase().indexOf(q, searchFrom);
    if (index < 0) index = result.toLocaleLowerCase().indexOf(q);
    if (index >= 0) {
      if (showRawResult) {
        textarea.current.focus();
      }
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
      setSelectedChunkId(targetChunk.id);
      const changeIdx = changeChunks.findIndex((c) => c.id === targetChunk.id);
      if (changeIdx >= 0) setActiveChangeIndex(changeIdx);
      chunkRefs.current[targetChunk.id]?.scrollIntoView({
        block: "center",
      });
    }
    queueMicrotask(() => {
      if (showRawResult) {
        textarea.current?.focus();
      }
      textarea.current?.setSelectionRange(block.start, block.end);
    });
  };

  const navigateChange = (next: number) => {
    const targetChunk = changeChunks[next];
    if (!targetChunk) return;
    setActiveChangeIndex(next);
    setSelectedChunkId(targetChunk.id);
    chunkRefs.current[targetChunk.id]?.scrollIntoView({
      block: "center",
    });
  };

  const executeResolveWithToken = async (
    token: string,
    resultDigest: string,
    requestEpoch: number,
    requestConnection: string,
  ) => {
    if (!session) return;
    const operationId = crypto.randomUUID();
    beginMergeIntent({
      kind: "manualMergeResolve",
      operationId,
      targetKey: connectionKey,
    });
    try {
      const raw: unknown = await backend.confirmManualMergeResolve({
        token,
        sessionId: session.sessionId,
        resultDigest,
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
      throw cause;
    }
  };

  const save = async ({
    andResolve = false,
  }: { andResolve?: boolean } = {}) => {
    if (!session || busy || externalBusy) return;
    let effectiveResult = result;
    let currentValidation = validation;
    if (editingChunkId !== undefined) {
      const activeChunk = chunks.find((c) => c.id === editingChunkId);
      if (activeChunk) {
        effectiveResult = commitInlineEdit(activeChunk);
        currentValidation = undefined;
      }
    }
    const requestEpoch = epoch.current;
    const requestConnection = connectionKey;
    setBusy(true);
    setMessage("");
    try {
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
            result: effectiveResult,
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
      let savedValue: ManualMergeSaveResult | undefined;
      let saveCommitted = false;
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
        savedValue = value;
        saveCommitted = committed;
        setSaveResult(
          committed
            ? value
            : { ...value, outcome: "unknown", resolveToken: undefined },
        );
        if (committed) setSavedBaseline(effectiveResult);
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
      if (andResolve && saveCommitted && savedValue?.resolveToken) {
        if (
          requestEpoch !== epoch.current ||
          requestConnection !== activeConnection.current
        )
          return;
        await executeResolveWithToken(
          savedValue.resolveToken,
          savedValue.resultDigest,
          requestEpoch,
          requestConnection,
        );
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
    setBusy(true);
    setMessage("");
    try {
      await executeResolveWithToken(
        saveResult.resolveToken,
        saveResult.resultDigest,
        requestEpoch,
        requestConnection,
      );
    } catch (cause) {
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

  const saveAndResolve = async () => {
    if (editingChunkId === undefined && saveResult?.resolveToken) {
      await resolve();
      return;
    }
    await save({ andResolve: true });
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
        commit(value.result, true);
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

  // Compute proportional markers for the right-side MergeChangeMap
  const changeMapMarks = useMemo(() => {
    let totalRows = 0;
    const items: Array<{
      chunkId: number;
      startRow: number;
      rowCount: number;
      tone: "danger" | "warning" | "success" | null;
    }> = [];
    for (const chunk of chunks) {
      const state = normalizeChunkState(chunk, decisions[chunk.id]);
      const tLen = splitDisplayLines(chunk.theirs).length;
      const yLen = splitDisplayLines(chunk.yours).length;
      const mLen = mergedDisplayLinesForChunk(chunk, state).lines.length;
      const rows = Math.max(tLen, yLen, mLen, 1);
      const badge = badgeInfoForChunk(chunk, state);
      items.push({
        chunkId: chunk.id,
        startRow: totalRows,
        rowCount: rows,
        tone: badge?.tone ?? null,
      });
      totalRows += rows;
    }
    return { totalRows: Math.max(1, totalRows), items };
  }, [chunks, decisions]);

  if (!session)
    return (
      <DialogNotice error={!!message}>
        {message || t("files.loading.authoritative.merge.inputs")}
      </DialogNotice>
    );

  const fileName =
    session.localPath.split(/[\\/]/).pop() ??
    session.depotPath.split("/").pop() ??
    session.depotPath;
  const isDirty = savedBaseline !== undefined && result !== savedBaseline;
  const selectedState = selectedChunk
    ? normalizeChunkState(selectedChunk, decisions[selectedChunk.id])
    : undefined;
  const selectedStatus =
    selectedChunk && selectedState
      ? statusTextForChunk(selectedChunk, selectedState)
      : undefined;
  const selectedConflictOrder =
    selectedChunk?.kind === "conflict"
      ? conflictChunks.findIndex((c) => c.id === selectedChunk.id) + 1
      : 0;

  return (
    <section
      className={`manual-merge ${showBase ? "has-base-col" : ""}`}
      aria-label={t("files.manual.merge.editor")}
      onKeyDown={(event) => {
        if (editingChunkId !== undefined) return;
        if (event.altKey && event.key === "ArrowDown") {
          event.preventDefault();
          if (conflicts.length > 0 && blockIndex < conflicts.length - 1) {
            navigateBlock(blockIndex + 1);
          } else if (activeChangeIndex < changeChunks.length - 1) {
            navigateChange(activeChangeIndex + 1);
          }
        } else if (event.altKey && event.key === "ArrowUp") {
          event.preventDefault();
          if (conflicts.length > 0 && blockIndex > 0) {
            navigateBlock(blockIndex - 1);
          } else if (activeChangeIndex > 0) {
            navigateChange(activeChangeIndex - 1);
          }
        } else if (
          event.altKey &&
          event.key === "ArrowRight" &&
          selectedChunk
        ) {
          event.preventDefault();
          handleGutterClick(selectedChunk, "theirs", event.shiftKey);
        } else if (event.altKey && event.key === "ArrowLeft" && selectedChunk) {
          event.preventDefault();
          handleGutterClick(selectedChunk, "yours", event.shiftKey);
        }
      }}
    >
      {/* Layer 1: DeltaView-style Top Toolbar with Status Chip & Navigation */}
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

        <div className="merge-title-cluster">
          <GitMerge size={15} className="merge-title-icon" aria-hidden="true" />
          <strong className="merge-file-title" title={session.localPath}>
            {fileName}
          </strong>
          <span
            role="status"
            className={`merge-conflict-pill ${conflicts.length > 0 ? "is-danger" : "is-clean"}`}
          >
            {conflicts.length > 0 ? (
              <AlertTriangle size={13} aria-hidden="true" />
            ) : (
              <CheckCircle2 size={13} aria-hidden="true" />
            )}
            <span>
              {t("files.unresolved")}: {conflicts.length}
            </span>
          </span>
          {autoMergedCount > 0 && (
            <span className="merge-auto-note">
              {tFor(locale, "files.merge.auto.merged.note", {
                p1: autoMergedCount,
              })}
            </span>
          )}
          {isDirty && (
            <span className="merge-unsaved-indicator">
              {t("files.merge.unsaved")}
            </span>
          )}
        </div>

        <div className="merge-tool-group">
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
          <label
            className={`manual-merge-toggle ${showBase ? "is-active" : ""}`}
          >
            <input
              type="checkbox"
              checked={showBase}
              onChange={(event) => setShowBase(event.target.checked)}
            />
            <GitFork size={12} aria-hidden="true" />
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

      {/* Layer 2: DeltaView-style Contextual _ChunkBar for the Selected Chunk */}
      {selectedChunk && selectedState && selectedStatus && (
        <div className="manual-merge-chunk-bar">
          <div className="merge-chunk-bar-status">
            {selectedStatus.tone === "danger" ? (
              <AlertTriangle
                size={14}
                className="chunk-status-icon is-danger"
                aria-hidden="true"
              />
            ) : (
              <CheckCircle2
                size={14}
                className={`chunk-status-icon is-${selectedStatus.tone}`}
                aria-hidden="true"
              />
            )}
            <strong className="chunk-bar-ordinal">
              {selectedChunk.kind === "conflict"
                ? tFor(locale, "files.merge.conflict.tag", {
                    p1: selectedConflictOrder,
                  })
                : selectedChunk.kind === "theirs"
                  ? t("files.merge.auto.theirs")
                  : selectedChunk.kind === "yours"
                    ? t("files.merge.auto.yours")
                    : selectedChunk.kind === "both"
                      ? t("files.merge.auto.both")
                      : `Chunk #${selectedChunk.id}`}
            </strong>
            <span className="chunk-bar-sep">·</span>
            <span className={`chunk-bar-state is-${selectedStatus.tone}`}>
              {selectedStatus.text}
            </span>
          </div>

          <div className="merge-chunk-bar-actions">
            {selectedChunk.kind !== "common" && (
              <>
                <button
                  type="button"
                  className={`merge-bar-action-btn is-theirs ${
                    selectedState.decision === "theirs" ? "is-active" : ""
                  }`}
                  disabled={busy || externalBusy}
                  onClick={() => applyChunkDecision(selectedChunk, "theirs")}
                >
                  <ArrowRight size={13} aria-hidden="true" />
                  <span>{t("files.merge.use.theirs")}</span>
                  <kbd className="merge-keycap">Alt+→</kbd>
                </button>
                <button
                  type="button"
                  className={`merge-bar-action-btn is-yours ${
                    selectedState.decision === "yours" ? "is-active" : ""
                  }`}
                  disabled={busy || externalBusy}
                  onClick={() => applyChunkDecision(selectedChunk, "yours")}
                >
                  <ArrowLeft size={13} aria-hidden="true" />
                  <span>{t("files.merge.use.yours")}</span>
                  <kbd className="merge-keycap">Alt+←</kbd>
                </button>
                <button
                  type="button"
                  className={`merge-bar-action-btn ${
                    selectedState.decision === "theirsYours" ? "is-active" : ""
                  }`}
                  disabled={busy || externalBusy}
                  onClick={() =>
                    applyChunkDecision(selectedChunk, "theirsYours")
                  }
                >
                  <span>{t("files.merge.use.theirs.yours")}</span>
                </button>
                <button
                  type="button"
                  className={`merge-bar-action-btn ${
                    selectedState.decision === "yoursTheirs" ? "is-active" : ""
                  }`}
                  disabled={busy || externalBusy}
                  onClick={() =>
                    applyChunkDecision(selectedChunk, "yoursTheirs")
                  }
                >
                  <span>{t("files.merge.use.yours.theirs")}</span>
                </button>
                <button
                  type="button"
                  className={`merge-bar-action-btn ${
                    selectedState.decision === "base" ? "is-active" : ""
                  }`}
                  disabled={busy || externalBusy}
                  onClick={() => applyChunkDecision(selectedChunk, "base")}
                >
                  <GitFork size={12} aria-hidden="true" />
                  <span>{t("files.merge.use.base")}</span>
                </button>
              </>
            )}
            <button
              type="button"
              className={`merge-bar-action-btn ${
                editingChunkId === selectedChunk.id ||
                selectedState.decision === "edited"
                  ? "is-active"
                  : ""
              }`}
              disabled={busy || externalBusy}
              onClick={() => startInlineEdit(selectedChunk)}
            >
              <Pencil size={12} aria-hidden="true" />
              <span>{t("files.merge.edit.chunk")}</span>
            </button>
            {(selectedState.userChosen ||
              selectedState.decision === "edited") && (
              <button
                type="button"
                className="merge-bar-action-btn is-reset"
                disabled={busy || externalBusy}
                onClick={() =>
                  applyChunkDecision(
                    selectedChunk,
                    defaultDecisionForChunk(selectedChunk),
                  )
                }
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>{t("files.merge.reset.conflict")}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Layer 3: DeltaView-style Slim Column Headers (Theirs | Merged | Yours) */}
      <div className="manual-merge-pane-headers">
        {showBase && (
          <div className="manual-merge-pane-title is-base">
            <span className="merge-side-pill is-base">BASE</span>
            <span
              title={`${session.baseSource.depotPath}#${session.baseSource.revision}`}
            >
              {session.baseSource.depotPath}#{session.baseSource.revision}
            </span>
          </div>
        )}
        <div className="manual-merge-pane-title is-theirs">
          <span className="merge-side-pill is-theirs">THEIRS</span>
          <strong>{t("files.source.depot.2")}</strong>
          <span
            title={`${session.theirsSource.depotPath}#${session.theirsSource.revision}`}
          >
            {session.theirsSource.depotPath}#{session.theirsSource.revision}
          </span>
        </div>
        <div className="manual-merge-header-gutter" aria-hidden="true" />
        <div className="manual-merge-pane-title is-merged">
          <span className="merge-side-pill is-merged">MERGED</span>
          <span title={session.localPath}>→ {session.localPath}</span>
          {manualOverride && (
            <small className="manual-merge-manual-badge">
              {t("files.merge.manual.edited")}
            </small>
          )}
          <small className="merge-meta-tag">
            {session.encoding}
            {session.hadBom ? "+BOM" : ""} · {session.lineEnding}
            {session.mergeEngine ? ` · ${session.mergeEngine}` : ""}
          </small>
        </div>
        <div className="manual-merge-header-gutter" aria-hidden="true" />
        <div className="manual-merge-pane-title is-yours">
          <span className="merge-side-pill is-yours">YOURS</span>
          <strong>{t("files.target.local.2")}</strong>
          <span title={session.localPath}>{session.localPath}</span>
        </div>
        <div className="manual-merge-header-map-spacer" aria-hidden="true" />
      </div>

      {/* Layer 4: Unified Three-Way Aligned Rows + 30px Center Gutters + ChangeMap */}
      <div className="manual-merge-workbench">
        <div className="manual-merge-main-area">
          <div ref={topScrollRef} className="manual-merge-chunks-scroll">
            {chunks.map((chunk) => {
              const tLines = splitDisplayLines(chunk.theirs);
              const yLines = splitDisplayLines(chunk.yours);
              const bLines = splitDisplayLines(chunk.base);
              const {
                lines: mLines,
                isPlaceholder,
                state,
              } = mergedDisplayLinesForChunk(chunk, decisions[chunk.id]);
              const decision = state.decision;
              const isEditingThisChunk = editingChunkId === chunk.id;
              const editorLineCount = isEditingThisChunk
                ? Math.max(1, editingDraft.split("\n").length)
                : 0;
              const rowCount = Math.max(
                tLines.length,
                yLines.length,
                isEditingThisChunk ? editorLineCount : mLines.length,
                showBase ? bLines.length : 0,
                1,
              );
              const conflictOrder =
                chunk.kind === "conflict"
                  ? conflictChunks.findIndex((c) => c.id === chunk.id) + 1
                  : 0;
              const isConflict = chunk.kind === "conflict";
              const isAutoDiff =
                chunk.kind === "theirs" ||
                chunk.kind === "yours" ||
                chunk.kind === "both";
              const isChange = isConflict || isAutoDiff;
              const withIntraDiff = isConflict || isAutoDiff;
              const isExpanded =
                expandAllContext || Boolean(expandedChunks[chunk.id]);
              const commonSlice =
                chunk.kind === "common" && !isEditingThisChunk
                  ? sliceCommonChunkIndices(rowCount, isExpanded)
                  : undefined;
              const chunkRange = rangeByChunkId.get(chunk.id);
              const badge = badgeInfoForChunk(chunk, state);
              const isSelected = selectedChunk?.id === chunk.id;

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

              const showLeftGutterBtn =
                isChange &&
                !isEditingThisChunk &&
                sideDiffersFromMerged(mLines, isPlaceholder, tLines);
              const showRightGutterBtn =
                isChange &&
                !isEditingThisChunk &&
                sideDiffersFromMerged(mLines, isPlaceholder, yLines);

              const renderAlignedRow = (rowIdx: number) => {
                const bLine = bLines[rowIdx];
                const tLine = tLines[rowIdx];
                const yLine = yLines[rowIdx];
                const mLine = mLines[rowIdx];
                const intra = withIntraDiff
                  ? computeIntraLineDiffRanges(tLine, yLine)
                  : { left: [], right: [] };
                const bNum =
                  bLine !== undefined ? chunk.baseRange[0] + rowIdx : "";
                const tNum =
                  tLine !== undefined ? chunk.theirsRange[0] + rowIdx : "";
                const yNum =
                  yLine !== undefined ? chunk.yoursRange[0] + rowIdx : "";
                const mNum =
                  !isPlaceholder && mLine !== undefined && chunkRange
                    ? chunkRange.startLine + rowIdx + 1
                    : "";
                const isFirstRow = rowIdx === 0;
                const stripeClass =
                  decision === "unresolved"
                    ? "is-danger"
                    : decision === "edited" ||
                        state.userChosen ||
                        chunk.kind === "conflict"
                      ? "is-success"
                      : isChange
                        ? "is-warning"
                        : "";

                const mergedHint =
                  isFirstRow && mLines.length === 0
                    ? isPlaceholder
                      ? t("files.merge.placeholder.unresolved")
                      : isChange || decision === "edited"
                        ? t("files.merge.placeholder.removed")
                        : undefined
                    : undefined;

                return (
                  <div
                    key={rowIdx}
                    className="manual-merge-aligned-row"
                    data-result-line={
                      chunkRange ? chunkRange.startLine + rowIdx : undefined
                    }
                  >
                    {showBase && (
                      <div
                        className={`manual-merge-cell is-base ${
                          bLine === undefined ? "is-pad" : ""
                        }`}
                      >
                        <span className="manual-merge-lineno">{bNum}</span>
                        <span className="manual-merge-code">
                          {renderTokens(bLine)}
                        </span>
                      </div>
                    )}

                    <div
                      className={`manual-merge-cell is-theirs ${
                        tLine === undefined ? "is-pad" : ""
                      }`}
                    >
                      <span className="manual-merge-lineno">{tNum}</span>
                      <span className="manual-merge-code">
                        {renderTokens(tLine, intra.left, "is-theirs")}
                      </span>
                    </div>

                    <div className="manual-merge-gutter is-left">
                      {isFirstRow && showLeftGutterBtn && (
                        <button
                          type="button"
                          className="merge-gutter-arrow"
                          disabled={busy || externalBusy}
                          title={t("files.merge.gutter.take.theirs")}
                          aria-label={t("files.merge.gutter.take.theirs")}
                          onClick={(event) => {
                            event.stopPropagation();
                            handleGutterClick(chunk, "theirs", event.shiftKey);
                          }}
                        >
                          <ArrowRight size={13} />
                        </button>
                      )}
                    </div>

                    <div
                      className={`manual-merge-cell is-merged ${
                        mLine === undefined && !mergedHint ? "is-pad" : ""
                      } ${isPlaceholder ? "is-placeholder" : ""} ${
                        stripeClass ? `tone-${stripeClass}` : ""
                      }`}
                      onDoubleClick={() => startInlineEdit(chunk)}
                    >
                      <span
                        className={`merge-cell-stripe ${stripeClass}`}
                        aria-hidden="true"
                      />
                      <span className="manual-merge-lineno">{mNum}</span>
                      <span className="manual-merge-code">
                        {mLine !== undefined ? (
                          renderTokens(mLine)
                        ) : mergedHint ? (
                          <span className="merge-placeholder-hint">
                            {mergedHint}
                          </span>
                        ) : null}
                      </span>
                      {isFirstRow && badge && (
                        <span
                          className={`merge-resolution-badge is-${badge.tone}`}
                        >
                          {badge.label}
                        </span>
                      )}
                    </div>

                    <div className="manual-merge-gutter is-right">
                      {isFirstRow && showRightGutterBtn && (
                        <button
                          type="button"
                          className="merge-gutter-arrow"
                          disabled={busy || externalBusy}
                          title={t("files.merge.gutter.take.yours")}
                          aria-label={t("files.merge.gutter.take.yours")}
                          onClick={(event) => {
                            event.stopPropagation();
                            handleGutterClick(chunk, "yours", event.shiftKey);
                          }}
                        >
                          <ArrowLeft size={13} />
                        </button>
                      )}
                    </div>

                    <div
                      className={`manual-merge-cell is-yours ${
                        yLine === undefined ? "is-pad" : ""
                      }`}
                    >
                      <span className="manual-merge-lineno">{yNum}</span>
                      <span className="manual-merge-code">
                        {renderTokens(yLine, intra.right, "is-yours")}
                      </span>
                    </div>
                  </div>
                );
              };

              return (
                <div
                  key={chunk.id}
                  ref={(node) => {
                    chunkRefs.current[chunk.id] = node;
                  }}
                  className={`manual-merge-chunk is-${chunk.kind} decision-${decision} ${
                    isSelected ? "is-selected" : ""
                  } ${isEditingThisChunk ? "is-editing" : ""}`}
                  data-chunk-id={chunk.id}
                  data-chunk-kind={chunk.kind}
                  onClick={() => setSelectedChunkId(chunk.id)}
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
                          onClick={(event) => {
                            event.stopPropagation();
                            applyChunkDecision(chunk, "theirs");
                          }}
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
                          onClick={(event) => {
                            event.stopPropagation();
                            applyChunkDecision(chunk, "theirsYours");
                          }}
                        >
                          {t("files.merge.use.theirs.yours")}
                        </button>
                        <button
                          type="button"
                          className={`merge-combo-chip ${
                            decision === "yoursTheirs" ? "is-active" : ""
                          }`}
                          disabled={busy || externalBusy}
                          onClick={(event) => {
                            event.stopPropagation();
                            applyChunkDecision(chunk, "yoursTheirs");
                          }}
                        >
                          {t("files.merge.use.yours.theirs")}
                        </button>
                        <button
                          type="button"
                          className={`merge-combo-chip ${
                            decision === "base" ? "is-active" : ""
                          }`}
                          disabled={busy || externalBusy}
                          onClick={(event) => {
                            event.stopPropagation();
                            applyChunkDecision(chunk, "base");
                          }}
                        >
                          Base
                        </button>
                        <button
                          type="button"
                          className={`merge-combo-chip ${
                            isEditingThisChunk || decision === "edited"
                              ? "is-active"
                              : ""
                          }`}
                          disabled={busy || externalBusy}
                          onClick={(event) => {
                            event.stopPropagation();
                            startInlineEdit(chunk);
                          }}
                        >
                          <Pencil size={10} />
                          {t("files.merge.edit.chunk")}
                        </button>
                        {(isConflict && decision !== "unresolved") ||
                        decision === "edited" ||
                        state.userChosen ? (
                          <button
                            type="button"
                            className="merge-combo-chip is-reset"
                            disabled={busy || externalBusy}
                            onClick={(event) => {
                              event.stopPropagation();
                              applyChunkDecision(
                                chunk,
                                defaultDecisionForChunk(chunk),
                              );
                            }}
                          >
                            <RotateCcw size={11} />
                            {t("files.merge.reset.conflict")}
                          </button>
                        ) : null}
                      </div>
                      <div className="merge-split-half is-yours">
                        <button
                          type="button"
                          className={`merge-side-accept is-yours ${rightSelected ? "is-active" : ""}`}
                          disabled={busy || externalBusy}
                          onClick={(event) => {
                            event.stopPropagation();
                            applyChunkDecision(chunk, "yours");
                          }}
                        >
                          <span className="merge-check-box">
                            {rightSelected && <Check size={11} />}
                          </span>
                          {t("files.merge.use.yours")}
                        </button>
                      </div>
                    </div>
                  )}

                  {isEditingThisChunk ? (
                    <div className="merge-inline-editor-wrap">
                      <div className="merge-inline-editor-grid">
                        {showBase && (
                          <div className="merge-inline-side-col is-base">
                            {Array.from({ length: rowCount }, (_, rIdx) => (
                              <div
                                key={rIdx}
                                className={`manual-merge-cell is-base ${
                                  bLines[rIdx] === undefined ? "is-pad" : ""
                                }`}
                              >
                                <span className="manual-merge-lineno">
                                  {bLines[rIdx] !== undefined
                                    ? chunk.baseRange[0] + rIdx
                                    : ""}
                                </span>
                                <span className="manual-merge-code">
                                  {renderTokens(bLines[rIdx])}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="merge-inline-side-col is-theirs">
                          {Array.from({ length: rowCount }, (_, rIdx) => (
                            <div
                              key={rIdx}
                              className={`manual-merge-cell is-theirs ${
                                tLines[rIdx] === undefined ? "is-pad" : ""
                              }`}
                            >
                              <span className="manual-merge-lineno">
                                {tLines[rIdx] !== undefined
                                  ? chunk.theirsRange[0] + rIdx
                                  : ""}
                              </span>
                              <span className="manual-merge-code">
                                {renderTokens(tLines[rIdx])}
                              </span>
                            </div>
                          ))}
                        </div>
                        <div className="manual-merge-gutter is-left" />
                        <div className="merge-inline-center-col">
                          <textarea
                            ref={inlineEditorRef}
                            className="merge-inline-chunk-textarea"
                            aria-label={t("files.merge.edit.chunk")}
                            value={editingDraft}
                            spellCheck={false}
                            style={{ minHeight: `${rowCount * 22}px` }}
                            onChange={(event) =>
                              setEditingDraft(event.target.value)
                            }
                            onKeyDown={(event) => {
                              if (
                                (event.ctrlKey || event.metaKey) &&
                                event.key === "Enter"
                              ) {
                                event.preventDefault();
                                commitInlineEdit(chunk);
                              } else if (event.key === "Escape") {
                                event.preventDefault();
                                cancelInlineEdit();
                              }
                            }}
                          />
                        </div>
                        <div className="manual-merge-gutter is-right" />
                        <div className="merge-inline-side-col is-yours">
                          {Array.from({ length: rowCount }, (_, rIdx) => (
                            <div
                              key={rIdx}
                              className={`manual-merge-cell is-yours ${
                                yLines[rIdx] === undefined ? "is-pad" : ""
                              }`}
                            >
                              <span className="manual-merge-lineno">
                                {yLines[rIdx] !== undefined
                                  ? chunk.yoursRange[0] + rIdx
                                  : ""}
                              </span>
                              <span className="manual-merge-code">
                                {renderTokens(yLines[rIdx])}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                      <div className="merge-inline-editor-bar">
                        <Pencil size={13} aria-hidden="true" />
                        <span>{t("files.merge.editing.hint")}</span>
                        <div className="merge-inline-editor-btns">
                          <button
                            type="button"
                            className="merge-pill-btn"
                            onClick={(event) => {
                              event.stopPropagation();
                              cancelInlineEdit();
                            }}
                          >
                            {t("files.merge.cancel")}
                          </button>
                          <button
                            type="button"
                            className="merge-primary-btn"
                            onClick={(event) => {
                              event.stopPropagation();
                              commitInlineEdit(chunk);
                            }}
                          >
                            {t("files.merge.apply")}
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="manual-merge-chunk-rows">
                      {commonSlice ? (
                        <>
                          {commonSlice.headIndices.map((rowIdx) =>
                            renderAlignedRow(rowIdx),
                          )}
                          {commonSlice.hiddenCount > 0 && (
                            <div className="manual-merge-fold-bar">
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setExpandedChunks((prev) => ({
                                    ...prev,
                                    [chunk.id]: true,
                                  }));
                                }}
                              >
                                {tFor(locale, "files.merge.expand.lines", {
                                  p1: commonSlice.hiddenCount,
                                })}
                              </button>
                            </div>
                          )}
                          {commonSlice.tailIndices.map((rowIdx) =>
                            renderAlignedRow(rowIdx),
                          )}
                          {isExpanded && commonSlice.headIndices.length > 8 && (
                            <div className="manual-merge-fold-bar">
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setExpandedChunks((prev) => ({
                                    ...prev,
                                    [chunk.id]: false,
                                  }));
                                }}
                              >
                                {t("files.merge.collapse.lines")}
                              </button>
                            </div>
                          )}
                        </>
                      ) : (
                        Array.from({ length: rowCount }, (_, rowIdx) =>
                          renderAlignedRow(rowIdx),
                        )
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Right-edge DeltaView MergeChangeMap */}
          <div className="manual-merge-changemap" aria-hidden="true">
            {changeMapMarks.items.map((mark) => {
              if (!mark.tone) return null;
              const topPct = (mark.startRow / changeMapMarks.totalRows) * 100;
              const heightPct = Math.max(
                1.2,
                (mark.rowCount / changeMapMarks.totalRows) * 100,
              );
              return (
                <button
                  key={mark.chunkId}
                  type="button"
                  tabIndex={-1}
                  className={`merge-changemap-mark is-${mark.tone} ${
                    selectedChunk?.id === mark.chunkId ? "is-active" : ""
                  }`}
                  style={{
                    top: `${topPct}%`,
                    height: `${heightPct}%`,
                  }}
                  onClick={() => {
                    setSelectedChunkId(mark.chunkId);
                    chunkRefs.current[mark.chunkId]?.scrollIntoView({
                      block: "center",
                    });
                  }}
                />
              );
            })}
          </div>
        </div>

        {/* Optional / Test-Compatible Raw Result Preview Drawer */}
        <div
          className={`manual-merge-bottom-pane ${
            showRawResult ? "is-open" : "is-collapsed"
          }`}
        >
          <div className="manual-merge-result-header">
            <strong>Result</strong>
            {manualOverride && (
              <span className="manual-merge-manual-badge">
                {t("files.merge.manual.edited")}
              </span>
            )}
          </div>
          <div className="manual-merge-result-body">
            <textarea
              ref={textarea}
              className="manual-merge-result-editor"
              value={result}
              aria-label="Result"
              spellCheck={false}
              readOnly={externalBusy}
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

      {/* Layer 5: Bottom Status Bar & Primary Actions */}
      <div className="manual-merge-actions">
        <button
          type="button"
          className={`merge-pill-btn ${showRawResult ? "is-active" : ""}`}
          onClick={() => setShowRawResult((v) => !v)}
        >
          <Code2 size={13} aria-hidden="true" />
          <span>{t("files.merge.toggle.raw.result")}</span>
        </button>
        {conflictChunks.length > 0 && (
          <>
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
          </>
        )}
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
        <div className="merge-actions-spacer" />
        <button
          type="button"
          className="merge-pill-btn"
          disabled={
            busy ||
            externalBusy ||
            editingChunkId !== undefined ||
            unresolvedCount > 0 ||
            !!saveResult
          }
          onClick={() => void save()}
        >
          {t("files.confirm.atomic.save")}
        </button>
        <button
          type="button"
          className="merge-primary-btn"
          disabled={
            busy ||
            externalBusy ||
            editingChunkId !== undefined ||
            (unresolvedCount > 0 && !saveResult?.resolveToken)
          }
          onClick={() => void saveAndResolve()}
        >
          {t("files.mark.resolved.and.verify")}
        </button>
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

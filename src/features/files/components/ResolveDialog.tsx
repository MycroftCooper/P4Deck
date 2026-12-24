import { t, tFor } from "../../../shared/i18n";
import { formatLocalTime } from "../../../shared/lib/localTime";
import { useEffect, useRef, useState } from "react";
import { backend } from "../../../infrastructure/backend";
import type {
  OperationLease,
  OperationSessionOwner,
} from "../../../shared/operationSession";
import { useOperationSession } from "../../../shared/operationSession";
import type {
  ManualMergeSaveResult,
  ManualMergeSession,
  ManualMergeValidation,
  ResolveConfirmation,
  ResolveConflictDetail,
  ResolvePreflight,
  ResolvePreflightRequest,
  ResolveSelection,
  ResolveStats,
  ResolveStatsRequest,
  ResolveStrategy,
  ResolveVersionStats,
  WorkflowResult,
  WorkspaceNode,
} from "../../../shared/contracts";
import { Dialog, DialogNotice } from "../../../app/dialogs/Dialog";
import { ManualMergeEditor } from "./ManualMergeEditor";
import { requestDesktopAttention } from "../../../app/notifications/notifications";
import { publishWorkflowResult } from "../../changelists/workflowRefresh";
import { useTokenExpiry } from "../../../shared/confirmation";
import {
  beginMergeIntent,
  lifecycleOf,
  lookupMergeReceipt,
  mergeRemaining,
  mergeResolveSucceeded,
  mergeUncertain,
  settleMergeIntent,
  unwrapMergeLegacy,
  type MergeResolveActionResultLike,
} from "../../actions/mergeResolveLifecycle";

type ExecutableStrategy = Exclude<ResolveStrategy, "mergePreview">;
type Phase = "idle" | "checking" | "ready" | "stale" | "running" | "failed";

/** A preflight that never answers must not leave the dialog stuck. */
export const RESOLVE_CHECK_TIMEOUT_MS = 30_000;

/** The inspection channel: one cancellable preflight at a time. */
const INSPECTION = "resolve-preflight";

type SessionOwner = OperationSessionOwner;

/**
 * Hands out the runner prefix for the next inspection and supersedes the
 * previous one. Nothing has reached the host yet, so superseding never asks for
 * a remote cancel (`cancelBackend: false`) — the dialog is the only canceller
 * and it must cancel exactly the ids it actually sent.
 */
function beginInspection(owner: SessionOwner): OperationLease {
  return owner.start(INSPECTION, { cancelBackend: false });
}

/** Mints a runner prefix for a call made inside an already-admitted review. */
function runnerPrefix(owner: SessionOwner): string {
  return owner.start(INSPECTION, { cancelBackend: false }).operationId;
}

/**
 * The review a late response belongs to. Any epoch that is not the channel's
 * current one means "connection, scope or dialog state changed", so a late
 * answer from a retired review cannot publish over the newer one.
 */
function reviewEpoch(owner: SessionOwner): number {
  return owner.epoch(INSPECTION);
}

function reviewIsCurrent(owner: SessionOwner, epoch: number): boolean {
  return epoch === owner.epoch(INSPECTION);
}

/** Retires a settled inspection; it must never be cancelled afterwards. */
function settleInspection(owner: SessionOwner, lease: OperationLease) {
  owner.finish(lease);
}

/**
 * Multi-step chains (resolve, manual merge) live inside one review: every step
 * re-reads the epoch before its next write, so a connection or scope change in
 * between stops the chain instead of publishing over it.
 */
function beginReview(owner: SessionOwner): number {
  return reviewEpoch(owner);
}

function executableStrategies(detail: ResolveConflictDetail) {
  return detail.availableStrategies.filter(
    (strategy): strategy is ExecutableStrategy => strategy !== "mergePreview",
  );
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  onTimeout?: () => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        onTimeout?.();
        reject(new Error(message));
      }, ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function pickConflictIndex(
  conflicts: ResolveConflictDetail[],
  previousIndex: number,
  resolvedPath?: string,
) {
  if (resolvedPath) {
    const at = conflicts.findIndex((item) => item.depotPath === resolvedPath);
    if (at >= 0) return at;
  }
  const after = conflicts.findIndex(
    (item, index) => index >= previousIndex && item.status === "unresolved",
  );
  if (after >= 0) return after;
  const first = conflicts.findIndex((item) => item.status === "unresolved");
  if (first >= 0) return first;
  return Math.min(previousIndex, Math.max(0, conflicts.length - 1));
}

const STRATEGIES: ExecutableStrategy[] = [
  "safe",
  "acceptYours",
  "acceptTheirs",
];
const RESOLVE_TYPES = [
  "content",
  "filetype",
  "branch",
  "move",
  "unknown",
] as const;
const RESOLVE_STATUSES = ["unresolved", "blocked", "unknown"] as const;

export function ResolveDialog({
  nodes,
  source,
  connectionKey,
  demo = false,
  zh,
  onDismiss,
  onOpenMergeWindow,
  check = (value) => backend.preflightResolve(value),
  execute = (value) => backend.confirmResolve(value),
  resolveStats = (request) => backend.resolveStats(request),
}: {
  nodes: WorkspaceNode[];
  source: HTMLElement | null;
  connectionKey: string;
  demo?: boolean;
  zh: boolean;
  onDismiss(): void;
  onOpenMergeWindow?(depotPath: string): void;
  check?(request: ResolvePreflightRequest): Promise<ResolvePreflight>;
  execute?(
    confirmation: ResolveConfirmation,
  ): Promise<WorkflowResult | unknown>;
  resolveStats?(request: ResolveStatsRequest): Promise<ResolveStats>;
}) {
  const [snapshot] = useState(() => ({
    nodes: [
      ...new Map(
        nodes.map((node) => [node.depotPath || node.absolutePath, { ...node }]),
      ).values(),
    ],
    connectionKey,
  }));
  const paths = snapshot.nodes.map(
    (node) => node.depotPath || node.absolutePath,
  );
  /**
   * A selection with already-resolved (not yet submitted) records and no
   * unresolved file must re-resolve with `p4 resolve -f`; mixed selections keep
   * the normal path because those files still have real unresolved conflicts.
   */
  const force =
    snapshot.nodes.some((node) => node.status?.resolve === "resolved") &&
    !snapshot.nodes.some((node) => node.status?.resolve === "unresolved");
  const [index, setIndex] = useState(0);
  const [phase, setPhase] = useState<Phase>("idle");
  const [preflight, setPreflight] = useState<ResolvePreflight>();
  const [result, setResult] = useState<WorkflowResult>();
  const [message, setMessage] = useState("");
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [externalBusy, setExternalBusy] = useState(false);
  const [inAppMergePath, setInAppMergePath] = useState<string>();
  const [statsByKey, setStatsByKey] = useState<
    Record<string, ResolveStats | null>
  >({});
  const session = useOperationSession();
  /** Prefix of the command chain running inside the current review (recovery). */
  const activeOperation = useRef<string | undefined>(undefined);
  const running = useRef(false);
  const statsInFlight = useRef(new Set<string>());
  const autoInspected = useRef(false);
  const initialUnresolved = useRef<number | undefined>(undefined);
  const staleConnection = snapshot.connectionKey !== connectionKey;
  const sourceChanged =
    JSON.stringify(
      [
        ...new Set(nodes.map((node) => node.depotPath || node.absolutePath)),
      ].sort(),
    ) !== JSON.stringify([...paths].sort());
  const invalidated = staleConnection || sourceChanged;
  const busy = phase === "checking" || phase === "running";
  const conflicts = preflight?.conflicts ?? [];
  const current = conflicts[index];
  const baseSource = current?.sources.find((item) => item.role === "base");
  const sourceVersion = current?.sources.find((item) => item.role === "theirs");
  const statsKey = current
    ? JSON.stringify([
        current.depotPath,
        baseSource?.revision ?? null,
        sourceVersion?.revision ?? null,
      ])
    : undefined;
  const stats = statsKey ? statsByKey[statsKey] : undefined;
  const safeAvailable =
    !!current &&
    current.status === "unresolved" &&
    executableStrategies(current).includes("safe");
  // `safe` in the preflight is only a capability. The actual decision needs the
  // measured three-way conflict count: 0 conflicts means P4's -am can merge.
  const autoMergeable = safeAvailable && stats?.conflicts === 0;
  const statsRequest: ResolveStatsRequest | undefined = current
    ? {
        depotPath: current.depotPath,
        baseDepotPath: baseSource?.depotPath,
        baseRevision: baseSource?.revision,
        sourceDepotPath: sourceVersion?.depotPath,
        sourceRevision: sourceVersion?.revision,
        targetPath: current.clientPath ?? current.depotPath,
        ...(force ? { force: true } : {}),
      }
    : undefined;
  const expired = !!preflight && preflight.expiresAt <= Date.now();
  const executeReady =
    !!preflight &&
    preflight.ready &&
    !!preflight.token &&
    !preflight.blockers.length &&
    !expired &&
    !busy &&
    !invalidated;

  /** Reject malformed payloads instead of letting a bad row crash the dialog. */
  function validatePreflight(value: unknown): ResolvePreflight {
    const p = value as ResolvePreflight | undefined;
    const fail = (reason: string): never => {
      throw new Error(
        tFor(
          zh ? "zh-CN" : "en-US",
          "files.invalid.resolve.preflight.payload",
          { p1: reason },
        ),
      );
    };
    if (!p || typeof p !== "object") fail(t("files.no.resolve.data.returned"));
    if (
      !p!.target ||
      p!.target.kind !== "resolve" ||
      !Array.isArray(p!.target.depotPaths)
    )
      fail(t("files.missing.resolve.target"));
    if (
      !Array.isArray(p!.conflicts) ||
      !Array.isArray(p!.blockers) ||
      !Array.isArray(p!.warnings)
    )
      fail(t("files.conflicts.blockers.are.not.arrays"));
    if (!Number.isFinite(p!.expiresAt)) fail(t("files.missing.expiry"));
    const expected = [...paths].sort();
    if (
      JSON.stringify([...p!.target.depotPaths].sort()) !==
      JSON.stringify(expected)
    )
      fail(t("files.target.scope.mismatch"));
    if (p!.ready && typeof p!.token !== "string")
      fail(t("files.ready.without.a.token"));
    const allowed = new Set(expected);
    const seen = new Set<string>();
    const normalized = p!.conflicts.map((raw: unknown) => {
      const conflict = raw as Partial<ResolveConflictDetail> | undefined;
      if (
        !conflict ||
        typeof conflict !== "object" ||
        typeof conflict.depotPath !== "string" ||
        !conflict.depotPath
      )
        fail(t("files.conflict.without.depotpath"));
      const depotPath = conflict!.depotPath!;
      if (seen.has(depotPath))
        fail(
          tFor(zh ? "zh-CN" : "en-US", "files.duplicate.conflict", {
            p1: depotPath,
          }),
        );
      seen.add(depotPath);
      if (!allowed.has(depotPath))
        fail(
          tFor(zh ? "zh-CN" : "en-US", "files.conflict.outside.scope", {
            p1: depotPath,
          }),
        );
      const sources = Array.isArray(conflict!.sources)
        ? conflict!.sources.filter((item) => !!item && typeof item === "object")
        : [];
      const strategies = Array.isArray(conflict!.availableStrategies)
        ? conflict!.availableStrategies.filter(
            (item): item is ResolveStrategy =>
              typeof item === "string" &&
              (STRATEGIES as string[]).concat("mergePreview").includes(item),
          )
        : [];
      const preview = Array.isArray(conflict!.preview)
        ? conflict!.preview.filter(
            (line): line is string => typeof line === "string",
          )
        : [];
      return {
        ...conflict,
        depotPath: conflict!.depotPath,
        status: RESOLVE_STATUSES.includes(
          conflict!.status as (typeof RESOLVE_STATUSES)[number],
        )
          ? (conflict!.status as ResolveConflictDetail["status"])
          : ("unknown" as const),
        conflictType: RESOLVE_TYPES.includes(
          conflict!.conflictType as (typeof RESOLVE_TYPES)[number],
        )
          ? (conflict!.conflictType as ResolveConflictDetail["conflictType"])
          : ("unknown" as const),
        availableStrategies: strategies,
        sources,
        preview,
      } as ResolveConflictDetail;
    });
    // Resolved files disappear from the next inspection; the target scope may
    // legitimately contain more paths than the still-unresolved conflicts.
    return { ...p!, conflicts: normalized };
  }

  async function inspect(selection?: {
    previousIndex?: number;
    resolvedPath?: string;
    advance?: boolean;
    initial?: boolean;
  }): Promise<boolean> {
    if (running.current || invalidated || !paths.length) return false;
    // Starting the lease supersedes the previous inspection. The `epoch` below
    // is this inspection's review: any later invalidation makes it stale.
    const lease = beginInspection(session);
    const epoch = lease.epoch;
    running.current = true;
    const previousIndex = selection?.previousIndex ?? index;
    const operationId = lease.operationId;
    activeOperation.current = operationId;
    setPhase("checking");
    setMessage("");
    setResult(undefined);

    try {
      const value = await withTimeout(
        // The host names the runner children after this id, so cancelling the
        // exact operation reaches the inspection commands while they run.
        check({ depotPaths: paths, force, operationId }),
        RESOLVE_CHECK_TIMEOUT_MS,
        t("files.conflict.inspection.timed.out.after.30"),
        () => {
          // The dialog cannot cancel its own inspect: it never passes an abort
          // signal as the runner prefix, but a timed-out inspection must still
          // release the host runner, so the id is cancelled exactly once here.
          activeOperation.current = undefined;
          void backend.cancelOperation(operationId).catch(() => undefined);
        },
      );
      if (!reviewIsCurrent(session, epoch)) return false;
      const next = validatePreflight(value);
      setPreflight(next);
      if (initialUnresolved.current === undefined)
        initialUnresolved.current = next.conflicts.filter(
          (item) => item.status === "unresolved",
        ).length;
      if (
        !selection?.initial &&
        (initialUnresolved.current ?? 0) > 0 &&
        next.conflicts.length === 0 &&
        next.blockers.length === 0
      ) {
        onDismiss();
        return true;
      }
      setChecked((previous) => {
        const unresolved = next.conflicts
          .filter((item) => item.status === "unresolved")
          .map((item) => item.depotPath);
        const kept = unresolved.filter((path) => previous.has(path));
        return new Set(kept.length ? kept : unresolved.slice(0, 1));
      });
      setIndex(
        selection?.initial
          ? 0
          : selection?.resolvedPath || selection?.advance
            ? pickConflictIndex(
                next.conflicts,
                previousIndex,
                selection.resolvedPath,
              )
            : Math.min(previousIndex, Math.max(0, next.conflicts.length - 1)),
      );
      // Opening a clean file asks for nothing: no conflict and no blocker means
      // there is no attention to request.
      if (next.conflicts.length || next.blockers.length)
        requestDesktopAttention({
          key: `resolve-preflight:${next.contentDigest}`,
          title: t("files.resolve.awaits.attention"),
          body: next.blockers.length
            ? tFor(
                zh ? "zh-CN" : "en-US",
                "files.resolve.blocker.s.need.review",
                { p1: next.blockers.length },
              )
            : tFor(
                zh ? "zh-CN" : "en-US",
                "files.conflict.s.await.a.strategy",
                {
                  p1: next.conflicts.filter(
                    (item) => item.status === "unresolved",
                  ).length,
                },
              ),
          kind: "attention",
        });
      setPhase("ready");
      return true;
    } catch (cause) {
      if (reviewIsCurrent(session, epoch)) {
        setPreflight(undefined);
        setMessage(cause instanceof Error ? cause.message : String(cause));
        setPhase("failed");
      }
      return false;
    } finally {
      if (activeOperation.current === operationId)
        activeOperation.current = undefined;
      running.current = false;
      // A settled inspection retires its lease; the review it established
      // survives until the next inspect or an invalidation supersedes it.
      settleInspection(session, lease);
    }
  }

  async function recoverMergeUnknown(
    operationId: string,
    review: number,
    currentResult?: MergeResolveActionResultLike,
  ) {
    const stillCurrent = () => reviewIsCurrent(session, review);
    // Same-operationId lookup only: never a fresh retry id, never an automatic re-execution.
    if (!mergeUncertain(currentResult) && currentResult) return false;
    try {
      const connection = await backend.companySubmitConnectionSnapshot();
      if (!stillCurrent()) return false;
      const found = await lookupMergeReceipt(operationId, connection);
      if (!stillCurrent()) return false;
      if (found.kind !== "found" || found.receipt.state !== "settled")
        return false;
      const recovered = found.receipt.result;
      if (!recovered) return false;
      const legacy = unwrapMergeLegacy<WorkflowResult>(recovered);
      if (mergeResolveSucceeded(recovered)) {
        if (legacy) setResult(legacy);
        setMessage(recovered.message);
        return true;
      }
      const remaining = mergeRemaining(recovered);
      if (remaining.length)
        setMessage(
          `${recovered.message} · ${t("files.still.unresolved.unproven")}: ${remaining.map((file) => file.depotPath).join(", ")}`,
        );
    } catch {
      /* A failed lookup is not permission to retry the write. */
    }
    return false;
  }

  /** Execute one confirmation immediately, then re-inspect the whole scope. */
  async function resolve(
    resolutions: ResolveSelection[],
    options: {
      label: string;
      previousIndex: number;
      resolvedPath?: string;
      advance?: boolean;
    },
  ) {
    if (!executeReady || !preflight?.token || !resolutions.length) return;
    // The admitted review: a later invalidation retires it, and every step of
    // this chain stops writing before it can start another write.
    const review = beginReview(session);
    const stillCurrent = () => reviewIsCurrent(session, review);
    running.current = true;
    setPhase("running");
    setMessage("");
    setResult(undefined);

    const operationId = runnerPrefix(session);
    beginMergeIntent({
      kind: "resolve",
      operationId,
      targetKey: connectionKey,
    });
    const fail = async (
      detail: string,
      attentionBody: string,
      recovered?: MergeResolveActionResultLike,
    ): Promise<void> => {
      settleMergeIntent(operationId);
      running.current = false;
      // A superseded attempt must not repaint the dialog: the invalidated effect
      // has already published the "connection or scope changed" state.
      if (!stillCurrent()) return;
      setPreflight(undefined);
      setMessage(detail);
      setPhase("failed");
      requestDesktopAttention({
        key: `resolve-result:${operationId}`,
        title: t("files.resolve.needs.attention"),
        body: attentionBody,
        kind: "failure",
      });
      const recoveredOk = await recoverMergeUnknown(
        operationId,
        review,
        recovered,
      );
      if (!stillCurrent()) return;
      if (!recoveredOk) return;
      if (recoveredOk && preflight) {
        const legacy = unwrapMergeLegacy<WorkflowResult>(recovered);
        if (legacy) {
          await publishWorkflowResult(legacy, preflight.target, connectionKey);
          if (!stillCurrent()) return;
        }
      }
      const checked = await inspect({
        previousIndex: options.previousIndex,
        resolvedPath: options.resolvedPath,
      });
      if (!checked) {
        // The inspection reported its own failure; restore the operation detail
        // unless this chain was invalidated while the inspection ran.
        if (stillCurrent()) setMessage(detail);
        return;
      }
      setMessage(t("files.resolved.per.durable.receipt"));
    };
    try {
      const raw: unknown = await execute({
        token: preflight.token,
        target: preflight.target,
        resolutions,
        operationId,
      } as never);
      if (!stillCurrent()) return;
      const lifecycle = lifecycleOf(raw);
      const legacy =
        unwrapMergeLegacy<WorkflowResult>(raw) ?? (raw as WorkflowResult);
      if (lifecycle && lifecycle.state !== "legacy") {
        // Intent-only boundary: success may only come from committed per-file facts.
        if (!mergeResolveSucceeded(lifecycle)) {
          settleMergeIntent(operationId);
          setResult(legacy);
          const remaining = mergeRemaining(lifecycle);
          await fail(
            `${lifecycle.message}${
              remaining.length
                ? ` · ${t("files.still.unresolved.unproven")}: ${remaining.map((file) => file.depotPath).join(", ")}`
                : ""
            }`,
            lifecycle.message,
            lifecycle,
          );
          return;
        }
        settleMergeIntent(operationId);
        running.current = false;
        if (legacy) {
          await publishWorkflowResult(legacy, preflight.target, connectionKey);
          if (!stillCurrent()) return;
        }
        const done = `${options.label}: ${lifecycle.message}`;
        const checked = await inspect({
          previousIndex: options.previousIndex,
          resolvedPath: options.resolvedPath,
          advance: options.advance,
        });
        if (checked) setMessage(done);
        return;
      }
      // Legacy payload (mock / pre-S4c host).
      if (!legacy || !Array.isArray(legacy.files)) {
        await fail(
          t("files.resolve.returned.an.unknown.result"),
          t("files.resolve.returned.an.unknown.result"),
        );
        return;
      }
      setResult(legacy);
      await publishWorkflowResult(legacy, preflight.target, connectionKey);
      // The publish is the last await before the legacy branch re-inspects; a
      // context change while it ran must not start another resolve -n.
      if (!stillCurrent()) return;
      const succeeded =
        legacy.outcome === "succeeded" &&
        legacy.files.length === resolutions.length &&
        legacy.files.every((file) => file.state === "succeeded");
      if (!succeeded) {
        await fail(legacy.message, legacy.message);
        return;
      }
      settleMergeIntent(operationId);
      running.current = false;
      const done = `${options.label}: ${legacy.message}`;
      const checked = await inspect({
        previousIndex: options.previousIndex,
        resolvedPath: options.resolvedPath,
        advance: options.advance,
      });
      if (checked) setMessage(done);
    } catch (cause) {
      settleMergeIntent(operationId);
      if (!stillCurrent()) return;
      running.current = false;
      await fail(
        cause instanceof Error ? cause.message : String(cause),
        String(cause),
      );
    } finally {
      running.current = false;
    }
  }

  // Closing the dialog retires the review; an inspection nobody reads must not
  // keep a P4 child process alive. The owner also cancels every lease on
  // unmount, so only the id this dialog actually sent needs withdrawing here.
  useEffect(
    () => () => {
      if (!activeOperation.current) return;
      void backend
        .cancelOperation(activeOperation.current)
        .catch(() => undefined);
      activeOperation.current = undefined;
    },
    [],
  );
  useEffect(() => {
    if (!invalidated) return;
    // Retires the review: the cancelled inspection and any chain running
    // inside it can no longer publish.
    session.invalidate(INSPECTION);
    running.current = false;
    if (activeOperation.current) {
      void backend
        .cancelOperation(activeOperation.current)
        .catch(() => undefined);
      activeOperation.current = undefined;
    }
    setPreflight(undefined);

    setMessage(t("files.connection.or.resolve.scope.changed.inspect"));
    setPhase("stale");
  }, [invalidated, session]);
  useTokenExpiry(phase === "ready" ? preflight?.expiresAt : undefined, () => {
    setPhase("stale");
  });
  // P4V opens with the file list loaded; inspect once on mount.
  useEffect(() => {
    if (autoInspected.current || preflight || invalidated || !paths.length)
      return;
    autoInspected.current = true;
    void inspect({ initial: true });
    // React StrictMode mounts effects twice in development. The first cleanup
    // invalidates the first inspection; reset the latch so the second mount
    // starts a fresh request instead of leaving the dialog stuck in "checking".
    return () => {
      autoInspected.current = false;
      // Supersedes the first inspection so its answer cannot land after the
      // remount. It holds no lease of its own: the owner retires the channel on
      // the unmount that follows.
      session.invalidate(INSPECTION);
      running.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Read-only per-file detail for the version panes. Results are cached by
  // depotPath + base/source revisions; a late response for another file only
  // fills its own cache entry and never replaces the current pane.
  useEffect(() => {
    if (!current || !statsKey || !statsRequest) return;
    if (statsByKey[statsKey] !== undefined) return;
    if (statsInFlight.current.has(statsKey)) return;
    statsInFlight.current.add(statsKey);
    const key = statsKey;
    let cancelled = false;
    resolveStats(statsRequest)
      .then((value) => {
        if (cancelled) return;
        setStatsByKey((previous) => ({ ...previous, [key]: value }));
      })
      .catch(() => {
        if (cancelled) return;
        // Failure keeps the "not returned / pending" placeholders and does not
        // block the dialog; cache the miss so switching back does not loop.
        setStatsByKey((previous) => ({ ...previous, [key]: null }));
      })
      .finally(() => {
        statsInFlight.current.delete(key);
      });
    return () => {
      // Switching files or unmounting ignores this file's late response.
      cancelled = true;
      statsInFlight.current.delete(key);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statsKey]);

  const select = (next: number) => {
    setIndex(next);
    setInAppMergePath(undefined);

    setMessage("");
  };
  const blockedReason = (conflict: ResolveConflictDetail | undefined) => {
    if (!conflict) return t("files.no.file.to.resolve");
    if (conflict.status === "blocked") return t("files.blocked.by.backend");
    if (conflict.status === "unknown") return t("files.conflict.state.unknown");
    if (!executableStrategies(conflict).length)
      return t("files.no.executable.strategy");
    return undefined;
  };
  const canManual =
    !demo &&
    !!current &&
    current.status === "unresolved" &&
    current.conflictType === "content" &&
    !busy &&
    !invalidated;

  const unresolvedConflicts = conflicts.filter(
    (conflict) => conflict.status === "unresolved",
  );
  const resolvedCount = Math.max(
    0,
    (initialUnresolved.current ?? unresolvedConflicts.length) -
      unresolvedConflicts.length,
  );
  const allChecked =
    unresolvedConflicts.length > 0 &&
    unresolvedConflicts.every((conflict) => checked.has(conflict.depotPath));
  const toggleChecked = (depotPath: string) => {
    setChecked((previous) => {
      const next = new Set(previous);
      if (next.has(depotPath)) next.delete(depotPath);
      else next.add(depotPath);
      return next;
    });
  };
  const toggleAll = () =>
    setChecked(
      allChecked
        ? new Set()
        : new Set(unresolvedConflicts.map((conflict) => conflict.depotPath)),
    );
  const actionReason = (strategy: ExecutableStrategy) => {
    const blocked = blockedReason(current);
    if (blocked) return blocked;
    if (!current) return t("files.no.current.file");
    if (!executeReady) return t("files.execution.is.unavailable");
    if (!executableStrategies(current).includes(strategy))
      return t("files.strategy.not.approved");
    return undefined;
  };
  const canRun = (strategy: ExecutableStrategy) => !actionReason(strategy);
  const resolveCurrent = (strategy: ExecutableStrategy) => {
    if (!current || !canRun(strategy)) return;
    void resolve([{ depotPath: current.depotPath, strategy }], {
      label:
        strategy === "safe"
          ? t("files.accept.auto.merge")
          : strategy === "acceptTheirs"
            ? t("files.keep.source")
            : t("files.keep.local"),
      previousIndex: index,
      resolvedPath: current.depotPath,
    });
  };

  async function openP4Merge() {
    if (!current || externalBusy || busy) return;
    // The whole external-merge chain belongs to this dialog session: once the
    // connection or scope changes, no later step may publish result or copy.
    const review = beginReview(session);
    const stillCurrent = () => reviewIsCurrent(session, review);
    setExternalBusy(true);
    setMessage("");
    try {
      const opened = await backend.openManualMerge({
        depotPath: current.depotPath,
        operationId: runnerPrefix(session),
      });
      if (!stillCurrent()) return;
      const merge = unwrapMergeLegacy<ManualMergeSession>(opened);
      if (!merge) throw new Error(t("files.unable.to.open.merge.session"));
      const external = await backend.runExternalMerge({
        sessionId: merge.sessionId,
        result: merge.result,
        operationId: runnerPrefix(session),
      });
      if (!stillCurrent()) return;
      if (external.status === "notInstalled")
        throw new Error(external.reason ?? t("files.p4merge.is.not.installed"));
      if (external.status === "cancelled" || external.status === "timeout")
        throw new Error(
          external.reason ?? t("files.p4merge.was.cancelled.or.timed"),
        );
      if (external.status !== "completed" && external.status !== "unchanged")
        throw new Error(external.reason ?? t("files.p4merge.failed"));
      const merged =
        external.status === "completed"
          ? (external.result ?? merge.result)
          : merge.result;
      const validatedRaw = await backend.validateManualMerge({
        sessionId: merge.sessionId,
        result: merged,
        operationId: runnerPrefix(session),
      });
      if (!stillCurrent()) return;
      const validation = unwrapMergeLegacy<ManualMergeValidation>(validatedRaw);
      if (!validation?.valid || !validation.token)
        throw new Error(
          validation?.message ??
            t("files.the.p4merge.result.still.has.unresolved"),
        );
      const savedRaw = await backend.confirmManualMergeSave({
        token: validation.token,
        sessionId: merge.sessionId,
        resultDigest: validation.resultDigest,
        operationId: runnerPrefix(session),
      });
      if (!stillCurrent()) return;
      const saved = unwrapMergeLegacy<ManualMergeSaveResult>(savedRaw);
      if (!saved?.resolveToken)
        throw new Error(
          saved?.message ?? t("files.saving.the.merge.result.failed"),
        );
      const resolvedRaw = await backend.confirmManualMergeResolve({
        token: saved.resolveToken,
        sessionId: merge.sessionId,
        resultDigest: saved.resultDigest,
        acknowledge: true,
        operationId: runnerPrefix(session),
      });
      if (!stillCurrent()) return;
      const resolved =
        unwrapMergeLegacy<WorkflowResult>(resolvedRaw) ??
        (resolvedRaw as WorkflowResult);
      if (resolved.outcome !== "succeeded") throw new Error(resolved.message);
      setResult(resolved);
      setMessage(resolved.message);
      if (preflight) {
        await publishWorkflowResult(resolved, preflight.target, connectionKey);
        if (!stillCurrent()) return;
      }
      const checked = await inspect({
        previousIndex: index,
        resolvedPath: current.depotPath,
      });
      if (checked)
        setMessage(t("files.p4merge.merge.completed") + " " + resolved.message);
    } catch (cause) {
      if (!stillCurrent()) return;
      setMessage(cause instanceof Error ? cause.message : String(cause));
      setPhase("failed");
    } finally {
      setExternalBusy(false);
    }
  }

  const statsBase = stats?.base;
  const statsSource = stats?.source;
  const statsTarget = stats?.target;
  const conflictBlocks = stats?.conflicts;
  const versionIdentity = (
    value: ResolveVersionStats | undefined,
    fallbackRevision?: number,
  ) => {
    const revision = value?.revision ?? fallbackRevision;
    const parts: string[] = [];
    if (revision !== undefined) parts.push(`#${revision}`);
    if (value?.change !== undefined) parts.push(`CL ${value.change}`);
    return parts.length ? parts.join(" · ") : t("files.not.returned");
  };
  const localTime = (value?: string) => {
    if (!value) return t("files.not.returned");
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime())
      ? value
      : formatLocalTime(parsed.getTime(), zh ? "zh-CN" : "en-US");
  };
  const versionMeta = (value: ResolveVersionStats | undefined) =>
    `${t("files.user")}: ${value?.user ?? t("files.not.returned")} · ${t("files.time")}: ${localTime(value?.time)}`;
  const pathDetails = (value?: string, summaryLabel?: string) => {
    if (!value)
      return (
        <strong className="resolve-version-path">
          {t("files.not.returned")}
        </strong>
      );
    return (
      <details className="resolve-path">
        <summary title={value}>{summaryLabel ?? t("files.path")}</summary>
        <p>{value}</p>
      </details>
    );
  };
  const diffBlocksText = (value?: number) =>
    value === undefined
      ? t("files.diff.blocks.vs.base.pending")
      : tFor(zh ? "zh-CN" : "en-US", "files.diff.blocks.vs.base", {
          p1: value,
        });
  const targetBaseRevision = statsTarget?.baseRevision ?? baseSource?.revision;
  const mergedBefore =
    conflictBlocks === undefined
      ? t("files.pending")
      : tFor(zh ? "zh-CN" : "en-US", "files.conflict.block.s", {
          p1: conflictBlocks,
        });
  const mergedAfter =
    conflictBlocks === undefined && !autoMergeable
      ? t("files.pending")
      : tFor(zh ? "zh-CN" : "en-US", "files.conflict.block.s.2", {
          p1: autoMergeable ? 0 : (conflictBlocks ?? 0),
        });

  return (
    <Dialog
      title={t("files.resolve.files")}
      description={
        preflight
          ? tFor(zh ? "zh-CN" : "en-US", "files.pending.resolved", {
              p1: unresolvedConflicts.length,
              p2: resolvedCount,
            })
          : t("files.reading.conflicts")
      }
      source={source}
      zh={zh}
      busy={busy}
      footer={null}
      hideFooter
      onRequestClose={onDismiss}
    >
      <div className="resolve-p4v">
        {demo && (
          <DialogNotice>{t("files.browser.unknown.conflicts")}</DialogNotice>
        )}
        {force && (
          <DialogNotice>
            {t("files.re.resolve.resolves.again.on.top")}
          </DialogNotice>
        )}
        <div className="resolve-merge">
          <aside className="resolve-sidebar">
            <div className="resolve-sidebar-head">
              <strong>{t("files.files.2")}</strong>
              <label>
                <input
                  type="checkbox"
                  checked={allChecked}
                  disabled={busy || !unresolvedConflicts.length}
                  onChange={toggleAll}
                />
                {t("files.select.all")}
              </label>
            </div>
            <div className="resolve-list" role="list">
              {conflicts.map((conflict, conflictIndex) => {
                const name =
                  conflict.clientPath?.split(/[\\/]/).pop() ??
                  conflict.depotPath.split("/").pop() ??
                  conflict.depotPath;
                const safe =
                  conflict.status === "unresolved" &&
                  executableStrategies(conflict).includes("safe");
                const auto = conflictIndex === index && autoMergeable;
                const autoLabel = auto
                  ? t("files.auto.mergeable")
                  : safe
                    ? t("files.check.conflict.blocks")
                    : t("files.manual");
                return (
                  <div
                    key={conflict.depotPath}
                    role="listitem"
                    className={
                      "resolve-list-item" +
                      (conflictIndex === index ? " is-current" : "")
                    }
                  >
                    <input
                      type="checkbox"
                      checked={checked.has(conflict.depotPath)}
                      disabled={busy || conflict.status !== "unresolved"}
                      onChange={() => toggleChecked(conflict.depotPath)}
                      aria-label={tFor(zh ? "zh-CN" : "en-US", "files.select", {
                        p1: name,
                      })}
                    />
                    <button
                      type="button"
                      className="resolve-list-copy"
                      onClick={() => select(conflictIndex)}
                      disabled={busy}
                    >
                      <strong>{name}</strong>
                      <em className={auto ? "auto" : "manual"}>{autoLabel}</em>
                    </button>
                  </div>
                );
              })}
              {!conflicts.length && (
                <p className="resolve-list-empty">
                  {phase === "checking"
                    ? t("files.reading.conflicts")
                    : t("files.no.conflicts")}
                </p>
              )}
            </div>
          </aside>
          <div className="resolve-preview">
            {current && inAppMergePath === current.depotPath ? (
              <ManualMergeEditor
                depotPath={current.depotPath}
                connectionKey={connectionKey}
                zh={zh}
                onBack={() => setInAppMergePath(undefined)}
                onFinished={(resolved) => {
                  setInAppMergePath(undefined);
                  setResult(resolved);
                  setMessage(resolved.message);
                  void inspect({
                    previousIndex: index,
                    resolvedPath: current.depotPath,
                  });
                }}
              />
            ) : current ? (
              <>
                <header className="resolve-preview-head">
                  <h3>
                    {current.clientPath?.split(/[\\/]/).pop() ??
                      current.depotPath.split("/").pop() ??
                      current.depotPath}
                  </h3>
                  {pathDetails(
                    current.clientPath ?? current.depotPath,
                    t("files.path"),
                  )}
                </header>
                <div className="resolve-base-card">
                  <span>{t("files.base")}</span>
                  {pathDetails(statsBase?.depotPath ?? baseSource?.depotPath)}
                  <small>
                    {versionIdentity(statsBase, baseSource?.revision)}
                  </small>
                  <small>
                    {statsBase?.description ||
                      baseSource?.description ||
                      t("files.base.revision")}
                  </small>
                  <small className="resolve-version-meta">
                    {versionMeta(statsBase)}
                  </small>
                </div>
                <div className="resolve-source-grid">
                  <section className="resolve-version-card is-source">
                    <span>{t("files.source.depot.2")}</span>
                    {pathDetails(
                      statsSource?.depotPath ?? sourceVersion?.depotPath,
                    )}
                    <small>
                      {versionIdentity(statsSource, sourceVersion?.revision)}
                    </small>
                    <small>
                      {statsSource?.description ||
                        sourceVersion?.description ||
                        t("files.incoming.revision")}
                    </small>
                    <em>{diffBlocksText(statsSource?.diffBlocks)}</em>
                  </section>
                  <section className="resolve-version-card is-target">
                    <span>{t("files.target.local.2")}</span>
                    {pathDetails(
                      statsTarget?.path ??
                        current.clientPath ??
                        current.depotPath,
                    )}
                    <small>
                      {tFor(
                        zh ? "zh-CN" : "en-US",
                        "files.workspace.modification.based",
                        { p1: targetBaseRevision ?? "—" },
                      )}
                    </small>
                    <em>{diffBlocksText(statsTarget?.diffBlocks)}</em>
                  </section>
                </div>
                <div className="resolve-merged-card">
                  <div className="resolve-merge-head">
                    <strong>{t("files.merge")}</strong>
                    <span>
                      {autoMergeable
                        ? t("files.no.remaining.conflicts")
                        : conflictBlocks !== undefined
                          ? t("files.conflicts.remain")
                          : t("files.conflicts.pending")}
                    </span>
                  </div>
                  <div className="resolve-merge-stats">
                    <div>
                      <span>{t("files.before.auto.merge")}</span>
                      <strong>{mergedBefore}</strong>
                    </div>
                    <span className="resolve-merge-arrow">→</span>
                    <div>
                      <span>{t("files.after.auto.merge")}</span>
                      <strong>{mergedAfter}</strong>
                    </div>
                  </div>
                  <p>
                    {autoMergeable
                      ? t("files.conflict.blocks.were.auto.resolved.accept")
                      : t("files.chooseSideOrMergeTool")}
                  </p>
                </div>
                <div className="resolve-action-row">
                  <div>
                    <strong>{t("files.keep.both.changes")}</strong>
                    <p>{t("files.accept.the.auto.merged.result")}</p>
                  </div>
                  <button
                    className="primary"
                    disabled={!autoMergeable}
                    title={
                      !safeAvailable
                        ? t("files.auto.not.offered")
                        : conflictBlocks === undefined
                          ? t("files.measuring.conflict.blocks.please.wait")
                          : conflictBlocks > 0
                            ? t(
                                "files.conflict.blocks.remain.auto.merge.cannot",
                              )
                            : undefined
                    }
                    onClick={() => resolveCurrent("safe")}
                  >
                    {t("files.accept.auto.merge")}
                  </button>
                </div>
                <div className="resolve-action-row">
                  <div>
                    <strong>{t("files.keep.source.only")}</strong>
                    <p>{t("files.replace.local.with.source.discard.local")}</p>
                  </div>
                  <button
                    className="secondary"
                    disabled={!canRun("acceptTheirs")}
                    title={actionReason("acceptTheirs")}
                    onClick={() => resolveCurrent("acceptTheirs")}
                  >
                    {t("files.keep.source")}
                  </button>
                </div>
                <div className="resolve-action-row">
                  <div>
                    <strong>{t("files.keep.local.only")}</strong>
                    <p>{t("files.keep.local.content.discard.source.only")}</p>
                  </div>
                  <button
                    className="secondary"
                    disabled={!canRun("acceptYours")}
                    title={actionReason("acceptYours")}
                    onClick={() => resolveCurrent("acceptYours")}
                  >
                    {t("files.keep.local")}
                  </button>
                </div>
                <div className="resolve-action-row">
                  <div>
                    <strong>{t("files.manual.merge")}</strong>
                    <p>{t("files.inspect.each.location")}</p>
                  </div>
                  <div className="resolve-action-buttons">
                    <button
                      className="primary"
                      disabled={!canManual || externalBusy}
                      onClick={() => {
                        if (onOpenMergeWindow) {
                          onOpenMergeWindow(current.depotPath);
                          onDismiss();
                        } else {
                          setInAppMergePath(current.depotPath);
                        }
                      }}
                    >
                      {t("files.open.in.app.merge")}
                    </button>
                    <button
                      className="secondary"
                      disabled={!canManual || externalBusy}
                      onClick={() => void openP4Merge()}
                    >
                      {externalBusy
                        ? t("files.opening.p4merge")
                        : t("files.open.p4merge")}
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <div className="resolve-preview-empty">
                {phase === "checking" ? (
                  t("files.reading.conflicts")
                ) : (
                  <>
                    <strong>{t("files.no.conflicts")}</strong>
                    <small>
                      {t("files.no.unresolved.conflicts.in.the.selected")}
                    </small>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
        {result && phase !== "running" && (
          <>
            {result.outcome !== "succeeded" && (
              <DialogNotice error>
                {t("files.outcome")}
                {result.outcome}
                {result.failure ? " · " + result.failure : ""} ·{" "}
                {result.refresh.reason}
              </DialogNotice>
            )}
            {!!result.operationIds.length && (
              <p className="workflow-context">
                {t("files.operations")} {result.operationIds.join(", ")}
                {result.logReference
                  ? " · " + t("files.log") + " " + result.logReference
                  : ""}
              </p>
            )}
            {result.files.map((file) => (
              <DialogNotice
                key={file.depotPath}
                error={file.state !== "succeeded"}
              >
                {file.state} · {file.depotPath} · {file.message}
              </DialogNotice>
            ))}
          </>
        )}
        {phase === "running" && (
          <DialogNotice>
            {t("files.resolving.the.current.selection.the.full")}
          </DialogNotice>
        )}
        {message && phase !== "running" && (phase === "failed" || !result) && (
          <DialogNotice error={phase === "failed"}>{message}</DialogNotice>
        )}
      </div>
    </Dialog>
  );
}

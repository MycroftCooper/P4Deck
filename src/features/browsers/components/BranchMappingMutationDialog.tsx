import { t } from "../../../shared/i18n";
import { ResizeHeader } from "../../../app/context-menu/ResizeHeader";
import { useUnsavedEditor } from "../../../app/closeGuard";
import { useColumnWidths } from "../../../app/context-menu/useColumnWidths";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogNotice } from "../../../app/dialogs/Dialog";
import { PreflightStatus } from "../../../app/dialogs/PreflightStatus";
import { backend } from "../../../infrastructure/backend";
import type { ConnectionSnapshot } from "../../companySubmit/model";
import {
  lookupBranchMappingAction,
  validBranchMappingReceipt,
  type BranchMappingActionLookup,
} from "../../actions/workflowReceipt";
import {
  branchConnectionMatchesTarget,
  branchObservedSummary,
  unknownBranchMutationResult,
} from "../mutationLifecycle";
import type {
  BranchMappingDetail,
  BranchMappingDraft,
  BranchMutationMode,
  BranchMutationPreflight,
  BranchMutationResult,
  BranchViewLine,
  RuntimeInfo,
} from "../../../shared/contracts";
import { useOperationSession } from "../../../shared/operationSession";
import { validateBranchDraft, validateBranchView } from "../branchMappingModel";

type Phase = "edit" | "running" | "result";

const blankLine = (): BranchViewLine => ({
  modifier: "map",
  source: "",
  target: "",
});

function initialDraft(
  mode: BranchMutationMode,
  detail: BranchMappingDetail | undefined,
  owner: string,
): BranchMappingDraft | undefined {
  if (mode === "delete") return undefined;
  if (mode === "edit" && detail)
    return {
      name: detail.name,
      owner: detail.owner,
      description: detail.description,
      locked: detail.locked,
      view: detail.view.map((line) => ({ ...line })),
    };
  return {
    name: "",
    owner,
    description: "",
    locked: false,
    view: [blankLine()],
  };
}

export function BranchMappingMutationDialog({
  mode,
  detail,
  runtime,
  connectionKey,
  source,
  zh,
  onDismiss: dismissCallback,
  onResult,
  connection: connectionProvider,
  lookup: lookupReceipt,
}: {
  mode: BranchMutationMode;
  detail?: BranchMappingDetail;
  runtime: RuntimeInfo;
  connectionKey: string;
  source: HTMLElement | null;
  zh: boolean;
  onDismiss(): void;
  onResult(result: BranchMutationResult, selectedName?: string): void;
  /** Exact dispatching connection snapshot; captured once per confirm. */
  connection?(): Promise<ConnectionSnapshot>;
  /** Durable receipt recovery by the SAME operationId. */
  lookup?(request: {
    operationId: string;
    connection: ConnectionSnapshot;
  }): Promise<BranchMappingActionLookup>;
}) {
  const tableColumns = useColumnWidths(
    [30, 92, 240, 240, 100],
    [30, 80, 150, 150, 90],
    { id: "branch-view-editor", gutter: 48 },
  );
  const [draft, setDraft] = useState(() =>
    initialDraft(mode, detail, runtime.context.user),
  );
  const [savedDraft, setSavedDraft] = useState(() => JSON.stringify(draft));
  const clearUnsaved = useUnsavedEditor(
    JSON.stringify(draft) !== savedDraft ? "dirty" : "clean",
    connectionKey,
  );
  const onDismiss = () => {
    clearUnsaved();
    dismissCallback();
  };
  const [phase, setPhase] = useState<Phase>("edit");
  const [preflight, setPreflight] = useState<BranchMutationPreflight>();
  const [result, setResult] = useState<BranchMutationResult>();
  const [error, setError] = useState("");
  const session = useOperationSession();
  // Latest operation id, so explicit cancel can withdraw the host operation.
  const activeOperation = useRef<string | undefined>(undefined);
  const name = mode === "create" ? (draft?.name ?? "") : (detail?.name ?? "");
  const draftIssues = useMemo(
    () => (draft ? validateBranchDraft(draft) : []),
    [draft],
  );
  const lineIssues = useMemo(
    () => (draft ? validateBranchView(draft.view) : []),
    [draft],
  );
  const lineIssueMap = useMemo(
    () => new Map(lineIssues.map((issue) => [issue.index, issue.messages])),
    [lineIssues],
  );
  const editingBlocked = mode === "edit" && detail?.editable !== true;

  useEffect(() => {
    // A connection change withdraws any in-flight lease and drops its review.
    session.invalidate("preflight");
    session.invalidate("dispatch");
    activeOperation.current = undefined;
    setError("");
    setPreflight(undefined);
    setResult(undefined);
    setPhase("edit");
  }, [connectionKey, session]);

  const updateLine = (index: number, value: BranchViewLine) => {
    setPreflight(undefined);
    setDraft((current) =>
      current
        ? {
            ...current,
            view: current.view.map((line, row) =>
              row === index ? value : line,
            ),
          }
        : current,
    );
  };

  const moveLine = (index: number, delta: -1 | 1) => {
    setPreflight(undefined);
    setDraft((current) => {
      if (!current) return current;
      const target = index + delta;
      if (target < 0 || target >= current.view.length) return current;
      const view = [...current.view];
      [view[index], view[target]] = [view[target], view[index]];
      return { ...current, view };
    });
  };

  /** One same-operationId receipt lookup. Settled means persisted, never success. */
  async function recover(
    operationId: string,
    dispatching: ConnectionSnapshot,
  ): Promise<BranchMutationResult | undefined> {
    try {
      const request = { operationId, connection: dispatching };
      const lookup = await (lookupReceipt ?? lookupBranchMappingAction)(
        request,
      );
      if (
        lookup.kind === "found" &&
        validBranchMappingReceipt(request, lookup.receipt) &&
        lookup.receipt.state === "settled" &&
        lookup.receipt.result
      )
        return lookup.receipt.result;
    } catch {
      /* Lookup failure never retries the write. */
    }
    return undefined;
  }

  function commit(value: BranchMutationResult, confirmedName?: string) {
    setResult(value);
    if (value.outcome === "succeeded") setSavedDraft(JSON.stringify(draft));
    setPhase("result");
    if (value.refreshBranchMappings || value.outcome === "succeeded")
      onResult(
        value,
        value.outcome === "succeeded" && mode !== "delete"
          ? (confirmedName ?? preflight?.name)
          : undefined,
      );
  }

  async function confirm() {
    if (
      phase === "running" ||
      editingBlocked ||
      !name ||
      draftIssues.length ||
      lineIssues.length
    )
      return;
    const preflightLease = session.start("preflight");
    activeOperation.current = preflightLease.operationId;
    setPhase("running");
    setError("");
    setResult(undefined);
    setPreflight(undefined);
    let preflightValue: BranchMutationPreflight;
    try {
      preflightValue = await backend.preflightBranchMappingMutation({
        mode,
        name,
        desired: mode === "delete" ? undefined : draft,
        operationId: preflightLease.operationId,
      });
    } catch (cause) {
      if (session.isCurrent(preflightLease)) {
        activeOperation.current = undefined;
        setError(String(cause));
        setPhase("edit");
      }
      session.finish(preflightLease);
      return;
    }
    if (!session.isCurrent(preflightLease)) {
      session.finish(preflightLease);
      return;
    }
    session.finish(preflightLease);
    setPreflight(preflightValue);
    if (
      !preflightValue.ready ||
      !preflightValue.token ||
      !preflightValue.target ||
      preflightValue.expiresAt <= Date.now()
    ) {
      activeOperation.current = undefined;
      setPhase("edit");
      return;
    }

    const lease = session.start("dispatch");
    activeOperation.current = lease.operationId;
    let dispatching: ConnectionSnapshot | undefined;
    try {
      dispatching = await (
        connectionProvider ?? (() => backend.companySubmitConnectionSnapshot())
      )();
      if (!session.isCurrent(lease)) return;
      if (!branchConnectionMatchesTarget(preflightValue.target, dispatching))
        throw new Error(
          t("browse.connection.identity.changed.no.branch.mapping"),
        );
      let value = await backend.confirmBranchMappingMutation({
        token: preflightValue.token,
        target: preflightValue.target,
        previewDigest: preflightValue.previewDigest,
        acknowledgeDangerousDelete: mode === "delete",
        operationId: lease.operationId,
      });
      if (!session.isCurrent(lease)) return;
      if (value.outcome === "unknown")
        value = (await recover(lease.operationId, dispatching)) ?? value;
      if (!session.isCurrent(lease)) return;
      commit(value, preflightValue.name);
    } catch (cause) {
      if (session.isCurrent(lease)) {
        const recovered = dispatching
          ? await recover(lease.operationId, dispatching)
          : undefined;
        if (!session.isCurrent(lease)) return;
        if (recovered) {
          commit(recovered, preflightValue.name);
          return;
        }
        const fallback = unknownBranchMutationResult(
          lease.operationId,
          String(cause),
        );
        setError(String(cause));
        setResult(fallback);
        setPhase("result");
        onResult(fallback);
      }
    } finally {
      if (session.isCurrent(lease)) activeOperation.current = undefined;
      session.finish(lease);
    }
  }

  function reset() {
    session.invalidate("preflight");
    session.invalidate("dispatch");
    activeOperation.current = undefined;
    setPreflight(undefined);
    setResult(undefined);
    setError("");
    setPhase("edit");
  }

  const title =
    mode === "create"
      ? t("browse.create.branch.mapping")
      : mode === "edit"
        ? t("browse.edit.branch.mapping")
        : t("browse.delete.branch.mapping");

  const busy = phase === "running";
  const observed = branchObservedSummary(result?.observed);

  const preflightState = busy
    ? ({ kind: "checking" } as const)
    : error && phase === "edit"
      ? ({ kind: "failed", message: error } as const)
      : preflight
        ? ({
            kind: preflight.ready ? "ready" : "blocked",
            blockers: preflight.blockers.map((issue) => issue.message),
            warnings: preflight.warnings.map((issue) => issue.message),
          } as const)
        : ({ kind: "idle" } as const);

  return (
    <Dialog
      title={title}
      description={t("browse.every.write.uses.the.dedicated.preflight")}
      source={source}
      zh={zh}
      danger={mode === "delete"}
      busy={busy}
      onRequestClose={() => {
        if (busy && activeOperation.current)
          void backend.cancelOperation(activeOperation.current);
        else onDismiss();
      }}
      footer={
        <>
          {phase === "edit" && (
            <>
              <button onClick={onDismiss}>{t("browse.cancel")}</button>
              <button
                className={mode === "delete" ? "danger" : "primary"}
                data-dialog-autofocus
                disabled={
                  editingBlocked ||
                  !name ||
                  !!draftIssues.length ||
                  !!lineIssues.length ||
                  Boolean(preflight && !preflight.ready)
                }
                onClick={() => void confirm()}
              >
                {mode === "delete"
                  ? t("browse.confirm.permanent.delete")
                  : t("browse.confirm.save")}
              </button>
            </>
          )}
          {phase === "running" && (
            <button
              onClick={() =>
                activeOperation.current &&
                backend.cancelOperation(activeOperation.current)
              }
            >
              {t("browse.cancel.operation")}
            </button>
          )}
          {phase === "result" && (
            <>
              <button onClick={onDismiss}>{t("browse.close")}</button>
              {result?.outcome !== "succeeded" && (
                <button className="primary" onClick={reset}>
                  {t("browse.preflight.again")}
                </button>
              )}
            </>
          )}
        </>
      }
    >
      {runtime.mode === "mock" && (
        <DialogNotice>
          {t("browse.browser.mock.preflight.and.save.are")}
        </DialogNotice>
      )}
      <div className="workflow-context">
        <strong>{name || t("browse.new.mapping")}</strong>
        {" · "}
        {runtime.context.server} · {runtime.context.user}
      </div>
      {(busy || error || preflight) && (
        <PreflightStatus zh={zh} state={preflightState} />
      )}

      {phase === "edit" && mode === "delete" && (
        <DialogNotice error>
          {t("browse.deletion.is.irreversible.preflight.re.reads")}
        </DialogNotice>
      )}
      {editingBlocked && (
        <DialogNotice error>
          {t("browse.this.mapping.contains.unknown.fields.comments")}
        </DialogNotice>
      )}

      {phase === "edit" && draft && (
        <div className="branch-mutation-editor">
          <div className="branch-mutation-fields">
            <label>
              <span>{t("browse.name")}</span>
              <input
                aria-label={t("browse.branch.mapping.name")}
                value={draft.name}
                disabled={mode === "edit"}
                maxLength={128}
                onChange={(event) => {
                  setPreflight(undefined);
                  setDraft({ ...draft, name: event.target.value });
                }}
              />
            </label>
            <label>
              <span>Owner</span>
              <input aria-label="Owner" value={draft.owner} readOnly />
            </label>
            <label className="branch-description-field">
              <span>Description</span>
              <textarea
                aria-label="Description"
                value={draft.description}
                maxLength={4096}
                onChange={(event) => {
                  setPreflight(undefined);
                  setDraft({ ...draft, description: event.target.value });
                }}
              />
            </label>
            <label className="workflow-checkbox">
              <input
                type="checkbox"
                checked={draft.locked}
                onChange={(event) => {
                  setPreflight(undefined);
                  setDraft({ ...draft, locked: event.target.checked });
                }}
              />
              {t("browse.lock.mapping")}
            </label>
          </div>
          {draftIssues.map((message) => (
            <DialogNotice key={message} error>
              {message}
            </DialogNotice>
          ))}
          <div className="branch-view-editor-header">
            <div>
              <strong>View</strong>
              <span>{draft.view.length} / 512</span>
            </div>
            <button
              disabled={draft.view.length >= 512}
              onClick={() => {
                setPreflight(undefined);
                setDraft({ ...draft, view: [...draft.view, blankLine()] });
              }}
            >
              <Plus size={14} /> {t("browse.add.line")}
            </button>
          </div>
          <div style={{ overflowX: "auto" }}>
            <ResizeHeader
              columns={[
                "#",
                t("browse.mode"),
                t("browse.source"),
                t("browse.target"),
                t("browse.actions"),
              ]}
              resize={tableColumns}
            />
            <ol className="branch-view-editor" aria-label="Branch View editor">
              {draft.view.map((line, index) => (
                <li
                  key={index}
                  className={lineIssueMap.has(index) ? "invalid" : ""}
                  style={tableColumns.style}
                >
                  <span className="branch-view-index">{index + 1}</span>
                  <select
                    aria-label={`View line ${index + 1} modifier`}
                    value={line.modifier}
                    onChange={(event) =>
                      updateLine(index, {
                        modifier: event.target
                          .value as BranchViewLine["modifier"],
                        source: line.source,
                        target: line.target,
                      })
                    }
                  >
                    <option value="map">map</option>
                    <option value="exclude">exclude</option>
                    <option value="overlay">overlay</option>
                  </select>
                  <input
                    aria-label={`View line ${index + 1} source`}
                    placeholder="//source/..."
                    value={line.source ?? ""}
                    onChange={(event) =>
                      updateLine(index, { ...line, source: event.target.value })
                    }
                  />
                  <input
                    aria-label={`View line ${index + 1} target`}
                    placeholder="//target/..."
                    value={line.target ?? ""}
                    onChange={(event) =>
                      updateLine(index, { ...line, target: event.target.value })
                    }
                  />
                  <span className="branch-view-row-actions">
                    <button
                      aria-label={`Move View line ${index + 1} up`}
                      disabled={index === 0}
                      onClick={() => moveLine(index, -1)}
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      aria-label={`Move View line ${index + 1} down`}
                      disabled={index === draft.view.length - 1}
                      onClick={() => moveLine(index, 1)}
                    >
                      <ArrowDown size={13} />
                    </button>
                    <button
                      aria-label={`Delete View line ${index + 1}`}
                      disabled={draft.view.length === 1}
                      onClick={() => {
                        setPreflight(undefined);
                        setDraft({
                          ...draft,
                          view: draft.view.filter((_, row) => row !== index),
                        });
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </span>
                  {lineIssueMap.get(index)?.map((message) => (
                    <span className="branch-view-line-error" key={message}>
                      {message}
                    </span>
                  ))}
                </li>
              ))}
            </ol>
          </div>
        </div>
      )}

      {phase === "result" && (
        <DialogNotice
          error={
            !result ||
            (result.outcome !== "succeeded" && result.outcome !== "unknown")
          }
        >
          <strong>
            {result?.outcome === "succeeded"
              ? t("browse.verified.by.server.readback")
              : result?.outcome === "unknown"
                ? t("browse.outcome.uncertain")
                : t("browse.operation.did.not.succeed")}
          </strong>
          <br />
          {error || result?.message || t("browse.unknown.result")}
          {result?.failure && (
            <>
              <br />
              <code>{result.failure}</code>
            </>
          )}
        </DialogNotice>
      )}
      {phase === "result" && result?.outcome === "unknown" && (
        <DialogNotice error>{t("browse.the.have.applied")}</DialogNotice>
      )}
      {phase === "result" && result?.outcome === "succeeded" && observed && (
        <DialogNotice>
          {t("browse.server.readback")}
          {observed.name} · {observed.viewLines} {t("browse.lines")} · Owner{" "}
          {observed.owner}
          {observed.locked ? t("browse.locked") : ""}
          {" · "}
          {t("browse.the.refreshed.list.detail.remains.authoritative")}
        </DialogNotice>
      )}
      {phase === "result" && result && (
        <p className="workflow-context">
          {t("browse.operation")} {result.operationIds.join(", ")}
        </p>
      )}
    </Dialog>
  );
}

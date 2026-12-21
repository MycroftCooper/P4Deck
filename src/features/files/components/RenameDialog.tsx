import { t, tFor, type MsgKey } from "../../../shared/i18n";
import { useRef, useState } from "react";
import { useUnsavedEditor } from "../../../app/closeGuard";
import { Dialog, DialogNotice } from "../../../app/dialogs/Dialog";
import { backend } from "../../../infrastructure/backend";
import type {
  RenameMoveConfirmation,
  RenameMovePreflight,
  RenameMovePreflightRequest,
  RenameMoveResult,
  WorkspaceNode,
} from "../../../shared/contracts";
import { useOperationSession } from "../../../shared/operationSession";
import { checkRenamePath, type RenamePathError } from "../renamePath";
import {
  beginLocalIoProjection,
  clearLocalIoProjection,
  lifecycleOf,
  unwrapLocalIoLegacy,
  withdrawLocalIoProjection,
} from "../../actions/localIoLifecycle";

const reasons: Record<RenamePathError, string> = {
  empty: "files.empty",
  absolute: t("files.use.absolute.path"),
  characters: t("files.control.characters.and.p4.filespec.metacharacters"),
  segments: t("files.a.empty.segments"),
  same: "files.same",
  descendant: t("files.a.move.into"),
};

type Phase = "preview" | "confirming" | "result";

export function RenameDialog({
  node,
  source,
  zh,
  onDismiss: dismissCallback,
  onRefresh,
  check = (request) => backend.preflightRenameMove(request),
  execute = (confirmation) => backend.confirmRenameMove(confirmation),
}: {
  node: WorkspaceNode;
  source: HTMLElement | null;
  zh: boolean;
  onDismiss(): void;
  onRefresh?(): Promise<void> | void;
  check?(request: RenameMovePreflightRequest): Promise<RenameMovePreflight>;
  execute?(
    confirmation: RenameMoveConfirmation,
  ): Promise<RenameMoveResult | unknown>;
}) {
  const [snapshot] = useState(() => ({ ...node }));
  const from = snapshot.absolutePath || snapshot.depotPath || "";
  const [target, setTarget] = useState(from);
  const [targetChangeId, setTargetChangeId] = useState(
    snapshot.changelistId ?? 0,
  );
  const [phase, setPhase] = useState<Phase>("preview");
  const [preflight, setPreflight] = useState<RenameMovePreflight>();
  const [result, setResult] = useState<RenameMoveResult>();
  const clearUnsaved = useUnsavedEditor(
    result?.outcome === "succeeded"
      ? "clean"
      : target !== from || targetChangeId !== (snapshot.changelistId ?? 0)
        ? "dirty"
        : "clean",
  );
  const onDismiss = () => {
    clearUnsaved();
    dismissCallback();
  };
  const [failure, setFailure] = useState("");
  const [discard, setDiscard] = useState(false);
  const session = useOperationSession();
  // The session owns cancellation; this id only routes the explicit Cancel
  // button to the live dispatch operation.
  const dispatchOperation = useRef<string | undefined>(undefined);
  const error = checkRenamePath(
    from,
    target,
    snapshot.kind === "directory",
    !snapshot.absolutePath,
  );
  const blockedInput = snapshot.kind !== "file" || !snapshot.absolutePath;

  function invalidatePreview() {
    session.invalidate("preflight");
    session.invalidate("dispatch");
    setPreflight(undefined);
    setResult(undefined);
    setFailure("");
    setPhase("preview");
  }

  const dismiss = () =>
    phase === "confirming"
      ? undefined
      : target !== from
        ? setDiscard(true)
        : onDismiss();

  async function confirm() {
    if (error || blockedInput || phase === "confirming") return;
    const preflightLease = session.start("preflight");
    setFailure("");
    setPreflight(undefined);
    setResult(undefined);
    setPhase("confirming");
    let preflightValue: RenameMovePreflight;
    try {
      preflightValue = await check({
        sourcePath: from,
        targetPath: target,
        targetChangeId,
        operationId: preflightLease.operationId,
      });
    } catch (cause) {
      if (session.isCurrent(preflightLease)) {
        setFailure(String(cause));
        setPhase("preview");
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
      !preflightValue.targetSnapshot
    ) {
      setPhase("preview");
      return;
    }

    const lease = session.start("dispatch");
    const operationId = lease.operationId;
    dispatchOperation.current = operationId;
    beginLocalIoProjection({
      operationId,
      kind: "renameMove",
      fromPath: from,
      toPath: target,
    });
    try {
      const value = await execute({
        token: preflightValue.token,
        target: preflightValue.targetSnapshot,
        previewDigest: preflightValue.previewDigest,
        operationId,
      });
      if (!session.isCurrent(lease)) return;
      const lifecycle = lifecycleOf(value);
      if (lifecycle && lifecycle.state === "unknown") {
        withdrawLocalIoProjection(operationId);
        setFailure(t("files.outcome.is.unconfirmed.rows.were.corrected"));
        setPhase("result");
        void Promise.resolve(onRefresh?.()).catch(() => undefined);
        return;
      }
      const legacy = unwrapLocalIoLegacy<RenameMoveResult>(value);
      if (!legacy) {
        withdrawLocalIoProjection(operationId);
        setFailure(t("files.no.recognizable.result.was.returned"));
        setPhase("result");
        void Promise.resolve(onRefresh?.()).catch(() => undefined);
        return;
      }
      setResult(legacy);
      setPhase("result");
      if (lifecycle?.state === "committed") {
        void Promise.resolve(onRefresh?.())
          .then(() => clearLocalIoProjection(operationId))
          .catch(() => undefined);
      } else {
        withdrawLocalIoProjection(operationId);
        if (legacy.refresh.workspaceStatus || legacy.refresh.pendingChanges)
          void Promise.resolve(onRefresh?.()).catch(() => undefined);
      }
    } catch (cause) {
      if (!session.isCurrent(lease)) return;
      withdrawLocalIoProjection(operationId);
      setFailure(String(cause));
      setPhase("result");
      void Promise.resolve(onRefresh?.()).catch(() => undefined);
    } finally {
      if (dispatchOperation.current === operationId)
        dispatchOperation.current = undefined;
      session.finish(lease);
    }
  }

  const blockedByPreflight = Boolean(preflight && !preflight.ready);

  const footer =
    phase === "confirming" ? (
      <>
        <button
          onClick={() => {
            const operationId = dispatchOperation.current;
            if (operationId) void backend.cancelOperation(operationId);
          }}
        >
          {t("files.cancel.operation")}
        </button>
        <button disabled>{t("files.confirming")}</button>
      </>
    ) : phase === "result" ? (
      <button className="primary" onClick={onDismiss}>
        {t("files.close")}
      </button>
    ) : (
      <>
        <button onClick={dismiss}>{t("files.cancel")}</button>
        <button
          className="primary"
          disabled={!!error || blockedInput || blockedByPreflight}
          onClick={() => void confirm()}
        >
          {t("files.confirm.rename.move")}
        </button>
      </>
    );

  return (
    <Dialog
      title={t("files.rename.move")}
      description={t("files.safe.single.file.flow.preview.mapping")}
      zh={zh}
      source={source}
      onRequestClose={dismiss}
      footer={footer}
    >
      <label>
        {t("files.source.path")}
        <input readOnly value={from} />
      </label>
      <label>
        {t("files.destination.path")}
        <input
          data-dialog-autofocus
          value={target}
          disabled={phase === "confirming" || phase === "result"}
          onChange={(event) => {
            setTarget(event.target.value);
            invalidatePreview();
          }}
          aria-invalid={target !== from && !!error}
        />
      </label>
      <label>
        {t("files.target.changelist.0.default")}
        <input
          type="number"
          min={0}
          value={targetChangeId}
          disabled={phase === "confirming" || phase === "result"}
          onChange={(event) => {
            setTargetChangeId(Math.max(0, Number(event.target.value) || 0));
            invalidatePreview();
          }}
        />
      </label>
      {blockedInput && (
        <DialogNotice error>
          {t("files.this.release.supports.one.local.file")}
        </DialogNotice>
      )}
      {target !== from && error && (
        <DialogNotice error>
          {tFor(zh ? "zh-CN" : "en-US", reasons[error] as MsgKey)}
        </DialogNotice>
      )}
      {preflight && (
        <section
          className="workflow-review"
          aria-label={t("files.preflight.result")}
        >
          {preflight.blockers.map((item) => (
            <DialogNotice error key={`${item.code}:${item.message}`}>
              {item.message}
            </DialogNotice>
          ))}
          {preflight.warnings.map((item) => (
            <DialogNotice key={`${item.code}:${item.message}`}>
              {item.message}
            </DialogNotice>
          ))}
        </section>
      )}
      {phase === "confirming" && (
        <DialogNotice>
          {t("files.revalidating.and.executing.closing.the.view")}
        </DialogNotice>
      )}
      {result && (
        <section className="workflow-result" role="status">
          <h3>{result.outcome}</h3>
          <p>{result.message}</p>
          {result.failure && <p>{result.failure}</p>}
          {result.operationId && (
            <p>
              {t("files.operation")} {result.operationId}
            </p>
          )}
          <p>{result.refresh.reason}</p>
        </section>
      )}
      {failure && <DialogNotice error>{failure}</DialogNotice>}
      {discard && (
        <section className="workflow-discard" role="alert">
          <p>{t("files.closing.current.preview")}</p>
          <button onClick={() => setDiscard(false)}>
            {t("files.keep.editing")}
          </button>
          <button className="danger" onClick={onDismiss}>
            {t("files.discard.and.close")}
          </button>
        </section>
      )}
    </Dialog>
  );
}

import { tFor } from "../../shared/i18n";
import { useRef, useState } from "react";
import { useUnsavedEditor } from "../../app/closeGuard";
import { Dialog, DialogNotice } from "../../app/dialogs/Dialog";
import { backend } from "../../infrastructure/backend";
import { useOperationSession } from "../../shared/operationSession";
import type { ConnectionSnapshot } from "../companySubmit/model";
import {
  lookupWorkspaceMutationAction,
  validWorkspaceMutationReceipt,
  type WorkspaceMutationActionLookup,
} from "../actions/workflowReceipt";
import type {
  WorkspaceMutationRequest,
  WorkspaceMutationResult,
} from "../../shared/contracts";

/**
 * S4i2 workspace rename/delete. Server-side spec write with no client rollback:
 * the UI shows intent/progress only and treats the post-write existence readback
 * (`verified` + `observedExists`) as the sole authority. Unknown outcomes keep the
 * state visibly uncertain, are looked up once by the SAME operationId and are
 * never retried with a new id.
 */
export function WorkspaceMutationDialog({
  request,
  zh,
  onClose: closeCallback,
  onDone,
  onRefresh,
  connection: connectionProvider,
  lookup: lookupReceipt,
}: {
  request: WorkspaceMutationRequest;
  zh: boolean;
  onClose(): void;
  onDone(): void;
  /** Bounded list/context refresh for non-success outcomes (never closes). */
  onRefresh?(): void;
  /** Exact dispatching connection snapshot; captured once per confirm. */
  connection?(): Promise<ConnectionSnapshot>;
  /** Durable receipt recovery by the SAME operationId. */
  lookup?(request: {
    operationId: string;
    connection: ConnectionSnapshot;
  }): Promise<WorkspaceMutationActionLookup>;
}) {
  const locale = zh ? "zh-CN" : "en-US";
  const [name, setName] = useState(request.workspace);
  const clearUnsaved = useUnsavedEditor(
    name !== request.workspace ? "dirty" : "clean",
  );
  const onClose = () => {
    clearUnsaved();
    closeCallback();
  };
  const [result, setResult] = useState<WorkspaceMutationResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const session = useOperationSession();
  // Latest dispatch id, shown in the result and used by explicit cancel.
  const operationId = useRef<string | undefined>(undefined);

  async function recover(
    id: string,
    dispatching: ConnectionSnapshot,
  ): Promise<WorkspaceMutationResult | undefined> {
    try {
      const lookupRequest = { operationId: id, connection: dispatching };
      const lookup = await (lookupReceipt ?? lookupWorkspaceMutationAction)(
        lookupRequest,
      );
      if (
        lookup.kind === "found" &&
        validWorkspaceMutationReceipt(lookupRequest, lookup.receipt) &&
        lookup.receipt.state === "settled" &&
        lookup.receipt.result
      )
        return lookup.receipt.result;
    } catch {
      /* Receipt lookup never retries the write. */
    }
    return undefined;
  }

  function apply(value: WorkspaceMutationResult) {
    setResult(value);
    if (value.outcome === "succeeded" && value.verified) {
      clearUnsaved();
      onDone();
      return;
    }
    // Not verified: refresh once but keep the uncertainty visible.
    if (onRefresh) onRefresh();
    else onDone();
  }

  async function confirm() {
    if (busy) return;
    const lease = session.start("operation");
    operationId.current = lease.operationId;
    setBusy(true);
    setError("");
    setResult(undefined);
    let dispatching: ConnectionSnapshot | undefined;
    let preflightIssued = false;
    try {
      const preview = await backend.preflightWorkspaceMutation({
        ...request,
        newName: request.action === "rename" ? name.trim() : undefined,
      });
      if (!session.isCurrent(lease)) return;
      preflightIssued = true;
      dispatching = await (
        connectionProvider ?? (() => backend.companySubmitConnectionSnapshot())
      )();
      if (!session.isCurrent(lease)) return;
      if (String(preview.request.expectedGeneration) !== dispatching.generation)
        throw new Error(
          tFor(
            locale,
            "workspaces.connection.generation.changed.no.workspace.mutation",
          ),
        );
      let value = await backend.confirmWorkspaceMutation(
        preview.token,
        lease.operationId,
      );
      if (!session.isCurrent(lease)) return;
      if (value.outcome === "unknown") {
        const recovered = await recover(lease.operationId, dispatching);
        if (recovered) value = recovered;
      }
      if (!session.isCurrent(lease)) return;
      apply(value);
    } catch (cause) {
      if (!session.isCurrent(lease)) return;
      if (!preflightIssued || !dispatching) {
        setError(String(cause));
        return;
      }
      const recovered = await recover(lease.operationId, dispatching);
      if (!session.isCurrent(lease)) return;
      if (recovered) {
        apply(recovered);
        return;
      }
      const message = String(cause);
      setError(message);
      apply({
        outcome: "unknown",
        failure: message,
        message: tFor(
          locale,
          "workspaces.outcome.uncertain.the.operation.may.have",
        ),
        workspace: request.workspace,
        action: request.action,
        verified: false,
      });
    } finally {
      if (session.isCurrent(lease)) setBusy(false);
      session.finish(lease);
    }
  }

  const resultVerified =
    result?.outcome === "succeeded" && result.verified === true;
  const renameInvalid =
    request.action === "rename" &&
    (!name.trim() ||
      name.trim().toLowerCase() === request.workspace.toLowerCase());

  return (
    <Dialog
      title={tFor(
        locale,
        request.action === "rename"
          ? "workspaces.rename.workspace"
          : "workspaces.delete.workspace",
        { p1: request.workspace },
      )}
      zh={zh}
      danger={request.action === "delete"}
      busy={busy}
      onRequestClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <button disabled={busy} onClick={onClose}>
            {tFor(locale, "workspaces.cancel")}
          </button>
          {busy && (
            <button
              onClick={() =>
                void backend.cancelOperation(operationId.current ?? "")
              }
            >
              {tFor(locale, "workspaces.cancel.operation")}
            </button>
          )}
          {!result && (
            <button
              className={request.action === "delete" ? "danger" : "primary"}
              disabled={busy || renameInvalid}
              onClick={() => void confirm()}
            >
              {busy
                ? tFor(locale, "workspaces.working")
                : tFor(locale, "workspaces.confirm")}
            </button>
          )}
          {result && (
            <button className="primary" onClick={onClose}>
              {tFor(locale, "workspaces.close")}
            </button>
          )}
        </>
      }
    >
      <p>
        {request.action === "delete"
          ? tFor(
              locale,
              "workspaces.delete.only.the.workspace.definition.local",
            )
          : tFor(locale, "workspaces.use.native.server.rename.preserving.work")}
      </p>
      {request.action === "rename" && !result && (
        <label>
          {tFor(locale, "workspaces.new.name")}
          <input
            data-dialog-autofocus
            disabled={busy}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError("");
            }}
          />
        </label>
      )}
      {busy && !result && (
        <DialogNotice>
          {tFor(
            locale,
            "workspaces.operation.in.progress.closing.is.protected",
          )}
        </DialogNotice>
      )}
      {result && (
        <DialogNotice error={!resultVerified}>
          <strong>
            {resultVerified
              ? tFor(locale, "workspaces.verified.by.server.readback")
              : result.outcome === "unknown"
                ? tFor(locale, "workspaces.outcome.uncertain")
                : tFor(locale, "workspaces.operation.did.not.succeed")}
          </strong>
          <br />
          {result.message}
          {result.failure && (
            <>
              <br />
              <code>{result.failure}</code>
            </>
          )}
          {request.action === "delete" &&
            result.observedExists !== undefined && (
              <>
                <br />
                {tFor(locale, "workspaces.workspace.readback")}
                {result.observedExists
                  ? tFor(locale, "workspaces.still.exists")
                  : tFor(locale, "workspaces.no.longer.exists")}
              </>
            )}
          {request.action === "rename" &&
            result.observedExists !== undefined && (
              <>
                <br />
                {tFor(locale, "workspaces.old.name.readback")}
                {result.observedExists
                  ? tFor(locale, "workspaces.still.exists")
                  : tFor(locale, "workspaces.no.longer.exists")}
              </>
            )}
        </DialogNotice>
      )}
      {(result?.outcome === "unknown" || error) && !resultVerified && (
        <DialogNotice error>
          {tFor(locale, "workspaces.uncertain.never.retried")}
        </DialogNotice>
      )}
      {operationId.current && (
        <p className="workflow-context">
          {tFor(locale, "workspaces.operation")} {operationId.current}
        </p>
      )}
      {error && !result && <DialogNotice error>{error}</DialogNotice>}
    </Dialog>
  );
}

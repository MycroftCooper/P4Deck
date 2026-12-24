import { isTauri } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import type {
  PendingChange,
  WorkflowResult,
  WorkflowTargetSnapshot,
} from "../../shared/contracts";
import { invalidateData } from "../../shared/cache/dataEffects";
import { detachedPage } from "../../app/docking/types";

export interface WorkflowRefreshDetail {
  result: WorkflowResult;
  target: WorkflowTargetSnapshot;
  connectionKey: string;
}

const containsPath = (change: PendingChange, paths: Set<string>) =>
  [...change.files, ...change.shelvedFiles].some((file) =>
    paths.has(file.depotPath),
  );

/** Merge only CLs named by the workflow target or containing affected paths. */
export function mergeWorkflowPending(
  current: PendingChange[],
  latest: PendingChange[],
  target: WorkflowTargetSnapshot,
) {
  const paths = new Set(target.depotPaths);
  const ids = new Set(
    [target.sourceChangeId, target.targetChangeId].filter(
      (id): id is number => id !== undefined,
    ),
  );
  for (const change of [...current, ...latest])
    if (containsPath(change, paths)) ids.add(change.id);
  const replacements = new Map(
    latest
      .filter((change) => ids.has(change.id))
      .map((change) => [change.id, change]),
  );
  const next = current
    .filter((change) => !ids.has(change.id) || replacements.has(change.id))
    .map((change) => replacements.get(change.id) ?? change);
  for (const change of replacements.values())
    if (!next.some((item) => item.id === change.id)) next.push(change);
  return next.sort((left, right) =>
    left.id === 0 ? -1 : right.id === 0 ? 1 : right.id - left.id,
  );
}

export async function publishWorkflowResult(
  result: WorkflowResult,
  target: WorkflowTargetSnapshot,
  connectionKey: string,
) {
  const detail: WorkflowRefreshDetail = { result, target, connectionKey };
  if (result.refresh.pendingChanges) {
    window.dispatchEvent(
      new CustomEvent<WorkflowRefreshDetail>("p4deck:workflow-result", {
        detail,
      }),
    );
    if (isTauri() && detachedPage) {
      void emitTo("main", "p4deck:workflow-result", detail).catch(
        () => undefined,
      );
    }
  }
  if (result.refresh.workspaceStatus)
    await invalidateData(["workspaceStatus", "depot"], {
      connectionKey,
      affectedPaths: result.refresh.depotPaths.length
        ? result.refresh.depotPaths
        : target.depotPaths,
    });
}

/** IPC failure can hide a partial mutation, so refresh every related local view. */
export async function publishWorkflowFailure(connectionKey: string) {
  await invalidateData(["pending", "workspaceStatus", "depot"], {
    connectionKey,
  }).catch(() => undefined);
}

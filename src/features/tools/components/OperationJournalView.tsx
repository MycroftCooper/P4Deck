import { tFor } from "../../../shared/i18n";
import { formatLocalTime } from "../../../shared/lib/localTime";
import { ActionAdmission } from "../../actions/ActionAdmission";
import { ResizableTable } from "../../../app/context-menu/ResizableTable";
import { useCallback, useEffect, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { RefreshCw } from "lucide-react";
import { backend } from "../../../infrastructure/backend";
import { useOperationSession } from "../../../shared/operationSession";
import type {
  JournalState,
  OperationCategory,
  OperationFailureKind,
  OperationRecord,
} from "../../../shared/contracts";

const PAGE_SIZE = 50;

interface Props {
  native?: boolean;
  zh: boolean;
  connectionKey: string;
  focusOperationId?: string;
  onOpenLogs(operationId: string): void;
}

function duration(record: OperationRecord) {
  if (!record.finishedAt) return "—";
  const milliseconds =
    Date.parse(record.finishedAt) - Date.parse(record.startedAt);
  return Number.isFinite(milliseconds)
    ? `${Math.max(0, milliseconds)} ms`
    : "—";
}

function iso(value: string) {
  if (!value) return undefined;
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.valueOf())
    ? undefined
    : timestamp.toISOString();
}

export interface RecoveryGuidance {
  title: string;
  steps: string;
  tone: "warning" | "danger";
}

export function operationRecoveryGuidance(
  record: OperationRecord,
  zh: boolean,
): RecoveryGuidance | undefined {
  if (record.category === "query") return undefined;
  const failure: OperationFailureKind | undefined =
    record.failure ??
    (record.state === "interrupted" ? "interrupted" : undefined);
  if (!failure) return undefined;
  if (failure === "unknown" || failure === "interrupted") {
    return {
      tone: "danger",
      title: tFor(
        zh ? "zh-CN" : "en-US",
        "tools.unknown.result.verify.manually",
      ),
      steps: tFor(zh ? "zh-CN" : "en-US", "tools.do.immediately.retry"),
    };
  }
  if (failure === "cancelled") {
    return {
      tone: "warning",
      title: tFor(
        zh ? "zh-CN" : "en-US",
        "tools.cancel.requested.execution.may.be",
      ),
      steps: tFor(
        zh ? "zh-CN" : "en-US",
        "tools.refresh.pending.and.workspace.before",
      ),
    };
  }
  if (failure === "authExpired") {
    return {
      tone: "warning",
      title: tFor(zh ? "zh-CN" : "en-US", "tools.authentication.expired"),
      steps: tFor(zh ? "zh-CN" : "en-US", "tools.log.in.again.and.refresh"),
    };
  }
  if (failure === "offline" || failure === "serverUnreachable") {
    return {
      tone: "warning",
      title: tFor(zh ? "zh-CN" : "en-US", "tools.connection.interrupted"),
      steps: tFor(zh ? "zh-CN" : "en-US", "tools.reconnect.refresh.after"),
    };
  }
  return undefined;
}

export function OperationJournalView({
  native,
  zh,
  connectionKey,
  focusOperationId,
  onOpenLogs,
}: Props) {
  const [records, setRecords] = useState<OperationRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [state, setState] = useState<JournalState | "">("");
  const [category, setCategory] = useState<OperationCategory | "">("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [keyword, setKeyword] = useState(focusOperationId ?? "");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [appendError, setAppendError] = useState("");
  /** Read-only journal queries: local cancellation only, no host cancel. */
  const session = useOperationSession();
  const JOURNAL = "operation-journal";
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: records.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 96,
    overscan: 8,
    initialRect: { width: 900, height: 480 },
  });
  const measuredRows = virtualizer.getVirtualItems();
  const virtualRows = measuredRows.length
    ? measuredRows
    : Array.from({ length: Math.min(records.length, 24) }, (_, index) => ({
        index,
        key: records[index].operationId,
        start: index * 96,
        size: 96,
        end: (index + 1) * 96,
        lane: 0,
      }));
  const totalSize = virtualizer.getTotalSize() || records.length * 96;
  const paddingTop = virtualRows.length ? virtualRows[0].start : 0;
  const paddingBottom = virtualRows.length
    ? totalSize - virtualRows.at(-1)!.end
    : 0;
  const recoveryRecords = records.filter((record) =>
    operationRecoveryGuidance(record, zh),
  );

  const load = useCallback(
    async (cursor?: string) => {
      // Starting a lease supersedes the previous read on this channel, so a
      // refresh, page change or connection change retires the older request.
      const lease = session.start(JOURNAL, { cancelBackend: false });
      setLoading(true);
      if (cursor) setAppendError("");
      else setError("");
      try {
        const page = await backend.queryOperationJournal({
          state: state || undefined,
          category: category || undefined,
          from: iso(from),
          to: iso(to),
          keyword: keyword.trim() || undefined,
          cursor,
          limit: PAGE_SIZE,
        });
        if (!session.isCurrent(lease)) return;
        setRecords((current) => {
          const incoming = cursor
            ? [...current, ...page.records]
            : page.records;
          return incoming.filter(
            (record, index) =>
              incoming.findIndex(
                (candidate) => candidate.operationId === record.operationId,
              ) === index,
          );
        });
        setNextCursor(page.nextCursor);
      } catch (cause) {
        if (!session.isCurrent(lease)) return;
        if (cursor) setAppendError(String(cause));
        else {
          setRecords([]);
          setNextCursor(undefined);
          setError(String(cause));
        }
      } finally {
        // Clear the busy flag BEFORE retiring the lease: `finish` makes the
        // lease non-current, so it can no longer gate this update.
        if (session.isCurrent(lease)) setLoading(false);
        session.finish(lease);
      }
    },
    [category, from, keyword, session, state, to],
  );

  useEffect(() => {
    if (focusOperationId) setKeyword(focusOperationId);
  }, [focusOperationId]);

  useEffect(() => {
    session.invalidate(JOURNAL);
    setRecords([]);
    setNextCursor(undefined);
    void load();
    return () => session.invalidate(JOURNAL);
  }, [connectionKey, load, session]);

  return (
    <div className="diagnostic-view journal-view">
      <ActionAdmission
        native={native ?? false}
        zh={zh}
        connectionKey={connectionKey}
      />
      <div
        className="diagnostic-toolbar"
        aria-label={tFor(zh ? "zh-CN" : "en-US", "tools.operation.filters")}
      >
        <input
          aria-label={tFor(zh ? "zh-CN" : "en-US", "tools.search.operations")}
          value={keyword}
          placeholder={tFor(
            zh ? "zh-CN" : "en-US",
            "tools.id.workspace.state.or.error",
          )}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <select
          aria-label={tFor(zh ? "zh-CN" : "en-US", "tools.operation.state")}
          value={state}
          onChange={(event) =>
            setState(event.target.value as JournalState | "")
          }
        >
          <option value="">
            {tFor(zh ? "zh-CN" : "en-US", "tools.all.states")}
          </option>
          {(
            [
              "queued",
              "running",
              "succeeded",
              "failed",
              "cancelled",
              "interrupted",
            ] as JournalState[]
          ).map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
        <select
          aria-label={tFor(zh ? "zh-CN" : "en-US", "tools.operation.type")}
          value={category}
          onChange={(event) =>
            setCategory(event.target.value as OperationCategory | "")
          }
        >
          <option value="">
            {tFor(zh ? "zh-CN" : "en-US", "tools.all.types")}
          </option>
          {(
            [
              "query",
              "fileMutation",
              "changelistMutation",
              "submit",
              "authentication",
              "localFile",
            ] as OperationCategory[]
          ).map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
        <label className="compact-field">
          <span>{tFor(zh ? "zh-CN" : "en-US", "tools.from")}</span>
          <input
            type="datetime-local"
            value={from}
            onChange={(event) => setFrom(event.target.value)}
          />
        </label>
        <label className="compact-field">
          <span>{tFor(zh ? "zh-CN" : "en-US", "tools.to")}</span>
          <input
            type="datetime-local"
            value={to}
            onChange={(event) => setTo(event.target.value)}
          />
        </label>
        <button onClick={() => void load()} disabled={loading}>
          <RefreshCw size={13} />{" "}
          {tFor(zh ? "zh-CN" : "en-US", "tools.apply.refresh")}
        </button>
      </div>

      {recoveryRecords.length > 0 && (
        <div className="journal-recovery-banner" role="alert">
          <strong>
            {tFor(
              zh ? "zh-CN" : "en-US",
              "tools.operations.need.manual.recovery",
              { p1: recoveryRecords.length },
            )}
          </strong>
          <span>
            {tFor(zh ? "zh-CN" : "en-US", "tools.verify.logs.and.server.state")}
          </span>
        </div>
      )}
      <div
        ref={scrollRef}
        className="diagnostic-scroll"
        data-testid="journal-virtual-list"
      >
        <ResizableTable
          tableId="operation-journal"
          defaults={[100, 280, 180, 90, 300, 120]}
          minimums={[80, 160, 120, 70, 160, 90]}
          className="diagnostic-table journal-table"
          aria-rowcount={records.length + 1}
        >
          <caption className="sr-only">
            {tFor(zh ? "zh-CN" : "en-US", "tools.operation.journal")}
          </caption>
          <thead>
            <tr>
              <th>{tFor(zh ? "zh-CN" : "en-US", "tools.state")}</th>
              <th>{tFor(zh ? "zh-CN" : "en-US", "tools.summary")}</th>
              <th>{tFor(zh ? "zh-CN" : "en-US", "tools.started.finished")}</th>
              <th>{tFor(zh ? "zh-CN" : "en-US", "tools.duration")}</th>
              <th>{tFor(zh ? "zh-CN" : "en-US", "tools.error.recovery")}</th>
              <th>{tFor(zh ? "zh-CN" : "en-US", "tools.logs")}</th>
            </tr>
          </thead>
          <tbody>
            {paddingTop > 0 && (
              <tr aria-hidden="true" className="virtual-table-spacer">
                <td colSpan={6} style={{ height: paddingTop }} />
              </tr>
            )}
            {virtualRows.map((row) => {
              const record = records[row.index];
              return (
                <tr
                  key={record.operationId}
                  className={record.state}
                  data-index={row.index}
                  ref={virtualizer.measureElement}
                  aria-rowindex={row.index + 2}
                >
                  <td>
                    <strong>{record.state}</strong>
                  </td>
                  <td>
                    <code>{record.operationId}</code>
                    <span>
                      {record.category} · {record.source} · {record.workspace}
                    </span>
                  </td>
                  <td>
                    <time dateTime={record.startedAt}>
                      {formatLocalTime(
                        record.startedAt,
                        zh ? "zh-CN" : "en-US",
                      )}
                    </time>
                    <span>
                      {record.finishedAt
                        ? formatLocalTime(
                            record.finishedAt,
                            zh ? "zh-CN" : "en-US",
                          )
                        : tFor(zh ? "zh-CN" : "en-US", "tools.in.progress")}
                    </span>
                  </td>
                  <td>{duration(record)}</td>
                  <td>
                    <span>{record.failure ?? "—"}</span>
                    {(() => {
                      const guidance = operationRecoveryGuidance(record, zh);
                      return guidance ? (
                        <div
                          className={`journal-recovery ${guidance.tone}`}
                          data-testid={`recovery-${record.operationId}`}
                        >
                          <strong>{guidance.title}</strong>
                          <small>{guidance.steps}</small>
                        </div>
                      ) : null;
                    })()}
                  </td>
                  <td>
                    <button
                      className="link-button"
                      onClick={() => onOpenLogs(record.operationId)}
                    >
                      {tFor(zh ? "zh-CN" : "en-US", "tools.view.logs")}
                    </button>
                  </td>
                </tr>
              );
            })}
            {paddingBottom > 0 && (
              <tr aria-hidden="true" className="virtual-table-spacer">
                <td colSpan={6} style={{ height: paddingBottom }} />
              </tr>
            )}
          </tbody>
        </ResizableTable>
        {!records.length && !loading && !error && (
          <div className="empty-state">
            {tFor(zh ? "zh-CN" : "en-US", "tools.no.matching.operations")}
          </div>
        )}
      </div>
      {error && (
        <div className="inline-error" role="alert">
          {error}{" "}
          <button onClick={() => void load()}>
            {tFor(zh ? "zh-CN" : "en-US", "tools.retry")}
          </button>
        </div>
      )}
      {appendError && (
        <div className="inline-error" role="alert">
          {appendError}{" "}
          <button onClick={() => void load(nextCursor)}>
            {tFor(zh ? "zh-CN" : "en-US", "tools.retry.load.more")}
          </button>
        </div>
      )}
      <div className="diagnostic-footer" role="status" aria-live="polite">
        <span>
          {loading
            ? tFor(zh ? "zh-CN" : "en-US", "tools.loading")
            : `${records.length} ${tFor(zh ? "zh-CN" : "en-US", "tools.records")}`}
        </span>
        {nextCursor && !appendError && (
          <button onClick={() => void load(nextCursor)} disabled={loading}>
            {tFor(zh ? "zh-CN" : "en-US", "tools.load.more")}
          </button>
        )}
      </div>
    </div>
  );
}

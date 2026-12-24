#[path = "integration_trace.rs"]
mod integration_trace;
use crate::{
    app::status_cache::{
        CacheFreshness, CachedFileStatus, FileStatusKind, InvalidationReason, StatusCache,
        StatusCacheKey, StatusQueryKind, StatusSnapshot,
    },
    domain::*,
    p4::{context::ContextStore, files::command::ActionPlan, runner::P4Runner},
    persistence::operation_journal::{
        connection_id, JournalState, OperationCategory, OperationFailureKind, OperationJournal,
    },
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, Utc};
use parking_lot::Mutex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use similar::{ChangeTag, TextDiff};
use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

#[derive(Default)]
struct ReviewCache {
    entries: HashMap<String, (u64, Value)>,
}

impl ReviewCache {
    const TTL_MS: u64 = 30_000;
    const CAPACITY: usize = 128;

    fn get(&mut self, key: &str) -> Option<Value> {
        let now = now_ms();
        self.entries
            .retain(|_, (stored_at, _)| now.saturating_sub(*stored_at) <= Self::TTL_MS);
        self.entries.get(key).map(|(_, value)| value.clone())
    }

    fn put<T: serde::Serialize>(&mut self, key: String, value: &T) -> Result<(), String> {
        if self.entries.len() >= Self::CAPACITY && !self.entries.contains_key(&key) {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (stored_at, _))| *stored_at)
                .map(|(key, _)| key.clone())
            {
                self.entries.remove(&oldest);
            }
        }
        self.entries.insert(
            key,
            (
                now_ms(),
                serde_json::to_value(value).map_err(|error| error.to_string())?,
            ),
        );
        Ok(())
    }
}

pub struct FileService {
    runner: Arc<P4Runner>,
    status_cache: Arc<StatusCache>,
    journal: Arc<OperationJournal>,
    contexts: Arc<ContextStore>,
    review_cache: Mutex<ReviewCache>,
    trace_reads: integration_trace::TraceReads,
}

struct RunOptions {
    output_mode: OutputMode,
    /// R9: enforced time family; see `p4::bounds`.
    bound: crate::p4::bounds::IoBound,
    operation_id: Option<String>,
    progress_total: Option<usize>,
    argument_input: Option<Vec<String>>,
}

struct WorkspaceStatusLoad<'a> {
    context: &'a P4Context,
    filespec: &'a str,
    directory: &'a Path,
    local_entries: &'a [LocalEntry],
    local_truncated: bool,
    local_errors: &'a [WorkspaceStatusError],
    operation_prefix: Option<&'a str>,
    app: Option<&'a AppHandle>,
}

impl FileService {
    const WORKSPACE_LIST_SAFETY_LIMIT: usize = 10_000;

    pub fn new(
        runner: Arc<P4Runner>,
        status_cache: Arc<StatusCache>,
        journal: Arc<OperationJournal>,
        contexts: Arc<ContextStore>,
    ) -> Self {
        Self {
            runner,
            status_cache,
            journal,
            contexts,
            review_cache: Mutex::new(ReviewCache::default()),
            trace_reads: integration_trace::TraceReads::default(),
        }
    }

    pub fn clear_review_cache(&self) {
        self.review_cache.lock().entries.clear();
    }

    /// Local directory names are available before any server or ticket checks.
    pub fn workspace_directory(
        context: &P4Context,
        path: Option<&str>,
    ) -> Result<WorkspaceListing, String> {
        let root = canonical_root(context)?;
        let directory = secure_path(&root, path.unwrap_or(""), true)?;
        let scan = scan_workspace_directory(&root, &directory, Self::WORKSPACE_LIST_SAFETY_LIMIT);
        let mut items = scan
            .entries
            .into_iter()
            .map(|local| {
                let status = WorkspaceFileStatus {
                    primary: WorkspacePrimaryState::Unknown,
                    opened_action: None,
                    reconcile_action: None,
                    sync: WorkspaceSyncState::Unknown,
                    resolve: WorkspaceResolveState::Unknown,
                    local: local.local_state,
                    mapped: None,
                    moved_file: None,
                    ignore: None,
                    file_type: None,
                    exclusive_open: None,
                    lock_ownership: None,
                    lock_owner: None,
                    other_open: Vec::new(),
                    can_lock: Some(false),
                    can_unlock: Some(false),
                    lock_reason: Some("P4 status check is pending".into()),
                    completeness: WorkspaceStatusCompleteness::Partial,
                    evidence: vec![WorkspaceStatusEvidence {
                        source: WorkspaceStatusSource::Filesystem,
                        summary: "Local directory entry; P4 status check is pending".into(),
                    }],
                    errors: Vec::new(),
                };
                let mut node = workspace_node_from_local(&root, local, status);
                node.state = "loading".into();
                node
            })
            .collect::<Vec<_>>();
        items.sort_by_key(|node| (node.kind != "directory", node.name.to_lowercase()));
        Ok(WorkspaceListing {
            items,
            completeness: WorkspaceStatusCompleteness::Partial,
            errors: scan.errors,
            operation_ids: Vec::new(),
            truncated: scan.truncated,
            safety_limit: Self::WORKSPACE_LIST_SAFETY_LIMIT,
            cache_freshness: "local".into(),
        })
    }

    #[cfg(test)]
    pub async fn workspace_children(
        &self,
        context: P4Context,
        path: Option<String>,
        force_refresh: bool,
        app: Option<&AppHandle>,
    ) -> Result<WorkspaceListing, String> {
        self.workspace_children_with_operation(context, path, force_refresh, None, app)
            .await
    }

    pub async fn workspace_children_with_operation(
        &self,
        context: P4Context,
        path: Option<String>,
        force_refresh: bool,
        operation_id: Option<String>,
        app: Option<&AppHandle>,
    ) -> Result<WorkspaceListing, String> {
        let root = canonical_root(&context)?;
        let directory = secure_path(&root, path.as_deref().unwrap_or(""), true)?;
        let local_scan =
            scan_workspace_directory(&root, &directory, Self::WORKSPACE_LIST_SAFETY_LIMIT);
        let filespec = client_child_filespec(&context.client, &root, &directory)?;
        let cache_key = StatusCacheKey::new(
            &context.server,
            &context.user,
            &context.client,
            StatusQueryKind::WorkspaceStatus,
            &display_path(&directory),
            2,
        );
        if force_refresh {
            self.status_cache.invalidate(
                &context.server,
                &context.user,
                &context.client,
                &[display_path(&directory)],
                &[StatusQueryKind::WorkspaceStatus],
                InvalidationReason::ManualRefresh,
            );
        }
        let cache_now = now_ms();
        let has_cached_fallback = self.status_cache.peek(&cache_key, cache_now).is_some();
        let local_entries = local_scan.entries.clone();
        let local_truncated = local_scan.truncated;
        let local_errors = local_scan.errors.clone();
        let snapshot = self
            .status_cache
            .get_or_load(cache_key, cache_now, has_cached_fallback, || async {
                self.load_workspace_status(WorkspaceStatusLoad {
                    context: &context,
                    filespec: &filespec,
                    directory: &directory,
                    local_entries: &local_entries,
                    local_truncated,
                    local_errors: &local_errors,
                    operation_prefix: operation_id.as_deref(),
                    app,
                })
                .await
            })
            .await?;
        let mut local_by_key = local_scan
            .entries
            .into_iter()
            .map(|entry| (local_path_key(&entry.absolute_path), entry))
            .collect::<HashMap<_, _>>();
        let mut nodes = snapshot
            .files
            .iter()
            .filter_map(|value| {
                let key = local_path_key(&value.path);
                let local = local_by_key.remove(&key);
                workspace_node(
                    &root,
                    value,
                    local.as_ref(),
                    snapshot.freshness,
                    !snapshot.errors.is_empty(),
                )
            })
            .collect::<Vec<_>>();
        // A fresh local entry without status evidence is unknown, never implicitly untracked.
        for (_, local) in local_by_key {
            if local.local_state == WorkspaceLocalState::Directory {
                let status = WorkspaceFileStatus {
                    primary: WorkspacePrimaryState::Controlled,
                    opened_action: None,
                    reconcile_action: None,
                    sync: WorkspaceSyncState::Unknown,
                    resolve: WorkspaceResolveState::None,
                    local: WorkspaceLocalState::Directory,
                    mapped: None,
                    moved_file: None,
                    ignore: None,
                    file_type: None,
                    exclusive_open: None,
                    lock_ownership: None,
                    lock_owner: None,
                    other_open: Vec::new(),
                    can_lock: None,
                    can_unlock: None,
                    lock_reason: None,
                    completeness: WorkspaceStatusCompleteness::Complete,
                    evidence: vec![WorkspaceStatusEvidence {
                        source: WorkspaceStatusSource::Filesystem,
                        summary:
                            "Directory is listed without inferring or recursively scanning child status"
                                .into(),
                    }],
                    errors: Vec::new(),
                };
                nodes.push(workspace_node_from_local(&root, local, status));
                continue;
            }
            let errors = vec![WorkspaceStatusError {
                source: WorkspaceStatusSource::Filesystem,
                message: "No authoritative P4 status evidence was returned for this path".into(),
            }];
            let status = WorkspaceFileStatus {
                primary: WorkspacePrimaryState::Unknown,
                opened_action: None,
                reconcile_action: None,
                sync: WorkspaceSyncState::Unknown,
                resolve: WorkspaceResolveState::Unknown,
                local: local.local_state,
                mapped: None,
                moved_file: None,
                ignore: None,
                file_type: None,
                exclusive_open: None,
                lock_ownership: Some(FileLockOwnership::Unknown),
                lock_owner: None,
                other_open: Vec::new(),
                can_lock: Some(false),
                can_unlock: Some(false),
                lock_reason: Some(
                    "Lock state is unavailable until authoritative P4 status is loaded".into(),
                ),
                completeness: WorkspaceStatusCompleteness::Partial,
                evidence: vec![WorkspaceStatusEvidence {
                    source: WorkspaceStatusSource::Filesystem,
                    summary: "Path exists in the workspace".into(),
                }],
                errors,
            };
            nodes.push(workspace_node_from_local(&root, local, status));
        }
        nodes.sort_by_key(|node| (node.kind != "directory", node.name.to_lowercase()));
        let response_truncated = nodes.len() > Self::WORKSPACE_LIST_SAFETY_LIMIT;
        if response_truncated {
            nodes.truncate(Self::WORKSPACE_LIST_SAFETY_LIMIT);
        }
        let mut errors = snapshot.errors.clone();
        errors.extend(local_scan.errors);
        for error in nodes.iter().flat_map(|node| node.status.errors.iter()) {
            if !errors.contains(error) {
                errors.push(error.clone());
            }
        }
        let completeness = listing_completeness(
            &nodes,
            &errors,
            snapshot.truncated || local_scan.truncated || response_truncated,
            snapshot.freshness,
        );
        Ok(WorkspaceListing {
            items: nodes,
            completeness,
            errors,
            operation_ids: snapshot.operation_ids,
            truncated: snapshot.truncated || local_scan.truncated || response_truncated,
            safety_limit: Self::WORKSPACE_LIST_SAFETY_LIMIT,
            cache_freshness: cache_freshness_name(snapshot.freshness).into(),
        })
    }

    async fn load_workspace_status(
        &self,
        request: WorkspaceStatusLoad<'_>,
    ) -> Result<StatusSnapshot, String> {
        let WorkspaceStatusLoad {
            context,
            filespec,
            directory,
            local_entries,
            local_truncated,
            local_errors,
            operation_prefix,
            app,
        } = request;
        let mut resolve_preview_error: Option<String> = None;
        let mut reconcile_preview_error: Option<String> = None;
        let fstat = self
            .run_status(
                context,
                "fstat",
                vec![
                    "-Op".into(),
                    "-Or".into(),
                    "-m".into(),
                    (Self::WORKSPACE_LIST_SAFETY_LIMIT + 1).to_string(),
                    "-T".into(),
                    format!(
                        "path,isMapped,haveRev,headRev,headAction,movedFile,unresolved,resolved,{}",
                        crate::p4::locks::command::fstat_fields()
                    ),
                    filespec.into(),
                ],
                status_operation_id(operation_prefix, "fstat"),
                true,
                app,
            )
            .await?;
        let fstat_errors = command_errors(&fstat, WorkspaceStatusSource::Fstat);
        if fstat.exit_code != 0
            && fstat_errors.iter().any(|err| {
                matches!(
                    crate::p4::connection::classify_connection_error(&err.message),
                    ConnectionErrorCode::NetworkError
                        | ConnectionErrorCode::Disconnected
                        | ConnectionErrorCode::SslUntrusted
                        | ConnectionErrorCode::AuthRequired
                        | ConnectionErrorCode::TicketExpired
                )
            })
        {
            return Ok(StatusSnapshot {
                files: Vec::new(),
                freshness: CacheFreshness::Fresh,
                errors: fstat_errors,
                operation_ids: vec![fstat.operation_id],
                truncated: local_truncated,
            });
        }
        if fstat_errors.is_empty()
            && !local_entries.iter().any(|entry| entry.kind == "file")
            && !json_values_iter(&fstat).any(|value| {
                value
                    .get("path")
                    .or_else(|| value.get("clientFile"))
                    .and_then(Value::as_str)
                    .is_some()
            })
        {
            return Ok(StatusSnapshot {
                files: Vec::new(),
                freshness: CacheFreshness::Fresh,
                errors: local_errors.to_vec(),
                operation_ids: vec![fstat.operation_id],
                truncated: local_truncated,
            });
        }
        let opened = self
            .run_status(
                context,
                "opened",
                vec![
                    "-m".into(),
                    (Self::WORKSPACE_LIST_SAFETY_LIMIT + 1).to_string(),
                    filespec.into(),
                ],
                status_operation_id(operation_prefix, "opened"),
                true,
                app,
            )
            .await?;
        let resolve = match self
            .run_status_preview(
                context,
                "resolve",
                vec!["-n".into(), "-N".into(), filespec.into()],
                status_operation_id(operation_prefix, "resolve"),
                app,
            )
            .await
        {
            Ok(resolve) => Some(resolve),
            // The resolve preview only upgrades the fstat-derived state to
            // "conflicted"; it is an optional enrichment. When the p4 client is
            // busy (another P4 tool holding the workspace) it can stall for
            // minutes, so it runs under the short read bound and degrades to
            // "resolve state unknown in this snapshot" instead of failing the
            // whole directory listing and retrying the same scan.
            Err(error) => {
                resolve_preview_error = Some(error);
                None
            }
        };
        let reconcile_filespec = local_child_filespec(directory);
        let empty_reconcile = OperationResult {
            operation_id: String::new(),
            exit_code: 0,
            events: Vec::new(),
            duration_ms: 0,
        };
        let reconcile = match self
            .run_status_preview(
                context,
                "reconcile",
                vec![
                    "-n".into(),
                    "-e".into(),
                    "-a".into(),
                    "-d".into(),
                    "-f".into(),
                    "-l".into(),
                    reconcile_filespec,
                ],
                status_operation_id(operation_prefix, "reconcile"),
                app,
            )
            .await
        {
            Ok(reconcile) => Some(reconcile),
            Err(error) => {
                reconcile_preview_error = Some(error);
                None
            }
        };
        let mut snapshot = status_snapshot(
            &fstat,
            &opened,
            resolve.as_ref(),
            reconcile.as_ref().unwrap_or(&empty_reconcile),
            local_entries,
            local_truncated,
            local_errors,
        );
        if reconcile.is_none() {
            snapshot.operation_ids.retain(|id| !id.is_empty());
        }
        if let Some(message) = resolve_preview_error {
            snapshot.errors.push(WorkspaceStatusError {
                source: WorkspaceStatusSource::ResolvePreview,
                message,
            });
        }
        if let Some(message) = reconcile_preview_error {
            snapshot.errors.push(WorkspaceStatusError {
                source: WorkspaceStatusSource::ReconcilePreview,
                message,
            });
        }
        let known = snapshot
            .files
            .iter()
            .map(|status| local_path_key(&status.path))
            .collect::<HashSet<_>>();
        let ignore_candidates = local_entries
            .iter()
            .filter(|entry| !known.contains(&local_path_key(&entry.absolute_path)))
            .collect::<Vec<_>>();
        for (batch_index, batch) in ignore_batches(&ignore_candidates).into_iter().enumerate() {
            let mut args = vec!["-v".into(), "-i".into()];
            args.extend(batch.iter().map(|entry| entry.absolute_path.clone()));
            let result = self
                .run_status(
                    context,
                    "ignores",
                    args,
                    status_operation_id(operation_prefix, &format!("ignore-{batch_index}")),
                    false,
                    app,
                )
                .await?;
            snapshot.operation_ids.push(result.operation_id.clone());
            let errors = command_errors(&result, WorkspaceStatusSource::Ignore);
            if !errors.is_empty() {
                snapshot.errors.extend(errors);
                continue;
            }
            let matches = parse_ignore_matches(&result, batch.as_slice());
            for entry in batch {
                let key = local_path_key(&entry.absolute_path);
                if let Some(ignore) = matches.get(&key) {
                    snapshot.files.push(CachedFileStatus {
                        path: entry.absolute_path.clone(),
                        depot_path: None,
                        status: FileStatusKind::Ignored,
                        have_revision: None,
                        head_revision: None,
                        changelist_id: None,
                        opened_action: None,
                        reconcile_action: None,
                        sync: WorkspaceSyncState::Unknown,
                        resolve: WorkspaceResolveState::None,
                        local: WorkspaceLocalState::Ignored,
                        mapped: None,
                        moved_file: None,
                        ignore: Some(ignore.clone()),
                        file_type: None,
                        exclusive_open: None,
                        lock_ownership: None,
                        lock_owner: None,
                        other_open: Vec::new(),
                        can_lock: None,
                        can_unlock: None,
                        lock_reason: None,
                        evidence: vec![WorkspaceStatusEvidence {
                            source: WorkspaceStatusSource::Ignore,
                            summary: format!(
                                "Matched ignore rule {} from {}",
                                ignore.rule, ignore.source
                            ),
                        }],
                        errors: Vec::new(),
                    });
                }
            }
            if batch_index > Self::WORKSPACE_LIST_SAFETY_LIMIT / 64 {
                break;
            }
        }
        snapshot
            .files
            .sort_by_cached_key(|status| local_path_key(&status.path));
        if snapshot.files.len() > Self::WORKSPACE_LIST_SAFETY_LIMIT {
            snapshot.files.truncate(Self::WORKSPACE_LIST_SAFETY_LIMIT);
            snapshot.truncated = true;
        }
        Ok(snapshot)
    }

    pub async fn depot_children(
        &self,
        context: P4Context,
        path: Option<String>,
        app: Option<&AppHandle>,
    ) -> Result<Vec<DepotNode>, String> {
        let base = path.unwrap_or_else(|| "//...".into());
        let prefix = base.trim_end_matches("...").trim_end_matches('/');
        if prefix.is_empty() {
            let depots = self.run(&context, "depots", vec![], true, app).await?;
            ensure_success(&depots, "depots")?;
            return Ok(depot_roots(&depots));
        }
        let dirs = self
            .run(&context, "dirs", vec![format!("{}/*", prefix)], true, app)
            .await?;
        let files = self
            .run(
                &context,
                "files",
                vec!["-e".into(), format!("{}/*", prefix)],
                true,
                app,
            )
            .await?;
        ensure_success_or_no_match(&dirs, "dirs")?;
        ensure_success_or_no_match(&files, "files")?;
        let mut nodes = Vec::new();
        for value in json_values(&dirs) {
            if let Some(path) = value.get("dir").and_then(Value::as_str) {
                nodes.push(DepotNode {
                    id: path.into(),
                    name: path.rsplit('/').next().unwrap_or(path).into(),
                    kind: "directory".into(),
                    depot_path: path.into(),
                    head_revision: None,
                    head_action: None,
                    has_children: Some(true),
                });
            }
        }
        for value in json_values(&files) {
            if let Some(path) = value.get("depotFile").and_then(Value::as_str) {
                nodes.push(DepotNode {
                    id: path.into(),
                    name: path.rsplit('/').next().unwrap_or(path).into(),
                    kind: "file".into(),
                    depot_path: path.into(),
                    head_revision: number(&value, "rev"),
                    head_action: value
                        .get("action")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    has_children: Some(false),
                });
            }
        }
        Ok(nodes)
    }

    pub async fn resolve_path(
        &self,
        context: P4Context,
        request: PathResolveRequest,
        app: Option<&AppHandle>,
    ) -> Result<PathResolveResult, String> {
        let root = canonical_root(&context)?;
        let input = request.input.trim();
        if input.starts_with("//") {
            let result = self
                .run(&context, "where", vec![input.into()], true, app)
                .await?;
            let value = json_values(&result).into_iter().next();
            let local = value
                .as_ref()
                .and_then(|v| v.get("path"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            return Ok(PathResolveResult {
                found: local.is_some(),
                input_kind: "depot".into(),
                absolute_path: local.clone(),
                relative_path: local
                    .as_ref()
                    .and_then(|path| plain_relative(&root, Path::new(path))),
                depot_path: Some(input.into()),
                reason: local
                    .is_none()
                    .then(|| "Path is outside the current client view".into()),
            });
        }
        let absolute_input = Path::new(input).is_absolute();
        let candidate = secure_path(&root, input, false).ok();
        Ok(PathResolveResult {
            found: candidate.is_some(),
            input_kind: if absolute_input {
                "absolute"
            } else {
                "relative"
            }
            .into(),
            absolute_path: candidate.as_ref().map(|p| display_path(p)),
            relative_path: candidate
                .as_ref()
                .and_then(|p| p.strip_prefix(&root).ok())
                .map(|p| p.to_string_lossy().to_string()),
            depot_path: None,
            reason: candidate
                .is_none()
                .then(|| "Path is outside the current workspace".into()),
        })
    }

    pub async fn perform(
        &self,
        context: P4Context,
        request: FileActionRequest,
        app: Option<&AppHandle>,
    ) -> Result<FileActionResult, String> {
        if matches!(
            request.action,
            FileAction::GetLatest | FileAction::GetRevision
        ) {
            return Err("Sync mutations must use the preview_sync and confirm_sync APIs".into());
        }
        let invalidation_reason = if request.action == FileAction::Refresh {
            InvalidationReason::ManualRefresh
        } else {
            InvalidationReason::FileMutation
        };
        let operation_id = request
            .operation_id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let progress_total = request.paths.len().max(1);
        let affected_paths = request.paths.clone();
        let plan = crate::p4::files::command::plan(&request)?;
        let ActionPlan::P4(invocation) = plan else {
            let ActionPlan::DeleteLocal { paths } = plan else {
                unreachable!();
            };
            let root = canonical_root(&context)?;
            let targets = paths
                .iter()
                .map(|path| secure_path(&root, path, true).map(|target| (path.clone(), target)))
                .collect::<Result<Vec<_>, _>>()?;
            let app = app.cloned();
            let local_operation_id = operation_id.clone();
            let _ = self.journal.start(
                &operation_id,
                &connection_id(&context.server, &context.user, &context.client),
                &context.client,
                OperationSource::Gui,
                OperationCategory::LocalFile,
            );
            emit_progress(app.as_ref(), &local_operation_id, EventKind::Queued, 0.0);
            let group = self.runner.begin_operation_group(operation_id.clone());
            let guard = self
                .runner
                .lock_write_transaction(&context, &operation_id)
                .await?;
            let total = targets.len().max(1);
            let local_result =
                tokio::task::spawn_blocking(move || -> Result<FileActionResult, String> {
                    let guard = guard; // I/O owns admission even if awaiting UI task is dropped.
                    let _group = group; // the blocking local I/O owns this cancellation token
                    emit_progress(app.as_ref(), &local_operation_id, EventKind::Started, 2.0);
                    let mut acknowledged = 0usize;
                    let result = super::local_action::run(
                        &local_operation_id,
                        &targets,
                        || _group.ensure_active().is_ok(),
                        |target| {
                            let outcome = trash::delete(target).map_err(|error| error.to_string());
                            if outcome.is_ok() {
                                acknowledged += 1;
                                let percent = 2.0 + (acknowledged as f32 / total as f32) * 93.0;
                                emit_progress(
                                    app.as_ref(),
                                    &local_operation_id,
                                    EventKind::Progress,
                                    percent,
                                );
                            }
                            outcome
                        },
                    );
                    match result
                        .execution
                        .as_ref()
                        .map(|execution| execution.outcome.as_str())
                    {
                        Some("commandCompleted") => emit_progress(
                            app.as_ref(),
                            &local_operation_id,
                            EventKind::Completed,
                            100.0,
                        ),
                        Some("notDispatched") => emit_progress(
                            app.as_ref(),
                            &local_operation_id,
                            EventKind::Cancelled,
                            0.0,
                        ),
                        _ => emit_progress(
                            app.as_ref(),
                            &local_operation_id,
                            EventKind::Error,
                            100.0,
                        ),
                    }
                    // S1B fence: a clean known end state is verified; unknown keeps a
                    // conservative durable fence; nothing is replayed or retried.
                    let verified = result
                        .execution
                        .as_ref()
                        .is_some_and(|execution| execution.outcome != "unknown");
                    guard.finish(verified)?;
                    Ok(result)
                })
                .await
                .map_err(|error| error.to_string())??;
            let outcome = local_result
                .execution
                .as_ref()
                .map(|execution| execution.outcome.as_str())
                .unwrap_or("unknown");
            match outcome {
                "commandCompleted" => {
                    let _ = self
                        .journal
                        .finish(&operation_id, JournalState::Succeeded, None);
                }
                "notDispatched" => {
                    let _ = self
                        .journal
                        .finish(&operation_id, JournalState::Cancelled, None);
                }
                _ => {
                    let _ = self.journal.finish(
                        &operation_id,
                        JournalState::Failed,
                        Some(OperationFailureKind::CommandFailure),
                    );
                }
            }
            if outcome != "notDispatched" {
                self.invalidate_status(&context, &affected_paths, invalidation_reason);
            }
            return Ok(local_result);
        };
        let operation = self
            .run_mode(
                &context,
                invocation.command,
                invocation.args,
                RunOptions {
                    output_mode: invocation.output_mode,
                    // A file mutation (edit/add/delete/revert) may wait on a
                    // server-side lock, so it gets the mutation family.
                    bound: crate::p4::bounds::IoBound::Command,
                    operation_id: Some(operation_id),
                    progress_total: Some(progress_total),
                    argument_input: invocation.argument_input,
                },
                app,
            )
            .await?;
        if operation.exit_code != 0 {
            return Err(event_text(&operation));
        }
        self.invalidate_status(&context, &affected_paths, invalidation_reason);
        Ok(FileActionResult {
            execution: None,
            operation: Some(operation),
            affected_paths,
            message: format!("{} completed", invocation.command),
        })
    }

    pub(crate) fn invalidate_status(
        &self,
        context: &P4Context,
        paths: &[String],
        reason: InvalidationReason,
    ) {
        self.review_cache.lock().entries.clear();
        let local_paths = if paths.iter().any(|path| path.starts_with("//")) {
            Vec::new()
        } else {
            paths.to_vec()
        };
        self.status_cache.invalidate(
            &context.server,
            &context.user,
            &context.client,
            &local_paths,
            &[
                StatusQueryKind::WorkspaceStatus,
                StatusQueryKind::Opened,
                StatusQueryKind::Reconcile,
            ],
            reason,
        );
    }

    pub async fn diff(
        &self,
        request: DiffRequest,
        app: Option<&AppHandle>,
    ) -> Result<DiffResult, String> {
        const MAX_TEXT_BYTES: u64 = 4 * 1024 * 1024;
        const MAX_TEXT_LINES: usize = 100_000;
        const MAX_DIFF_BYTES: usize = 8 * 1024 * 1024;
        request.validate_explicit_pair()?;
        let context = self.validate_review_scope(&request.scope)?;
        let right_scope = request.right_file_identity.as_ref().map(|path| {
            let mut scope = request.scope.clone();
            scope.file_identity = path.clone();
            scope
        });
        if let Some(scope) = &right_scope {
            self.validate_review_scope(scope)?;
        }
        let cache_key = format!(
            "diff:{}:{}",
            review_fingerprint(&request.scope),
            serde_json::to_string(&(&request.left, &request.right, &request.right_file_identity))
                .map_err(|e| e.to_string())?
        );
        if !request.refresh {
            if let Some(cached) = self.review_cache.lock().get(&cache_key) {
                return serde_json::from_value(cached).map_err(|error| error.to_string());
            }
        }
        let root_id = request
            .operation_id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let operation = self.runner.begin_operation_group(root_id.clone());
        let has_shelf = matches!(request.left, RevisionReference::Shelf { .. })
            || matches!(request.right, RevisionReference::Shelf { .. });
        let inspection = self
            .inspect_review_file(
                &context,
                &request.scope.file_identity,
                has_shelf,
                &root_id,
                app,
            )
            .await?;
        let mut operation_ids = inspection.operation_ids.clone();
        let left = self
            .load_diff_side(
                &context,
                &inspection,
                request.left,
                MAX_TEXT_BYTES,
                format!("{root_id}:left"),
                app,
            )
            .await?;
        operation_ids.extend(left.operation_ids.iter().cloned());
        let right_inspection = if let Some(scope) = right_scope
            .as_ref()
            .filter(|scope| scope.file_identity != request.scope.file_identity)
        {
            let value = self
                .inspect_review_file(&context, &scope.file_identity, false, &root_id, app)
                .await?;
            operation_ids.extend(value.operation_ids.iter().cloned());
            Some(value)
        } else {
            None
        };
        let right = self
            .load_diff_side(
                &context,
                right_inspection.as_ref().unwrap_or(&inspection),
                request.right,
                MAX_TEXT_BYTES,
                format!("{root_id}:right"),
                app,
            )
            .await?;
        operation_ids.extend(right.operation_ids.iter().cloned());
        self.ensure_review_scope_current(&request.scope)?;
        operation.ensure_active()?;

        let binary = left.metadata.binary || right.metadata.binary;
        let unsupported = left.unsupported || right.unsupported;
        if binary || unsupported {
            let reason = [&left, &right]
                .into_iter()
                .filter(|side| side.unsupported || side.metadata.binary)
                .find_map(|side| side.reason.clone());
            let truncated = left.truncated || right.truncated;
            let result = DiffResult {
                path: inspection.depot_path,
                left: left.metadata,
                right: right.metadata,
                unified: String::new(),
                left_text: None,
                right_text: None,
                stats: DiffStats::default(),
                binary,
                unsupported,
                reason,
                identical: left.digest == right.digest && left.exists == right.exists,
                truncated,
                partial: truncated,
                operation_ids,
            };
            self.ensure_review_scope_current(&request.scope)?;
            operation.ensure_active()?;
            self.review_cache.lock().put(cache_key, &result)?;
            return Ok(result);
        }
        let left_text = left.text.unwrap_or_default();
        let right_text = right.text.unwrap_or_default();
        let left_lines = left_text.lines().count();
        let right_lines = right_text.lines().count();
        if left_lines > MAX_TEXT_LINES || right_lines > MAX_TEXT_LINES {
            let result = DiffResult {
                path: inspection.depot_path,
                left: left.metadata,
                right: right.metadata,
                unified: String::new(),
                left_text: None,
                right_text: None,
                stats: DiffStats::default(),
                binary: false,
                unsupported: true,
                reason: Some(format!(
                    "Text diff exceeds the {MAX_TEXT_LINES} line safety limit"
                )),
                identical: normalize_diff_text(&left_text) == normalize_diff_text(&right_text),
                truncated: true,
                partial: true,
                operation_ids,
            };
            self.ensure_review_scope_current(&request.scope)?;
            operation.ensure_active()?;
            self.review_cache.lock().put(cache_key, &result)?;
            return Ok(result);
        }
        let (mut unified, stats) = build_unified_diff(
            &left_text,
            &right_text,
            &left.metadata.label,
            &right.metadata.label,
        );
        let identical = left.exists == right.exists && stats.additions == 0 && stats.deletions == 0;
        let truncated = truncate_utf8(&mut unified, MAX_DIFF_BYTES);
        let result = DiffResult {
            path: inspection.depot_path,
            left: left.metadata,
            right: right.metadata,
            unified,
            left_text: (!truncated).then_some(left_text),
            right_text: (!truncated).then_some(right_text),
            stats,
            binary: false,
            unsupported: false,
            reason: truncated.then(|| "Diff output reached the 8 MiB safety limit".into()),
            identical,
            truncated,
            partial: truncated,
            operation_ids,
        };
        self.ensure_review_scope_current(&request.scope)?;
        operation.ensure_active()?;
        self.review_cache.lock().put(cache_key, &result)?;
        Ok(result)
    }

    pub async fn shelf_preview(
        &self,
        request: ShelfFilePreviewRequest,
        app: Option<&AppHandle>,
    ) -> Result<ShelfFilePreview, String> {
        const MAX_TEXT_BYTES: u64 = 4 * 1024 * 1024;
        let context = self.validate_review_scope(&request.scope)?;
        let cache_key = format!(
            "shelf-preview:{}:{}",
            review_fingerprint(&request.scope),
            request.change_id
        );
        if !request.refresh {
            if let Some(cached) = self.review_cache.lock().get(&cache_key) {
                return serde_json::from_value(cached).map_err(|error| error.to_string());
            }
        }
        let operation_id = request
            .operation_id
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let operation = self.runner.begin_operation_group(operation_id.clone());
        let inspection = self
            .inspect_review_file(
                &context,
                &request.scope.file_identity,
                true,
                &operation_id,
                app,
            )
            .await?;
        let loaded = self
            .load_shelf_diff_side(
                &context,
                &inspection,
                request.change_id,
                MAX_TEXT_BYTES,
                format!("{operation_id}:shelf"),
                app,
            )
            .await?;
        self.ensure_review_scope_current(&request.scope)?;
        operation.ensure_active()?;
        let mut operation_ids = inspection.operation_ids;
        operation_ids.extend(loaded.operation_ids);
        let result = ShelfFilePreview {
            side: loaded.metadata,
            content: loaded.text,
            encoding: "UTF-8".into(),
            truncated: loaded.truncated,
            unsupported: loaded.unsupported || !loaded.exists,
            reason: loaded.reason,
            operation_ids,
        };
        self.ensure_review_scope_current(&request.scope)?;
        operation.ensure_active()?;
        self.review_cache.lock().put(cache_key, &result)?;
        Ok(result)
    }

    pub async fn history(
        &self,
        request: FileHistoryRequest,
        app: Option<&AppHandle>,
    ) -> Result<FileHistoryPage, String> {
        if !(1..=500).contains(&request.page_size) {
            return Err("History pageSize must be between 1 and 500".into());
        }
        let context = self.validate_review_scope(&request.scope)?;
        let fingerprint = review_fingerprint(&request.scope);
        let cache_key = format!(
            "history:{fingerprint}:{}:{}",
            request.page_size,
            request.cursor.as_deref().unwrap_or_default()
        );
        if !request.refresh {
            if let Some(cached) = self.review_cache.lock().get(&cache_key) {
                return serde_json::from_value(cached).map_err(|error| error.to_string());
            }
        }
        let upper_revision = request
            .cursor
            .as_deref()
            .map(|cursor| decode_review_cursor(cursor, &fingerprint, "history"))
            .transpose()?;
        let path = escape_review_filespec(&request.scope.file_identity);
        let spec = upper_revision
            .map(|revision| format!("{path}#1,#{revision}"))
            .unwrap_or(path);
        let operation_id = request
            .operation_id
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let operation = self.runner.begin_operation_group(operation_id.clone());
        let result = self
            .run_status(
                &context,
                "filelog",
                vec![
                    "-m".into(),
                    (request.page_size + 1).to_string(),
                    "-l".into(),
                    "-t".into(),
                    spec,
                ],
                Some(format!("{operation_id}:history")),
                true,
                app,
            )
            .await?;
        ensure_success(&result, "filelog")?;
        let mut items = parse_filelog_result(&result);
        if items.is_empty() {
            return Err("File has no visible revision history or is not mapped/accessible".into());
        }
        items.sort_by_key(|revision| std::cmp::Reverse(revision.revision));
        items.dedup_by(|a, b| a.depot_path == b.depot_path && a.revision == b.revision);
        let has_more = items.len() > request.page_size;
        items.truncate(request.page_size);
        let next_cursor = has_more
            .then(|| items.last().map(|item| item.revision - 1))
            .flatten()
            .filter(|revision| *revision > 0)
            .map(|revision| encode_review_cursor(&fingerprint, "history", revision));
        self.ensure_review_scope_current(&request.scope)?;
        operation.ensure_active()?;
        let has_more = has_more && next_cursor.is_some();
        let page = FileHistoryPage {
            items,
            next_cursor,
            has_more,
            partial: false,
            truncated: false,
            operation_ids: vec![result.operation_id],
        };
        self.ensure_review_scope_current(&request.scope)?;
        operation.ensure_active()?;
        self.review_cache.lock().put(cache_key, &page)?;
        Ok(page)
    }

    pub async fn graph(
        &self,
        request: RevisionGraphRequest,
        app: Option<&AppHandle>,
    ) -> Result<RevisionGraph, String> {
        if !(10..=2_000).contains(&request.revision_limit) {
            return Err("Revision graph revisionLimit must be between 10 and 2000".into());
        }
        let context = self.validate_review_scope(&request.scope)?;
        let fingerprint = review_fingerprint(&request.scope);
        let cache_key = format!(
            "graph:{fingerprint}:{}:{}",
            request.revision_limit,
            request.cursor.as_deref().unwrap_or_default()
        );
        if !request.refresh {
            if let Some(cached) = self.review_cache.lock().get(&cache_key) {
                return serde_json::from_value(cached).map_err(|error| error.to_string());
            }
        }
        let limit = request
            .cursor
            .as_deref()
            .map(|cursor| decode_review_cursor(cursor, &fingerprint, "graph"))
            .transpose()?
            .map(|value| value as usize)
            .unwrap_or(request.revision_limit)
            .clamp(10, 2_000);
        let operation_id = request
            .operation_id
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let operation = self.runner.begin_operation_group(operation_id.clone());
        let result = self
            .run_status(
                &context,
                "filelog",
                vec![
                    "-m".into(),
                    (limit + 1).to_string(),
                    "-l".into(),
                    "-t".into(),
                    escape_review_filespec(&request.scope.file_identity),
                ],
                Some(format!("{operation_id}:graph")),
                true,
                app,
            )
            .await?;
        ensure_success(&result, "filelog")?;
        let mut revisions = parse_filelog_result(&result);
        if revisions.is_empty() {
            return Err("File has no visible revision graph or is not accessible".into());
        }
        let has_more = revisions.len() > limit;
        revisions.truncate(limit);
        let (nodes, edges, partial) = build_revision_graph(revisions);
        let next_limit = (limit + request.revision_limit).min(2_000);
        let next_cursor = (has_more && next_limit > limit)
            .then(|| encode_review_cursor(&fingerprint, "graph", next_limit as i64));
        self.ensure_review_scope_current(&request.scope)?;
        operation.ensure_active()?;
        let graph = RevisionGraph {
            nodes,
            edges,
            next_cursor,
            has_more: has_more && next_limit > limit,
            partial,
            truncated: has_more && next_limit == 2_000,
            operation_ids: vec![result.operation_id],
        };
        self.ensure_review_scope_current(&request.scope)?;
        operation.ensure_active()?;
        self.review_cache.lock().put(cache_key, &graph)?;
        Ok(graph)
    }

    fn validate_review_scope(&self, scope: &FileReviewScope) -> Result<P4Context, String> {
        let (profile, generation, context) = self.contexts.swarm_snapshot();
        validate_review_snapshot(scope, &context, generation, &profile)?;
        if scope.file_identity.trim().is_empty() || scope.file_identity.contains(['\r', '\n', '\0'])
        {
            return Err("File identity is empty or contains control characters".into());
        }
        Ok(context)
    }

    fn ensure_review_scope_current(&self, scope: &FileReviewScope) -> Result<(), String> {
        let (profile, generation, context) = self.contexts.swarm_snapshot();
        validate_review_snapshot(scope, &context, generation, &profile)
    }

    async fn inspect_review_file(
        &self,
        context: &P4Context,
        identity: &str,
        allow_shelf_only: bool,
        operation_root: &str,
        app: Option<&AppHandle>,
    ) -> Result<ReviewInspection, String> {
        let result = self
            .run_status(
                context,
                "fstat",
                vec![
                    "-Ol".into(),
                    "-Op".into(),
                    "-Os".into(),
                    escape_review_filespec(identity),
                ],
                Some(format!("{operation_root}:fstat")),
                true,
                app,
            )
            .await?;
        if allow_shelf_only {
            // Another client's shelved add has no ordinary fstat record yet.
            ensure_success_or_no_match(&result, "fstat")?;
        } else {
            ensure_success(&result, "fstat")?;
        }
        let value = json_values(&result)
            .into_iter()
            .find(|value| value.get("depotFile").is_some())
            .unwrap_or_default();
        let depot_file = value.get("depotFile").and_then(Value::as_str);
        let lookup = depot_file
            .or_else(|| allow_shelf_only.then_some(identity))
            .ok_or("File is missing, unmapped, or not visible to this client")?;
        let where_result = self
            .run_status(
                context,
                "where",
                vec![escape_review_filespec(lookup)],
                Some(format!("{operation_root}:where")),
                true,
                app,
            )
            .await?;
        let mapping = (where_result.exit_code == 0)
            .then(|| {
                json_values(&where_result)
                    .into_iter()
                    .find(|row| row.get("path").is_some() && row.get("unmap").is_none())
            })
            .flatten()
            .unwrap_or_default();
        let depot_path = depot_file
            .or_else(|| mapping.get("depotFile").and_then(Value::as_str))
            .or_else(|| identity.starts_with("//").then_some(identity))
            .map(crate::p4::history::decode_filespec)
            .ok_or("File is missing, unmapped, or not visible to this client")?;
        let local_path = mapping
            .get("path")
            .and_then(Value::as_str)
            .map(crate::p4::history::decode_filespec);
        Ok(ReviewInspection {
            operation_ids: vec![result.operation_id, where_result.operation_id],
            depot_path,
            local_path,
            head_type: value
                .get("headType")
                .and_then(Value::as_str)
                .map(str::to_owned),
            have_revision: number(&value, "haveRev"),
            head_revision: number(&value, "headRev"),
            head_size: value.get("fileSize").and_then(value_u64),
            head_digest: value
                .get("digest")
                .and_then(Value::as_str)
                .map(str::to_owned),
        })
    }

    async fn load_diff_side(
        &self,
        context: &P4Context,
        inspection: &ReviewInspection,
        reference: RevisionReference,
        max_text_bytes: u64,
        operation_id: String,
        app: Option<&AppHandle>,
    ) -> Result<LoadedDiffSide, String> {
        if reference == RevisionReference::Workspace {
            return load_workspace_side(inspection, max_text_bytes, reference);
        }
        if let RevisionReference::Shelf { change_id } = reference {
            return self
                .load_shelf_diff_side(
                    context,
                    inspection,
                    change_id,
                    max_text_bytes,
                    operation_id,
                    app,
                )
                .await;
        }
        let revision = match reference {
            RevisionReference::Have => inspection.have_revision,
            RevisionReference::Head => inspection.head_revision,
            RevisionReference::Revision { revision } if revision > 0 => Some(revision),
            RevisionReference::Revision { .. } => return Err("Revision must be positive".into()),
            RevisionReference::Workspace => unreachable!(),
            RevisionReference::Shelf { .. } => unreachable!(),
        };
        let Some(revision) = revision else {
            return Ok(missing_diff_side(reference, &inspection.depot_path));
        };
        let spec = format!(
            "{}#{revision}",
            escape_filespec_literal(&inspection.depot_path)
        );
        let history = self
            .run_status(
                context,
                "filelog",
                vec![
                    "-m".into(),
                    "1".into(),
                    "-l".into(),
                    "-t".into(),
                    spec.clone(),
                ],
                Some(format!("{operation_id}:meta")),
                true,
                app,
            )
            .await?;
        ensure_success(&history, "filelog")?;
        let revision_info = parse_filelog_result(&history).into_iter().next();
        let file_type = revision_info
            .as_ref()
            .map(|item| item.file_type.clone())
            .filter(|value| !value.is_empty())
            .or_else(|| inspection.head_type.clone());
        let size = revision_info
            .as_ref()
            .and_then(|item| item.file_size)
            .or_else(|| {
                (reference == RevisionReference::Head)
                    .then_some(inspection.head_size)
                    .flatten()
            });
        let digest = revision_info
            .as_ref()
            .and_then(|item| item.digest.clone())
            .or_else(|| {
                (reference == RevisionReference::Head)
                    .then(|| inspection.head_digest.clone())
                    .flatten()
            });
        let binary = file_type.as_deref().is_some_and(is_binary_file_type);
        let unsupported = file_type.as_deref().is_some_and(is_symlink_file_type);
        let metadata = DiffSide {
            reference: reference.clone(),
            label: reference_label(&reference, Some(revision)),
            depot_path: inspection.depot_path.clone(),
            revision: Some(revision),
            file_type,
            size,
            digest: digest.clone(),
            exists: true,
            binary,
        };
        if binary || unsupported || size.is_some_and(|value| value > max_text_bytes) {
            return Ok(LoadedDiffSide {
                metadata,
                text: None,
                digest,
                exists: true,
                unsupported: unsupported || size.is_some_and(|value| value > max_text_bytes),
                truncated: size.is_some_and(|value| value > max_text_bytes),
                reason: if unsupported {
                    Some("Symlink revisions are not rendered as text".into())
                } else if size.is_some_and(|value| value > max_text_bytes) {
                    Some("File exceeds the 4 MiB text diff safety limit".into())
                } else {
                    Some("Binary file revisions are shown as metadata only".into())
                },
                operation_ids: vec![history.operation_id],
            });
        }
        let printed = self
            .run_status(
                context,
                "print",
                vec!["-q".into(), spec],
                Some(format!("{operation_id}:print")),
                true,
                app,
            )
            .await?;
        ensure_success(&printed, "print")?;
        let text = printed_text(&printed)?;
        let digest = digest.or_else(|| Some(sha256_hex(text.as_bytes())));
        Ok(LoadedDiffSide {
            metadata,
            text: Some(text),
            digest,
            exists: true,
            unsupported: false,
            truncated: false,
            reason: None,
            operation_ids: vec![history.operation_id, printed.operation_id],
        })
    }

    async fn load_shelf_diff_side(
        &self,
        context: &P4Context,
        inspection: &ReviewInspection,
        change_id: i64,
        max_text_bytes: u64,
        operation_id: String,
        app: Option<&AppHandle>,
    ) -> Result<LoadedDiffSide, String> {
        if change_id <= 0 {
            return Err("Shelved revision requires a positive changelist ID".into());
        }
        let reference = RevisionReference::Shelf { change_id };
        // Without the revision selector, fstat can omit the size of a shelved add.
        let spec = format!(
            "{}@={change_id}",
            escape_filespec_literal(&inspection.depot_path)
        );
        let metadata_result = self
            .run_status(
                context,
                "fstat",
                vec![
                    "-Ol".into(),
                    "-Rs".into(),
                    "-e".into(),
                    change_id.to_string(),
                    "-T".into(),
                    "depotFile,action,shelvedType,shelvedSize,shelvedDigest,type,fileSize,digest"
                        .into(),
                    spec.clone(),
                ],
                Some(format!("{operation_id}:meta")),
                true,
                app,
            )
            .await?;
        if metadata_result.exit_code != 0 {
            return Ok(missing_shelf_diff_side(reference, &inspection.depot_path));
        }
        let Some(value) = json_values(&metadata_result)
            .into_iter()
            .find(|value| value.get("depotFile").is_some())
        else {
            return Ok(missing_shelf_diff_side(reference, &inspection.depot_path));
        };
        let action = text(&value, "action").to_ascii_lowercase();
        let deleted = matches!(action.as_str(), "delete" | "move/delete");
        let absent = deleted || action == "purge";
        let file_type = value
            .get("shelvedType")
            .or_else(|| value.get("type"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let size = value
            .get("shelvedSize")
            .or_else(|| value.get("fileSize"))
            .and_then(value_u64);
        let digest = value
            .get("shelvedDigest")
            .or_else(|| value.get("digest"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let binary = file_type.as_deref().is_some_and(is_binary_file_type);
        let symlink = file_type.as_deref().is_some_and(is_symlink_file_type);
        let text_delete = deleted && file_type.is_some() && !binary && !symlink;
        let metadata = DiffSide {
            reference: reference.clone(),
            label: reference_label(&reference, None),
            depot_path: inspection.depot_path.clone(),
            revision: None,
            file_type,
            size,
            digest: digest.clone(),
            exists: !absent,
            binary,
        };
        if absent || binary || symlink || size.is_some_and(|value| value > max_text_bytes) {
            return Ok(LoadedDiffSide {
                metadata,
                text: None,
                digest,
                exists: !absent,
                // A confirmed text deletion is an empty diff side, with no content to preview.
                unsupported: !text_delete,
                truncated: !absent && size.is_some_and(|value| value > max_text_bytes),
                reason: Some(if absent {
                    "The shelved action deletes this file; no shelved text exists.".into()
                } else if symlink {
                    "Shelved symlinks are shown as metadata only.".into()
                } else if binary {
                    "Shelved binary content is shown as metadata only.".into()
                } else {
                    "Shelved file exceeds the 4 MiB text diff safety limit.".into()
                }),
                operation_ids: vec![metadata_result.operation_id],
            });
        }
        let printed = self
            .run_status(
                context,
                "print",
                vec!["-q".into(), spec],
                Some(format!("{operation_id}:print")),
                true,
                app,
            )
            .await?;
        ensure_success(&printed, "print shelved revision")?;
        let text = printed_text(&printed)?;
        let digest = digest.or_else(|| Some(sha256_hex(text.as_bytes())));
        Ok(LoadedDiffSide {
            metadata,
            text: Some(text),
            digest,
            exists: true,
            unsupported: false,
            truncated: false,
            reason: None,
            operation_ids: vec![metadata_result.operation_id, printed.operation_id],
        })
    }
    async fn run(
        &self,
        context: &P4Context,
        command: &str,
        args: Vec<String>,
        json: bool,
        app: Option<&AppHandle>,
    ) -> Result<OperationResult, String> {
        self.run_mode(
            context,
            command,
            args,
            RunOptions {
                output_mode: if json {
                    OutputMode::JsonLines
                } else {
                    OutputMode::Text
                },
                // Plain reads: status, history, graph, diff. A long read may
                // legitimately take minutes on a big depot, so this is the
                // long-read family rather than the short probe.
                bound: crate::p4::bounds::IoBound::ReadLong,
                operation_id: None,
                progress_total: None,
                argument_input: None,
            },
            app,
        )
        .await
    }

    async fn run_status(
        &self,
        context: &P4Context,
        command: &str,
        args: Vec<String>,
        operation_id: Option<String>,
        json: bool,
        app: Option<&AppHandle>,
    ) -> Result<OperationResult, String> {
        self.run_mode(
            context,
            command,
            args,
            RunOptions {
                output_mode: if json {
                    OutputMode::JsonLines
                } else {
                    OutputMode::Text
                },
                // Status queries share the long-read family with plain reads.
                bound: crate::p4::bounds::IoBound::ReadLong,
                operation_id,
                progress_total: None,
                argument_input: None,
            },
            app,
        )
        .await
    }

    /// A read-only enrichment inside a larger listing. Unlike [`Self::run_status`]
    /// it uses the short read family: these previews are optional, so a slow or
    /// client-locked p4 must report quickly instead of holding the listing (and
    /// the progress row) for the whole long-read bound.
    async fn run_status_preview(
        &self,
        context: &P4Context,
        command: &str,
        args: Vec<String>,
        operation_id: Option<String>,
        app: Option<&AppHandle>,
    ) -> Result<OperationResult, String> {
        self.run_mode(
            context,
            command,
            args,
            RunOptions {
                output_mode: OutputMode::JsonLines,
                bound: crate::p4::bounds::IoBound::Read,
                operation_id,
                progress_total: None,
                argument_input: None,
            },
            app,
        )
        .await
    }

    async fn run_mode(
        &self,
        context: &P4Context,
        command: &str,
        args: Vec<String>,
        options: RunOptions,
        app: Option<&AppHandle>,
    ) -> Result<OperationResult, String> {
        self.runner
            .run_with_progress(
                P4CommandRequest {
                    bound: options.bound,
                    operation_id: options.operation_id,
                    source: OperationSource::Gui,
                    command: command.into(),
                    args,
                    context: context.clone(),
                    output_mode: options.output_mode,
                    timeout_ms: None,
                    input: None,
                },
                app,
                options.progress_total,
                options.argument_input,
            )
            .await
            .map_err(|error| error.to_string())
    }
}

struct ReviewInspection {
    operation_ids: Vec<String>,
    depot_path: String,
    local_path: Option<String>,
    head_type: Option<String>,
    have_revision: Option<i64>,
    head_revision: Option<i64>,
    head_size: Option<u64>,
    head_digest: Option<String>,
}

struct LoadedDiffSide {
    metadata: DiffSide,
    text: Option<String>,
    digest: Option<String>,
    exists: bool,
    unsupported: bool,
    truncated: bool,
    reason: Option<String>,
    operation_ids: Vec<String>,
}

fn load_workspace_side(
    inspection: &ReviewInspection,
    max_text_bytes: u64,
    reference: RevisionReference,
) -> Result<LoadedDiffSide, String> {
    let Some(local_path) = inspection.local_path.as_deref() else {
        return Ok(missing_diff_side(reference, &inspection.depot_path));
    };
    let path = Path::new(local_path);
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(missing_diff_side(reference, &inspection.depot_path));
        }
        Err(error) => return Err(format!("Cannot inspect workspace file: {error}")),
    };
    let file_type = inspection.head_type.clone();
    let symlink =
        metadata.file_type().is_symlink() || file_type.as_deref().is_some_and(is_symlink_file_type);
    let binary_type = file_type.as_deref().is_some_and(is_binary_file_type);
    let size = metadata.len();
    let digest = hash_file(path)?;
    let mut side = DiffSide {
        reference,
        label: "Workspace".into(),
        depot_path: inspection.depot_path.clone(),
        revision: None,
        file_type,
        size: Some(size),
        digest: Some(digest.clone()),
        exists: true,
        binary: binary_type,
    };
    if symlink || binary_type || size > max_text_bytes {
        return Ok(LoadedDiffSide {
            metadata: side,
            text: None,
            digest: Some(digest),
            exists: true,
            unsupported: symlink || size > max_text_bytes,
            truncated: size > max_text_bytes,
            reason: if symlink {
                Some("Workspace symlinks are not followed or rendered as text".into())
            } else if size > max_text_bytes {
                Some("File exceeds the 4 MiB text diff safety limit".into())
            } else {
                Some("Binary workspace files are shown as metadata only".into())
            },
            operation_ids: Vec::new(),
        });
    }
    let bytes = fs::read(path).map_err(|error| format!("Cannot read workspace file: {error}"))?;
    if bytes.iter().take(8_192).any(|byte| *byte == 0) && !looks_like_utf16(&bytes) {
        side.binary = true;
        return Ok(LoadedDiffSide {
            metadata: side,
            text: None,
            digest: Some(digest),
            exists: true,
            unsupported: false,
            truncated: false,
            reason: Some("Workspace content contains binary NUL bytes".into()),
            operation_ids: Vec::new(),
        });
    }
    let text = decode_text(&bytes)?;
    Ok(LoadedDiffSide {
        metadata: side,
        text: Some(text),
        digest: Some(digest),
        exists: true,
        unsupported: false,
        truncated: false,
        reason: None,
        operation_ids: Vec::new(),
    })
}

fn missing_diff_side(reference: RevisionReference, depot_path: &str) -> LoadedDiffSide {
    LoadedDiffSide {
        metadata: DiffSide {
            label: reference_label(&reference, None),
            reference,
            depot_path: depot_path.into(),
            revision: None,
            file_type: None,
            size: Some(0),
            digest: None,
            exists: false,
            binary: false,
        },
        text: Some(String::new()),
        digest: None,
        exists: false,
        unsupported: false,
        truncated: false,
        reason: None,
        operation_ids: Vec::new(),
    }
}

fn missing_shelf_diff_side(reference: RevisionReference, depot_path: &str) -> LoadedDiffSide {
    let mut side = missing_diff_side(reference, depot_path);
    side.text = None;
    side.unsupported = true;
    side.reason = Some("Shelved content is missing or not visible in this changelist.".into());
    side
}

fn reference_label(reference: &RevisionReference, resolved_revision: Option<i64>) -> String {
    match reference {
        RevisionReference::Workspace => "Workspace".into(),
        RevisionReference::Have => resolved_revision
            .map(|revision| format!("Have #{revision}"))
            .unwrap_or_else(|| "Have (missing)".into()),
        RevisionReference::Head => resolved_revision
            .map(|revision| format!("Head #{revision}"))
            .unwrap_or_else(|| "Head (missing)".into()),
        RevisionReference::Revision { revision } => format!("Revision #{revision}"),
        RevisionReference::Shelf { change_id } => format!("Shelf @={change_id}"),
    }
}

fn is_binary_file_type(file_type: &str) -> bool {
    let base = file_type
        .split('+')
        .next()
        .unwrap_or(file_type)
        .to_ascii_lowercase();
    !matches!(
        base.as_str(),
        "text" | "unicode" | "utf8" | "utf16" | "utf16le" | "utf16be"
    ) && !is_symlink_file_type(file_type)
}

fn is_symlink_file_type(file_type: &str) -> bool {
    file_type
        .split('+')
        .next()
        .is_some_and(|base| base.eq_ignore_ascii_case("symlink"))
}

fn looks_like_utf16(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff])
}

fn decode_text(bytes: &[u8]) -> Result<String, String> {
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        let little_endian = bytes.starts_with(&[0xff, 0xfe]);
        let mut units = Vec::with_capacity(bytes.len().saturating_sub(2) / 2);
        for pair in bytes[2..].chunks_exact(2) {
            units.push(if little_endian {
                u16::from_le_bytes([pair[0], pair[1]])
            } else {
                u16::from_be_bytes([pair[0], pair[1]])
            });
        }
        String::from_utf16(&units).map_err(|_| "Workspace UTF-16 content is invalid".into())
    } else {
        let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
        String::from_utf8(bytes.to_vec())
            .map_err(|_| "Workspace text is not valid UTF-8 or BOM-marked UTF-16".into())
    }
}

fn hash_file(path: &Path) -> Result<String, String> {
    let mut file =
        File::open(path).map_err(|error| format!("Cannot hash workspace file: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("Cannot hash workspace file: {error}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("sha256:{:x}", hasher.finalize()))
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

/// Structured `p4 print` carries exact text in data chunks. The runner's plain
/// text events lose line terminators, so joining them cannot reconstruct a file.
fn printed_text(result: &OperationResult) -> Result<String, String> {
    let mut text = String::new();
    for event in &result.events {
        if !matches!(event.kind, EventKind::Stdout) {
            continue;
        }
        let Some(message) = event.message.as_deref() else {
            continue;
        };
        let value: Value = serde_json::from_str(message)
            .map_err(|_| "P4 print returned invalid structured text".to_owned())?;
        // Diagnostics and metadata are not file content.
        if value.get("severity").is_some()
            || value.get("level").is_some()
            || value
                .get("code")
                .and_then(Value::as_str)
                .is_some_and(|code| code != "text")
        {
            continue;
        }
        if let Some(data) = value.get("data") {
            text.push_str(data.as_str().ok_or("P4 print returned non-text content")?);
        }
    }
    Ok(text)
}

/// Ignore CRLF/LF representation only. Keep final newlines, blank lines,
/// whitespace and standalone carriage returns as meaningful content.
fn normalize_diff_text(text: &str) -> Cow<'_, str> {
    if text.contains("\r\n") {
        Cow::Owned(text.replace("\r\n", "\n"))
    } else {
        Cow::Borrowed(text)
    }
}

fn build_unified_diff(
    left: &str,
    right: &str,
    left_label: &str,
    right_label: &str,
) -> (String, DiffStats) {
    let left = normalize_diff_text(left);
    let right = normalize_diff_text(right);
    if left == right {
        return (String::new(), DiffStats::default());
    }
    let diff = TextDiff::from_lines(left.as_ref(), right.as_ref());
    let mut stats = DiffStats::default();
    for change in diff.iter_all_changes() {
        match change.tag() {
            ChangeTag::Delete => stats.deletions += 1,
            ChangeTag::Insert => stats.additions += 1,
            ChangeTag::Equal => {}
        }
    }
    let unified = diff
        .unified_diff()
        .context_radius(3)
        .header(left_label, right_label)
        .to_string();
    stats.hunks = unified
        .lines()
        .filter(|line| line.starts_with("@@ "))
        .count();
    (unified, stats)
}

fn truncate_utf8(value: &mut String, max_bytes: usize) -> bool {
    if value.len() <= max_bytes {
        return false;
    }
    let mut boundary = max_bytes;
    while !value.is_char_boundary(boundary) {
        boundary -= 1;
    }
    value.truncate(boundary);
    true
}

fn parse_filelog_result(result: &OperationResult) -> Vec<FileRevision> {
    json_values(result)
        .into_iter()
        .flat_map(crate::p4::history::parse)
        .collect()
}

fn depot_roots(result: &OperationResult) -> Vec<DepotNode> {
    let mut roots = json_values(result)
        .into_iter()
        .filter_map(|value| {
            let name = value.get("name")?.as_str()?.to_owned();
            let path = format!("//{name}");
            Some(DepotNode {
                id: path.clone(),
                name,
                kind: "directory".into(),
                depot_path: path,
                head_revision: None,
                head_action: None,
                has_children: Some(true),
            })
        })
        .collect::<Vec<_>>();
    roots.sort_by_key(|node| node.name.to_lowercase());
    roots
}

fn ensure_success_or_no_match(result: &OperationResult, command: &str) -> Result<(), String> {
    let values = json_values(result);
    let messages = values
        .iter()
        .filter(|value| {
            value.get("code").and_then(Value::as_str) == Some("error")
                || number(value, "severity").unwrap_or(0) > 0
        })
        .collect::<Vec<_>>();
    let empty = !messages.is_empty()
        && messages.iter().all(|value| {
            number(value, "generic") == Some(17) && number(value, "severity").unwrap_or(3) < 3
        });
    if empty
        && !result
            .events
            .iter()
            .any(|event| matches!(event.kind, EventKind::Cancelled))
    {
        Ok(())
    } else {
        ensure_success(result, command)
    }
}

fn ensure_success(result: &OperationResult, command: &str) -> Result<(), String> {
    if result
        .events
        .iter()
        .any(|event| matches!(event.kind, EventKind::Cancelled))
    {
        Err("operation was cancelled".into())
    } else if result.exit_code == 0 {
        Ok(())
    } else {
        Err(format!("p4 {command} failed: {}", event_text(result)))
    }
}

fn value_u64(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim_start_matches('#').parse().ok())
}

fn validate_review_snapshot(
    scope: &FileReviewScope,
    context: &P4Context,
    generation: u64,
    profile: &Option<String>,
) -> Result<(), String> {
    if context.server != scope.server
        || context.user != scope.user
        || context.client != scope.client
        || context.cwd.as_deref().unwrap_or_default() != scope.workspace
        || generation != scope.context_generation
        || profile != &scope.active_profile_id
    {
        return Err("File review context changed; discard this stale result and retry".into());
    }
    Ok(())
}

fn review_fingerprint(scope: &FileReviewScope) -> String {
    let mut hasher = Sha256::new();
    for value in [
        scope.server.as_str(),
        scope.user.as_str(),
        scope.client.as_str(),
        scope.workspace.as_str(),
        scope.active_profile_id.as_deref().unwrap_or_default(),
        scope.file_identity.as_str(),
    ] {
        hasher.update(value.as_bytes());
        hasher.update([0]);
    }
    hasher.update(scope.context_generation.to_le_bytes());
    format!("{:x}", hasher.finalize())
}

fn encode_review_cursor(fingerprint: &str, kind: &str, value: i64) -> String {
    URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&serde_json::json!({
            "v": 1,
            "fingerprint": fingerprint,
            "kind": kind,
            "value": value,
        }))
        .expect("review cursor JSON is serializable"),
    )
}

fn decode_review_cursor(cursor: &str, fingerprint: &str, kind: &str) -> Result<i64, String> {
    let decoded = URL_SAFE_NO_PAD
        .decode(cursor)
        .map_err(|_| "Invalid review cursor")?;
    let value: Value = serde_json::from_slice(&decoded).map_err(|_| "Invalid review cursor")?;
    if value.get("v").and_then(Value::as_i64) != Some(1)
        || value.get("fingerprint").and_then(Value::as_str) != Some(fingerprint)
        || value.get("kind").and_then(Value::as_str) != Some(kind)
    {
        return Err("Review cursor does not match this context and file".into());
    }
    value
        .get("value")
        .and_then(Value::as_i64)
        .filter(|value| *value > 0)
        .ok_or_else(|| "Invalid review cursor value".into())
}

fn build_revision_graph(
    revisions: Vec<FileRevision>,
) -> (Vec<RevisionGraphNode>, Vec<RevisionGraphEdge>, bool) {
    let mut lanes = BTreeMap::<String, usize>::new();
    for revision in &revisions {
        if !lanes.contains_key(&revision.depot_path) {
            let next = lanes.len();
            lanes.insert(revision.depot_path.clone(), next);
        }
        for integration in &revision.integrations {
            if !lanes.contains_key(&integration.related_path) {
                let next = lanes.len();
                lanes.insert(integration.related_path.clone(), next);
            }
        }
    }
    let mut ordered = revisions.clone();
    ordered.sort_by_key(|revision| (revision.changelist_id, revision.revision));
    let layers = ordered
        .iter()
        .enumerate()
        .map(|(index, revision)| (node_id(&revision.depot_path, revision.revision), index))
        .collect::<HashMap<_, _>>();
    let mut nodes = revisions
        .iter()
        .map(|revision| RevisionGraphNode {
            id: node_id(&revision.depot_path, revision.revision),
            depot_path: revision.depot_path.clone(),
            revision: revision.revision,
            changelist_id: revision.changelist_id,
            action: revision.action.clone(),
            file_type: revision.file_type.clone(),
            label: format!("#{}", revision.revision),
            x: 80
                + layers
                    .get(&node_id(&revision.depot_path, revision.revision))
                    .copied()
                    .unwrap_or_default() as i64
                    * 120,
            y: 70 + *lanes.get(&revision.depot_path).unwrap_or(&0) as i64 * 110,
            missing: false,
        })
        .collect::<Vec<_>>();
    let mut node_ids = nodes
        .iter()
        .map(|node| node.id.clone())
        .collect::<HashSet<_>>();
    let mut edges = Vec::new();
    let mut edge_keys = HashSet::new();
    let mut by_path = BTreeMap::<String, Vec<&FileRevision>>::new();
    for revision in &revisions {
        by_path
            .entry(revision.depot_path.clone())
            .or_default()
            .push(revision);
    }
    for path_revisions in by_path.values_mut() {
        path_revisions.sort_by_key(|revision| revision.revision);
        for pair in path_revisions.windows(2) {
            push_graph_edge(
                &mut edges,
                &mut edge_keys,
                node_id(&pair[0].depot_path, pair[0].revision),
                node_id(&pair[1].depot_path, pair[1].revision),
                "revision".into(),
                "revision".into(),
                None,
                None,
            );
        }
    }
    let mut partial = false;
    for revision in &revisions {
        let current = node_id(&revision.depot_path, revision.revision);
        for integration in &revision.integrations {
            let related_revision = integration
                .end_revision
                .or(integration.start_revision)
                .unwrap_or(0);
            let related = node_id(&integration.related_path, related_revision);
            if node_ids.insert(related.clone()) {
                partial = true;
                let lane = *lanes.get(&integration.related_path).unwrap_or(&0) as i64;
                nodes.push(RevisionGraphNode {
                    id: related.clone(),
                    depot_path: integration.related_path.clone(),
                    revision: related_revision,
                    changelist_id: 0,
                    action: "referenced".into(),
                    file_type: String::new(),
                    label: if related_revision > 0 {
                        format!("#{}", related_revision)
                    } else {
                        "?".into()
                    },
                    x: 20,
                    y: 70 + lane * 110,
                    missing: true,
                });
            }
            let (source, target) = if integration.direction == "from" {
                (related, current.clone())
            } else {
                (current.clone(), related)
            };
            push_graph_edge(
                &mut edges,
                &mut edge_keys,
                source,
                target,
                normalize_edge_kind(&integration.kind),
                integration.relationship.clone(),
                integration.start_revision,
                integration.end_revision,
            );
        }
    }
    nodes.sort_by_key(|node| (node.x, node.y, node.id.clone()));
    (nodes, edges, partial)
}

#[allow(clippy::too_many_arguments)]
fn push_graph_edge(
    edges: &mut Vec<RevisionGraphEdge>,
    keys: &mut HashSet<String>,
    source: String,
    target: String,
    kind: String,
    relationship: String,
    start_revision: Option<i64>,
    end_revision: Option<i64>,
) {
    let key = format!("{source}\0{target}\0{kind}\0{start_revision:?}\0{end_revision:?}");
    if keys.insert(key) {
        edges.push(RevisionGraphEdge {
            id: format!("e{}", edges.len()),
            source,
            target,
            kind,
            relationship,
            start_revision,
            end_revision,
        });
    }
}

fn normalize_edge_kind(kind: &str) -> String {
    match kind {
        "branch" | "copy" | "merge" | "move" | "add" | "delete" | "edit" => kind.into(),
        _ => "integration".into(),
    }
}

fn node_id(path: &str, revision: i64) -> String {
    format!("{}#{revision}", sha256_hex(path.as_bytes()))
}

fn emit_progress(app: Option<&AppHandle>, operation_id: &str, kind: EventKind, progress: f32) {
    let Some(app) = app else {
        return;
    };
    let _ = app.emit(
        "operation-event",
        OperationEvent {
            operation_id: operation_id.into(),
            kind,
            message: None,
            progress: Some(progress),
            progress_current: None,
            progress_total: None,
            timestamp: Utc::now().to_rfc3339(),
        },
    );
}

#[derive(Clone, Debug)]
struct LocalEntry {
    absolute_path: String,
    relative_path: String,
    name: String,
    kind: String,
    modified_at: Option<String>,
    has_children: bool,
    local_state: WorkspaceLocalState,
}

#[derive(Debug)]
struct LocalDirectoryScan {
    entries: Vec<LocalEntry>,
    errors: Vec<WorkspaceStatusError>,
    truncated: bool,
}

fn status_snapshot(
    fstat: &OperationResult,
    opened: &OperationResult,
    resolve: Option<&OperationResult>,
    reconcile: &OperationResult,
    local_entries: &[LocalEntry],
    local_truncated: bool,
    local_errors: &[WorkspaceStatusError],
) -> StatusSnapshot {
    let local = local_entries
        .iter()
        .map(|entry| (local_path_key(&entry.absolute_path), entry))
        .collect::<HashMap<_, _>>();
    let estimated = fstat.events.len();
    let mut files = HashMap::<String, CachedFileStatus>::with_capacity(estimated);
    let mut depot_paths = HashMap::<String, String>::with_capacity(estimated);
    let mut client_paths = HashMap::<String, String>::with_capacity(estimated);
    let mut fstat_count = 0usize;
    for value in json_values_iter(fstat) {
        let Some(path) = value
            .get("path")
            .or_else(|| value.get("clientFile"))
            .and_then(Value::as_str)
            .filter(|path| Path::new(path).is_absolute())
            .map(str::to_owned)
        else {
            continue;
        };
        fstat_count += 1;
        let key = local_path_key(&path);
        let have = number(&value, "haveRev");
        let head = number(&value, "headRev");
        let opened_action = value
            .get("action")
            .and_then(Value::as_str)
            .map(opened_action);
        let unresolved = number(&value, "unresolved").unwrap_or(0) > 0;
        let local_state = local
            .get(&key)
            .map(|entry| entry.local_state)
            .unwrap_or(WorkspaceLocalState::Missing);
        let sync = sync_state(have, head);
        let resolve = if unresolved {
            WorkspaceResolveState::Unresolved
        } else if number(&value, "resolved").unwrap_or(0) > 0 {
            // Integration records exist but all are already resolved (not yet
            // submitted); `p4 resolve -f` can re-resolve them.
            WorkspaceResolveState::Resolved
        } else {
            WorkspaceResolveState::None
        };
        let depot_path = value
            .get("depotFile")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if let Some(depot_path) = depot_path.as_ref() {
            depot_paths.insert(depot_path.clone(), key.clone());
        }
        if let Some(client_path) = value.get("clientFile").and_then(Value::as_str) {
            client_paths.insert(client_path.to_owned(), key.clone());
        }
        let mut evidence = vec![WorkspaceStatusEvidence {
            source: WorkspaceStatusSource::Fstat,
            summary: fstat_summary(have, head, opened_action, unresolved),
        }];
        if local_state == WorkspaceLocalState::Missing {
            evidence.push(WorkspaceStatusEvidence {
                source: WorkspaceStatusSource::Filesystem,
                summary: "Path is absent from the workspace directory".into(),
            });
        }
        let file_type = value
            .get("type")
            .or_else(|| value.get("headType"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let ownership = if value.get("ourLock").is_some() {
            FileLockOwnership::Ours
        } else if has_indexed_field(&value, "otherLock") {
            FileLockOwnership::Other
        } else {
            FileLockOwnership::Unlocked
        };
        let lock_owner = crate::p4::locks::parser::other_lock_owner(&value);
        let other_open = crate::p4::locks::parser::other_open_owners(&value);
        let lock_capability = lock_capability(opened_action, ownership);
        let mut cached = CachedFileStatus {
            path,
            depot_path,
            status: FileStatusKind::Unknown,
            have_revision: have,
            head_revision: head,
            changelist_id: number(&value, "change"),
            opened_action,
            reconcile_action: None,
            sync,
            resolve,
            local: local_state,
            mapped: Some(true),
            moved_file: value
                .get("movedFile")
                .and_then(Value::as_str)
                .map(str::to_owned),
            ignore: None,
            exclusive_open: file_type.as_deref().map(is_exclusive_file_type),
            file_type,
            lock_ownership: Some(ownership),
            lock_owner,
            other_open,
            can_lock: Some(lock_capability.0),
            can_unlock: Some(lock_capability.1),
            lock_reason: lock_capability.2,
            evidence,
            errors: Vec::new(),
        };
        cached.status = classify_cached_status(&cached);
        files.insert(key, cached);
    }

    if let Some(resolve) = resolve {
        for path in parse_resolve_targets(resolve) {
            let key = if Path::new(&path).is_absolute() {
                Some(local_path_key(&path))
            } else {
                client_paths
                    .get(&path)
                    .or_else(|| depot_paths.get(&path))
                    .cloned()
            };
            let Some(key) = key else {
                continue;
            };
            let Some(status) = files.get_mut(&key) else {
                continue;
            };
            status.resolve = WorkspaceResolveState::Unresolved;
            status.evidence.push(WorkspaceStatusEvidence {
                source: WorkspaceStatusSource::ResolvePreview,
                summary: "Resolve preview reports unresolved integration work".into(),
            });
            status.status = FileStatusKind::Conflicted;
        }
    }

    for value in json_values_iter(opened) {
        let Some(action) = value
            .get("action")
            .and_then(Value::as_str)
            .map(opened_action)
        else {
            continue;
        };
        let absolute_path = value
            .get("clientFile")
            .and_then(Value::as_str)
            .filter(|path| Path::new(path).is_absolute())
            .map(str::to_owned);
        let key = value
            .get("depotFile")
            .and_then(Value::as_str)
            .and_then(|path| depot_paths.get(path))
            .cloned()
            .or_else(|| {
                value
                    .get("clientFile")
                    .and_then(Value::as_str)
                    .filter(|path| Path::new(path).is_absolute())
                    .map(local_path_key)
            });
        let Some(key) = key else {
            continue;
        };
        if !files.contains_key(&key) {
            let Some(path) = absolute_path else {
                continue;
            };
            let local_state = local
                .get(&key)
                .map(|entry| entry.local_state)
                .unwrap_or(WorkspaceLocalState::Missing);
            files.insert(
                key.clone(),
                CachedFileStatus {
                    path,
                    depot_path: value
                        .get("depotFile")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    status: FileStatusKind::Unknown,
                    have_revision: None,
                    head_revision: None,
                    changelist_id: None,
                    opened_action: Some(action),
                    reconcile_action: None,
                    sync: WorkspaceSyncState::Unknown,
                    resolve: WorkspaceResolveState::Unknown,
                    local: local_state,
                    mapped: Some(true),
                    moved_file: None,
                    ignore: None,
                    file_type: None,
                    exclusive_open: None,
                    lock_ownership: Some(FileLockOwnership::Unknown),
                    lock_owner: None,
                    other_open: Vec::new(),
                    can_lock: Some(false),
                    can_unlock: Some(false),
                    lock_reason: Some("Lock state was not returned by fstat".into()),
                    evidence: Vec::new(),
                    errors: Vec::new(),
                },
            );
        }
        let status = files.get_mut(&key).expect("inserted above");
        status.opened_action = Some(action);
        status.changelist_id = number(&value, "change").or(status.changelist_id);
        status.moved_file = value
            .get("movedFile")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| status.moved_file.clone());
        status.evidence.push(WorkspaceStatusEvidence {
            source: WorkspaceStatusSource::Opened,
            summary: format!(
                "Current client opened action is {}",
                opened_action_name(action)
            ),
        });
        status.status = classify_cached_status(status);
    }

    for candidate in parse_reconcile_candidates(reconcile) {
        let key = local_path_key(&candidate.path);
        let local_state = match candidate.action {
            WorkspaceReconcileAction::Add | WorkspaceReconcileAction::MoveAdd => {
                WorkspaceLocalState::Untracked
            }
            WorkspaceReconcileAction::Edit => WorkspaceLocalState::Modified,
            WorkspaceReconcileAction::Delete | WorkspaceReconcileAction::MoveDelete => {
                WorkspaceLocalState::Missing
            }
        };
        let status = files.entry(key).or_insert_with(|| CachedFileStatus {
            path: candidate.path.clone(),
            depot_path: None,
            status: FileStatusKind::Unknown,
            have_revision: None,
            head_revision: None,
            changelist_id: None,
            opened_action: None,
            reconcile_action: None,
            sync: WorkspaceSyncState::Unknown,
            resolve: WorkspaceResolveState::None,
            local: local_state,
            mapped: Some(true),
            moved_file: candidate.moved_file.clone(),
            ignore: None,
            file_type: None,
            exclusive_open: None,
            lock_ownership: Some(FileLockOwnership::Unknown),
            lock_owner: None,
            other_open: Vec::new(),
            can_lock: Some(false),
            can_unlock: Some(false),
            lock_reason: Some("The file is not opened in the current workspace".into()),
            evidence: Vec::new(),
            errors: Vec::new(),
        });
        status.reconcile_action = Some(candidate.action);
        status.local = local_state;
        status.mapped = Some(true);
        if candidate.moved_file.is_some() {
            status.moved_file = candidate.moved_file;
        }
        status.evidence.push(WorkspaceStatusEvidence {
            source: WorkspaceStatusSource::ReconcilePreview,
            summary: format!(
                "Safe reconcile preview proposes {}",
                reconcile_action_name(candidate.action)
            ),
        });
        status.status = classify_cached_status(status);
    }

    let mut errors = command_errors(fstat, WorkspaceStatusSource::Fstat);
    errors.extend(command_errors(opened, WorkspaceStatusSource::Opened));
    if let Some(resolve) = resolve {
        errors.extend(command_errors(
            resolve,
            WorkspaceStatusSource::ResolvePreview,
        ));
    }
    errors.extend(command_errors(
        reconcile,
        WorkspaceStatusSource::ReconcilePreview,
    ));
    errors.extend_from_slice(local_errors);
    let mut operation_ids = vec![fstat.operation_id.clone(), opened.operation_id.clone()];
    if let Some(resolve) = resolve {
        operation_ids.push(resolve.operation_id.clone());
    }
    operation_ids.push(reconcile.operation_id.clone());
    StatusSnapshot {
        files: files.into_values().collect(),
        freshness: CacheFreshness::Fresh,
        errors,
        operation_ids,
        truncated: local_truncated || fstat_count > FileService::WORKSPACE_LIST_SAFETY_LIMIT,
    }
}

#[cfg(feature = "backend-perf")]
pub(crate) fn fstat_status_snapshot(result: &OperationResult) -> StatusSnapshot {
    let empty = OperationResult {
        operation_id: "status-empty".into(),
        exit_code: 0,
        events: Vec::new(),
        duration_ms: 0,
    };
    let mut snapshot = status_snapshot(result, &empty, None, &empty, &[], false, &[]);
    snapshot
        .files
        .sort_by_cached_key(|status| local_path_key(&status.path));
    snapshot
}

fn parse_resolve_targets(result: &OperationResult) -> Vec<String> {
    json_values(result)
        .into_iter()
        .filter_map(|value| {
            value
                .get("clientFile")
                .or_else(|| value.get("depotFile"))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| {
                    let message = value.get("data").and_then(Value::as_str)?;
                    let normalized = message.to_ascii_lowercase();
                    if !(normalized.contains(" - merging ")
                        || normalized.contains(" - resolving ")
                        || normalized.contains("must resolve"))
                    {
                        return None;
                    }
                    message
                        .split_once(" - ")
                        .map(|(path, _)| strip_revision_suffix(path))
                })
        })
        .collect()
}

#[derive(Debug)]
struct ReconcileCandidate {
    path: String,
    action: WorkspaceReconcileAction,
    moved_file: Option<String>,
}

fn parse_reconcile_candidates(result: &OperationResult) -> Vec<ReconcileCandidate> {
    let mut candidates = Vec::new();
    for value in json_values(result) {
        if let Some(action) = value
            .get("action")
            .and_then(Value::as_str)
            .and_then(reconcile_action)
        {
            if let Some(path) = value
                .get("localFile")
                .or_else(|| value.get("clientFile"))
                .and_then(Value::as_str)
            {
                candidates.push(ReconcileCandidate {
                    path: path.to_owned(),
                    action,
                    moved_file: value
                        .get("movedFile")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                });
                continue;
            }
        }
        let Some(message) = value.get("data").and_then(Value::as_str) else {
            continue;
        };
        for line in message.lines() {
            let actions = [
                (" - opened for move/add", WorkspaceReconcileAction::MoveAdd),
                (
                    " - opened for move/delete",
                    WorkspaceReconcileAction::MoveDelete,
                ),
                (" - opened for add", WorkspaceReconcileAction::Add),
                (" - opened for edit", WorkspaceReconcileAction::Edit),
                (" - opened for delete", WorkspaceReconcileAction::Delete),
            ];
            if let Some((marker, action)) = actions
                .into_iter()
                .find(|(marker, _)| line.contains(marker))
            {
                let path = line.split_once(marker).map(|item| item.0).unwrap_or(line);
                candidates.push(ReconcileCandidate {
                    path: strip_revision_suffix(path),
                    action,
                    moved_file: None,
                });
            }
        }
    }
    candidates
}

fn reconcile_action(value: &str) -> Option<WorkspaceReconcileAction> {
    match value {
        "add" => Some(WorkspaceReconcileAction::Add),
        "edit" => Some(WorkspaceReconcileAction::Edit),
        "delete" => Some(WorkspaceReconcileAction::Delete),
        "move/add" => Some(WorkspaceReconcileAction::MoveAdd),
        "move/delete" => Some(WorkspaceReconcileAction::MoveDelete),
        _ => None,
    }
}

fn classify_cached_status(status: &CachedFileStatus) -> FileStatusKind {
    if status.resolve == WorkspaceResolveState::Unresolved {
        return FileStatusKind::Conflicted;
    }
    if let Some(action) = status.opened_action {
        return match action {
            WorkspaceOpenedAction::Add | WorkspaceOpenedAction::Branch => FileStatusKind::OpenedAdd,
            WorkspaceOpenedAction::Edit
            | WorkspaceOpenedAction::Integrate
            | WorkspaceOpenedAction::Import => FileStatusKind::OpenedEdit,
            WorkspaceOpenedAction::Delete
            | WorkspaceOpenedAction::Purge
            | WorkspaceOpenedAction::Archive => FileStatusKind::OpenedDelete,
            WorkspaceOpenedAction::MoveAdd => FileStatusKind::OpenedMoveAdd,
            WorkspaceOpenedAction::MoveDelete => FileStatusKind::OpenedMoveDelete,
            WorkspaceOpenedAction::Unknown => FileStatusKind::Unknown,
        };
    }
    if let Some(action) = status.reconcile_action {
        return match action {
            WorkspaceReconcileAction::Add | WorkspaceReconcileAction::MoveAdd => {
                FileStatusKind::ReconcileCandidate
            }
            WorkspaceReconcileAction::Edit => FileStatusKind::Modified,
            WorkspaceReconcileAction::Delete | WorkspaceReconcileAction::MoveDelete => {
                FileStatusKind::Missing
            }
        };
    }
    match status.sync {
        WorkspaceSyncState::OutOfDate => FileStatusKind::OutOfDate,
        WorkspaceSyncState::NotSynced => FileStatusKind::NotSynced,
        WorkspaceSyncState::Current => {
            if status.local == WorkspaceLocalState::Missing {
                FileStatusKind::Missing
            } else {
                FileStatusKind::Controlled
            }
        }
        WorkspaceSyncState::Unknown => FileStatusKind::Unknown,
    }
}

fn opened_action(value: &str) -> WorkspaceOpenedAction {
    match value {
        "add" => WorkspaceOpenedAction::Add,
        "edit" => WorkspaceOpenedAction::Edit,
        "delete" => WorkspaceOpenedAction::Delete,
        "move/add" => WorkspaceOpenedAction::MoveAdd,
        "move/delete" => WorkspaceOpenedAction::MoveDelete,
        "branch" => WorkspaceOpenedAction::Branch,
        "integrate" => WorkspaceOpenedAction::Integrate,
        "import" => WorkspaceOpenedAction::Import,
        "purge" => WorkspaceOpenedAction::Purge,
        "archive" => WorkspaceOpenedAction::Archive,
        _ => WorkspaceOpenedAction::Unknown,
    }
}

fn opened_action_name(value: WorkspaceOpenedAction) -> &'static str {
    match value {
        WorkspaceOpenedAction::Add => "add",
        WorkspaceOpenedAction::Edit => "edit",
        WorkspaceOpenedAction::Delete => "delete",
        WorkspaceOpenedAction::MoveAdd => "move/add",
        WorkspaceOpenedAction::MoveDelete => "move/delete",
        WorkspaceOpenedAction::Branch => "branch",
        WorkspaceOpenedAction::Integrate => "integrate",
        WorkspaceOpenedAction::Import => "import",
        WorkspaceOpenedAction::Purge => "purge",
        WorkspaceOpenedAction::Archive => "archive",
        WorkspaceOpenedAction::Unknown => "unknown",
    }
}

fn is_exclusive_file_type(file_type: &str) -> bool {
    file_type
        .split_once('+')
        .is_some_and(|(_, modifiers)| modifiers.contains('l'))
}

fn lock_capability(
    action: Option<WorkspaceOpenedAction>,
    ownership: FileLockOwnership,
) -> (bool, bool, Option<String>) {
    let opened = action.is_some_and(|value| {
        matches!(
            value,
            WorkspaceOpenedAction::Add
                | WorkspaceOpenedAction::Edit
                | WorkspaceOpenedAction::Delete
                | WorkspaceOpenedAction::MoveAdd
                | WorkspaceOpenedAction::MoveDelete
                | WorkspaceOpenedAction::Branch
                | WorkspaceOpenedAction::Integrate
                | WorkspaceOpenedAction::Import
        )
    });
    if !opened {
        return (
            false,
            false,
            Some("The file must be opened in the current workspace before it can be locked or unlocked".into()),
        );
    }
    match ownership {
        FileLockOwnership::Unlocked => (
            true,
            false,
            Some("The file is not locked by this workspace".into()),
        ),
        FileLockOwnership::Ours => (
            false,
            true,
            Some("The file is already locked by this workspace".into()),
        ),
        FileLockOwnership::Other => (
            false,
            false,
            Some(
                "Another user or workspace owns the lock; contact an administrator because P4Deck cannot unlock it"
                    .into(),
            ),
        ),
        FileLockOwnership::Unknown => (false, false, Some("Lock ownership is unknown".into())),
    }
}

fn has_indexed_field(value: &Value, prefix: &str) -> bool {
    value.as_object().is_some_and(|object| {
        object.keys().any(|key| {
            key == prefix
                || key
                    .strip_prefix(prefix)
                    .is_some_and(|suffix| suffix.chars().all(|c| c.is_ascii_digit()))
        })
    })
}

fn reconcile_action_name(value: WorkspaceReconcileAction) -> &'static str {
    match value {
        WorkspaceReconcileAction::Add => "add",
        WorkspaceReconcileAction::Edit => "edit",
        WorkspaceReconcileAction::Delete => "delete",
        WorkspaceReconcileAction::MoveAdd => "move/add",
        WorkspaceReconcileAction::MoveDelete => "move/delete",
    }
}

fn sync_state(have: Option<i64>, head: Option<i64>) -> WorkspaceSyncState {
    match (have, head) {
        (None | Some(0), Some(head)) if head > 0 => WorkspaceSyncState::NotSynced,
        (Some(have), Some(head)) if have < head => WorkspaceSyncState::OutOfDate,
        (Some(_), Some(_)) => WorkspaceSyncState::Current,
        (None, None) => WorkspaceSyncState::Unknown,
        _ => WorkspaceSyncState::Unknown,
    }
}

fn fstat_summary(
    have: Option<i64>,
    head: Option<i64>,
    opened: Option<WorkspaceOpenedAction>,
    unresolved: bool,
) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(64);
    let _ = write!(&mut out, "have revision ");
    match have {
        Some(v) => {
            let _ = write!(&mut out, "{v}");
        }
        None => out.push_str("none"),
    }
    out.push_str(", head revision ");
    match head {
        Some(v) => {
            let _ = write!(&mut out, "{v}");
        }
        None => out.push_str("none"),
    }
    if let Some(action) = opened {
        out.push_str(", opened for ");
        out.push_str(opened_action_name(action));
    }
    if unresolved {
        out.push_str(", unresolved integration records exist");
    }
    out
}

fn command_errors(
    result: &OperationResult,
    source: WorkspaceStatusSource,
) -> Vec<WorkspaceStatusError> {
    let mut errors = json_values(result)
        .into_iter()
        .filter(|value| number(value, "severity").unwrap_or(0) >= 3)
        .filter_map(|value| {
            value
                .get("data")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|message| !message.is_empty())
                .map(str::to_owned)
        })
        .map(|message| WorkspaceStatusError { source, message })
        .collect::<Vec<_>>();
    if result.exit_code != 0 && errors.is_empty() {
        let message = event_text(result).trim().to_owned();
        if !message.is_empty() && !message.contains("No file(s)") {
            errors.push(WorkspaceStatusError { source, message });
        }
    }
    errors
}

fn parse_ignore_matches(
    result: &OperationResult,
    candidates: &[&LocalEntry],
) -> HashMap<String, WorkspaceIgnoreMatch> {
    let candidate_keys = candidates
        .iter()
        .map(|entry| local_path_key(&entry.absolute_path))
        .collect::<HashSet<_>>();
    let mut matches = HashMap::new();
    for message in result
        .events
        .iter()
        .filter_map(|event| event.message.as_deref())
    {
        for line in message.lines() {
            let Some((path, detail)) = line.split_once(" ignored by ") else {
                continue;
            };
            let key = local_path_key(path.trim());
            if !candidate_keys.contains(&key) {
                continue;
            }
            let (source, line_number, rule) = parse_ignore_detail(detail.trim());
            matches.insert(
                key,
                WorkspaceIgnoreMatch {
                    rule,
                    source,
                    line: line_number,
                    explanation: line.trim().to_owned(),
                },
            );
        }
    }
    matches
}

fn parse_ignore_detail(detail: &str) -> (String, Option<u32>, String) {
    for (index, _) in detail.match_indices(':') {
        let after = &detail[index + 1..];
        let Some(next) = after.find(':') else {
            continue;
        };
        if let Ok(line) = after[..next].parse::<u32>() {
            return (
                detail[..index].to_owned(),
                Some(line),
                after[next + 1..].to_owned(),
            );
        }
    }
    (detail.to_owned(), None, detail.to_owned())
}

fn ignore_batches<'a>(entries: &'a [&'a LocalEntry]) -> Vec<Vec<&'a LocalEntry>> {
    let mut batches = Vec::new();
    let mut current = Vec::new();
    let mut bytes = 0usize;
    for entry in entries {
        // Directory status comes from the local scan. Some P4 CLI versions retain
        // a directory's negated ignore rule for later file arguments in the batch.
        if entry.local_state == WorkspaceLocalState::Directory {
            continue;
        }
        let entry_bytes = entry.absolute_path.len() + 1;
        if !current.is_empty() && (current.len() >= 64 || bytes + entry_bytes > 16_000) {
            batches.push(std::mem::take(&mut current));
            bytes = 0;
        }
        current.push(*entry);
        bytes += entry_bytes;
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}

fn strip_revision_suffix(path: &str) -> String {
    let path = path.trim();
    if let Some((base, revision)) = path.rsplit_once('#') {
        if revision.chars().all(|character| character.is_ascii_digit()) {
            return base.to_owned();
        }
    }
    path.to_owned()
}

fn status_operation_id(prefix: Option<&str>, suffix: &str) -> Option<String> {
    prefix.map(|prefix| format!("{prefix}:{suffix}"))
}

fn scan_workspace_directory(root: &Path, directory: &Path, limit: usize) -> LocalDirectoryScan {
    let mut scan = LocalDirectoryScan {
        entries: Vec::new(),
        errors: Vec::new(),
        truncated: false,
    };
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) => {
            scan.errors.push(WorkspaceStatusError {
                source: WorkspaceStatusSource::Filesystem,
                message: format!("Cannot read {}: {error}", display_path(directory)),
            });
            return scan;
        }
    };
    for result in entries {
        if scan.entries.len() >= limit {
            scan.truncated = true;
            break;
        }
        let entry = match result {
            Ok(entry) => entry,
            Err(error) => {
                scan.errors.push(WorkspaceStatusError {
                    source: WorkspaceStatusSource::Filesystem,
                    message: format!("Cannot enumerate a directory entry: {error}"),
                });
                continue;
            }
        };
        let path = entry.path();
        let absolute_path = display_path(&path);
        let relative_path = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .to_string();
        let metadata = fs::symlink_metadata(&path);
        let (kind, has_children, local_state, modified_at) = match metadata {
            Ok(metadata) => {
                let reparse = metadata.file_type().is_symlink() || is_reparse_point(&metadata);
                let directory = metadata.is_dir() && !reparse;
                let local_state = if reparse {
                    WorkspaceLocalState::Symlink
                } else if directory {
                    WorkspaceLocalState::Directory
                } else {
                    WorkspaceLocalState::Present
                };
                (
                    if directory { "directory" } else { "file" }.to_owned(),
                    directory,
                    local_state,
                    metadata
                        .modified()
                        .ok()
                        .map(|time| DateTime::<Utc>::from(time).to_rfc3339()),
                )
            }
            Err(error) => {
                scan.errors.push(WorkspaceStatusError {
                    source: WorkspaceStatusSource::Filesystem,
                    message: format!("Cannot inspect {absolute_path}: {error}"),
                });
                ("file".into(), false, WorkspaceLocalState::Unreadable, None)
            }
        };
        scan.entries.push(LocalEntry {
            absolute_path,
            relative_path,
            name: entry.file_name().to_string_lossy().to_string(),
            kind,
            modified_at,
            has_children,
            local_state,
        });
    }
    scan
}

#[cfg(windows)]
fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & 0x400 != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_metadata: &fs::Metadata) -> bool {
    false
}

fn workspace_node(
    root: &Path,
    cached: &CachedFileStatus,
    local: Option<&LocalEntry>,
    freshness: CacheFreshness,
    aggregate_partial: bool,
) -> Option<WorkspaceNode> {
    let mut status = public_status(cached, freshness, aggregate_partial);
    if let Some(local) = local {
        if !matches!(
            status.local,
            WorkspaceLocalState::Modified
                | WorkspaceLocalState::Untracked
                | WorkspaceLocalState::Ignored
        ) {
            status.local = local.local_state;
        }
        let mut node = workspace_node_from_local(root, local.clone(), status);
        node.depot_path = cached.depot_path.clone();
        node.revision = cached.have_revision;
        node.head_revision = cached.head_revision;
        node.changelist_id = cached.changelist_id;
        return Some(node);
    }
    let path = Path::new(&cached.path);
    let relative = plain_relative(root, path)?;
    // A directory listing only returns direct children even when a server emits a broader row.
    if relative.is_empty() {
        return None;
    }
    status.local = WorkspaceLocalState::Missing;
    if status.opened_action.is_none()
        && status.resolve != WorkspaceResolveState::Unresolved
        && cached.have_revision.is_some()
    {
        status.primary = WorkspacePrimaryState::Missing;
    }
    let absolute_path = display_path(path);
    Some(WorkspaceNode {
        id: local_path_key(&absolute_path),
        name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string(),
        kind: "file".into(),
        absolute_path,
        relative_path: relative,
        depot_path: cached.depot_path.clone(),
        state: primary_state_name(status.primary).into(),
        revision: cached.have_revision,
        head_revision: cached.head_revision,
        changelist_id: cached.changelist_id,
        modified_at: None,
        has_children: Some(false),
        status,
    })
}

fn workspace_node_from_local(
    _root: &Path,
    local: LocalEntry,
    status: WorkspaceFileStatus,
) -> WorkspaceNode {
    WorkspaceNode {
        id: local_path_key(&local.absolute_path),
        name: local.name,
        kind: local.kind,
        absolute_path: local.absolute_path,
        relative_path: local.relative_path,
        depot_path: None,
        state: primary_state_name(status.primary).into(),
        revision: None,
        head_revision: None,
        changelist_id: None,
        modified_at: local.modified_at,
        has_children: Some(local.has_children),
        status,
    }
}

fn public_status(
    cached: &CachedFileStatus,
    freshness: CacheFreshness,
    aggregate_partial: bool,
) -> WorkspaceFileStatus {
    let mut evidence = cached.evidence.clone();
    let mut completeness = if cached.errors.is_empty() && !aggregate_partial {
        WorkspaceStatusCompleteness::Complete
    } else {
        WorkspaceStatusCompleteness::Partial
    };
    if freshness != CacheFreshness::Fresh {
        completeness = WorkspaceStatusCompleteness::Partial;
        evidence.push(WorkspaceStatusEvidence {
            source: WorkspaceStatusSource::Cache,
            summary: match freshness {
                CacheFreshness::Stale => "Status came from an expired cache entry",
                CacheFreshness::OfflineFallback => {
                    "Live status failed; showing the last trusted cached evidence"
                }
                CacheFreshness::Fresh => unreachable!(),
            }
            .into(),
        });
    }
    WorkspaceFileStatus {
        primary: primary_state(cached.status),
        opened_action: cached.opened_action,
        reconcile_action: cached.reconcile_action,
        sync: cached.sync,
        resolve: cached.resolve,
        local: cached.local,
        mapped: cached.mapped,
        moved_file: cached.moved_file.clone(),
        ignore: cached.ignore.clone(),
        file_type: cached.file_type.clone(),
        exclusive_open: cached.exclusive_open,
        lock_ownership: cached.lock_ownership,
        lock_owner: cached.lock_owner.clone(),
        other_open: cached.other_open.clone(),
        can_lock: cached.can_lock,
        can_unlock: cached.can_unlock,
        lock_reason: cached.lock_reason.clone(),
        completeness,
        evidence,
        errors: cached.errors.clone(),
    }
}

fn primary_state(status: FileStatusKind) -> WorkspacePrimaryState {
    match status {
        FileStatusKind::Controlled => WorkspacePrimaryState::Controlled,
        FileStatusKind::OpenedEdit => WorkspacePrimaryState::OpenedEdit,
        FileStatusKind::OpenedAdd => WorkspacePrimaryState::OpenedAdd,
        FileStatusKind::OpenedDelete => WorkspacePrimaryState::OpenedDelete,
        FileStatusKind::OpenedMoveAdd => WorkspacePrimaryState::OpenedMoveAdd,
        FileStatusKind::OpenedMoveDelete => WorkspacePrimaryState::OpenedMoveDelete,
        FileStatusKind::Modified => WorkspacePrimaryState::Modified,
        FileStatusKind::Missing => WorkspacePrimaryState::Missing,
        FileStatusKind::Ignored => WorkspacePrimaryState::Ignored,
        FileStatusKind::NotSynced => WorkspacePrimaryState::NotSynced,
        FileStatusKind::OutOfDate => WorkspacePrimaryState::OutOfDate,
        FileStatusKind::Conflicted => WorkspacePrimaryState::Conflicted,
        FileStatusKind::ReconcileCandidate => WorkspacePrimaryState::Untracked,
        FileStatusKind::Unknown => WorkspacePrimaryState::Unknown,
    }
}

fn primary_state_name(status: WorkspacePrimaryState) -> &'static str {
    match status {
        WorkspacePrimaryState::Controlled => "controlled",
        WorkspacePrimaryState::OpenedEdit => "openedEdit",
        WorkspacePrimaryState::OpenedAdd => "openedAdd",
        WorkspacePrimaryState::OpenedDelete => "openedDelete",
        WorkspacePrimaryState::OpenedMoveAdd => "openedMoveAdd",
        WorkspacePrimaryState::OpenedMoveDelete => "openedMoveDelete",
        WorkspacePrimaryState::Modified => "modified",
        WorkspacePrimaryState::Missing => "missing",
        WorkspacePrimaryState::Untracked => "untracked",
        WorkspacePrimaryState::Ignored => "ignored",
        WorkspacePrimaryState::OutOfDate => "outOfDate",
        WorkspacePrimaryState::NotSynced => "notSynced",
        WorkspacePrimaryState::Conflicted => "conflicted",
        WorkspacePrimaryState::Unknown => "unknown",
    }
}

fn listing_completeness(
    nodes: &[WorkspaceNode],
    errors: &[WorkspaceStatusError],
    truncated: bool,
    freshness: CacheFreshness,
) -> WorkspaceStatusCompleteness {
    if errors.is_empty()
        && !truncated
        && freshness == CacheFreshness::Fresh
        && nodes
            .iter()
            .all(|node| node.status.completeness == WorkspaceStatusCompleteness::Complete)
    {
        WorkspaceStatusCompleteness::Complete
    } else if nodes.is_empty() && !errors.is_empty() {
        WorkspaceStatusCompleteness::Error
    } else {
        WorkspaceStatusCompleteness::Partial
    }
}

fn cache_freshness_name(freshness: CacheFreshness) -> &'static str {
    match freshness {
        CacheFreshness::Fresh => "fresh",
        CacheFreshness::Stale => "stale",
        CacheFreshness::OfflineFallback => "offlineFallback",
    }
}

fn client_child_filespec(client: &str, root: &Path, directory: &Path) -> Result<String, String> {
    let relative = directory
        .strip_prefix(root)
        .map_err(|_| "workspace directory is outside the client root")?;
    let relative = relative.to_string_lossy().replace('\\', "/");
    let prefix = if relative.is_empty() {
        format!("//{}", escape_filespec_literal(client))
    } else {
        format!(
            "//{}/{}",
            escape_filespec_literal(client),
            escape_filespec_literal(&relative)
        )
    };
    Ok(format!("{prefix}/*"))
}

fn local_child_filespec(directory: &Path) -> String {
    let path = display_path(directory).replace('\\', "/");
    format!("{}/*", escape_filespec_literal(path.trim_end_matches('/')))
}

fn escape_filespec_literal(value: impl AsRef<str>) -> String {
    value
        .as_ref()
        .replace('%', "%25")
        .replace('@', "%40")
        .replace('#', "%23")
        .replace('*', "%2A")
}

fn escape_review_filespec(value: &str) -> String {
    escape_filespec_literal(crate::p4::history::decode_filespec(value))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn canonical_root(context: &P4Context) -> Result<PathBuf, String> {
    let cwd = context
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Workspace Root has not been verified".to_owned())?;
    let root = PathBuf::from(cwd);
    if !root.is_absolute() {
        return Err("Workspace Root must be an absolute path".into());
    }
    root.canonicalize().map_err(|error| error.to_string())
}
fn display_path(path: &Path) -> String {
    crate::local_path::plain_path(path)
}

/// Relative path from the workspace Root when `path` lives inside it. Both sides
/// are compared in plain syntax, with separator and (on Windows) case folding,
/// because p4 echoes the Client Root spelling while local scans may carry a
/// canonicalized one.
fn plain_relative(root: &Path, path: &Path) -> Option<String> {
    let root = display_path(root);
    let path = display_path(path);
    let root = root.trim_end_matches(['\\', '/']);
    let head = path.get(..root.len())?;
    let fold = |value: &str| value.replace('/', "\\");
    let same = if cfg!(windows) {
        fold(head).eq_ignore_ascii_case(&fold(root))
    } else {
        fold(head) == fold(root)
    };
    if !same {
        return None;
    }
    match path.as_bytes().get(root.len()) {
        Some(b'\\') | Some(b'/') => Some(path[root.len() + 1..].to_owned()),
        _ => None,
    }
}
fn local_path_key(path: &str) -> String {
    let plain = crate::local_path::plain_local_path(path);
    let mut out = String::with_capacity(plain.len());
    for ch in plain.chars() {
        if ch == '\\' {
            out.push('/');
        } else if cfg!(windows) {
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push(ch);
        }
    }
    out
}
fn secure_path(root: &Path, input: &str, must_exist: bool) -> Result<PathBuf, String> {
    let raw = Path::new(input);
    let joined = if raw.is_absolute() {
        raw.to_owned()
    } else {
        root.join(raw)
    };
    let candidate = if must_exist {
        joined.canonicalize().map_err(|error| error.to_string())?
    } else {
        let parent = joined
            .parent()
            .unwrap_or(root)
            .canonicalize()
            .map_err(|error| error.to_string())?;
        parent.join(joined.file_name().unwrap_or_default())
    };
    if !candidate.starts_with(root) {
        return Err("path escapes workspace root".into());
    }
    Ok(candidate)
}
fn json_values_iter(result: &OperationResult) -> impl Iterator<Item = Value> + '_ {
    result
        .events
        .iter()
        .filter_map(|event| event.message.as_deref())
        .filter_map(|line| serde_json::from_str(line).ok())
}
fn json_values(result: &OperationResult) -> Vec<Value> {
    json_values_iter(result).collect()
}
fn number(value: &Value, key: &str) -> Option<i64> {
    value.get(key).and_then(Value::as_i64).or_else(|| {
        value
            .get(key)
            .and_then(Value::as_str)
            .and_then(|v| v.parse().ok())
    })
}
fn text(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .into()
}
fn event_text(result: &OperationResult) -> String {
    result
        .events
        .iter()
        .filter(|event| {
            matches!(
                event.kind,
                EventKind::Stdout | EventKind::Stderr | EventKind::Error
            )
        })
        .filter_map(|event| event.message.as_deref())
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_root_never_falls_back_to_the_process_directory() {
        for cwd in [
            None,
            Some("".into()),
            Some("   ".into()),
            Some("relative".into()),
        ] {
            assert!(canonical_root(&P4Context {
                cwd,
                ..Default::default()
            })
            .is_err());
        }
    }

    fn operation(id: &str, messages: &[&str]) -> OperationResult {
        OperationResult {
            operation_id: id.into(),
            exit_code: 0,
            events: messages
                .iter()
                .map(|message| OperationEvent {
                    operation_id: id.into(),
                    kind: EventKind::Stdout,
                    message: Some((*message).into()),
                    progress: None,
                    progress_current: None,
                    progress_total: None,
                    timestamp: "2026-10-09T00:00:00Z".into(),
                })
                .collect(),
            duration_ms: 1,
        }
    }

    #[test]
    fn depot_browser_lists_depot_roots_and_does_not_hide_errors_as_empty_folders() {
        let depots = operation(
            "depots",
            &[
                r#"{"name":"游戏项目","type":"stream"}"#,
                r#"{"name":"depot","type":"local"}"#,
            ],
        );
        let roots = depot_roots(&depots);
        assert_eq!(roots.len(), 2);
        assert_eq!(roots[0].depot_path, "//depot");
        assert_eq!(roots[1].depot_path, "//游戏项目");
        assert!(roots.iter().all(|node| node.kind == "directory"));
        let mut empty = operation(
            "dirs",
            &[r#"{"code":"error","generic":17,"severity":2,"data":"No such file(s)."}"#],
        );
        empty.exit_code = 1;
        assert!(ensure_success_or_no_match(&empty, "dirs").is_ok());
        let mut denied = operation(
            "files",
            &[r#"{"code":"error","generic":6,"severity":3,"data":"Permission denied"}"#],
        );
        denied.exit_code = 1;
        assert!(ensure_success_or_no_match(&denied, "files")
            .unwrap_err()
            .contains("Permission denied"));
        let mut network = operation("dirs", &["Connect to server failed"]);
        network.exit_code = 1;
        assert!(ensure_success_or_no_match(&network, "dirs").is_err());
    }

    #[test]
    fn parses_structured_and_legacy_reconcile_preview_without_mutation_assumptions() {
        let result = operation(
            "reconcile",
            &[
                r#"{"action":"edit","clientFile":"C:/ws/space 世界.txt","depotFile":"//depot/space 世界.txt"}"#,
                r#"{"data":"C:/ws/special@#%.txt#1 - opened for add","level":0}"#,
            ],
        );
        let candidates = parse_reconcile_candidates(&result);
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0].action, WorkspaceReconcileAction::Edit);
        assert_eq!(candidates[1].action, WorkspaceReconcileAction::Add);
        assert_eq!(candidates[1].path, "C:/ws/special@#%.txt");
    }

    #[test]
    fn partial_server_failure_keeps_trusted_reconcile_evidence() {
        let fstat = operation(
            "fstat",
            &[r#"{"data":"permission denied","severity":3,"generic":6}"#],
        );
        let reconcile = operation(
            "reconcile",
            &[r#"{"action":"add","clientFile":"C:/ws/local.txt"}"#],
        );
        let empty = operation("empty", &[]);
        let local = vec![LocalEntry {
            absolute_path: "C:/ws/local.txt".into(),
            relative_path: "local.txt".into(),
            name: "local.txt".into(),
            kind: "file".into(),
            modified_at: None,
            has_children: false,
            local_state: WorkspaceLocalState::Present,
        }];
        let snapshot = status_snapshot(&fstat, &empty, None, &reconcile, &local, false, &[]);
        assert_eq!(snapshot.files.len(), 1);
        assert_eq!(snapshot.files[0].status, FileStatusKind::ReconcileCandidate);
        assert_eq!(
            snapshot.files[0].reconcile_action,
            Some(WorkspaceReconcileAction::Add)
        );
        assert!(!snapshot.errors.is_empty());
    }

    #[test]
    fn fstat_resolved_records_reach_status_without_claiming_unresolved() {
        let fstat = operation(
            "fstat",
            &[
                r#"{"path":"C:/ws/resolved.txt","clientFile":"C:/ws/resolved.txt","depotFile":"//depot/resolved.txt","haveRev":"3","headRev":"3","action":"edit","unresolved":"0","resolved":"1"}"#,
                r#"{"path":"C:/ws/clean.txt","clientFile":"C:/ws/clean.txt","depotFile":"//depot/clean.txt","haveRev":"2","headRev":"2","action":"edit","unresolved":"0","resolved":"0"}"#,
            ],
        );
        let empty = operation("empty", &[]);
        let snapshot = status_snapshot(&fstat, &empty, None, &empty, &[], false, &[]);
        let by_name = |name: &str| {
            snapshot
                .files
                .iter()
                .find(|file| file.path.ends_with(name))
                .unwrap()
        };
        assert_eq!(
            by_name("resolved.txt").resolve,
            WorkspaceResolveState::Resolved
        );
        assert_ne!(by_name("resolved.txt").status, FileStatusKind::Conflicted);
        assert_eq!(by_name("clean.txt").resolve, WorkspaceResolveState::None);
    }

    #[test]
    fn fstat_unresolved_records_keep_conflicts_when_the_preview_is_unavailable() {
        // `resolve -n` is an optional enrichment: when it times out under the
        // short read bound (busy client/workspace) the listing must still mark
        // the conflict from fstat's own unresolved count.
        let fstat = operation(
            "fstat",
            &[
                r#"{"path":"C:/ws/conflict.txt","clientFile":"C:/ws/conflict.txt","depotFile":"//depot/conflict.txt","haveRev":"2","headRev":"3","action":"integrate","unresolved":"1","resolved":"0"}"#,
            ],
        );
        let empty = operation("empty", &[]);
        let snapshot = status_snapshot(&fstat, &empty, None, &empty, &[], false, &[]);
        assert_eq!(snapshot.files.len(), 1);
        assert_eq!(snapshot.files[0].resolve, WorkspaceResolveState::Unresolved);
        assert_eq!(snapshot.files[0].status, FileStatusKind::Conflicted);
    }

    #[test]
    fn parses_ignore_rule_source_and_line_for_unicode_paths() {
        let entry = LocalEntry {
            absolute_path: r"C:\ws\ignored 世界.txt".into(),
            relative_path: "ignored 世界.txt".into(),
            name: "ignored 世界.txt".into(),
            kind: "file".into(),
            modified_at: None,
            has_children: false,
            local_state: WorkspaceLocalState::Present,
        };
        let result = operation(
            "ignores",
            &[r"C:\ws\ignored 世界.txt ignored by C:\ws\.p4ignore:7:ignored*.txt"],
        );
        let matches = parse_ignore_matches(&result, &[&entry]);
        let matched = matches
            .get(&local_path_key(&entry.absolute_path))
            .expect("ignore match");
        assert_eq!(matched.rule, "ignored*.txt");
        assert_eq!(matched.line, Some(7));
        assert!(matched.source.ends_with(".p4ignore"));
    }

    #[test]
    fn ignore_batches_keep_directories_out_of_file_rule_checks() {
        let entries = (0..67)
            .map(|index| {
                let directory = index == 0 || index == 33;
                let name = if directory {
                    format!(".agents-{index}")
                } else {
                    format!("generated-{index}.csproj")
                };
                LocalEntry {
                    absolute_path: format!("C:/workspace/{name}"),
                    relative_path: name.clone(),
                    name,
                    kind: if directory { "directory" } else { "file" }.into(),
                    modified_at: None,
                    has_children: directory,
                    local_state: if directory {
                        WorkspaceLocalState::Directory
                    } else {
                        WorkspaceLocalState::Present
                    },
                }
            })
            .collect::<Vec<_>>();
        let candidates = entries.iter().collect::<Vec<_>>();
        let batches = ignore_batches(&candidates);
        assert_eq!(batches.iter().map(Vec::len).collect::<Vec<_>>(), [64, 1]);
        let files = batches.into_iter().flatten().collect::<Vec<_>>();
        assert_eq!(files[0].name, "generated-1.csproj");
        assert_eq!(files[64].name, "generated-66.csproj");
        assert!(files.iter().all(|entry| entry.kind == "file"));
        assert!(ignore_batches(&[&entries[0], &entries[33]]).is_empty());
    }

    #[test]
    fn escapes_literal_filespec_characters_and_keeps_single_level_scope() {
        assert_eq!(
            local_child_filespec(Path::new("C:/ws/space @#%")),
            "C:/ws/space %40%23%25/*"
        );
        assert_eq!(
            client_child_filespec("client", Path::new("C:/ws"), Path::new("C:/ws/目录")).unwrap(),
            "//client/目录/*"
        );
    }

    #[test]
    fn builds_bounded_text_diff_stats_for_empty_and_changed_files() {
        let (same, stats) = build_unified_diff("", "", "Have", "Workspace");
        assert!(same.is_empty());
        assert_eq!(stats.additions, 0);
        let (diff, stats) = build_unified_diff("one\ntwo\n", "one\nthree\n", "#1", "#2");
        assert!(diff.contains("@@"));
        assert!(diff.contains("-two"));
        assert!(diff.contains("+three"));
        assert_eq!((stats.additions, stats.deletions, stats.hunks), (1, 1, 1));
        let (_, empty_stats) = build_unified_diff("", "first\n", "missing", "#1");
        assert_eq!(empty_stats.additions, 1);
    }

    #[test]
    fn text_diff_ignores_crlf_lf_and_mixed_line_endings() {
        for (left, right) in [
            ("one\ntwo\n", "one\r\ntwo\r\n"),
            ("世界\n\nlast", "世界\r\n\r\nlast"),
            ("one\r\ntwo\nthree\r\n", "one\ntwo\r\nthree\n"),
            ("\n", "\r\n"),
        ] {
            for (left, right) in [(left, right), (right, left)] {
                let (diff, stats) = build_unified_diff(left, right, "Have", "Workspace");
                assert!(
                    diff.is_empty(),
                    "Line endings created false changes: {diff}"
                );
                assert_eq!((stats.additions, stats.deletions, stats.hunks), (0, 0, 0));
            }
        }
    }

    #[test]
    fn text_diff_counts_only_real_edits_across_line_endings() {
        let left = "using System;\n\n// 世界\nold();\nunchanged();\n";
        let right = "using System;\r\n\r\n// 世界\nnew();\r\nunchanged();\r\n";
        let (diff, stats) = build_unified_diff(left, right, "Have", "Workspace");
        assert_eq!((stats.additions, stats.deletions, stats.hunks), (1, 1, 1));
        assert!(diff.contains("-old();\n+new();\n"));
        assert!(!diff.contains("-using System;"));
        assert!(!diff.contains('\r'));
    }

    #[test]
    fn text_diff_preserves_final_newline_and_content_whitespace_changes() {
        for (left, right) in [
            ("one\r\n", "one"),
            ("one", "one\r\n"),
            ("one\r\n\r\n", "one\n"),
            ("one \r\n", "one\n"),
            ("\tone\r\n", "one\n"),
            ("one\rtwo\r\n", "onetwo\n"),
        ] {
            let (diff, stats) = build_unified_diff(left, right, "Have", "Workspace");
            assert!(!diff.is_empty());
            assert!(stats.additions + stats.deletions > 0);
        }
        let (diff, stats) = build_unified_diff("one\r\n", "one", "Have", "Workspace");
        assert!(diff.contains("\\ No newline at end of file"));
        assert_eq!((stats.additions, stats.deletions, stats.hunks), (1, 1, 1));
    }

    #[test]
    fn structured_print_preserves_chunk_boundaries_and_final_newlines() {
        for expected in ["", "世界\r\n\nlast", "世界\n\nlast\r\n", "\n"] {
            let split = expected
                .char_indices()
                .nth(expected.chars().count() / 2)
                .map_or(expected.len(), |(offset, _)| offset);
            let chunks = [
                serde_json::json!({"depotFile": "//depot/a.txt", "rev": "1"}).to_string(),
                serde_json::json!({"data": &expected[..split]}).to_string(),
                serde_json::json!({"data": &expected[split..]}).to_string(),
                serde_json::json!({"data": ""}).to_string(),
                serde_json::json!({"code": "info", "data": "not content"}).to_string(),
                serde_json::json!({"severity": 2, "data": "not content"}).to_string(),
                serde_json::json!({"level": 0, "data": "not content"}).to_string(),
            ];
            let mut result = operation(
                "print",
                &chunks.iter().map(String::as_str).collect::<Vec<_>>(),
            );
            let mut stderr = result.events[0].clone();
            stderr.kind = EventKind::Stderr;
            stderr.message = Some("not content".into());
            result.events.push(stderr);
            assert_eq!(printed_text(&result).unwrap(), expected);
        }
    }

    #[test]
    fn structured_print_rejects_malformed_content_instead_of_hiding_changes() {
        assert!(printed_text(&operation("print", &["not JSON"])).is_err());
        assert!(printed_text(&operation("print", &[r#"{"data":123}"#])).is_err());
    }

    #[test]
    fn classifies_binary_symlink_and_text_filetypes_without_extension_guessing() {
        assert!(!is_binary_file_type("text+k"));
        assert!(!is_binary_file_type("utf16"));
        assert!(is_binary_file_type("binary+l"));
        assert!(is_symlink_file_type("symlink"));
        assert!(!is_binary_file_type("symlink"));
    }

    #[test]
    fn decodes_utf8_and_utf16_workspace_text() {
        assert_eq!(decode_text("世界\r\n".as_bytes()).unwrap(), "世界\r\n");
        let utf16 = [0xff, 0xfe, b'A', 0, b'\n', 0];
        assert_eq!(decode_text(&utf16).unwrap(), "A\n");
        assert!(decode_text(&[0xff, 0xff]).is_err());
    }

    #[test]
    fn review_cursor_is_bound_to_context_file_and_query_kind() {
        let scope = FileReviewScope {
            server: "localhost:1666".into(),
            user: "alice".into(),
            client: "ws".into(),
            workspace: "C:/ws".into(),
            active_profile_id: Some("profile-a".into()),
            context_generation: 7,
            file_identity: "//depot/世界 @#%.txt".into(),
        };
        let fingerprint = review_fingerprint(&scope);
        let cursor = encode_review_cursor(&fingerprint, "history", 42);
        assert_eq!(
            decode_review_cursor(&cursor, &fingerprint, "history").unwrap(),
            42
        );
        assert!(decode_review_cursor(&cursor, &fingerprint, "graph").is_err());
        let mut changed = scope;
        changed.context_generation += 1;
        assert!(decode_review_cursor(&cursor, &review_fingerprint(&changed), "history").is_err());
    }

    #[test]
    fn review_cache_is_ttl_bounded_and_serializes_typed_results() {
        let mut cache = ReviewCache::default();
        cache
            .put("one".into(), &serde_json::json!({"value": 1}))
            .unwrap();
        assert_eq!(cache.get("one").unwrap()["value"], 1);
        cache.entries.get_mut("one").unwrap().0 = now_ms() - ReviewCache::TTL_MS - 1;
        assert!(cache.get("one").is_none());
        for index in 0..ReviewCache::CAPACITY + 10 {
            cache.put(format!("key-{index}"), &index).unwrap();
        }
        assert_eq!(cache.entries.len(), ReviewCache::CAPACITY);
    }

    #[test]
    fn cancelled_review_commands_are_not_reported_as_ordinary_p4_failures() {
        let result = OperationResult {
            operation_id: "cancelled-review".into(),
            exit_code: -1,
            events: vec![OperationEvent {
                operation_id: "cancelled-review".into(),
                kind: EventKind::Cancelled,
                message: None,
                progress: None,
                progress_current: None,
                progress_total: None,
                timestamp: String::new(),
            }],
            duration_ms: 1,
        };
        assert_eq!(
            ensure_success(&result, "filelog").unwrap_err(),
            "operation was cancelled"
        );
    }

    #[test]
    fn revision_graph_uses_real_integration_edges_and_deduplicates_them() {
        let integration = FileIntegration {
            relationship: "merge from".into(),
            kind: "merge".into(),
            direction: "from".into(),
            related_path: "//depot/dev/a.txt".into(),
            start_revision: Some(1),
            end_revision: Some(3),
        };
        let revision = |path: &str, rev, change, integrations: Vec<FileIntegration>| FileRevision {
            depot_path: path.into(),
            revision: rev,
            changelist_id: change,
            user: "alice".into(),
            action: if rev == 1 {
                "add".into()
            } else {
                "edit".into()
            },
            file_type: "text".into(),
            time: String::new(),
            description: String::new(),
            digest: None,
            file_size: None,
            integrations,
        };
        let (nodes, edges, partial) = build_revision_graph(vec![
            revision("//depot/main/a.txt", 1, 10, vec![]),
            revision(
                "//depot/main/a.txt",
                2,
                20,
                vec![integration.clone(), integration],
            ),
        ]);
        assert!(partial);
        assert_eq!(nodes.iter().filter(|node| node.missing).count(), 1);
        assert_eq!(
            edges.iter().filter(|edge| edge.kind == "revision").count(),
            1
        );
        assert_eq!(edges.iter().filter(|edge| edge.kind == "merge").count(), 1);
        let merge = edges.iter().find(|edge| edge.kind == "merge").unwrap();
        assert!(merge.target.contains("#2"));
    }

    #[test]
    fn local_directory_is_available_without_a_cli_or_status_evidence() {
        let root = std::env::temp_dir().join(format!("p4deck-local-tree-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("Assets")).unwrap();
        std::fs::write(root.join("Assets").join("nested.txt"), b"nested").unwrap();
        std::fs::write(root.join("local.txt"), b"local").unwrap();
        let context = P4Context {
            cwd: Some(root.to_string_lossy().into_owned()),
            executable: Some("missing-p4-cli".into()),
            ..Default::default()
        };
        let listing = FileService::workspace_directory(&context, None).unwrap();
        assert_eq!(listing.cache_freshness, "local");
        assert!(listing.errors.is_empty());
        assert!(listing.operation_ids.is_empty());
        assert_eq!(listing.items.len(), 2);
        assert_eq!(listing.items[0].name, "Assets");
        assert_eq!(listing.items[0].has_children, Some(true));
        assert!(listing.items.iter().all(|node| node.state == "loading"
            && node.status.primary == WorkspacePrimaryState::Unknown
            && node.status.mapped.is_none()
            && node.status.can_lock == Some(false)));
        let children = FileService::workspace_directory(&context, Some("Assets")).unwrap();
        assert_eq!(children.items[0].name, "nested.txt");
        assert!(FileService::workspace_directory(&context, Some("..")).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn local_scan_is_single_level_and_reports_its_hard_limit() {
        let root =
            std::env::temp_dir().join(format!("p4deck-status-scan-{}", uuid::Uuid::new_v4()));
        let nested = root.join("node_modules").join("deep");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("never-scanned.txt"), b"x").unwrap();
        std::fs::write(root.join("one.txt"), b"1").unwrap();
        std::fs::write(root.join("two.txt"), b"2").unwrap();
        let scan = scan_workspace_directory(&root, &root, 2);
        assert_eq!(scan.entries.len(), 2);
        assert!(scan.truncated);
        assert!(scan
            .entries
            .iter()
            .all(|entry| entry.name != "never-scanned.txt"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn normalizes_verbatim_drive_paths_for_p4_and_cache_matching() {
        let verbatim = Path::new(r"\\?\D:\Workspace\Main\File.txt");
        assert_eq!(display_path(verbatim), r"D:\Workspace\Main\File.txt");
        assert_eq!(
            local_path_key(&display_path(verbatim)),
            local_path_key(r"d:/workspace/main/file.txt")
        );
    }

    #[cfg(windows)]
    #[test]
    fn normalizes_verbatim_unc_paths_without_losing_the_share_prefix() {
        assert_eq!(
            display_path(Path::new(r"\\?\UNC\server\share\file.txt")),
            r"\\server\share\file.txt"
        );
    }

    #[test]
    fn relative_paths_tolerate_verbatim_and_case_differences() {
        let root = Path::new(r"\\?\D:\Workspace\Main");
        assert_eq!(
            plain_relative(root, Path::new(r"d:\workspace\main\Sub\File.txt")),
            Some(r"Sub\File.txt".to_string())
        );
        assert_eq!(plain_relative(root, root), None);
        assert_eq!(
            plain_relative(root, Path::new(r"E:\Elsewhere\File.txt")),
            None
        );
        assert_eq!(
            plain_relative(
                Path::new(r"D:/Workspace/Main/"),
                Path::new(r"D:\Workspace\Main\a.txt")
            ),
            Some("a.txt".to_string())
        );
    }
}

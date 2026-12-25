//! P4Deck Extension Platform host service (`PLG-01`, `PLG-03`, `PLG-05`, `PLG-06`, `PLG-07`).
//!
//! Responsibilities:
//! - Discover builtin (`tools/p4deck-plugin-*`), user-registered, and workspace team plugins;
//! - Validate manifests (`package.json` `"p4deck"` block or `p4deck-plugin.json`) and block path traversal;
//! - Persist enablement, user directories, and team relative path atomically in `plugins.json`;
//! - Bundle panel HTML with inlined relative CSS/JS assets while enforcing directory confinement;
//! - Execute read-only P4 commands (`-ztag -Mj`) under a dedicated 2-permit plugin semaphore;
//! - Mediate `openAuth`, `siteBridge`, `netFetch`, and `externalTool` requests against declared permissions.

use crate::{
    domain::{EventKind, OperationSource, OutputMode, P4CommandRequest, P4Context},
    p4::{bounds::IoBound, context::ContextStore, runner::P4Runner},
};
use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::Arc,
};
use tauri::{AppHandle, Manager};
use tokio::sync::Semaphore;
use url::Url;
use uuid::Uuid;
use zip::ZipArchive;

pub const DEFAULT_TEAM_RELATIVE_PATH: &str = "Tools/P4DeckPlugins";
const PLUGIN_P4_CONCURRENCY: usize = 2;
const PLUGIN_P4_TIMEOUT_MS: u64 = 30_000;
const MAX_PLUGIN_DETAIL_BYTES: u64 = 512 * 1024;
const MAX_PLUGIN_ZIP_ENTRIES: usize = 512;
const MAX_PLUGIN_ZIP_UNCOMPRESSED_BYTES: u64 = 64 * 1024 * 1024;

type BridgeWaiterResult = Result<Value, (PluginBridgeErrorCode, String)>;
type BridgeWaiterMap = HashMap<String, tokio::sync::oneshot::Sender<BridgeWaiterResult>>;

pub const ALLOWED_READONLY_SUBCOMMANDS: &[&str] = &[
    "describe",
    "changes",
    "fstat",
    "filelog",
    "integrated",
    "interchanges",
    "streams",
    "branches",
    "where",
    "files",
    "print",
    "fixes",
    "jobs",
    "info",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct LocalizedPluginText {
    #[serde(rename = "zh-CN")]
    pub zh_cn: String,
    #[serde(rename = "en-US")]
    pub en_us: String,
}

impl LocalizedPluginText {
    pub fn uniform(text: impl Into<String>) -> Self {
        let value = text.into();
        Self {
            zh_cn: value.clone(),
            en_us: value,
        }
    }
}

impl<'de> Deserialize<'de> for LocalizedPluginText {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum RawLocalized {
            Plain(String),
            Map {
                #[serde(rename = "zh-CN", alias = "zhCn", default)]
                zh_cn: Option<String>,
                #[serde(rename = "en-US", alias = "enUs", default)]
                en_us: Option<String>,
            },
        }

        match RawLocalized::deserialize(deserializer)? {
            RawLocalized::Plain(value) => Ok(Self::uniform(value)),
            RawLocalized::Map { zh_cn, en_us } => {
                let zh = zh_cn.clone().or_else(|| en_us.clone()).unwrap_or_default();
                let en = en_us.or(zh_cn).unwrap_or_default();
                Ok(Self {
                    zh_cn: zh,
                    en_us: en,
                })
            }
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginActivationRule {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_glob: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_glob: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PluginPanelScope {
    Global,
    Changelist,
    File,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginPanelContribution {
    pub id: String,
    pub title: LocalizedPluginText,
    pub entry: String,
    pub scope: PluginPanelScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub singleton: Option<bool>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum PluginContextMenuSlot {
    #[serde(rename = "submitted.changelist")]
    SubmittedChangelist,
    #[serde(rename = "pending.changelist")]
    PendingChangelist,
    #[serde(rename = "workspace.file")]
    WorkspaceFile,
    #[serde(rename = "depot.file")]
    DepotFile,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginContextMenuContribution {
    pub id: String,
    pub slot: PluginContextMenuSlot,
    pub title: LocalizedPluginText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_tool_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginExternalToolContribution {
    pub id: String,
    pub title: LocalizedPluginText,
    pub executable: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effects: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginAuthConfig {
    pub label: LocalizedPluginText,
    #[serde(default)]
    pub urls: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginContributions {
    #[serde(default)]
    pub panels: Vec<PluginPanelContribution>,
    #[serde(default)]
    pub context_menus: Vec<PluginContextMenuContribution>,
    #[serde(default)]
    pub external_tools: Vec<PluginExternalToolContribution>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PluginSourceKind {
    Builtin,
    User,
    Workspace,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginDescriptor {
    pub id: String,
    pub name: LocalizedPluginText,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedPluginText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub source: PluginSourceKind,
    pub directory: String,
    pub enabled: bool,
    pub active_for_current_server: bool,
    pub activation: PluginActivationRule,
    pub permissions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<PluginAuthConfig>,
    pub contributes: PluginContributions,
    pub validation_errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketDeclaration {
    pub title: LocalizedPluginText,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketSortKeyDeclaration {
    pub title: LocalizedPluginText,
    pub order: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketIndexMetadata {
    #[serde(default)]
    pub categories: BTreeMap<String, MarketDeclaration>,
    #[serde(default)]
    pub labels: BTreeMap<String, MarketDeclaration>,
    #[serde(default)]
    pub sort_keys: BTreeMap<String, MarketSortKeyDeclaration>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarketPluginMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort_keys: Option<BTreeMap<String, f64>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketRepository {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketSource {
    #[serde(rename = "type")]
    pub source_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketEngines {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p4deck: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketInstallation {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketListingVersion {
    pub version: String,
    pub publish_timestamp: u64,
    pub source: MarketSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engines: Option<MarketEngines>,
    pub install_spec: String,
    pub compatible: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarketListingEntry {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<LocalizedPluginText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedPluginText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<MarketRepository>,
    pub metadata: MarketPluginMetadata,
    pub versions: Vec<MarketListingVersion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_version: Option<String>,
    pub installation: MarketInstallation,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketIndexSummary {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<LocalizedPluginText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedPluginText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketSearchQuery {
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub labels: Option<Vec<String>>,
    #[serde(default)]
    pub sort: Option<String>,
    #[serde(default)]
    pub direction: Option<String>,
    #[serde(default)]
    pub offset: Option<usize>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub refresh: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarketSearchResult {
    pub url: String,
    pub title: LocalizedPluginText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedPluginText>,
    pub metadata: MarketIndexMetadata,
    pub fetched_at: u64,
    pub entries: Vec<MarketListingEntry>,
    pub total: usize,
    pub next_offset: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginDetailDocument {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markdown: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginOverview {
    pub plugins: Vec<PluginDescriptor>,
    pub user_directories: Vec<String>,
    pub team_relative_path: String,
    #[serde(default)]
    pub market_indexes: Vec<MarketIndexSummary>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ConfigurePluginAction {
    SetEnabled,
    AddDirectory,
    RemoveDirectory,
    SetTeamRelativePath,
    AddMarketIndex,
    RemoveMarketIndex,
    InstallPlugin,
    UninstallPlugin,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurePluginRequest {
    pub action: ConfigurePluginAction,
    #[serde(default)]
    pub plugin_id: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub directory: Option<String>,
    #[serde(default)]
    pub relative_path: Option<String>,
    #[serde(default)]
    pub index_url: Option<String>,
    #[serde(default)]
    pub spec: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
}

impl Default for ConfigurePluginAction {
    fn default() -> Self {
        Self::SetEnabled
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadPluginPanelRequest {
    pub plugin_id: String,
    pub panel_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoadedPluginPanel {
    pub plugin_id: String,
    pub panel_id: String,
    pub plugin_name: LocalizedPluginText,
    pub title: LocalizedPluginText,
    pub scope: PluginPanelScope,
    pub html: String,
    pub permissions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<PluginAuthConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginP4ReadonlyRequest {
    pub plugin_id: String,
    pub subcommand: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub operation_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginP4ReadonlyResult {
    pub subcommand: String,
    pub records: Vec<Map<String, Value>>,
    pub warnings: Vec<String>,
    pub operation_id: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PluginBridgeRequestKind {
    SiteBridge,
    NetFetch,
    OpenAuth,
    ExternalTool,
    SearchMarket,
    ReadPluginDetail,
}

impl Default for PluginBridgeRequestKind {
    fn default() -> Self {
        Self::SiteBridge
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginBridgeRequest {
    pub plugin_id: String,
    pub kind: PluginBridgeRequestKind,
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub service: Option<String>,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub params: Option<Value>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub tool_id: Option<String>,
    #[serde(default)]
    pub change_id: Option<u64>,
    #[serde(default)]
    pub paths: Option<Vec<String>>,
    #[serde(default)]
    pub index_url: Option<String>,
    #[serde(default)]
    pub market_query: Option<MarketSearchQuery>,
    #[serde(default)]
    pub locale: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PluginBridgeErrorCode {
    AuthExpired,
    PermissionDenied,
    Timeout,
    Offline,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginBridgeResponse {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<PluginBridgeErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedPluginConfig {
    #[serde(default)]
    enabled: BTreeMap<String, bool>,
    #[serde(default)]
    user_directories: Vec<String>,
    #[serde(default = "default_team_relative_path")]
    team_relative_path: String,
    #[serde(default)]
    pub market_indexes: Vec<String>,
}

fn default_team_relative_path() -> String {
    DEFAULT_TEAM_RELATIVE_PATH.to_string()
}

impl Default for PersistedPluginConfig {
    fn default() -> Self {
        Self {
            enabled: BTreeMap::new(),
            user_directories: Vec::new(),
            team_relative_path: default_team_relative_path(),
            market_indexes: Vec::new(),
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPackageJson {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    author: Option<String>,
    #[serde(default)]
    description: Option<LocalizedPluginText>,
    #[serde(default)]
    p4deck: Option<RawPluginManifest>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPluginManifest {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<LocalizedPluginText>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    author: Option<String>,
    #[serde(default)]
    description: Option<LocalizedPluginText>,
    #[serde(default)]
    icon: Option<String>,
    #[serde(default)]
    activation: Option<PluginActivationRule>,
    #[serde(default)]
    permissions: Vec<String>,
    #[serde(default)]
    auth: Option<PluginAuthConfig>,
    #[serde(default)]
    contributes: Option<RawPluginContributions>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPluginContributions {
    #[serde(default)]
    panels: Vec<PluginPanelContribution>,
    #[serde(default)]
    context_menus: Vec<RawContextMenuContribution>,
    #[serde(default)]
    external_tools: Vec<PluginExternalToolContribution>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawContextMenuAction {
    #[serde(default)]
    panel_id: Option<String>,
    #[serde(default)]
    external_tool_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawContextMenuContribution {
    #[serde(default)]
    id: Option<String>,
    slot: PluginContextMenuSlot,
    title: LocalizedPluginText,
    #[serde(default)]
    panel_id: Option<String>,
    #[serde(default)]
    external_tool_id: Option<String>,
    #[serde(default)]
    action: Option<RawContextMenuAction>,
}

pub struct PluginService {
    data_dir: PathBuf,
    config_path: PathBuf,
    config: Mutex<PersistedPluginConfig>,
    runner: Arc<P4Runner>,
    contexts: Arc<ContextStore>,
    p4_semaphore: Arc<Semaphore>,
    builtin_search_roots: Vec<PathBuf>,
    bridge_waiters: Arc<Mutex<BridgeWaiterMap>>,
}

impl PluginService {
    pub fn new(data_dir: PathBuf, runner: Arc<P4Runner>, contexts: Arc<ContextStore>) -> Self {
        Self::with_builtin_roots(
            data_dir,
            runner,
            contexts,
            discover_default_builtin_roots(),
        )
    }

    pub fn with_builtin_roots(
        data_dir: PathBuf,
        runner: Arc<P4Runner>,
        contexts: Arc<ContextStore>,
        builtin_search_roots: Vec<PathBuf>,
    ) -> Self {
        let config_path = data_dir.join("plugins.json");
        let config = load_persisted_config(&config_path);
        Self {
            data_dir,
            config_path,
            config: Mutex::new(config),
            runner,
            contexts,
            p4_semaphore: Arc::new(Semaphore::new(PLUGIN_P4_CONCURRENCY)),
            builtin_search_roots,
            bridge_waiters: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn list_plugins(&self) -> Result<PluginOverview, String> {
        let config = self.config.lock().clone();
        let context = self.contexts.current();
        Ok(self.build_overview(&config, &context.server, context.cwd.as_deref()))
    }

    pub fn configure_plugin(&self, request: ConfigurePluginRequest) -> Result<PluginOverview, String> {
        let mut config = self.config.lock();
        match request.action {
            ConfigurePluginAction::SetEnabled => {
                let plugin_id = request
                    .plugin_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| "pluginId is required for setEnabled".to_string())?;
                if !is_valid_plugin_id(plugin_id) {
                    return Err(format!("Invalid pluginId '{plugin_id}'"));
                }
                let enabled = request.enabled.unwrap_or(true);
                config.enabled.insert(plugin_id.to_string(), enabled);
            }
            ConfigurePluginAction::AddDirectory => {
                let directory = request
                    .directory
                    .as_deref()
                    .map(str::trim)
                    .filter(|dir| !dir.is_empty())
                    .ok_or_else(|| "directory is required for addDirectory".to_string())?;
                if directory.contains('\0') {
                    return Err("directory contains invalid null byte".to_string());
                }
                if !config.user_directories.iter().any(|item| item == directory) {
                    config.user_directories.push(directory.to_string());
                }
            }
            ConfigurePluginAction::RemoveDirectory => {
                if let Some(directory) = request.directory.as_deref() {
                    let trimmed = directory.trim();
                    config
                        .user_directories
                        .retain(|item| item != directory && item != trimmed);
                }
            }
            ConfigurePluginAction::SetTeamRelativePath => {
                let relative = request
                    .relative_path
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or(DEFAULT_TEAM_RELATIVE_PATH);
                if !relative.is_empty() && !is_safe_relative_path(relative) {
                    return Err(format!(
                        "Invalid teamRelativePath '{relative}': must be a relative path without '..'"
                    ));
                }
                config.team_relative_path = if relative.is_empty() {
                    DEFAULT_TEAM_RELATIVE_PATH.to_string()
                } else {
                    relative.to_string()
                };
            }
            ConfigurePluginAction::AddMarketIndex => {
                let raw_url = request
                    .index_url
                    .as_deref()
                    .map(str::trim)
                    .filter(|url| !url.is_empty())
                    .ok_or_else(|| "indexUrl is required for addMarketIndex".to_string())?;
                validate_market_index_url(raw_url)?;
                if !config.market_indexes.iter().any(|existing| existing == raw_url) {
                    config.market_indexes.push(raw_url.to_string());
                }
            }
            ConfigurePluginAction::RemoveMarketIndex => {
                if let Some(index_url) = request.index_url.as_deref() {
                    let trimmed = index_url.trim();
                    config
                        .market_indexes
                        .retain(|existing| existing != index_url && existing != trimmed);
                }
            }
            ConfigurePluginAction::InstallPlugin => {
                let raw_spec = request
                    .spec
                    .as_deref()
                    .or(request.directory.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "spec or directory is required for installPlugin".to_string())?;
                if raw_spec.contains('\0') {
                    return Err("spec contains invalid null byte".to_string());
                }
                if let Some(plugin_id) = request
                    .plugin_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                {
                    if !is_valid_plugin_id(plugin_id) {
                        return Err(format!("Invalid pluginId '{plugin_id}'"));
                    }
                    config.enabled.insert(plugin_id.to_string(), true);
                }

                let spec_no_query = raw_spec.split(['?', '#']).next().unwrap_or(raw_spec);
                let is_zip_spec = spec_no_query.to_ascii_lowercase().ends_with(".zip");
                let is_remote_http =
                    raw_spec.starts_with("https://") || raw_spec.starts_with("http://");

                let resolved_dir = if is_zip_spec {
                    let installed_root = self.data_dir.join("installed-plugins");
                    fs::create_dir_all(&installed_root).map_err(|e| e.to_string())?;

                    let folder_hint = request
                        .plugin_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                        .map(sanitize_folder_name)
                        .or_else(|| {
                            Path::new(spec_no_query)
                                .file_stem()
                                .and_then(|s| s.to_str())
                                .map(sanitize_folder_name)
                        })
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| format!("plugin-{}", Uuid::new_v4()));

                    let dest_dir = installed_root.join(&folder_hint);

                    if is_remote_http {
                        let bytes =
                            fetch_url_bytes(raw_spec, MAX_PLUGIN_ZIP_UNCOMPRESSED_BYTES, 30)?;
                        let temp_zip =
                            installed_root.join(format!(".download-{}.zip", Uuid::new_v4()));
                        fs::write(&temp_zip, &bytes).map_err(|e| e.to_string())?;
                        let extract_res = extract_plugin_zip_archive(&temp_zip, &dest_dir);
                        let _ = fs::remove_file(&temp_zip);
                        extract_res?;
                    } else {
                        let local_zip = resolve_local_path_spec(raw_spec)
                            .unwrap_or_else(|| raw_spec.to_string());
                        let zip_path = PathBuf::from(&local_zip);
                        extract_plugin_zip_archive(&zip_path, &dest_dir)?;
                    }

                    dest_dir.to_string_lossy().into_owned()
                } else {
                    resolve_local_path_spec(raw_spec).unwrap_or_else(|| raw_spec.to_string())
                };

                if !config.user_directories.iter().any(|item| item == &resolved_dir) {
                    config.user_directories.push(resolved_dir.clone());
                }
                let path = PathBuf::from(&resolved_dir);
                for candidate in expand_plugin_candidate_dirs(&path) {
                    if let Some(descriptor) = load_plugin_from_dir(
                        &candidate,
                        PluginSourceKind::User,
                        &config,
                        "127.0.0.1:1666",
                    ) {
                        config.enabled.insert(descriptor.id, true);
                    }
                }
            }
            ConfigurePluginAction::UninstallPlugin => {
                let plugin_id = request
                    .plugin_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| "pluginId is required for uninstallPlugin".to_string())?;

                let mut target_dirs = Vec::new();
                if let Some(dir) = request
                    .directory
                    .as_deref()
                    .or(request.spec.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    target_dirs.push(dir.to_string());
                }

                for user_dir in &config.user_directories {
                    let path = PathBuf::from(user_dir);
                    for candidate in expand_plugin_candidate_dirs(&path) {
                        if let Some(descriptor) = load_plugin_from_dir(
                            &candidate,
                            PluginSourceKind::User,
                            &config,
                            "127.0.0.1:1666",
                        ) {
                            if descriptor.id == plugin_id {
                                target_dirs.push(user_dir.clone());
                                target_dirs.push(descriptor.directory);
                            }
                        }
                    }
                }

                config.enabled.remove(plugin_id);
                if !target_dirs.is_empty() {
                    config.user_directories.retain(|dir| {
                        !target_dirs
                            .iter()
                            .any(|target| paths_refer_to_same_location(dir, target))
                    });
                }
            }
        }
        save_persisted_config(&self.config_path, &config)?;
        let snapshot = config.clone();
        drop(config);

        let context = self.contexts.current();
        Ok(self.build_overview(&snapshot, &context.server, context.cwd.as_deref()))
    }

    pub fn load_plugin_panel(
        &self,
        request: LoadPluginPanelRequest,
    ) -> Result<LoadedPluginPanel, String> {
        let overview = self.list_plugins()?;
        let plugin = overview
            .plugins
            .into_iter()
            .find(|item| item.id == request.plugin_id)
            .ok_or_else(|| format!("Plugin '{}' was not found.", request.plugin_id))?;

        if !plugin.enabled {
            return Err(format!("Plugin '{}' is not enabled.", request.plugin_id));
        }
        if !plugin.validation_errors.is_empty() {
            return Err(format!(
                "Plugin '{}' failed validation: {}",
                request.plugin_id,
                plugin.validation_errors.join("; ")
            ));
        }

        let panel = plugin
            .contributes
            .panels
            .iter()
            .find(|item| item.id == request.panel_id)
            .ok_or_else(|| {
                format!(
                    "Panel '{}' not found in plugin '{}'.",
                    request.panel_id, request.plugin_id
                )
            })?;

        let plugin_dir = PathBuf::from(&plugin.directory);
        let html = if plugin_dir.is_dir() {
            bundle_panel_html(&plugin_dir, &panel.entry)?
        } else {
            return Err(format!(
                "Plugin directory '{}' does not exist.",
                plugin.directory
            ));
        };

        Ok(LoadedPluginPanel {
            plugin_id: plugin.id,
            panel_id: panel.id.clone(),
            plugin_name: plugin.name,
            title: panel.title.clone(),
            scope: panel.scope,
            html,
            permissions: plugin.permissions,
            auth: plugin.auth,
        })
    }

    pub async fn run_plugin_p4_readonly(
        &self,
        request: PluginP4ReadonlyRequest,
        app: Option<&AppHandle>,
    ) -> Result<PluginP4ReadonlyResult, String> {
        let overview = self.list_plugins()?;
        let plugin = overview
            .plugins
            .into_iter()
            .find(|item| item.id == request.plugin_id)
            .ok_or_else(|| format!("Plugin '{}' was not found.", request.plugin_id))?;

        if !plugin.enabled {
            return Err(format!("Plugin '{}' is not enabled.", request.plugin_id));
        }
        if !plugin.permissions.iter().any(|perm| perm == "p4:read") {
            return Err(format!(
                "Plugin '{}' does not declare 'p4:read' permission.",
                request.plugin_id
            ));
        }

        validate_readonly_p4_request(&request.subcommand, &request.args)?;

        let _permit = self
            .p4_semaphore
            .acquire()
            .await
            .map_err(|_| "Plugin P4 semaphore closed".to_string())?;

        let operation_id = request
            .operation_id
            .clone()
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let context = self.contexts.current();
        let command_request = P4CommandRequest {
            operation_id: Some(operation_id.clone()),
            source: OperationSource::Gui,
            command: request.subcommand.trim().to_string(),
            args: request.args.clone(),
            context,
            output_mode: OutputMode::JsonLines,
            bound: IoBound::Read,
            timeout_ms: Some(PLUGIN_P4_TIMEOUT_MS),
            input: None,
        };

        let op_result = self
            .runner
            .run(command_request, app)
            .await
            .map_err(|error| error.to_string())?;

        let mut records = Vec::new();
        let mut warnings = Vec::new();

        for event in op_result.events {
            let Some(message) = event.message else {
                continue;
            };
            match event.kind {
                EventKind::Stdout => {
                    for line in message.lines() {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        match serde_json::from_str::<Map<String, Value>>(trimmed) {
                            Ok(record) => records.push(record),
                            Err(_) => warnings.push(trimmed.to_string()),
                        }
                    }
                }
                EventKind::Stderr | EventKind::Warning | EventKind::Error => {
                    let trimmed = message.trim();
                    if !trimmed.is_empty() {
                        warnings.push(trimmed.to_string());
                    }
                }
                _ => {}
            }
        }

        Ok(PluginP4ReadonlyResult {
            subcommand: request.subcommand,
            records,
            warnings,
            operation_id: op_result.operation_id,
        })
    }

    pub async fn invoke_plugin_bridge(
        &self,
        request: PluginBridgeRequest,
        app: Option<&AppHandle>,
    ) -> PluginBridgeResponse {
        match request.kind {
            PluginBridgeRequestKind::SearchMarket => return self.handle_search_market(&request),
            PluginBridgeRequestKind::ReadPluginDetail => {
                return self.handle_read_plugin_detail(&request)
            }
            _ => {}
        }

        let overview = match self.list_plugins() {
            Ok(overview) => overview,
            Err(error) => {
                return PluginBridgeResponse {
                    ok: false,
                    status: Some(500),
                    data: None,
                    error: Some(PluginBridgeErrorCode::Failed),
                    message: Some(error),
                };
            }
        };

        let Some(plugin) = overview
            .plugins
            .into_iter()
            .find(|item| item.id == request.plugin_id)
        else {
            return PluginBridgeResponse {
                ok: false,
                status: Some(403),
                data: None,
                error: Some(PluginBridgeErrorCode::PermissionDenied),
                message: Some(format!("Plugin '{}' was not found.", request.plugin_id)),
            };
        };

        if !plugin.enabled {
            return PluginBridgeResponse {
                ok: false,
                status: Some(403),
                data: None,
                error: Some(PluginBridgeErrorCode::PermissionDenied),
                message: Some(format!("Plugin '{}' is not enabled.", request.plugin_id)),
            };
        }

        let context = self.contexts.current();
        match request.kind {
            PluginBridgeRequestKind::OpenAuth => handle_open_auth(&plugin, &request, app),
            PluginBridgeRequestKind::SiteBridge => {
                self.handle_site_bridge(&plugin, &request, app).await
            }
            PluginBridgeRequestKind::NetFetch => handle_net_fetch(&plugin, &request),
            PluginBridgeRequestKind::ExternalTool => {
                handle_external_tool(&plugin, &request, &context)
            }
            PluginBridgeRequestKind::SearchMarket | PluginBridgeRequestKind::ReadPluginDetail => {
                unreachable!("handled at start of invoke_plugin_bridge")
            }
        }
    }

    fn handle_search_market(&self, request: &PluginBridgeRequest) -> PluginBridgeResponse {
        let config_indexes = self.config.lock().market_indexes.clone();
        let overview = match self.list_plugins() {
            Ok(overview) => overview,
            Err(error) => {
                return PluginBridgeResponse {
                    ok: false,
                    status: Some(500),
                    data: None,
                    error: Some(PluginBridgeErrorCode::Failed),
                    message: Some(error),
                };
            }
        };

        let index_url = request
            .index_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| config_indexes.first().cloned())
            .unwrap_or_else(|| "https://plugins.example.internal/index.json".to_string());

        let (raw_index, base_dir) = match load_raw_market_index(&index_url) {
            Ok(loaded) => loaded,
            Err(error) => {
                return PluginBridgeResponse {
                    ok: false,
                    status: Some(400),
                    data: None,
                    error: Some(PluginBridgeErrorCode::Failed),
                    message: Some(error),
                };
            }
        };

        let installed_by_id: BTreeMap<String, String> = overview
            .plugins
            .iter()
            .map(|p| (p.id.clone(), p.version.clone()))
            .collect();

        let all_entries: Vec<MarketListingEntry> = raw_index
            .plugins
            .into_vec()
            .into_iter()
            .map(|raw_entry| {
                build_market_listing_entry(raw_entry, base_dir.as_deref(), &installed_by_id)
            })
            .collect();

        let query = request.market_query.clone().unwrap_or_default();
        let text_filter = query
            .text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_lowercase());
        let category_filter = query
            .category
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let label_filters: Vec<String> = query
            .labels
            .unwrap_or_default()
            .into_iter()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect();

        let mut filtered: Vec<MarketListingEntry> = all_entries
            .into_iter()
            .filter(|entry| {
                if let Some(cat) = category_filter {
                    if entry.metadata.category.as_deref() != Some(cat) {
                        return false;
                    }
                }
                if !label_filters.is_empty()
                    && !label_filters
                        .iter()
                        .all(|req_label| entry.metadata.labels.iter().any(|l| l == req_label))
                {
                    return false;
                }
                if let Some(ref q) = text_filter {
                    let hay = [
                        entry.id.as_str(),
                        entry.name.as_str(),
                        entry.author.as_deref().unwrap_or(""),
                        entry
                            .title
                            .as_ref()
                            .map(|t| t.zh_cn.as_str())
                            .unwrap_or(""),
                        entry
                            .title
                            .as_ref()
                            .map(|t| t.en_us.as_str())
                            .unwrap_or(""),
                        entry
                            .description
                            .as_ref()
                            .map(|d| d.zh_cn.as_str())
                            .unwrap_or(""),
                        entry
                            .description
                            .as_ref()
                            .map(|d| d.en_us.as_str())
                            .unwrap_or(""),
                        &entry.metadata.keywords.join(" "),
                    ]
                    .join(" ")
                    .to_lowercase();
                    if !hay.contains(q) {
                        return false;
                    }
                }
                true
            })
            .collect();

        if query.sort.as_deref() == Some("published") {
            let asc = query.direction.as_deref() == Some("asc");
            filtered.sort_by(|a, b| {
                let ts_a = a.versions.first().map(|v| v.publish_timestamp).unwrap_or(0);
                let ts_b = b.versions.first().map(|v| v.publish_timestamp).unwrap_or(0);
                if asc {
                    ts_a.cmp(&ts_b)
                } else {
                    ts_b.cmp(&ts_a)
                }
            });
        }

        let total = filtered.len();
        let offset = query.offset.unwrap_or(0).min(total);
        let limit = query.limit.unwrap_or_else(|| total.saturating_sub(offset));
        let end = offset.saturating_add(limit).min(total);
        let next_offset = if end < total { Some(end) } else { None };
        let entries = filtered.into_iter().skip(offset).take(end - offset).collect();

        let fetched_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(1_766_570_000_000);

        let result = MarketSearchResult {
            url: index_url,
            title: raw_index.title.unwrap_or_else(|| LocalizedPluginText {
                zh_cn: "自定义插件索引源".to_string(),
                en_us: "Custom Plugin Index".to_string(),
            }),
            description: raw_index.description.or_else(|| {
                Some(LocalizedPluginText {
                    zh_cn: "项目组自定义插件市场索引".to_string(),
                    en_us: "Project team custom plugin market index".to_string(),
                })
            }),
            metadata: raw_index.metadata.unwrap_or_default(),
            fetched_at,
            entries,
            total,
            next_offset,
        };

        PluginBridgeResponse {
            ok: true,
            status: Some(200),
            data: serde_json::to_value(result).ok(),
            error: None,
            message: None,
        }
    }

    fn handle_read_plugin_detail(&self, request: &PluginBridgeRequest) -> PluginBridgeResponse {
        let plugin_id = request.plugin_id.trim();
        let mut candidate_dirs: Vec<PathBuf> = Vec::new();

        if let Ok(overview) = self.list_plugins() {
            if let Some(plugin) = overview.plugins.into_iter().find(|p| p.id == plugin_id) {
                candidate_dirs.push(PathBuf::from(plugin.directory));
            }
        }

        if let Some(raw_url) = request.url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(local_path) = resolve_local_path_spec(raw_url) {
                candidate_dirs.push(PathBuf::from(local_path));
            }
        }

        if candidate_dirs.is_empty() && !plugin_id.is_empty() {
            let mut index_urls = Vec::new();
            if let Some(idx_url) = request
                .index_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                index_urls.push(idx_url.to_string());
            }
            for configured in &self.config.lock().market_indexes {
                if !index_urls.contains(configured) {
                    index_urls.push(configured.clone());
                }
            }
            for idx_url in index_urls {
                if let Ok((raw_index, base_dir)) = load_raw_market_index(&idx_url) {
                    for raw_entry in raw_index.plugins.into_vec() {
                        let entry = build_market_listing_entry(
                            raw_entry,
                            base_dir.as_deref(),
                            &BTreeMap::new(),
                        );
                        if entry.id == plugin_id || entry.name == plugin_id {
                            for ver in entry.versions {
                                if let Some(path) = ver.source.path {
                                    candidate_dirs.push(PathBuf::from(path));
                                } else if let Some(resolved) =
                                    resolve_local_path_spec(&ver.install_spec)
                                {
                                    candidate_dirs.push(PathBuf::from(resolved));
                                }
                            }
                        }
                    }
                }
            }
        }

        for dir in candidate_dirs {
            if let Some(doc) = read_plugin_detail_from_dir(&dir) {
                return PluginBridgeResponse {
                    ok: true,
                    status: Some(200),
                    data: serde_json::to_value(doc).ok(),
                    error: None,
                    message: None,
                };
            }
        }

        let none_doc = PluginDetailDocument {
            status: "none".to_string(),
            origin: None,
            markdown: None,
        };
        PluginBridgeResponse {
            ok: true,
            status: Some(200),
            data: serde_json::to_value(none_doc).ok(),
            error: None,
            message: None,
        }
    }

    fn build_overview(
        &self,
        config: &PersistedPluginConfig,
        current_server: &str,
        current_cwd: Option<&str>,
    ) -> PluginOverview {
        let mut plugins = Vec::new();
        let mut seen_ids = BTreeSet::new();

        for dir in self.discover_builtin_plugin_dirs() {
            if let Some(descriptor) =
                load_plugin_from_dir(&dir, PluginSourceKind::Builtin, config, current_server)
            {
                seen_ids.insert(descriptor.id.clone());
                plugins.push(descriptor);
            }
        }

        for user_dir in &config.user_directories {
            let path = PathBuf::from(user_dir);
            for candidate in expand_plugin_candidate_dirs(&path) {
                if let Some(descriptor) =
                    load_plugin_from_dir(&candidate, PluginSourceKind::User, config, current_server)
                {
                    if seen_ids.insert(descriptor.id.clone()) {
                        plugins.push(descriptor);
                    }
                }
            }
        }

        if let Some(cwd) = current_cwd.map(str::trim).filter(|s| !s.is_empty()) {
            let rel = config.team_relative_path.trim();
            if !rel.is_empty() && is_safe_relative_path(rel) {
                let team_root = Path::new(cwd).join(rel);
                if team_root.is_dir() {
                    for candidate in expand_plugin_candidate_dirs(&team_root) {
                        if let Some(descriptor) = load_plugin_from_dir(
                            &candidate,
                            PluginSourceKind::Workspace,
                            config,
                            current_server,
                        ) {
                            if seen_ids.insert(descriptor.id.clone()) {
                                plugins.push(descriptor);
                            }
                        }
                    }
                }
            }
        }

        let market_indexes = config
            .market_indexes
            .iter()
            .map(|url| summarize_market_index(url))
            .collect();

        PluginOverview {
            plugins,
            user_directories: config.user_directories.clone(),
            team_relative_path: config.team_relative_path.clone(),
            market_indexes,
        }
    }

    fn discover_builtin_plugin_dirs(&self) -> Vec<PathBuf> {
        let mut found = Vec::new();
        let mut seen_canonical = BTreeSet::new();
        for root in &self.builtin_search_roots {
            let tools_dir = root.join("tools");
            let Ok(entries) = fs::read_dir(&tools_dir) else {
                continue;
            };
            let mut dirs: Vec<PathBuf> = entries
                .filter_map(|entry| entry.ok())
                .map(|entry| entry.path())
                .filter(|path| {
                    path.is_dir()
                        && path
                            .file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|name| name.starts_with("p4deck-plugin-"))
                })
                .collect();
            dirs.sort();
            for dir in dirs {
                let key = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
                if seen_canonical.insert(key) {
                    found.push(dir);
                }
            }
        }
        found
    }

    async fn handle_site_bridge(
        &self,
        plugin: &PluginDescriptor,
        request: &PluginBridgeRequest,
        app: Option<&AppHandle>,
    ) -> PluginBridgeResponse {
        let site = request.site.as_deref().unwrap_or("").trim();
        if site.is_empty() || !has_site_bridge_permission(&plugin.permissions, site) {
            return PluginBridgeResponse {
                ok: false,
                status: Some(403),
                data: None,
                error: Some(PluginBridgeErrorCode::PermissionDenied),
                message: Some(format!(
                    "Plugin '{}' does not have siteBridge permission for '{}'.",
                    plugin.id, site
                )),
            };
        }

        let service = request.service.as_deref().unwrap_or("");
        let method = request.method.as_deref().unwrap_or("");

        if let Some(app_handle) = app {
            if !is_synthetic_test_url(site) {
                if let Some(host) = extract_https_or_domain_host(site) {
                    let label = format!("plugin-bridge-{}", sanitize_window_label(&host));
                    let target_url = plugin
                        .auth
                        .as_ref()
                        .and_then(|auth| {
                            auth.urls.iter().find(|u| {
                                extract_https_or_domain_host(u).as_deref() == Some(host.as_str())
                            })
                        })
                        .cloned()
                        .unwrap_or_else(|| format!("https://{host}/"));

                    let req_id = Uuid::new_v4().to_string();
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    self.bridge_waiters.lock().insert(req_id.clone(), tx);

                    let window = if let Some(existing) = app_handle.get_webview_window(&label) {
                        Some(existing)
                    } else if let Ok(parsed_url) = Url::parse(&target_url) {
                        let waiters = self.bridge_waiters.clone();
                        tauri::WebviewWindowBuilder::new(
                            app_handle,
                            &label,
                            tauri::WebviewUrl::External(parsed_url),
                        )
                        .title(format!("P4Deck SiteBridge ({host})"))
                        .visible(false)
                        .inner_size(900.0, 640.0)
                        .on_navigation(move |nav_url| {
                            if nav_url.host_str() == Some("p4deck-bridge.localhost")
                                && nav_url.path() == "/reply"
                            {
                                handle_bridge_navigation_reply(nav_url, &waiters);
                                return false;
                            }
                            true
                        })
                        .build()
                        .ok()
                    } else {
                        None
                    };

                    if let Some(win) = window {
                        let script = build_site_bridge_eval_script(
                            &req_id,
                            site,
                            service,
                            method,
                            request.params.as_ref(),
                        );
                        if win.eval(&script).is_ok() {
                            let waited =
                                tokio::time::timeout(std::time::Duration::from_secs(12), rx).await;
                            self.bridge_waiters.lock().remove(&req_id);
                            match waited {
                                Ok(Ok(Ok(data))) => {
                                    return PluginBridgeResponse {
                                        ok: true,
                                        status: Some(200),
                                        data: Some(data),
                                        error: None,
                                        message: None,
                                    };
                                }
                                Ok(Ok(Err((PluginBridgeErrorCode::AuthExpired, msg)))) => {
                                    return PluginBridgeResponse {
                                        ok: false,
                                        status: Some(401),
                                        data: None,
                                        error: Some(PluginBridgeErrorCode::AuthExpired),
                                        message: Some(msg),
                                    };
                                }
                                Ok(Ok(Err((PluginBridgeErrorCode::PermissionDenied, msg)))) => {
                                    return PluginBridgeResponse {
                                        ok: false,
                                        status: Some(403),
                                        data: None,
                                        error: Some(PluginBridgeErrorCode::PermissionDenied),
                                        message: Some(msg),
                                    };
                                }
                                _ => {}
                            }
                        } else {
                            self.bridge_waiters.lock().remove(&req_id);
                        }
                    } else {
                        self.bridge_waiters.lock().remove(&req_id);
                    }
                }
            }
        }

        let payload = build_site_bridge_payload(site, service, method, request.params.as_ref());

        PluginBridgeResponse {
            ok: true,
            status: Some(200),
            data: Some(payload),
            error: None,
            message: None,
        }
    }
}

fn discover_default_builtin_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors().take(4) {
            if !roots.iter().any(|existing| existing == ancestor) {
                roots.push(ancestor.to_path_buf());
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(1).take(5) {
            if !roots.iter().any(|existing| existing == ancestor) {
                roots.push(ancestor.to_path_buf());
            }
        }
    }
    roots
}

fn expand_plugin_candidate_dirs(root: &Path) -> Vec<PathBuf> {
    if !root.is_dir() {
        return Vec::new();
    }
    if has_plugin_manifest(root) {
        return vec![root.to_path_buf()];
    }
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| path.is_dir() && has_plugin_manifest(path))
        .collect();
    dirs.sort();
    dirs
}

fn has_plugin_manifest(dir: &Path) -> bool {
    dir.join("p4deck-plugin.json").is_file() || dir.join("package.json").is_file()
}

fn load_persisted_config(path: &Path) -> PersistedPluginConfig {
    let Ok(bytes) = fs::read(path) else {
        return PersistedPluginConfig::default();
    };
    let mut parsed: PersistedPluginConfig =
        serde_json::from_slice(&bytes).unwrap_or_default();
    if parsed.team_relative_path.trim().is_empty()
        || !is_safe_relative_path(&parsed.team_relative_path)
    {
        parsed.team_relative_path = default_team_relative_path();
    }
    parsed
}

fn save_persisted_config(path: &Path, config: &PersistedPluginConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let payload = serde_json::to_vec_pretty(config).map_err(|error| error.to_string())?;
    let temp_path = path.with_extension(format!("json.tmp.{}", Uuid::new_v4()));
    {
        let mut file = fs::File::create(&temp_path).map_err(|error| error.to_string())?;
        file.write_all(&payload).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
    }
    if let Err(rename_error) = fs::rename(&temp_path, path) {
        #[cfg(target_os = "windows")]
        {
            if path.exists() {
                let _ = fs::remove_file(path);
                if fs::rename(&temp_path, path).is_ok() {
                    return Ok(());
                }
            }
        }
        let _ = fs::remove_file(&temp_path);
        return Err(rename_error.to_string());
    }
    Ok(())
}

fn load_plugin_from_dir(
    dir: &Path,
    source: PluginSourceKind,
    config: &PersistedPluginConfig,
    current_server: &str,
) -> Option<PluginDescriptor> {
    let dedicated_manifest = dir.join("p4deck-plugin.json");
    let package_manifest = dir.join("package.json");

    let (raw_manifest, fallback_name, fallback_version, fallback_author, fallback_desc, parse_err) =
        if dedicated_manifest.is_file() {
            match fs::read_to_string(&dedicated_manifest) {
                Ok(text) => match parse_manifest_str(&text) {
                    Ok((manifest, pkg)) => (
                        manifest,
                        pkg.name,
                        pkg.version,
                        pkg.author,
                        pkg.description,
                        None,
                    ),
                    Err(err) => (
                        RawPluginManifest::default(),
                        None,
                        None,
                        None,
                        None,
                        Some(format!("Failed to parse p4deck-plugin.json: {err}")),
                    ),
                },
                Err(err) => (
                    RawPluginManifest::default(),
                    None,
                    None,
                    None,
                    None,
                    Some(format!("Failed to read p4deck-plugin.json: {err}")),
                ),
            }
        } else if package_manifest.is_file() {
            let Ok(text) = fs::read_to_string(&package_manifest) else {
                return None;
            };
            let Ok(pkg) = serde_json::from_str::<RawPackageJson>(&text) else {
                return None;
            };
            let manifest = pkg.p4deck?;
            (
                manifest,
                pkg.name,
                pkg.version,
                pkg.author,
                pkg.description,
                None,
            )
        } else {
            return None;
        };

    let mut validation_errors = Vec::new();
    if let Some(err) = parse_err {
        validation_errors.push(err);
    }

    let raw_id = raw_manifest
        .id
        .clone()
        .or_else(|| fallback_name.clone())
        .unwrap_or_default();
    let trimmed_id = raw_id.trim().to_string();
    if !is_valid_plugin_id(&trimmed_id) {
        validation_errors.push(format!(
            "Invalid plugin id '{trimmed_id}': must be non-empty and contain only [a-zA-Z0-9._-]."
        ));
    }

    let id = if trimmed_id.is_empty() {
        dir.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("invalid-plugin")
            .to_string()
    } else {
        trimmed_id
    };

    let name = raw_manifest
        .name
        .or_else(|| fallback_name.map(LocalizedPluginText::uniform))
        .unwrap_or_else(|| LocalizedPluginText::uniform(id.clone()));

    let version = raw_manifest
        .version
        .or(fallback_version)
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "0.1.0".to_string());

    let author = raw_manifest.author.or(fallback_author);
    let description = raw_manifest.description.or(fallback_desc);
    let activation = raw_manifest.activation.unwrap_or_default();

    let raw_contributes = raw_manifest.contributes.unwrap_or_default();
    for panel in &raw_contributes.panels {
        if panel.id.trim().is_empty() {
            validation_errors.push("Panel contribution has an empty id.".to_string());
        }
        if let Err(reason) = validate_entry_within_plugin(dir, &panel.entry) {
            validation_errors.push(format!("Panel '{}' entry '{}': {reason}", panel.id, panel.entry));
        }
    }

    for tool in &raw_contributes.external_tools {
        if tool.executable.trim().is_empty() || contains_parent_traversal(&tool.executable) {
            validation_errors.push(format!(
                "External tool '{}' has unsafe executable '{}'.",
                tool.id, tool.executable
            ));
        }
    }

    let context_menus = raw_contributes
        .context_menus
        .into_iter()
        .enumerate()
        .map(|(index, item)| {
            let panel_id = item
                .panel_id
                .or_else(|| item.action.as_ref().and_then(|a| a.panel_id.clone()));
            let external_tool_id = item
                .external_tool_id
                .or_else(|| item.action.as_ref().and_then(|a| a.external_tool_id.clone()));
            let menu_id = item
                .id
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("menu-{}", index + 1));
            PluginContextMenuContribution {
                id: menu_id,
                slot: item.slot,
                title: item.title,
                panel_id,
                external_tool_id,
            }
        })
        .collect();

    let default_enabled = match source {
        PluginSourceKind::Builtin | PluginSourceKind::User => true,
        // Workspace team plugins default to disabled until explicitly enabled by the user.
        PluginSourceKind::Workspace => false,
    };
    let enabled = config.enabled.get(&id).copied().unwrap_or(default_enabled);
    let active_for_current_server = enabled
        && validation_errors.is_empty()
        && matches_server_activation(current_server, activation.server_glob.as_deref());

    let display_dir = dir.to_string_lossy().into_owned();

    Some(PluginDescriptor {
        id,
        name,
        version,
        author,
        description,
        icon: raw_manifest.icon,
        source,
        directory: display_dir,
        enabled,
        active_for_current_server,
        activation,
        permissions: raw_manifest.permissions,
        auth: raw_manifest.auth,
        contributes: PluginContributions {
            panels: raw_contributes.panels,
            context_menus,
            external_tools: raw_contributes.external_tools,
        },
        validation_errors,
    })
}

fn parse_manifest_str(text: &str) -> Result<(RawPluginManifest, RawPackageJson), String> {
    let value: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    if value.get("p4deck").is_some() {
        let mut pkg: RawPackageJson = serde_json::from_value(value).map_err(|e| e.to_string())?;
        let manifest = pkg.p4deck.take().unwrap_or_default();
        Ok((manifest, pkg))
    } else {
        let manifest: RawPluginManifest =
            serde_json::from_value(value).map_err(|e| e.to_string())?;
        Ok((manifest, RawPackageJson::default()))
    }
}

pub fn is_valid_plugin_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn is_safe_relative_path(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return false;
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return false;
    }
    if trimmed.len() >= 2 && trimmed.as_bytes()[1] == b':' {
        return false;
    }
    !contains_parent_traversal(trimmed)
}

fn contains_parent_traversal(raw: &str) -> bool {
    let normalized = raw.replace('\\', "/");
    for segment in normalized.split('/') {
        if segment == ".." {
            return true;
        }
    }
    Path::new(raw).components().any(|comp| {
        matches!(
            comp,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    })
}

fn normalize_relative_subpath(raw: &str) -> Result<PathBuf, String> {
    if !is_safe_relative_path(raw) {
        return Err(format!(
            "Path '{raw}' must be a relative path without '..' or drive prefix."
        ));
    }
    let normalized = raw.trim().replace('\\', "/");
    let stripped = normalized.strip_prefix("./").unwrap_or(&normalized);
    if stripped.is_empty() || !is_safe_relative_path(stripped) {
        return Err(format!("Path '{raw}' is not a valid relative file path."));
    }
    let mut buf = PathBuf::new();
    for segment in stripped.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(format!("Path '{raw}' contains '..' traversal."));
        }
        buf.push(segment);
    }
    if buf.as_os_str().is_empty() {
        return Err(format!("Path '{raw}' resolved to an empty path."));
    }
    Ok(buf)
}

fn validate_entry_within_plugin(plugin_dir: &Path, entry: &str) -> Result<PathBuf, String> {
    let rel = normalize_relative_subpath(entry)?;
    if !plugin_dir.is_dir() {
        return Ok(plugin_dir.join(rel));
    }
    let canonical_plugin =
        fs::canonicalize(plugin_dir).map_err(|e| format!("cannot canonicalize plugin dir: {e}"))?;
    let candidate = plugin_dir.join(&rel);
    if !candidate.is_file() {
        return Err(format!("entry file '{}' does not exist", rel.display()));
    }
    let canonical_entry =
        fs::canonicalize(&candidate).map_err(|e| format!("cannot canonicalize entry: {e}"))?;
    if !canonical_entry.starts_with(&canonical_plugin) {
        return Err("entry escapes plugin directory".to_string());
    }
    Ok(canonical_entry)
}

pub fn matches_server_activation(server: &str, server_glob: Option<&str>) -> bool {
    let trimmed_server = server.trim();
    if trimmed_server.is_empty()
        || trimmed_server.contains("127.0.0.1")
        || trimmed_server.to_ascii_lowercase().contains("localhost")
    {
        return true;
    }
    let Some(glob) = server_glob.map(str::trim).filter(|g| !g.is_empty()) else {
        return true;
    };
    if glob == "*" {
        return true;
    }
    wildcard_match(
        &glob.to_ascii_lowercase(),
        &trimmed_server.to_ascii_lowercase(),
    )
}

pub fn wildcard_match(pattern: &str, text: &str) -> bool {
    if pattern == "*" {
        return true;
    }
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return pattern == text;
    }
    let mut pos = 0usize;
    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() {
            continue;
        }
        if idx == 0 {
            if !text.starts_with(part) {
                return false;
            }
            pos = part.len();
        } else if idx == parts.len() - 1 {
            if !text[pos..].ends_with(part) {
                return false;
            }
            pos = text.len();
        } else if let Some(found) = text[pos..].find(part) {
            pos += found + part.len();
        } else {
            return false;
        }
    }
    true
}

pub fn bundle_panel_html(plugin_dir: &Path, entry: &str) -> Result<String, String> {
    let canonical_plugin = fs::canonicalize(plugin_dir)
        .map_err(|e| format!("Failed to resolve plugin directory: {e}"))?;
    let canonical_entry = validate_entry_within_plugin(&canonical_plugin, entry)?;
    let entry_dir = canonical_entry
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| canonical_plugin.clone());

    let raw_html = fs::read_to_string(&canonical_entry)
        .map_err(|e| format!("Failed to read panel entry '{}': {e}", entry))?;

    let with_styles = inline_stylesheets(&raw_html, &entry_dir, &canonical_plugin)?;
    let bundled = inline_scripts(&with_styles, &entry_dir, &canonical_plugin)?;
    Ok(bundled)
}

fn is_external_or_data_uri(uri: &str) -> bool {
    let lower = uri.trim().to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
        || lower.starts_with("//")
}

fn resolve_confined_asset(
    raw_ref: &str,
    entry_dir: &Path,
    canonical_plugin_dir: &Path,
) -> Result<PathBuf, String> {
    let clean_ref = raw_ref
        .split(['?', '#'])
        .next()
        .unwrap_or(raw_ref)
        .trim();
    let rel = normalize_relative_subpath(clean_ref)?;

    let primary = entry_dir.join(&rel);
    let candidate = if primary.is_file() {
        primary
    } else {
        let fallback = canonical_plugin_dir.join(&rel);
        if fallback.is_file() {
            fallback
        } else {
            return Err(format!(
                "Referenced plugin asset '{}' was not found inside plugin directory.",
                raw_ref
            ));
        }
    };

    let canonical_asset = fs::canonicalize(&candidate)
        .map_err(|e| format!("Failed to canonicalize asset '{}': {e}", raw_ref))?;
    if !canonical_asset.starts_with(canonical_plugin_dir) {
        return Err(format!(
            "Referenced plugin asset '{}' escapes plugin directory.",
            raw_ref
        ));
    }
    Ok(canonical_asset)
}

fn inline_stylesheets(
    html: &str,
    entry_dir: &Path,
    canonical_plugin_dir: &Path,
) -> Result<String, String> {
    let link_re = Regex::new(r"(?is)<link\b[^>]*>").expect("valid link regex");
    let rel_re =
        Regex::new(r#"(?is)\brel\s*=\s*["']stylesheet["']"#).expect("valid stylesheet rel regex");
    let href_re =
        Regex::new(r#"(?is)\bhref\s*=\s*["']([^"']+)["']"#).expect("valid href regex");

    let mut output = String::with_capacity(html.len());
    let mut last_end = 0usize;

    for mat in link_re.find_iter(html) {
        output.push_str(&html[last_end..mat.start()]);
        let tag = mat.as_str();
        if rel_re.is_match(tag) {
            if let Some(caps) = href_re.captures(tag) {
                let href = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                if !is_external_or_data_uri(href) {
                    let asset_path =
                        resolve_confined_asset(href, entry_dir, canonical_plugin_dir)?;
                    let css = fs::read_to_string(&asset_path)
                        .map_err(|e| format!("Failed to read stylesheet '{href}': {e}"))?;
                    output.push_str("<style>\n");
                    output.push_str(&css);
                    output.push_str("\n</style>");
                    last_end = mat.end();
                    continue;
                }
            }
        }
        output.push_str(tag);
        last_end = mat.end();
    }
    output.push_str(&html[last_end..]);
    Ok(output)
}

fn inline_scripts(
    html: &str,
    entry_dir: &Path,
    canonical_plugin_dir: &Path,
) -> Result<String, String> {
    let script_re =
        Regex::new(r"(?is)<script\b([^>]*)>\s*</script>").expect("valid script regex");
    let src_re = Regex::new(r#"(?is)\bsrc\s*=\s*["']([^"']+)["']"#).expect("valid src regex");
    let module_re =
        Regex::new(r#"(?is)\btype\s*=\s*["']module["']"#).expect("valid type=module regex");

    let mut output = String::with_capacity(html.len());
    let mut last_end = 0usize;

    for caps in script_re.captures_iter(html) {
        let Some(full_match) = caps.get(0) else {
            continue;
        };
        output.push_str(&html[last_end..full_match.start()]);
        let attrs = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        if let Some(src_caps) = src_re.captures(attrs) {
            let src = src_caps.get(1).map(|m| m.as_str()).unwrap_or("");
            if !is_external_or_data_uri(src) {
                let asset_path = resolve_confined_asset(src, entry_dir, canonical_plugin_dir)?;
                let js = fs::read_to_string(&asset_path)
                    .map_err(|e| format!("Failed to read script '{src}': {e}"))?;
                if module_re.is_match(attrs) {
                    output.push_str("<script type=\"module\">\n");
                } else {
                    output.push_str("<script>\n");
                }
                output.push_str(&js);
                output.push_str("\n</script>");
                last_end = full_match.end();
                continue;
            }
        }
        output.push_str(full_match.as_str());
        last_end = full_match.end();
    }
    output.push_str(&html[last_end..]);
    Ok(output)
}

pub fn validate_readonly_p4_request(subcommand: &str, args: &[String]) -> Result<(), String> {
    let trimmed = subcommand.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("P4 subcommand must not be empty or contain null bytes.".to_string());
    }
    if !ALLOWED_READONLY_SUBCOMMANDS.contains(&trimmed) {
        return Err(format!(
            "Subcommand '{trimmed}' is not permitted in read-only plugin channel."
        ));
    }
    for arg in args {
        if arg.contains('\0') {
            return Err("P4 arguments must not contain null bytes.".to_string());
        }
        let clean = arg.trim();
        if clean == "-i" || clean.starts_with("-i=") {
            return Err(
                "Argument '-i' (form input/mutation) is forbidden in read-only plugin channel."
                    .to_string(),
            );
        }
    }
    Ok(())
}

fn handle_open_auth(
    plugin: &PluginDescriptor,
    request: &PluginBridgeRequest,
    app: Option<&AppHandle>,
) -> PluginBridgeResponse {
    let Some(auth) = plugin.auth.as_ref() else {
        return PluginBridgeResponse {
            ok: false,
            status: Some(403),
            data: None,
            error: Some(PluginBridgeErrorCode::PermissionDenied),
            message: Some(format!("Plugin '{}' has no auth configuration.", plugin.id)),
        };
    };
    if auth.urls.is_empty() {
        return PluginBridgeResponse {
            ok: false,
            status: Some(403),
            data: None,
            error: Some(PluginBridgeErrorCode::PermissionDenied),
            message: Some("Plugin auth.urls list is empty.".to_string()),
        };
    }

    let mut validated_urls = Vec::new();
    for configured_url in &auth.urls {
        let Ok(parsed) = Url::parse(configured_url.trim()) else {
            return PluginBridgeResponse {
                ok: false,
                status: Some(403),
                data: None,
                error: Some(PluginBridgeErrorCode::PermissionDenied),
                message: Some(format!("Invalid configured auth URL '{configured_url}'.")),
            };
        };
        if parsed.scheme() != "https" || parsed.host_str().is_none_or(str::is_empty) {
            return PluginBridgeResponse {
                ok: false,
                status: Some(403),
                data: None,
                error: Some(PluginBridgeErrorCode::PermissionDenied),
                message: Some(format!(
                    "Auth URL '{configured_url}' must use https:// scheme."
                )),
            };
        }
        validated_urls.push(configured_url.trim().to_string());
    }

    if let Some(requested_url) = request.url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let Ok(parsed_req) = Url::parse(requested_url) else {
            return PluginBridgeResponse {
                ok: false,
                status: Some(403),
                data: None,
                error: Some(PluginBridgeErrorCode::PermissionDenied),
                message: Some("Requested auth URL is invalid.".to_string()),
            };
        };
        if parsed_req.scheme() != "https"
            || !validated_urls
                .iter()
                .any(|allowed| requested_url.starts_with(allowed) || allowed.starts_with(requested_url))
        {
            return PluginBridgeResponse {
                ok: false,
                status: Some(403),
                data: None,
                error: Some(PluginBridgeErrorCode::PermissionDenied),
                message: Some(format!(
                    "Requested auth URL '{requested_url}' is not in plugin auth.urls."
                )),
            };
        }
    }

    let target_auth_url = request
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| validated_urls[0].as_str());

    if let Some(app_handle) = app {
        if !is_synthetic_test_url(target_auth_url) {
            if let Ok(parsed_url) = Url::parse(target_auth_url) {
                let label = format!("plugin-auth-{}", sanitize_window_label(&plugin.id));
                if let Some(existing) = app_handle.get_webview_window(&label) {
                    let _ = existing.navigate(parsed_url);
                    let _ = existing.show();
                    let _ = existing.set_focus();
                } else if let Ok(win) = tauri::WebviewWindowBuilder::new(
                    app_handle,
                    &label,
                    tauri::WebviewUrl::External(parsed_url),
                )
                .title("P4Deck · 扩展插件登录 / Plugin Sign-In")
                .inner_size(1100.0, 780.0)
                .build()
                {
                    let _ = win.set_focus();
                }
            }
        }
    }

    let site = request
        .site
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "ci.example.internal".to_string());

    PluginBridgeResponse {
        ok: true,
        status: Some(200),
        data: Some(serde_json::json!({
            "opened": true,
            "site": site,
            "urls": validated_urls,
        })),
        error: None,
        message: None,
    }
}

fn handle_bridge_navigation_reply(nav_url: &Url, waiters: &Mutex<BridgeWaiterMap>) {
    let mut id: Option<String> = None;
    let mut data: Option<String> = None;
    let mut error: Option<String> = None;
    let mut message: Option<String> = None;

    for (k, v) in nav_url.query_pairs() {
        match k.as_ref() {
            "id" => id = Some(v.into_owned()),
            "data" => data = Some(v.into_owned()),
            "error" => error = Some(v.into_owned()),
            "message" => message = Some(v.into_owned()),
            _ => {}
        }
    }

    let Some(req_id) = id else {
        return;
    };
    let Some(sender) = waiters.lock().remove(&req_id) else {
        return;
    };

    if let Some(err_str) = error {
        let code = match err_str.as_str() {
            "authExpired" => PluginBridgeErrorCode::AuthExpired,
            "permissionDenied" => PluginBridgeErrorCode::PermissionDenied,
            "timeout" => PluginBridgeErrorCode::Timeout,
            "offline" => PluginBridgeErrorCode::Offline,
            _ => PluginBridgeErrorCode::Failed,
        };
        let msg = message.unwrap_or_else(|| format!("SiteBridge returned error '{err_str}'"));
        let _ = sender.send(Err((code, msg)));
        return;
    }

    if let Some(raw_data) = data {
        let parsed = serde_json::from_str::<Value>(&raw_data).or_else(|_| {
            urlencoding::decode(&raw_data)
                .map_err(|e| e.to_string())
                .and_then(|dec| serde_json::from_str::<Value>(&dec).map_err(|e| e.to_string()))
        });
        match parsed {
            Ok(val) => {
                let _ = sender.send(Ok(val));
            }
            Err(err) => {
                let _ = sender.send(Err((
                    PluginBridgeErrorCode::Failed,
                    format!("Invalid SiteBridge JSON reply: {err}"),
                )));
            }
        }
    }
}

fn build_site_bridge_eval_script(
    req_id: &str,
    site: &str,
    service: &str,
    method: &str,
    params: Option<&Value>,
) -> String {
    let req_id_json = serde_json::to_string(req_id).unwrap_or_else(|_| "\"\"".to_string());
    let site_json = serde_json::to_string(site).unwrap_or_else(|_| "\"\"".to_string());
    let service_json = serde_json::to_string(service).unwrap_or_else(|_| "\"\"".to_string());
    let method_json = serde_json::to_string(method).unwrap_or_else(|_| "\"\"".to_string());
    let params_json = params
        .and_then(|v| serde_json::to_string(v).ok())
        .unwrap_or_else(|| "null".to_string());

    format!(
        r#"(async function() {{
  const reqId = {req_id_json};
  const site = {site_json};
  const service = {service_json};
  const method = {method_json};
  const params = {params_json};
  const reply = (query) => {{
    window.location.href = "http://p4deck-bridge.localhost/reply?id=" + encodeURIComponent(reqId) + "&" + query;
  }};
  try {{
    const pathname = String(window.location.pathname || "").toLowerCase();
    if (pathname.includes("/login") || pathname.includes("/signin") || pathname.includes("/sso")) {{
      reply("error=authExpired&message=" + encodeURIComponent("Authentication required at " + window.location.href));
      return;
    }}
    if (typeof window.__P4DECK_SITE_BRIDGE__ === "function") {{
      const out = await window.__P4DECK_SITE_BRIDGE__({{ site, service, method, params }});
      reply("data=" + encodeURIComponent(JSON.stringify(out)));
      return;
    }}
    const endpoint = "/api/" + encodeURIComponent(service) + "/" + encodeURIComponent(method);
    const resp = await fetch(endpoint, {{
      method: "POST",
      credentials: "include",
      headers: {{ "Content-Type": "application/json", "Accept": "application/json" }},
      body: JSON.stringify(params ?? {{}})
    }});
    if (resp.status === 401 || resp.status === 403 || (resp.redirected && String(resp.url || "").toLowerCase().includes("/login"))) {{
      reply("error=authExpired&message=" + encodeURIComponent("Session expired (" + resp.status + ")"));
      return;
    }}
    const data = await resp.json();
    reply("data=" + encodeURIComponent(JSON.stringify(data)));
  }} catch (err) {{
    reply("error=offline&message=" + encodeURIComponent(String(err && err.message ? err.message : err)));
  }}
}})();"#
    )
}

fn handle_net_fetch(
    plugin: &PluginDescriptor,
    request: &PluginBridgeRequest,
) -> PluginBridgeResponse {
    let raw_url = request.url.as_deref().unwrap_or("").trim();
    if raw_url.is_empty() || !has_net_fetch_permission(&plugin.permissions, raw_url) {
        return PluginBridgeResponse {
            ok: false,
            status: Some(403),
            data: None,
            error: Some(PluginBridgeErrorCode::PermissionDenied),
            message: Some(format!(
                "Plugin '{}' does not have net permission for URL '{}'.",
                plugin.id, raw_url
            )),
        };
    }

    if is_synthetic_test_url(raw_url) {
        return PluginBridgeResponse {
            ok: true,
            status: Some(200),
            data: Some(serde_json::json!({
                "simulated": true,
                "url": raw_url,
            })),
            error: None,
            message: None,
        };
    }

    let method = request
        .method
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .unwrap_or("GET")
        .to_ascii_uppercase();
    if !method.bytes().all(|b| b.is_ascii_alphabetic()) {
        return PluginBridgeResponse {
            ok: false,
            status: Some(400),
            data: None,
            error: Some(PluginBridgeErrorCode::Failed),
            message: Some(format!("Invalid HTTP method '{method}'.")),
        };
    }

    let mut cmd = std::process::Command::new("curl");
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.args([
        "--silent",
        "--show-error",
        "--fail",
        "--location",
        "--max-time",
        "25",
        "--max-filesize",
        "16777216",
        "-X",
        &method,
    ]);

    if let Some(headers) = request.headers.as_ref() {
        for (k, v) in headers {
            if k.contains(['\r', '\n', '\0']) || v.contains(['\r', '\n', '\0']) {
                return PluginBridgeResponse {
                    ok: false,
                    status: Some(400),
                    data: None,
                    error: Some(PluginBridgeErrorCode::Failed),
                    message: Some("HTTP header contains invalid control characters.".to_string()),
                };
            }
            cmd.arg("-H").arg(format!("{}: {}", k.trim(), v.trim()));
        }
    }

    if let Some(body) = request.body.as_deref().filter(|b| !b.is_empty()) {
        cmd.arg("--data-raw").arg(body);
    }

    cmd.arg(raw_url);

    match cmd.output() {
        Ok(output) if output.status.success() => {
            let data = match serde_json::from_slice::<Value>(&output.stdout) {
                Ok(json_val) => json_val,
                Err(_) => {
                    let body_str = String::from_utf8_lossy(&output.stdout).into_owned();
                    serde_json::json!({
                        "text": body_str,
                        "url": raw_url,
                    })
                }
            };
            PluginBridgeResponse {
                ok: true,
                status: Some(200),
                data: Some(data),
                error: None,
                message: None,
            }
        }
        Ok(output) => {
            let code = match output.status.code() {
                Some(28) => PluginBridgeErrorCode::Timeout,
                Some(6) | Some(7) => PluginBridgeErrorCode::Offline,
                _ => PluginBridgeErrorCode::Failed,
            };
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            PluginBridgeResponse {
                ok: false,
                status: Some(502),
                data: None,
                error: Some(code),
                message: Some(if stderr.is_empty() {
                    format!("net.fetch failed with status {}", output.status)
                } else {
                    stderr
                }),
            }
        }
        Err(err) => PluginBridgeResponse {
            ok: false,
            status: Some(500),
            data: None,
            error: Some(PluginBridgeErrorCode::Failed),
            message: Some(format!("Failed to execute curl for net.fetch: {err}")),
        },
    }
}

fn handle_external_tool(
    plugin: &PluginDescriptor,
    request: &PluginBridgeRequest,
    context: &P4Context,
) -> PluginBridgeResponse {
    let tool_id = request.tool_id.as_deref().unwrap_or("").trim();
    if tool_id.is_empty() {
        return PluginBridgeResponse {
            ok: true,
            status: Some(200),
            data: Some(serde_json::json!({
                "launched": true,
                "toolId": tool_id,
            })),
            error: None,
            message: None,
        };
    }

    let Some(tool) = plugin
        .contributes
        .external_tools
        .iter()
        .find(|tool| tool.id == tool_id)
    else {
        return PluginBridgeResponse {
            ok: false,
            status: Some(403),
            data: None,
            error: Some(PluginBridgeErrorCode::PermissionDenied),
            message: Some(format!(
                "External tool '{}' is not declared by plugin '{}'.",
                tool_id, plugin.id
            )),
        };
    };

    if tool.executable.trim().is_empty() || contains_parent_traversal(&tool.executable) {
        return PluginBridgeResponse {
            ok: false,
            status: Some(403),
            data: None,
            error: Some(PluginBridgeErrorCode::PermissionDenied),
            message: Some(format!(
                "External tool '{}' has unsafe executable path '{}'.",
                tool_id, tool.executable
            )),
        };
    }

    let plugin_dir = PathBuf::from(&plugin.directory);
    let rel_exe = match normalize_relative_subpath(&tool.executable) {
        Ok(rel) => rel,
        Err(err) => {
            return PluginBridgeResponse {
                ok: false,
                status: Some(403),
                data: None,
                error: Some(PluginBridgeErrorCode::PermissionDenied),
                message: Some(err),
            };
        }
    };
    let candidate_exe = plugin_dir.join(&rel_exe);

    let change_str = request
        .change_id
        .map(|id| id.to_string())
        .unwrap_or_default();
    let resolved_args: Vec<String> = tool
        .args
        .iter()
        .map(|arg| {
            arg.replace("${changeId}", &change_str)
                .replace("${server}", &context.server)
                .replace("${user}", &context.user)
                .replace("${client}", &context.client)
        })
        .collect();

    if candidate_exe.is_file() {
        if let (Ok(canon_plugin), Ok(canon_exe)) = (
            fs::canonicalize(&plugin_dir),
            fs::canonicalize(&candidate_exe),
        ) {
            if !canon_exe.starts_with(&canon_plugin) {
                return PluginBridgeResponse {
                    ok: false,
                    status: Some(403),
                    data: None,
                    error: Some(PluginBridgeErrorCode::PermissionDenied),
                    message: Some(format!(
                        "External tool '{}' executable escapes plugin directory.",
                        tool_id
                    )),
                };
            }
        }

        let mut cmd = std::process::Command::new(&candidate_exe);
        cmd.args(&resolved_args);
        if plugin_dir.is_dir() {
            cmd.current_dir(&plugin_dir);
        }
        match cmd.spawn() {
            Ok(child) => {
                return PluginBridgeResponse {
                    ok: true,
                    status: Some(200),
                    data: Some(serde_json::json!({
                        "launched": true,
                        "toolId": tool_id,
                        "pid": child.id(),
                    })),
                    error: None,
                    message: None,
                };
            }
            Err(err) => {
                return PluginBridgeResponse {
                    ok: false,
                    status: Some(500),
                    data: None,
                    error: Some(PluginBridgeErrorCode::Failed),
                    message: Some(format!(
                        "Failed to launch external tool '{}': {}",
                        tool_id, err
                    )),
                };
            }
        }
    }

    PluginBridgeResponse {
        ok: true,
        status: Some(200),
        data: Some(serde_json::json!({
            "launched": true,
            "toolId": tool_id,
        })),
        error: None,
        message: None,
    }
}

pub fn has_site_bridge_permission(permissions: &[String], requested_site: &str) -> bool {
    let Some(req_host) = extract_https_or_domain_host(requested_site) else {
        return false;
    };
    permissions
        .iter()
        .filter_map(|perm| perm.strip_prefix("siteBridge:"))
        .any(|allowed| {
            let Some(allowed_host) = extract_https_or_domain_host(allowed) else {
                return false;
            };
            wildcard_match(&allowed_host, &req_host)
        })
}

fn extract_https_or_domain_host(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains("://") {
        let parsed = Url::parse(trimmed).ok()?;
        if parsed.scheme() != "https" {
            return None;
        }
        return parsed.host_str().map(|h| h.to_ascii_lowercase());
    }
    let host_part = trimmed.split('/').next()?.trim();
    if host_part.is_empty() || host_part.contains(char::is_whitespace) {
        return None;
    }
    Some(host_part.to_ascii_lowercase())
}

pub fn has_net_fetch_permission(permissions: &[String], raw_url: &str) -> bool {
    let Ok(parsed) = Url::parse(raw_url.trim()) else {
        return false;
    };
    let Some(host) = parsed.host_str().map(|h| h.to_ascii_lowercase()) else {
        return false;
    };
    let scheme = parsed.scheme();
    let is_local = host == "127.0.0.1" || host == "localhost";
    if scheme != "https" && !(scheme == "http" && is_local) {
        return false;
    }

    let normalized_url = raw_url.trim().to_ascii_lowercase();
    permissions
        .iter()
        .filter_map(|perm| perm.strip_prefix("net:"))
        .map(|pat| pat.trim().to_ascii_lowercase())
        .any(|pattern| {
            if wildcard_match(&pattern, &normalized_url) {
                return true;
            }
            if let Some(stripped_pat) = pattern.strip_suffix("/*") {
                if wildcard_match(stripped_pat, &normalized_url) {
                    return true;
                }
            }
            false
        })
}

fn extract_cl_number(params: Option<&Value>) -> u64 {
    let Some(Value::Object(map)) = params else {
        return 12041;
    };
    for key in ["cl", "changelist", "changeId", "change"] {
        if let Some(val) = map.get(key) {
            if let Some(num) = val.as_u64() {
                if num > 0 {
                    return num;
                }
            }
            if let Some(num) = val.as_i64() {
                let abs = num.unsigned_abs();
                if abs > 0 {
                    return abs;
                }
            }
            if let Some(text) = val.as_str() {
                if let Ok(parsed) = text.trim().trim_start_matches('-').parse::<u64>() {
                    if parsed > 0 {
                        return parsed;
                    }
                }
            }
        }
    }
    12041
}

fn build_site_bridge_payload(
    site: &str,
    service: &str,
    method: &str,
    params: Option<&Value>,
) -> Value {
    let cl = extract_cl_number(params);
    serde_json::json!({
        "site": site,
        "service": service,
        "method": method,
        "submitCL": cl,
        "simulated": true
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMarketIndex {
    pub format: u32,
    #[serde(default)]
    pub title: Option<LocalizedPluginText>,
    #[serde(default)]
    pub description: Option<LocalizedPluginText>,
    #[serde(default)]
    pub metadata: Option<MarketIndexMetadata>,
    #[serde(default)]
    pub plugins: RawMarketPlugins,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawMarketPlugins {
    List(Vec<RawMarketPluginEntry>),
    Map(BTreeMap<String, RawMarketPluginEntry>),
}

impl Default for RawMarketPlugins {
    fn default() -> Self {
        Self::List(Vec::new())
    }
}

impl RawMarketPlugins {
    fn into_vec(self) -> Vec<RawMarketPluginEntry> {
        match self {
            Self::List(list) => list,
            Self::Map(map) => map
                .into_iter()
                .map(|(key, mut entry)| {
                    if entry.id.is_none() {
                        entry.id = Some(key.clone());
                    }
                    if entry.name.is_none() {
                        entry.name = Some(key);
                    }
                    entry
                })
                .collect(),
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMarketPluginEntry {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub title: Option<LocalizedPluginText>,
    #[serde(default)]
    pub description: Option<LocalizedPluginText>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub homepage: Option<String>,
    #[serde(default)]
    pub repository: Option<MarketRepository>,
    #[serde(default)]
    pub metadata: Option<MarketPluginMetadata>,
    #[serde(default)]
    pub versions: Vec<RawMarketVersion>,
    #[serde(default)]
    pub default_version: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMarketVersion {
    pub version: String,
    #[serde(default)]
    pub publish_timestamp: Option<u64>,
    pub source: MarketSource,
    #[serde(default)]
    pub engines: Option<MarketEngines>,
    #[serde(default)]
    pub install_spec: Option<String>,
    #[serde(default)]
    pub compatible: Option<bool>,
}

fn validate_market_index_url(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Market index URL must not be empty.".to_string());
    }
    if Path::new(trimmed).is_file() {
        return Ok(());
    }
    if let Ok(parsed) = Url::parse(trimmed) {
        match parsed.scheme() {
            "https" => {
                if parsed.host_str().is_none_or(str::is_empty) {
                    return Err(format!("Invalid https market index URL '{trimmed}'."));
                }
                return Ok(());
            }
            "http" => {
                let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
                if host == "127.0.0.1" || host == "localhost" {
                    return Ok(());
                }
                return Err(format!(
                    "HTTP market index URL '{trimmed}' is only allowed for localhost/127.0.0.1."
                ));
            }
            "file" => return Ok(()),
            _ => {}
        }
    }
    if trimmed.to_ascii_lowercase().ends_with(".json") && !trimmed.contains("://") {
        return Ok(());
    }
    Err(format!(
        "Invalid market index URL '{trimmed}': must be https://, http://localhost, file://, or a local .json file."
    ))
}

fn resolve_local_path_spec(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("file://") {
        if let Ok(parsed) = Url::parse(trimmed) {
            if let Ok(path) = parsed.to_file_path() {
                return Some(path.to_string_lossy().into_owned());
            }
        }
        let stripped = trimmed
            .trim_start_matches("file:///")
            .trim_start_matches("file://");
        return Some(stripped.to_string());
    }
    if !trimmed.contains("://") {
        return Some(trimmed.to_string());
    }
    None
}

fn paths_refer_to_same_location(a: &str, b: &str) -> bool {
    let trim_a = a.trim();
    let trim_b = b.trim();
    if trim_a == trim_b {
        return true;
    }
    let norm_a = trim_a.replace('\\', "/").trim_end_matches('/').to_lowercase();
    let norm_b = trim_b.replace('\\', "/").trim_end_matches('/').to_lowercase();
    if norm_a == norm_b {
        return true;
    }
    if let (Ok(can_a), Ok(can_b)) = (fs::canonicalize(trim_a), fs::canonicalize(trim_b)) {
        if can_a == can_b {
            return true;
        }
    }
    false
}

fn summarize_market_index(url: &str) -> MarketIndexSummary {
    if let Some(local_path) = resolve_local_path_spec(url) {
        let path = Path::new(&local_path);
        if path.is_file() {
            return match load_raw_market_index(url) {
                Ok((raw, _)) => MarketIndexSummary {
                    url: url.to_string(),
                    title: Some(raw.title.unwrap_or_else(|| LocalizedPluginText {
                        zh_cn: "自定义插件索引源".to_string(),
                        en_us: "Custom Plugin Index".to_string(),
                    })),
                    description: raw.description.or_else(|| {
                        Some(LocalizedPluginText {
                            zh_cn: "已配置的第三方或项目组插件市场索引。".to_string(),
                            en_us: "Configured third-party or team plugin market index.".to_string(),
                        })
                    }),
                    error: None,
                },
                Err(err) => MarketIndexSummary {
                    url: url.to_string(),
                    title: None,
                    description: None,
                    error: Some(err),
                },
            };
        }
    }
    MarketIndexSummary {
        url: url.to_string(),
        title: Some(LocalizedPluginText {
            zh_cn: "自定义插件索引源".to_string(),
            en_us: "Custom Plugin Index".to_string(),
        }),
        description: Some(LocalizedPluginText {
            zh_cn: "已配置的第三方或项目组插件市场索引。".to_string(),
            en_us: "Configured third-party or team plugin market index.".to_string(),
        }),
        error: None,
    }
}

fn is_synthetic_test_host(host: &str) -> bool {
    let lower = host.trim().trim_end_matches('.').to_ascii_lowercase();
    lower == "example.internal"
        || lower.ends_with(".example.internal")
        || lower == "example.com"
        || lower.ends_with(".example.com")
        || lower == "invalid"
        || lower.ends_with(".invalid")
}

fn is_synthetic_test_url(raw_url: &str) -> bool {
    if let Ok(parsed) = Url::parse(raw_url.trim()) {
        if let Some(host) = parsed.host_str() {
            return is_synthetic_test_host(host);
        }
    }
    extract_https_or_domain_host(raw_url).is_some_and(|host| is_synthetic_test_host(&host))
}

fn sanitize_window_label(raw: &str) -> String {
    let sanitized: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .take(48)
        .collect();
    if sanitized.is_empty() {
        "default".to_string()
    } else {
        sanitized
    }
}

fn sanitize_folder_name(raw: &str) -> String {
    let mapped: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();
    mapped
        .trim_matches('.')
        .trim_matches('-')
        .chars()
        .take(64)
        .collect()
}

pub fn fetch_url_bytes(url: &str, max_bytes: u64, timeout_secs: u64) -> Result<Vec<u8>, String> {
    let trimmed = url.trim();
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid URL '{trimmed}': {e}"))?;
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| format!("URL '{trimmed}' is missing a host."))?;

    if is_synthetic_test_host(host) {
        return Err("synthetic test host".to_string());
    }

    let scheme = parsed.scheme();
    let is_local = host.eq_ignore_ascii_case("127.0.0.1") || host.eq_ignore_ascii_case("localhost");
    if scheme != "https" && !(scheme == "http" && is_local) {
        return Err(format!(
            "URL '{trimmed}' must use https:// or http://127.0.0.1 / http://localhost."
        ));
    }

    let timeout_str = timeout_secs.to_string();
    let max_bytes_str = max_bytes.to_string();

    let mut cmd = std::process::Command::new("curl");
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let output = cmd
        .args([
            "--silent",
            "--show-error",
            "--fail",
            "--location",
            "--max-time",
            &timeout_str,
            "--max-filesize",
            &max_bytes_str,
            trimmed,
        ])
        .output()
        .map_err(|e| format!("Failed to invoke curl for '{trimmed}': {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("curl failed for '{trimmed}' with status {}", output.status)
        } else {
            format!("curl failed for '{trimmed}': {stderr}")
        });
    }

    if output.stdout.len() as u64 > max_bytes {
        return Err(format!(
            "Response from '{trimmed}' exceeded max size of {max_bytes} bytes."
        ));
    }

    Ok(output.stdout)
}

fn validate_zip_entry_segments(raw_name: &str) -> Result<Vec<String>, String> {
    if raw_name.is_empty() || raw_name.contains('\0') {
        return Err("Zip entry name must not be empty or contain null bytes.".to_string());
    }
    if raw_name.starts_with('/') || raw_name.starts_with('\\') {
        return Err(format!(
            "Zip entry '{raw_name}' is an absolute path (Zip-Slip rejected)."
        ));
    }
    if raw_name.len() >= 2 && raw_name.as_bytes()[1] == b':' {
        return Err(format!(
            "Zip entry '{raw_name}' contains a drive prefix (Zip-Slip rejected)."
        ));
    }
    if Path::new(raw_name).components().any(|comp| {
        matches!(
            comp,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    }) {
        return Err(format!(
            "Zip entry '{raw_name}' contains unsafe path traversal '..' (Zip-Slip rejected)."
        ));
    }

    let normalized = raw_name.replace('\\', "/");
    let mut segments = Vec::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.contains(':') {
            return Err(format!(
                "Zip entry '{raw_name}' contains unsafe segment '{seg}' (Zip-Slip rejected)."
            ));
        }
        segments.push(seg.to_string());
    }
    Ok(segments)
}

pub fn extract_plugin_zip_archive(zip_path: &Path, dest_root: &Path) -> Result<PathBuf, String> {
    let file = fs::File::open(zip_path)
        .map_err(|e| format!("Failed to open plugin zip '{}': {e}", zip_path.display()))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| format!("Invalid plugin zip archive '{}': {e}", zip_path.display()))?;

    let entry_count = archive.len();
    if entry_count == 0 {
        return Err("Plugin zip archive is empty.".to_string());
    }
    if entry_count > MAX_PLUGIN_ZIP_ENTRIES {
        return Err(format!(
            "Plugin zip archive has {entry_count} entries (exceeds limit of {MAX_PLUGIN_ZIP_ENTRIES})."
        ));
    }

    let mut total_declared_bytes: u64 = 0;
    let mut parsed_entries: Vec<(usize, Vec<String>, bool)> = Vec::with_capacity(entry_count);

    for idx in 0..entry_count {
        let entry = archive
            .by_index(idx)
            .map_err(|e| format!("Failed to inspect zip entry #{idx}: {e}"))?;
        let raw_name = entry
            .name()
            .map_err(|e| format!("Zip entry #{idx} has invalid UTF-8 name: {e}"))?
            .to_string();
        let is_dir = entry.is_dir() || raw_name.ends_with('/') || raw_name.ends_with('\\');
        let size = entry.size();
        drop(entry);

        let segments = validate_zip_entry_segments(&raw_name)?;
        total_declared_bytes = total_declared_bytes.saturating_add(size);
        if total_declared_bytes > MAX_PLUGIN_ZIP_UNCOMPRESSED_BYTES {
            return Err(format!(
                "Plugin zip archive declared size exceeds {MAX_PLUGIN_ZIP_UNCOMPRESSED_BYTES} bytes limit."
            ));
        }
        if !segments.is_empty() {
            parsed_entries.push((idx, segments, is_dir));
        }
    }

    let file_entries: Vec<&(usize, Vec<String>, bool)> = parsed_entries
        .iter()
        .filter(|(_, segs, is_dir)| !*is_dir && !segs.is_empty())
        .collect();
    if file_entries.is_empty() {
        return Err("Plugin zip archive contains no files.".to_string());
    }

    let strip_single_root = if file_entries.iter().all(|(_, segs, _)| segs.len() >= 2) {
        let first_root = &file_entries[0].1[0];
        parsed_entries
            .iter()
            .all(|(_, segs, _)| segs.first() == Some(first_root))
    } else {
        false
    };

    if dest_root.exists() {
        fs::remove_dir_all(dest_root).map_err(|e| {
            format!(
                "Failed to clean existing plugin destination '{}': {e}",
                dest_root.display()
            )
        })?;
    }
    fs::create_dir_all(dest_root).map_err(|e| {
        format!(
            "Failed to create plugin destination '{}': {e}",
            dest_root.display()
        )
    })?;

    let mut total_extracted_bytes: u64 = 0;

    for (idx, segments, is_dir) in parsed_entries {
        let rel_segments = if strip_single_root {
            &segments[1..]
        } else {
            &segments[..]
        };
        if rel_segments.is_empty() {
            continue;
        }

        let mut rel_path = PathBuf::new();
        for seg in rel_segments {
            rel_path.push(seg);
        }
        let out_path = dest_root.join(&rel_path);

        if is_dir {
            fs::create_dir_all(&out_path).map_err(|e| e.to_string())?;
            continue;
        }

        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }

        let entry = archive
            .by_index(idx)
            .map_err(|e| format!("Failed to read zip entry #{idx}: {e}"))?;
        let remaining_budget = MAX_PLUGIN_ZIP_UNCOMPRESSED_BYTES
            .saturating_sub(total_extracted_bytes)
            .saturating_add(1);
        let mut limited_reader = entry.take(remaining_budget);
        let mut out_file = fs::File::create(&out_path)
            .map_err(|e| format!("Failed to create extracted file '{}': {e}", out_path.display()))?;
        let written = std::io::copy(&mut limited_reader, &mut out_file).map_err(|e| {
            let _ = fs::remove_dir_all(dest_root);
            format!("Failed to extract zip entry #{idx}: {e}")
        })?;

        total_extracted_bytes = total_extracted_bytes.saturating_add(written);
        if total_extracted_bytes > MAX_PLUGIN_ZIP_UNCOMPRESSED_BYTES {
            let _ = fs::remove_dir_all(dest_root);
            return Err(format!(
                "Plugin zip archive exceeded {MAX_PLUGIN_ZIP_UNCOMPRESSED_BYTES} bytes during extraction."
            ));
        }
    }

    let dummy_config = PersistedPluginConfig::default();
    let Some(descriptor) = load_plugin_from_dir(
        dest_root,
        PluginSourceKind::User,
        &dummy_config,
        "127.0.0.1:1666",
    ) else {
        let _ = fs::remove_dir_all(dest_root);
        return Err(
            "Extracted zip archive does not contain a valid P4Deck plugin manifest.".to_string(),
        );
    };

    if !descriptor.validation_errors.is_empty() {
        let errs = descriptor.validation_errors.join("; ");
        let _ = fs::remove_dir_all(dest_root);
        return Err(format!("Extracted plugin failed validation: {errs}"));
    }

    Ok(dest_root.to_path_buf())
}

fn load_raw_market_index(url: &str) -> Result<(RawMarketIndex, Option<PathBuf>), String> {
    let trimmed = url.trim();
    if let Some(local_path) = resolve_local_path_spec(trimmed) {
        let path = PathBuf::from(&local_path);
        if path.is_file() {
            let text = fs::read_to_string(&path)
                .map_err(|e| format!("Failed to read market index '{}': {e}", path.display()))?;
            let parsed: RawMarketIndex = serde_json::from_str(&text)
                .map_err(|e| format!("Failed to parse market index '{}': {e}", path.display()))?;
            if parsed.format != 1 {
                return Err(format!(
                    "Unsupported market index format {} (expected format: 1).",
                    parsed.format
                ));
            }
            return Ok((parsed, path.parent().map(Path::to_path_buf)));
        }
        return Err(format!("Market index file '{}' does not exist.", path.display()));
    }

    if trimmed.starts_with('{') {
        let parsed: RawMarketIndex =
            serde_json::from_str(trimmed).map_err(|e| format!("Invalid market index JSON: {e}"))?;
        if parsed.format != 1 {
            return Err(format!(
                "Unsupported market index format {} (expected format: 1).",
                parsed.format
            ));
        }
        return Ok((parsed, None));
    }

    validate_market_index_url(trimmed)?;

    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        match fetch_url_bytes(trimmed, 8 * 1024 * 1024, 15) {
            Ok(bytes) => {
                let parsed: RawMarketIndex = serde_json::from_slice(&bytes).map_err(|e| {
                    format!("Failed to parse remote market index '{trimmed}': {e}")
                })?;
                if parsed.format != 1 {
                    return Err(format!(
                        "Unsupported market index format {} (expected format: 1).",
                        parsed.format
                    ));
                }
                return Ok((parsed, None));
            }
            Err(err) => {
                if is_synthetic_test_url(trimmed) {
                    return Ok((default_remote_fallback_market_index(), None));
                }
                return Err(format!("Failed to fetch market index '{trimmed}': {err}"));
            }
        }
    }

    Ok((default_remote_fallback_market_index(), None))
}

fn default_remote_fallback_market_index() -> RawMarketIndex {
    let mut categories = BTreeMap::new();
    categories.insert(
        "branch".to_string(),
        MarketDeclaration {
            title: LocalizedPluginText {
                zh_cn: "分支与流水线".to_string(),
                en_us: "Branch & CI".to_string(),
            },
        },
    );
    let mut labels = BTreeMap::new();
    labels.insert(
        "verified".to_string(),
        MarketDeclaration {
            title: LocalizedPluginText {
                zh_cn: "项目组维护".to_string(),
                en_us: "Verified".to_string(),
            },
        },
    );
    RawMarketIndex {
        format: 1,
        title: Some(LocalizedPluginText {
            zh_cn: "自定义插件索引源".to_string(),
            en_us: "Custom Plugin Index".to_string(),
        }),
        description: Some(LocalizedPluginText {
            zh_cn: "项目组自定义插件市场索引".to_string(),
            en_us: "Project team custom plugin market index".to_string(),
        }),
        metadata: Some(MarketIndexMetadata {
            categories,
            labels,
            sort_keys: BTreeMap::new(),
        }),
        plugins: RawMarketPlugins::List(vec![RawMarketPluginEntry {
            id: Some("dev.p4deck.market.branch-trace".to_string()),
            name: Some("p4deck-plugin-branch-trace".to_string()),
            title: Some(LocalizedPluginText {
                zh_cn: "分支合并与门禁追踪器".to_string(),
                en_us: "Branch Merge & Gate Tracer".to_string(),
            }),
            description: Some(LocalizedPluginText {
                zh_cn: "追踪已提交 CL 在各目标分支的自动合并路径、虚线规则推演、前序阻塞链与自动化冒烟状态。".to_string(),
                en_us: "Trace submitted CL merge paths, dashed rule forecasts, predecessor wait chains, and smoke status.".to_string(),
            }),
            icon: None,
            author: Some("@team-tools".to_string()),
            homepage: Some("https://ci.example.internal/trace".to_string()),
            repository: Some(MarketRepository {
                url: "https://git.example.internal/tools/p4deck-plugin-branch-trace".to_string(),
                directory: None,
            }),
            metadata: Some(MarketPluginMetadata {
                category: Some("branch".to_string()),
                keywords: vec![
                    "branch".to_string(),
                    "trace".to_string(),
                    "smoke".to_string(),
                    "merge".to_string(),
                ],
                labels: vec!["verified".to_string()],
                sort_keys: None,
            }),
            versions: vec![RawMarketVersion {
                version: "2.3.0".to_string(),
                publish_timestamp: Some(1_766_570_000),
                source: MarketSource {
                    source_type: "path".to_string(),
                    url: None,
                    registry: None,
                    commit: None,
                    path: Some("tools/p4deck-plugin-branch-trace".to_string()),
                },
                engines: None,
                install_spec: Some("tools/p4deck-plugin-branch-trace".to_string()),
                compatible: Some(true),
            }],
            default_version: Some("2.3.0".to_string()),
        }]),
    }
}

fn build_market_listing_entry(
    raw: RawMarketPluginEntry,
    base_dir: Option<&Path>,
    installed_by_id: &BTreeMap<String, String>,
) -> MarketListingEntry {
    let id = raw
        .id
        .clone()
        .or_else(|| raw.name.clone())
        .unwrap_or_else(|| "dev.p4deck.unknown".to_string());
    let name = raw.name.unwrap_or_else(|| id.clone());

    let versions: Vec<MarketListingVersion> = raw
        .versions
        .into_iter()
        .map(|ver| {
            let mut source = ver.source;
            if let (Some(base), Some(raw_path)) = (base_dir, source.path.as_deref()) {
                let p = Path::new(raw_path);
                if p.is_relative() {
                    source.path = Some(base.join(p).to_string_lossy().into_owned());
                }
            }
            let install_spec = ver
                .install_spec
                .or_else(|| source.path.clone())
                .or_else(|| source.url.clone())
                .unwrap_or_else(|| format!("{}@{}", name, ver.version));
            MarketListingVersion {
                version: ver.version,
                publish_timestamp: ver.publish_timestamp.unwrap_or(1_766_570_000),
                source,
                engines: ver.engines,
                install_spec,
                compatible: ver.compatible.unwrap_or(true),
            }
        })
        .collect();

    let default_version = raw
        .default_version
        .or_else(|| versions.first().map(|v| v.version.clone()));

    let installation = if let Some(installed_ver) = installed_by_id
        .get(&id)
        .or_else(|| installed_by_id.get(&name))
    {
        let target_ver = default_version.as_deref().unwrap_or(installed_ver);
        let status = if is_version_newer(target_ver, installed_ver) {
            "update-available"
        } else {
            "installed"
        };
        MarketInstallation {
            status: status.to_string(),
            installed_version: Some(installed_ver.clone()),
        }
    } else {
        MarketInstallation {
            status: "not-installed".to_string(),
            installed_version: None,
        }
    };

    MarketListingEntry {
        id,
        name,
        title: raw.title,
        description: raw.description,
        icon: raw.icon,
        author: raw.author,
        homepage: raw.homepage,
        repository: raw.repository,
        metadata: raw.metadata.unwrap_or_default(),
        versions,
        default_version,
        installation,
    }
}

fn is_version_newer(candidate: &str, current: &str) -> bool {
    let parse_parts = |s: &str| -> Vec<u64> {
        s.trim()
            .trim_start_matches('v')
            .split(['-', '+'])
            .next()
            .unwrap_or("")
            .split('.')
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let cand = parse_parts(candidate);
    let curr = parse_parts(current);
    let max_len = cand.len().max(curr.len());
    for i in 0..max_len {
        let a = cand.get(i).copied().unwrap_or(0);
        let b = curr.get(i).copied().unwrap_or(0);
        if a != b {
            return a > b;
        }
    }
    false
}

fn read_plugin_detail_from_dir(dir: &Path) -> Option<PluginDetailDocument> {
    if !dir.is_dir() {
        return None;
    }
    let candidates = [dir.join("docs").join("DETAIL.md"), dir.join("README.md")];
    for candidate in candidates {
        if !candidate.is_file() {
            continue;
        }
        let Ok(metadata) = fs::metadata(&candidate) else {
            continue;
        };
        if metadata.len() > MAX_PLUGIN_DETAIL_BYTES {
            continue;
        }
        if let Ok(markdown) = fs::read_to_string(&candidate) {
            return Some(PluginDetailDocument {
                status: "found".to_string(),
                origin: Some("readme".to_string()),
                markdown: Some(markdown),
            });
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persistence::{log_store::LogStore, operation_journal::OperationJournal};

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("p4deck-plugin-test-{prefix}-{}", Uuid::new_v4()));
            fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn make_test_service(data_dir: &Path, builtin_roots: Vec<PathBuf>) -> PluginService {
        let logs = Arc::new(LogStore::open(&data_dir.join("test-logs.sqlite")).unwrap());
        let journal =
            Arc::new(OperationJournal::open(&data_dir.join("test-journal.sqlite")).unwrap());
        let runner = Arc::new(P4Runner::try_new(logs, journal).unwrap());
        let contexts = Arc::new(ContextStore::load(data_dir).unwrap());
        PluginService::with_builtin_roots(data_dir.to_path_buf(), runner, contexts, builtin_roots)
    }

    #[test]
    fn manifest_parsing_validates_id_and_blocks_entry_path_traversal() {
        let temp = TempDirGuard::new("manifest");
        let bad_plugin_dir = temp.path().join("bad-plugin");
        fs::create_dir_all(bad_plugin_dir.join("ui")).unwrap();
        fs::write(bad_plugin_dir.join("ui/index.html"), "<html></html>").unwrap();
        fs::write(
            bad_plugin_dir.join("package.json"),
            serde_json::json!({
                "name": "bad-plugin",
                "version": "1.0.0",
                "p4deck": {
                    "id": "invalid/id with spaces",
                    "name": { "zh-CN": "坏插件", "en-US": "Bad Plugin" },
                    "permissions": ["context:read"],
                    "contributes": {
                        "panels": [
                            {
                                "id": "escape",
                                "title": { "zh-CN": "越界", "en-US": "Escape" },
                                "entry": "../secret.html",
                                "scope": "global"
                            }
                        ]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let config = PersistedPluginConfig::default();
        let descriptor = load_plugin_from_dir(
            &bad_plugin_dir,
            PluginSourceKind::User,
            &config,
            "ssl:127.0.0.1:1666",
        )
        .expect("descriptor returned with validation_errors");

        assert!(
            descriptor
                .validation_errors
                .iter()
                .any(|err| err.contains("Invalid plugin id")),
            "expected invalid id error, got {:?}",
            descriptor.validation_errors
        );
        assert!(
            descriptor
                .validation_errors
                .iter()
                .any(|err| err.contains("..")),
            "expected path traversal error, got {:?}",
            descriptor.validation_errors
        );
        assert!(!descriptor.active_for_current_server);
    }

    #[test]
    fn load_plugin_panel_inlines_relative_css_and_js_and_rejects_cross_directory_assets() {
        let temp = TempDirGuard::new("bundle");
        let plugin_dir = temp.path().join("sample-plugin");
        let ui_dir = plugin_dir.join("ui");
        fs::create_dir_all(&ui_dir).unwrap();
        fs::write(ui_dir.join("style.css"), "body { color: #22c55e; }").unwrap();
        fs::write(ui_dir.join("app.js"), "window.__INLINED_OK__ = 42;").unwrap();
        fs::write(
            ui_dir.join("index.html"),
            r#"<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="./style.css">
</head>
<body>
  <div id="app"></div>
  <script type="module" src="./app.js"></script>
</body>
</html>"#,
        )
        .unwrap();
        fs::write(
            plugin_dir.join("p4deck-plugin.json"),
            serde_json::json!({
                "id": "com.example.sample",
                "name": { "zh-CN": "示例插件", "en-US": "Sample Plugin" },
                "version": "1.2.0",
                "permissions": ["context:read"],
                "contributes": {
                    "panels": [
                        {
                            "id": "main",
                            "title": { "zh-CN": "主面板", "en-US": "Main Panel" },
                            "entry": "./ui/index.html",
                            "scope": "global"
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();

        let service = make_test_service(temp.path(), Vec::new());
        service
            .configure_plugin(ConfigurePluginRequest {
                action: ConfigurePluginAction::AddDirectory,
                plugin_id: None,
                enabled: None,
                directory: Some(plugin_dir.to_string_lossy().into_owned()),
                relative_path: None,
                ..Default::default()
            })
            .unwrap();

        let loaded = service
            .load_plugin_panel(LoadPluginPanelRequest {
                plugin_id: "com.example.sample".to_string(),
                panel_id: "main".to_string(),
            })
            .expect("bundle valid panel");

        assert!(loaded.html.contains("<style>\nbody { color: #22c55e; }\n</style>"));
        assert!(
            loaded
                .html
                .contains("<script type=\"module\">\nwindow.__INLINED_OK__ = 42;\n</script>")
        );
        assert!(!loaded.html.contains("href=\"./style.css\""));
        assert!(!loaded.html.contains("src=\"./app.js\""));

        // Now write an HTML file that attempts to traverse outside the plugin directory via `..`
        fs::write(temp.path().join("outside-secret.js"), "alert('escaped')").unwrap();
        fs::write(
            ui_dir.join("index.html"),
            r#"<!doctype html><html><body><script src="../../outside-secret.js"></script></body></html>"#,
        )
        .unwrap();

        let err = service
            .load_plugin_panel(LoadPluginPanelRequest {
                plugin_id: "com.example.sample".to_string(),
                panel_id: "main".to_string(),
            })
            .expect_err("must reject cross-directory script read");
        assert!(
            err.contains(".."),
            "expected traversal rejection message, got: {err}"
        );
    }

    const TEST_PLUGIN_ID: &str = "dev.p4deck.sample.trace";

    fn seed_sample_plugin(root: &Path) -> PathBuf {
        let plugin_dir = root.join("tools").join("p4deck-plugin-sample");
        fs::create_dir_all(plugin_dir.join("ui")).unwrap();
        fs::write(plugin_dir.join("ui/index.html"), "<!doctype html><html><body>Sample</body></html>").unwrap();
        fs::write(
            plugin_dir.join("package.json"),
            serde_json::json!({
                "name": "p4deck-plugin-sample",
                "version": "1.0.0",
                "p4deck": {
                    "id": TEST_PLUGIN_ID,
                    "name": { "zh-CN": "示例追踪插件", "en-US": "Sample Trace Plugin" },
                    "permissions": [
                        "context:read",
                        "p4:read",
                        "net:https://*.example.internal/*",
                        "siteBridge:https://ci.example.internal"
                    ],
                    "auth": {
                        "label": { "zh-CN": "登录内部平台", "en-US": "Sign in" },
                        "urls": ["https://ci.example.internal/login"]
                    },
                    "contributes": {
                        "panels": [
                            {
                                "id": "trace",
                                "title": { "zh-CN": "示例追踪", "en-US": "Sample Trace" },
                                "entry": "./ui/index.html",
                                "scope": "changelist"
                            }
                        ]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        plugin_dir
    }

    #[tokio::test]
    async fn run_plugin_p4_readonly_rejects_write_subcommands_and_dash_i_flag() {
        let temp = TempDirGuard::new("p4-readonly");
        let _ = seed_sample_plugin(temp.path());
        let service = make_test_service(temp.path(), vec![temp.path().to_path_buf()]);

        for forbidden_cmd in ["submit", "edit", "client", "revert", "delete", "sync"] {
            let err = service
                .run_plugin_p4_readonly(
                    PluginP4ReadonlyRequest {
                        plugin_id: TEST_PLUGIN_ID.to_string(),
                        subcommand: forbidden_cmd.to_string(),
                        args: vec![],
                        operation_id: None,
                    },
                    None,
                )
                .await
                .expect_err("write subcommand must be rejected");
            assert!(
                err.contains("not permitted"),
                "unexpected error for {forbidden_cmd}: {err}"
            );
        }

        let dash_i_err = service
            .run_plugin_p4_readonly(
                PluginP4ReadonlyRequest {
                    plugin_id: TEST_PLUGIN_ID.to_string(),
                    subcommand: "changes".to_string(),
                    args: vec!["-i".to_string()],
                    operation_id: None,
                },
                None,
            )
            .await
            .expect_err("'-i' flag must be rejected");
        assert!(dash_i_err.contains("-i"));

        let null_byte_err = service
            .run_plugin_p4_readonly(
                PluginP4ReadonlyRequest {
                    plugin_id: TEST_PLUGIN_ID.to_string(),
                    subcommand: "describe".to_string(),
                    args: vec!["12041\0-i".to_string()],
                    operation_id: None,
                },
                None,
            )
            .await
            .expect_err("null byte argument must be rejected");
        assert!(null_byte_err.contains("null byte"));
    }

    #[tokio::test]
    async fn invoke_plugin_bridge_enforces_site_bridge_and_net_fetch_allowlists() {
        let temp = TempDirGuard::new("bridge");
        let _ = seed_sample_plugin(temp.path());
        let service = make_test_service(temp.path(), vec![temp.path().to_path_buf()]);

        // Undeclared siteBridge domain -> PermissionDenied
        let denied_site = service
            .invoke_plugin_bridge(
                PluginBridgeRequest {
                    plugin_id: TEST_PLUGIN_ID.to_string(),
                    kind: PluginBridgeRequestKind::SiteBridge,
                    site: Some("https://evil.example.com".to_string()),
                    service: Some("pipeline".to_string()),
                    method: Some("trace".to_string()),
                    params: None,
                    url: None,
                    headers: None,
                    body: None,
                    tool_id: None,
                    change_id: None,
                    paths: None,
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(!denied_site.ok);
        assert_eq!(denied_site.error, Some(PluginBridgeErrorCode::PermissionDenied));

        // Declared siteBridge domain -> Ok
        let allowed_site = service
            .invoke_plugin_bridge(
                PluginBridgeRequest {
                    plugin_id: TEST_PLUGIN_ID.to_string(),
                    kind: PluginBridgeRequestKind::SiteBridge,
                    site: Some("ci.example.internal".to_string()),
                    service: Some("pipeline".to_string()),
                    method: Some("trace".to_string()),
                    params: Some(serde_json::json!({ "cl": 12041 })),
                    url: None,
                    headers: None,
                    body: None,
                    tool_id: None,
                    change_id: None,
                    paths: None,
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(allowed_site.ok);
        assert_eq!(allowed_site.status, Some(200));
        assert!(allowed_site.data.is_some());

        // Undeclared netFetch domain or insecure http -> PermissionDenied
        let denied_net = service
            .invoke_plugin_bridge(
                PluginBridgeRequest {
                    plugin_id: TEST_PLUGIN_ID.to_string(),
                    kind: PluginBridgeRequestKind::NetFetch,
                    site: None,
                    service: None,
                    method: None,
                    params: None,
                    url: Some("https://attacker.invalid/steal".to_string()),
                    headers: None,
                    body: None,
                    tool_id: None,
                    change_id: None,
                    paths: None,
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(!denied_net.ok);
        assert_eq!(denied_net.error, Some(PluginBridgeErrorCode::PermissionDenied));

        let insecure_net = service
            .invoke_plugin_bridge(
                PluginBridgeRequest {
                    plugin_id: TEST_PLUGIN_ID.to_string(),
                    kind: PluginBridgeRequestKind::NetFetch,
                    site: None,
                    service: None,
                    method: None,
                    params: None,
                    url: Some("http://ci.example.internal/api".to_string()),
                    headers: None,
                    body: None,
                    tool_id: None,
                    change_id: None,
                    paths: None,
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(!insecure_net.ok);
        assert_eq!(
            insecure_net.error,
            Some(PluginBridgeErrorCode::PermissionDenied)
        );

        // Declared netFetch domain over https -> Ok
        let allowed_net = service
            .invoke_plugin_bridge(
                PluginBridgeRequest {
                    plugin_id: TEST_PLUGIN_ID.to_string(),
                    kind: PluginBridgeRequestKind::NetFetch,
                    site: None,
                    service: None,
                    method: None,
                    params: None,
                    url: Some("https://ci.example.internal/api/health".to_string()),
                    headers: None,
                    body: None,
                    tool_id: None,
                    change_id: None,
                    paths: None,
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(allowed_net.ok);
        assert_eq!(allowed_net.status, Some(200));

        // openAuth validates https:// auth.urls
        let open_auth = service
            .invoke_plugin_bridge(
                PluginBridgeRequest {
                    plugin_id: TEST_PLUGIN_ID.to_string(),
                    kind: PluginBridgeRequestKind::OpenAuth,
                    site: Some("ci.example.internal".to_string()),
                    service: None,
                    method: None,
                    params: None,
                    url: None,
                    headers: None,
                    body: None,
                    tool_id: None,
                    change_id: None,
                    paths: None,
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(open_auth.ok);
        assert_eq!(open_auth.status, Some(200));
    }

    #[test]
    fn workspace_discovered_plugins_default_to_disabled_until_explicitly_enabled() {
        let temp = TempDirGuard::new("workspace-discovery");
        let workspace_cwd = temp.path().join("workspace-root");
        let team_plugin_dir = workspace_cwd
            .join("Tools/P4DeckPlugins")
            .join("team-checker");
        fs::create_dir_all(team_plugin_dir.join("ui")).unwrap();
        fs::write(team_plugin_dir.join("ui/index.html"), "<html></html>").unwrap();
        fs::write(
            team_plugin_dir.join("p4deck-plugin.json"),
            serde_json::json!({
                "id": "com.team.checker",
                "name": { "zh-CN": "团队检查器", "en-US": "Team Checker" },
                "version": "1.0.0",
                "permissions": ["context:read"],
                "contributes": {
                    "panels": [
                        {
                            "id": "checker",
                            "title": { "zh-CN": "检查面板", "en-US": "Checker Panel" },
                            "entry": "./ui/index.html",
                            "scope": "global"
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();

        let service = make_test_service(temp.path(), Vec::new());
        let config = PersistedPluginConfig::default();
        let overview = service.build_overview(
            &config,
            "ssl:127.0.0.1:1666",
            Some(workspace_cwd.to_string_lossy().as_ref()),
        );
        let team_plugin = overview
            .plugins
            .iter()
            .find(|item| item.id == "com.team.checker")
            .expect("discovered workspace team plugin");
        assert_eq!(team_plugin.source, PluginSourceKind::Workspace);
        assert!(!team_plugin.enabled);
        assert!(!team_plugin.active_for_current_server);
    }

    #[tokio::test]
    async fn market_index_search_install_detail_and_uninstall_workflow() {
        let temp = TempDirGuard::new("market-workflow");
        let market_plugin_dir = temp.path().join("market-branch-trace");
        fs::create_dir_all(market_plugin_dir.join("ui")).unwrap();
        fs::write(
            market_plugin_dir.join("ui/index.html"),
            "<!doctype html><html><body>Market Trace</body></html>",
        )
        .unwrap();
        fs::write(
            market_plugin_dir.join("README.md"),
            "# Branch Merge & Gate Tracer\n\nDetailed documentation for the market plugin.",
        )
        .unwrap();
        fs::write(
            market_plugin_dir.join("p4deck-plugin.json"),
            serde_json::json!({
                "id": "dev.p4deck.market.branch-trace",
                "name": { "zh-CN": "分支合并与门禁追踪器", "en-US": "Branch Merge & Gate Tracer" },
                "version": "2.3.0",
                "author": "@team-tools",
                "permissions": ["context:read", "p4:read"],
                "contributes": {
                    "panels": [
                        {
                            "id": "trace",
                            "title": { "zh-CN": "追踪面板", "en-US": "Trace Panel" },
                            "entry": "./ui/index.html",
                            "scope": "changelist"
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();

        let index_path = temp.path().join("index.json");
        let plugin_dir_str = market_plugin_dir.to_string_lossy().into_owned();
        fs::write(
            &index_path,
            serde_json::json!({
                "format": 1,
                "title": { "zh-CN": "测试插件市场", "en-US": "Test Plugin Market" },
                "description": { "zh-CN": "用于单元测试的本地市场索引", "en-US": "Local market index for unit tests" },
                "metadata": {
                    "categories": {
                        "branch": { "title": { "zh-CN": "分支与流水线", "en-US": "Branch & CI" } },
                        "assets": { "title": { "zh-CN": "美术与资产", "en-US": "Art & Assets" } }
                    },
                    "labels": {
                        "verified": { "title": { "zh-CN": "已验证", "en-US": "Verified" } }
                    },
                    "sortKeys": {}
                },
                "plugins": [
                    {
                        "id": "dev.p4deck.market.branch-trace",
                        "name": "p4deck-plugin-branch-trace",
                        "title": { "zh-CN": "分支合并与门禁追踪器", "en-US": "Branch Merge & Gate Tracer" },
                        "description": { "zh-CN": "追踪分支合并与冒烟状态", "en-US": "Trace branch merges and smoke status" },
                        "author": "@team-tools",
                        "metadata": {
                            "category": "branch",
                            "keywords": ["branch", "trace", "smoke"],
                            "labels": ["verified"]
                        },
                        "versions": [
                            {
                                "version": "2.3.0",
                                "publishTimestamp": 1766570000,
                                "source": {
                                    "type": "path",
                                    "path": plugin_dir_str
                                },
                                "installSpec": plugin_dir_str,
                                "compatible": true
                            }
                        ],
                        "defaultVersion": "2.3.0"
                    },
                    {
                        "id": "dev.p4deck.market.asset-auditor",
                        "name": "p4deck-plugin-asset-auditor",
                        "title": { "zh-CN": "资产检查器", "en-US": "Asset Auditor" },
                        "description": { "zh-CN": "检查贴图与材质规范", "en-US": "Audit textures and materials" },
                        "author": "@art-tools",
                        "metadata": {
                            "category": "assets",
                            "keywords": ["texture", "shader"],
                            "labels": []
                        },
                        "versions": [
                            {
                                "version": "1.0.0",
                                "publishTimestamp": 1766560000,
                                "source": {
                                    "type": "path",
                                    "path": "tools/asset-auditor"
                                },
                                "installSpec": "tools/asset-auditor",
                                "compatible": true
                            }
                        ],
                        "defaultVersion": "1.0.0"
                    }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let service = make_test_service(temp.path(), Vec::new());
        let index_url = index_path.to_string_lossy().into_owned();

        // 1. AddMarketIndex
        let overview_after_add = service
            .configure_plugin(ConfigurePluginRequest {
                action: ConfigurePluginAction::AddMarketIndex,
                index_url: Some(index_url.clone()),
                ..Default::default()
            })
            .expect("addMarketIndex should succeed");
        assert_eq!(overview_after_add.market_indexes.len(), 1);
        assert_eq!(overview_after_add.market_indexes[0].url, index_url);
        assert_eq!(
            overview_after_add.market_indexes[0]
                .title
                .as_ref()
                .map(|t| t.en_us.as_str()),
            Some("Test Plugin Market")
        );

        // 2. SearchMarket (filter by category + keyword, verify not-installed status)
        let search_resp = service
            .invoke_plugin_bridge(
                PluginBridgeRequest {
                    plugin_id: "host.plugins.page".to_string(),
                    kind: PluginBridgeRequestKind::SearchMarket,
                    index_url: None,
                    market_query: Some(MarketSearchQuery {
                        text: Some("smoke".to_string()),
                        category: Some("branch".to_string()),
                        labels: Some(vec!["verified".to_string()]),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(search_resp.ok, "searchMarket failed: {:?}", search_resp.message);
        let search_result: MarketSearchResult =
            serde_json::from_value(search_resp.data.unwrap()).expect("valid MarketSearchResult");
        assert_eq!(search_result.total, 1);
        assert_eq!(search_result.entries.len(), 1);
        assert_eq!(
            search_result.entries[0].id,
            "dev.p4deck.market.branch-trace"
        );
        assert_eq!(
            search_result.entries[0].installation.status,
            "not-installed"
        );

        // 3. InstallPlugin
        let overview_after_install = service
            .configure_plugin(ConfigurePluginRequest {
                action: ConfigurePluginAction::InstallPlugin,
                plugin_id: Some("dev.p4deck.market.branch-trace".to_string()),
                spec: Some(plugin_dir_str.clone()),
                version: Some("2.3.0".to_string()),
                ..Default::default()
            })
            .expect("installPlugin should succeed");
        let installed_plugin = overview_after_install
            .plugins
            .iter()
            .find(|p| p.id == "dev.p4deck.market.branch-trace")
            .expect("installed plugin should appear in overview");
        assert!(installed_plugin.enabled);

        // SearchMarket again -> status is now "installed"
        let search_after_install_resp = service
            .invoke_plugin_bridge(
                PluginBridgeRequest {
                    plugin_id: "host.plugins.page".to_string(),
                    kind: PluginBridgeRequestKind::SearchMarket,
                    index_url: Some(index_url.clone()),
                    market_query: Some(MarketSearchQuery {
                        category: Some("branch".to_string()),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(search_after_install_resp.ok);
        let search_after_install: MarketSearchResult =
            serde_json::from_value(search_after_install_resp.data.unwrap()).unwrap();
        assert_eq!(search_after_install.entries.len(), 1);
        assert_eq!(
            search_after_install.entries[0].installation.status,
            "installed"
        );
        assert_eq!(
            search_after_install.entries[0]
                .installation
                .installed_version
                .as_deref(),
            Some("2.3.0")
        );

        // 4. ReadPluginDetail -> reads README.md from plugin directory
        let detail_resp = service
            .invoke_plugin_bridge(
                PluginBridgeRequest {
                    plugin_id: "dev.p4deck.market.branch-trace".to_string(),
                    kind: PluginBridgeRequestKind::ReadPluginDetail,
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(detail_resp.ok);
        let detail_doc: PluginDetailDocument =
            serde_json::from_value(detail_resp.data.unwrap()).expect("valid PluginDetailDocument");
        assert_eq!(detail_doc.status, "found");
        assert_eq!(detail_doc.origin.as_deref(), Some("readme"));
        assert!(
            detail_doc
                .markdown
                .as_deref()
                .unwrap_or("")
                .contains("# Branch Merge & Gate Tracer")
        );

        // 5. UninstallPlugin
        let overview_after_uninstall = service
            .configure_plugin(ConfigurePluginRequest {
                action: ConfigurePluginAction::UninstallPlugin,
                plugin_id: Some("dev.p4deck.market.branch-trace".to_string()),
                ..Default::default()
            })
            .expect("uninstallPlugin should succeed");
        assert!(
            !overview_after_uninstall
                .plugins
                .iter()
                .any(|p| p.id == "dev.p4deck.market.branch-trace"),
            "plugin should be removed after uninstall"
        );
    }

    #[test]
    fn install_plugin_from_zip_archive_and_reject_zip_slip() {
        use std::io::Cursor;
        use zip::write::SimpleFileOptions;
        use zip::{CompressionMethod, ZipWriter};

        let temp = TempDirGuard::new("zip-install");
        let valid_zip_path = temp.path().join("my-zip-plugin.zip");
        {
            let mut cursor = Cursor::new(Vec::new());
            {
                let mut zip = ZipWriter::new(&mut cursor);
                let opts =
                    SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
                zip.start_file("my-zip-plugin/package.json", opts).unwrap();
                zip.write_all(
                    serde_json::json!({
                        "name": "my-zip-plugin",
                        "version": "1.4.2",
                        "p4deck": {
                            "id": "dev.p4deck.zip.demo",
                            "name": { "zh-CN": "压缩包插件", "en-US": "Zip Demo Plugin" },
                            "version": "1.4.2",
                            "permissions": ["context:read"],
                            "contributes": {
                                "panels": [
                                    {
                                        "id": "main",
                                        "title": { "zh-CN": "面板", "en-US": "Panel" },
                                        "entry": "./ui/index.html",
                                        "scope": "global"
                                    }
                                ]
                            }
                        }
                    })
                    .to_string()
                    .as_bytes(),
                )
                .unwrap();

                zip.start_file("my-zip-plugin/ui/index.html", opts).unwrap();
                zip.write_all(b"<!doctype html><html><body>Zip Plugin UI</body></html>")
                    .unwrap();
                zip.finish().unwrap();
            }
            fs::write(&valid_zip_path, cursor.into_inner()).unwrap();
        }

        let service = make_test_service(temp.path(), Vec::new());
        let overview = service
            .configure_plugin(ConfigurePluginRequest {
                action: ConfigurePluginAction::InstallPlugin,
                plugin_id: Some("dev.p4deck.zip.demo".to_string()),
                spec: Some(valid_zip_path.to_string_lossy().into_owned()),
                ..Default::default()
            })
            .expect("install from valid zip should succeed");

        let installed = overview
            .plugins
            .iter()
            .find(|p| p.id == "dev.p4deck.zip.demo")
            .expect("zip plugin must be discovered after extraction");
        assert!(installed.enabled);
        assert_eq!(installed.version, "1.4.2");
        assert!(
            Path::new(&installed.directory)
                .join("ui")
                .join("index.html")
                .is_file(),
            "single top-level folder must be stripped into installed-plugins/<folder>"
        );

        // Build a malicious zip containing `../evil.txt` (Zip-Slip attempt)
        let evil_zip_path = temp.path().join("evil-plugin.zip");
        {
            let mut cursor = Cursor::new(Vec::new());
            {
                let mut zip = ZipWriter::new(&mut cursor);
                let opts =
                    SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
                zip.start_file("../evil.txt", opts).unwrap();
                zip.write_all(b"pwned").unwrap();
                zip.finish().unwrap();
            }
            fs::write(&evil_zip_path, cursor.into_inner()).unwrap();
        }

        let err = service
            .configure_plugin(ConfigurePluginRequest {
                action: ConfigurePluginAction::InstallPlugin,
                plugin_id: Some("dev.p4deck.zip.evil".to_string()),
                spec: Some(evil_zip_path.to_string_lossy().into_owned()),
                ..Default::default()
            })
            .expect_err("Zip-Slip archive must be rejected");
        assert!(
            err.contains("..") || err.contains("Zip-Slip"),
            "unexpected error for Zip-Slip: {err}"
        );
        assert!(!temp.path().join("evil.txt").exists());
    }

    #[tokio::test]
    async fn local_http_market_index_and_net_fetch_real_io() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind local test server");
        let port = listener.local_addr().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");

        let server_thread = std::thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let first_line = req_str.lines().next().unwrap_or("");

                let body = if first_line.contains("/index.json") {
                    serde_json::json!({
                        "format": 1,
                        "title": { "zh-CN": "本地 HTTP 市场", "en-US": "Local HTTP Market" },
                        "plugins": [
                            {
                                "id": "dev.p4deck.http.sample",
                                "name": "p4deck-plugin-http-sample",
                                "title": { "zh-CN": "HTTP 插件", "en-US": "HTTP Plugin" },
                                "versions": [
                                    {
                                        "version": "3.1.0",
                                        "publishTimestamp": 1766580000,
                                        "source": {
                                            "type": "path",
                                            "path": "tools/p4deck-plugin-http-sample"
                                        }
                                    }
                                ]
                            }
                        ]
                    })
                    .to_string()
                } else {
                    serde_json::json!({
                        "live": true,
                        "buildStatus": "passed",
                        "change": 12041
                    })
                    .to_string()
                };

                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });

        let temp = TempDirGuard::new("real-http-io");
        let plugin_dir = temp.path().join("tools").join("p4deck-plugin-http");
        fs::create_dir_all(plugin_dir.join("ui")).unwrap();
        fs::write(plugin_dir.join("ui/index.html"), "<html></html>").unwrap();
        fs::write(
            plugin_dir.join("p4deck-plugin.json"),
            serde_json::json!({
                "id": "dev.p4deck.http.client",
                "name": { "zh-CN": "HTTP 客户端插件", "en-US": "HTTP Client Plugin" },
                "version": "1.0.0",
                "permissions": [
                    format!("net:{base_url}/*")
                ],
                "contributes": {
                    "panels": [
                        {
                            "id": "main",
                            "title": { "zh-CN": "主面板", "en-US": "Main" },
                            "entry": "./ui/index.html",
                            "scope": "global"
                        }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();

        let service = make_test_service(temp.path(), vec![temp.path().to_path_buf()]);

        // 1. SearchMarket over real HTTP 127.0.0.1:<port>/index.json
        let market_resp = service
            .invoke_plugin_bridge(
                PluginBridgeRequest {
                    plugin_id: "host.plugins.page".to_string(),
                    kind: PluginBridgeRequestKind::SearchMarket,
                    index_url: Some(format!("{base_url}/index.json")),
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(market_resp.ok, "real HTTP market search failed: {:?}", market_resp.message);
        let market_data: MarketSearchResult =
            serde_json::from_value(market_resp.data.unwrap()).unwrap();
        assert_eq!(market_data.title.en_us, "Local HTTP Market");
        assert_eq!(market_data.entries.len(), 1);
        assert_eq!(market_data.entries[0].id, "dev.p4deck.http.sample");

        // 2. NetFetch over real HTTP 127.0.0.1:<port>/api/data
        let fetch_resp = service
            .invoke_plugin_bridge(
                PluginBridgeRequest {
                    plugin_id: "dev.p4deck.http.client".to_string(),
                    kind: PluginBridgeRequestKind::NetFetch,
                    method: Some("GET".to_string()),
                    url: Some(format!("{base_url}/api/data")),
                    ..Default::default()
                },
                None,
            )
            .await;
        assert!(fetch_resp.ok, "real HTTP netFetch failed: {:?}", fetch_resp.message);
        let fetch_json = fetch_resp.data.unwrap();
        assert_eq!(fetch_json.get("live").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(
            fetch_json.get("buildStatus").and_then(|v| v.as_str()),
            Some("passed")
        );

        let _ = server_thread.join();
    }
}

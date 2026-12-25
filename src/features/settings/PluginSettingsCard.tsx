import { FolderPlus, KeyRound, Puzzle, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { PluginDescriptor, RuntimeInfo } from "../../shared/contracts";
import { tFor } from "../../shared/i18n";
import { localizedPluginText } from "../plugins/pluginBridge";
import { usePlugins } from "../plugins/usePlugins";

export interface PluginSettingsCardProps {
  zh: boolean;
  runtime?: RuntimeInfo;
}

export function PluginSettingsCard({ zh, runtime }: PluginSettingsCardProps) {
  const locale = zh ? "zh-CN" : "en-US";
  const contextKey = runtime
    ? `${runtime.context.server}:${runtime.context.client}:${runtime.contextGeneration}`
    : "default";

  const {
    plugins,
    userDirectories,
    teamRelativePath,
    error,
    setPluginEnabled,
    addDirectory,
    removeDirectory,
    setTeamRelativePath,
    openAuth,
  } = usePlugins(contextKey);

  const [folderDraft, setFolderDraft] = useState("");
  const [teamPathDraft, setTeamPathDraft] = useState(teamRelativePath);

  useEffect(() => {
    setTeamPathDraft(teamRelativePath);
  }, [teamRelativePath]);

  const sourceLabel = (source: PluginDescriptor["source"]) => {
    if (source === "builtin") return tFor(locale, "plugins.source.builtin");
    if (source === "workspace") return tFor(locale, "plugins.source.workspace");
    return tFor(locale, "plugins.source.user");
  };

  const statusLabel = (plugin: PluginDescriptor) => {
    if (!plugin.enabled) return tFor(locale, "plugins.status.disabled");
    if (plugin.activeForCurrentServer)
      return tFor(locale, "plugins.status.active");
    return tFor(locale, "plugins.status.inactive.server");
  };

  const handleAddDirectory = () => {
    const trimmed = folderDraft.trim();
    if (!trimmed) return;
    void addDirectory(trimmed).then(() => {
      setFolderDraft("");
    });
  };

  const handleSaveTeamPath = () => {
    void setTeamRelativePath(teamPathDraft.trim());
  };

  return (
    <div
      className="settings-card plugin-settings-card"
      data-testid="plugin-settings-card"
    >
      <div className="settings-card-header" style={{ marginBottom: "12px" }}>
        <h3
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            margin: 0,
          }}
        >
          <Puzzle size={16} aria-hidden="true" />
          <span>{tFor(locale, "plugins.title")}</span>
        </h3>
        <p style={{ margin: "4px 0 0", opacity: 0.8 }}>
          {tFor(locale, "plugins.subtitle")}
        </p>
      </div>

      {error ? (
        <div role="alert" className="workspace-load-error">
          {error}
        </div>
      ) : null}

      <div className="settings-grid" style={{ marginBottom: "12px" }}>
        <label>
          <span className="settings-field-label">
            {tFor(locale, "plugins.team.path")}
          </span>
          <div style={{ display: "flex", gap: "8px" }}>
            <input
              type="text"
              aria-label={tFor(locale, "plugins.team.path")}
              value={teamPathDraft}
              onChange={(event) => setTeamPathDraft(event.target.value)}
            />
            <button
              type="button"
              className="secondary"
              data-testid="plugin-save-team-path"
              onClick={handleSaveTeamPath}
            >
              {tFor(locale, "plugins.team.path.save")}
            </button>
          </div>
        </label>

        <label>
          <span className="settings-field-label">
            {tFor(locale, "plugins.add.folder")}
          </span>
          <div style={{ display: "flex", gap: "8px" }}>
            <input
              type="text"
              aria-label={tFor(locale, "plugins.add.folder")}
              placeholder={tFor(locale, "plugins.folder.placeholder")}
              value={folderDraft}
              onChange={(event) => setFolderDraft(event.target.value)}
            />
            <button
              type="button"
              className="secondary"
              data-testid="plugin-add-folder-btn"
              onClick={handleAddDirectory}
            >
              <FolderPlus size={14} aria-hidden="true" />
              <span>{tFor(locale, "plugins.add.folder")}</span>
            </button>
          </div>
        </label>
      </div>

      {userDirectories.length > 0 && (
        <ul
          className="plugin-user-directories"
          style={{ listStyle: "none", padding: 0, margin: "0 0 12px" }}
        >
          {userDirectories.map((dir) => (
            <li
              key={dir}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                padding: "4px 8px",
              }}
            >
              <code>{dir}</code>
              <button
                type="button"
                className="secondary"
                aria-label={`${tFor(locale, "plugins.remove.folder")} ${dir}`}
                onClick={() => void removeDirectory(dir)}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>{tFor(locale, "plugins.remove.folder")}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {plugins.length === 0 ? (
        <div className="empty-state" role="status">
          {tFor(locale, "plugins.empty")}
        </div>
      ) : (
        <div
          className="plugin-list"
          style={{ display: "flex", flexDirection: "column", gap: "10px" }}
        >
          {plugins.map((plugin) => {
            const name = localizedPluginText(plugin.name, zh) || plugin.id;
            const desc = localizedPluginText(plugin.description, zh);
            const toggleText = tFor(
              locale,
              plugin.enabled ? "plugins.disable" : "plugins.enable",
            );
            const authText = tFor(locale, "plugins.auth.login");

            return (
              <article
                key={plugin.id}
                className="plugin-list-item"
                data-testid={`plugin-item-${plugin.id}`}
                style={{
                  padding: "10px 12px",
                  border:
                    "1px solid var(--border-subtle, rgba(128,128,128,0.25))",
                  borderRadius: "6px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    flexWrap: "wrap",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      flexWrap: "wrap",
                    }}
                  >
                    <strong>{name}</strong>
                    <small>v{plugin.version}</small>
                    {plugin.author ? <small>{plugin.author}</small> : null}
                    <span className="badge">{sourceLabel(plugin.source)}</span>
                    <span className="badge">{statusLabel(plugin)}</span>
                  </div>

                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    {plugin.auth && (
                      <button
                        type="button"
                        className="secondary"
                        data-testid={`plugin-auth-${plugin.id}`}
                        title={
                          localizedPluginText(plugin.auth.label, zh) || authText
                        }
                        onClick={() => void openAuth(plugin.id)}
                      >
                        <KeyRound size={14} aria-hidden="true" />
                        <span>{authText}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="secondary"
                      aria-pressed={plugin.enabled}
                      data-testid={`plugin-toggle-${plugin.id}`}
                      onClick={() =>
                        void setPluginEnabled(plugin.id, !plugin.enabled)
                      }
                    >
                      {toggleText}
                    </button>
                  </div>
                </div>

                {desc ? (
                  <p style={{ margin: 0, opacity: 0.85 }}>{desc}</p>
                ) : null}

                {plugin.permissions.length > 0 && (
                  <small style={{ opacity: 0.75 }}>
                    {tFor(locale, "plugins.permissions")}:{" "}
                    {plugin.permissions.join(", ")}
                  </small>
                )}

                {plugin.validationErrors.length > 0 && (
                  <div
                    role="alert"
                    style={{ color: "var(--status-danger, #d1242f)" }}
                  >
                    <strong>
                      {tFor(locale, "plugins.validation.errors")}:{" "}
                    </strong>
                    <span>{plugin.validationErrors.join("; ")}</span>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

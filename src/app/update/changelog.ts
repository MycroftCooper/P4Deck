/**
 * In-app release history shown by Settings -> Updates -> "View changelog".
 *
 * Every release carries the same bullets in Chinese and English, because the
 * dialog follows the application locale. The notes are the user-facing summary;
 * the fuller release notes published with each GitHub release live in
 * `artifacts/release-notes-<version>.md` and are validated by
 * `scripts/validate-release-notes.mjs`. Newest release goes first in this list;
 * the dialog sorts defensively anyway so a mis-ordered edit cannot show an older
 * version above a newer one.
 *
 * Keep the two languages in step: `scripts/validate-changelog.mjs` fails when a
 * release is missing either language, and the notes are plain text (no markup)
 * because the dialog renders one bullet per line.
 */
export interface ChangelogNotes {
  /** Bullets shown when the application locale is Chinese. */
  zh: readonly string[];
  /** Bullets shown when the application locale is English. */
  en: readonly string[];
}

export interface ChangelogRelease {
  /** Semantic version without the leading `v` (e.g. "0.1.12"). */
  version: string;
  /** ISO date (YYYY-MM-DD) of the release, when known. */
  date?: string;
  /** One bullet per user-visible change, in both supported languages. */
  notes: ChangelogNotes;
}

const isChineseLocale = (locale: string) =>
  locale.toLowerCase().startsWith("zh");

/**
 * The bullets to render for one locale. A release that still misses one
 * language falls back to the other instead of showing an empty block, so an
 * incomplete translation never blanks the dialog.
 */
export function notesFor(
  release: ChangelogRelease,
  locale: string,
): readonly string[] {
  const primary = isChineseLocale(locale) ? release.notes.zh : release.notes.en;
  if (primary.length > 0) return primary;
  return isChineseLocale(locale) ? release.notes.en : release.notes.zh;
}

export const CHANGELOG: readonly ChangelogRelease[] = [
  {
    version: "0.1.18",
    date: "2026-12-24",
    notes: {
      zh: [
        "并排三列手工合并编辑器与一键保存解决：合并视图升级为「左来源 (Theirs) · 中合并结果 (Result) · 右本地 (Yours)」并排三列同步滚动布局，新增行间箭头（`»` / `«`）一键采纳、按住 `Shift` 点击箭头组合追加（`左 + 右` / `右 + 左`）、中间结果区双击手改单块、底部全文件源码预览抽屉，并支持一键点击「标记已解决并核验」自动完成校验、原子存盘与标记解决",
        "待提交（Pending）CL 顶栏冲突徽标一键解决：当 CL 存在未解决冲突时，点击顶栏红色的 `!` 徽标即可直接打开该 CL 下全部冲突文件的「解决文件合并」弹窗",
        "待提交（Pending）展开高度自适应分配：当页面垂直空间充裕时，优先将当前激活 CL 的文件列表与搁置列表撑高填满剩余视口高度，减少内部小滚动框局促感",
        "待提交（Pending）与 CL 详情新增搁置文件计数：CL 卡片顶栏、已搁置文件分组标题以及 CL 详情弹窗的文件列表标题直接显示搁置文件数量（如 `63 文件 · 63 个搁置文件`、`已搁置文件 (63)`）",
        "操作完成后自动关闭弹窗与状态即时刷新：解决冲突（Resolve）、搁置（Shelf）、取消搁置（Unshelve）、提交整个 CL（Submit）、切换 Stream 与历史 Undo 在确认执行成功后均自动关闭弹窗，解决冲突后立即清除待提交列表与文件图标上的红色 `!` 标记并刷新后端缓存",
        "消除查询取消误报错：当新操作主动取消上一轮正在进行的后台查询时，不再在页面顶部闪现 `CancelledError` / `AbortError`",
        "界面与主题细节优化：改进浅色模式自定义背景色的明度提亮算法，统一透明轨道圆角细滚动条与左侧资源栏折叠柄样式",
      ],
      en: [
        'Side-by-side three-column manual merge editor with one-click save & resolve: upgraded to a synchronized three-column layout (Left Theirs · Center Merged Result · Right Yours) with gutter arrows (`»` / `«`) for one-click adoption, `Shift` + click to append both sides (`Left + Right` / `Right + Left`), double-click inline chunk editing, a collapsible raw full-file preview drawer, and one-click "Mark resolved and verify" that chains validation, atomic save, and P4 resolve automatically',
        "Clickable conflict badge on Pending CL headers: clicking the red `!` badge on a pending changelist header now directly opens the Resolve dialog for all unresolved files in that changelist",
        "Adaptive height allocation on the Pending page: when vertical viewport space is available, the active changelist's opened and shelved file tables automatically expand to fill the remaining height",
        "Shelved file counts in Pending and Change Details: pending changelist headers, the Shelved Files section header, and the Change Details dialog now display the exact shelved file count (for example `63 files · 63 shelved files` and `Shelved Files (63)`)",
        "Auto-close dialogs on completion and refresh file status immediately: Resolve, Shelve, Unshelve, Submit Entire CL, Stream Switch, and History Undo now close automatically once execution succeeds, and resolving conflicts clears the red `!` badge in Pending immediately while invalidating backend pending page caches",
        "Suppressed superseded query cancellation errors: cancelling an in-flight background snapshot query no longer flashes `CancelledError` or `AbortError` banners",
        "UI and theme polish: improved light-mode custom background pastel lifting, refined pill scrollbars with transparent tracks, and polished the resource sidebar collapse handle",
      ],
    },
  },
  {
    version: "0.1.17",
    date: "2026-12-21",
    notes: {
      zh: [
        "应用内三栏手工合并编辑器与独立合并窗口：在解决冲突（Resolve）对话框中新增应用内三栏（Base / Theirs / Yours）与底部合并结果预览的手工合并视图，支持弹出独立窗口、块级采纳（Theirs / Yours / 双侧顺序组合）、行内差异与语法高亮、长公共区块默认折叠、空白忽略模式切换，以及继续打开外部 P4Merge",
        "文件与目录右键菜单新增快捷操作：接入「对账…」（`p4 reconcile -e -a -d`）、「从工作区移除…」（`p4 sync #none`）、目录递归「还原未修改文件」以及「在此目录打开命令行」",
        "历史、修订图与预览新增快捷动作：修订图节点与已提交 CL 文件列表支持「查看此修订」「与上一修订比较」「与工作副本比较」「获取此修订…」，修订图空白区支持「修订图适应视图」，图片预览支持「图片另存为…」，Diff 侧支持在工作区/Depot 定位与打开精确版本",
        "通用表格列排序：文件列表、Workspace 列表、Streams 列表、已提交 CL 与文件子表支持点击表头或右键表头进行升序、降序与清除排序",
        "全面精简操作确认弹窗：删除/重命名工作区、重命名/移动文件、历史 Undo、提交整个 CL、切换 Stream、分支映射维护、取消搁置（Unshelve）、搁置（Shelve）与手工合并保存均改为自动预检或点击确认一步完成，移除多步预检按钮与冗余复选框，并修复删除工作区标题占位符显示问题",
        "修复拉取最新（Get Latest）预检：已处于当前工作区打开（opened）状态的文件不再被误判为「未签出却可写的本地文件」阻断",
        "内部：拆分手工合并纯数据模型与行级语法高亮缓存，修复 `p4 merge3` 大文件管道读取与跨窗口刷新广播，优化后端 `fstat` 状态快照解析内存分配与排序开销，并清理 6 处前端硬编码中文基线",
      ],
      en: [
        "In-app three-way manual merge editor and detached merge window: the Resolve dialog now includes an in-app three-pane (Base / Theirs / Yours) plus merged-result editor with pop-out window support, per-chunk adoption (Theirs / Yours / both orders), intra-line diff and syntax highlighting, folded unchanged blocks, whitespace-mode switching, alongside launching external P4Merge",
        "New file and folder context-menu actions: wired Reconcile (`p4 reconcile -e -a -d`), Remove from workspace (`p4 sync #none`), recursive Revert unchanged files, and Open terminal here",
        "New shortcuts in History, Revision Graph, Diff, and Preview: revision graph nodes and submitted CL files now offer View this revision, Compare with previous revision, Compare with working copy, and Get this revision; the revision graph offers Fit to view; image preview offers Save image as; and Diff panes offer Locate in workspace/depot and Open exact revision",
        "Shared table column sorting: Files, Workspaces, Streams, Submitted changelists, and revision file tables now support clicking or right-clicking column headers to sort ascending, descending, or clear sorting",
        "Streamlined confirmation dialogs across the app: Delete/Rename Workspace, Rename/Move File, History Undo, Submit Entire CL, Stream Switch, Branch Mapping Mutation, Unshelve, Shelve, and Manual Merge Save now run preflight automatically or complete in one confirmation click without redundant preflight buttons or checkboxes, and fixed the uninterpolated title placeholder in Delete Workspace",
        "Fixed Get Latest preflight so files already opened in the active workspace are no longer flagged as unopened writable local files",
        "Internal: extracted the manual-merge pure model and line-level syntax highlight cache, fixed large-file pipe draining in `p4 merge3` and cross-window refresh broadcasting, reduced allocations and sorting overhead in backend `fstat` status snapshot parsing, and eliminated 6 hardcoded Chinese baseline entries",
      ],
    },
  },
  {
    version: "0.1.16",
    date: "2026-12-16",
    notes: {
      zh: [
        "新增搁置文件比较：在待提交页、Shelf 详情页或变更详情弹窗中选中搁置文件后，可通过工具栏、快捷键或右键菜单，直接与已同步版本（have）或本地工作副本（workspace）进行 Diff 比较，包括仅存在于 Shelf 上的修改、新增与删除文件",
        "修复 Submitted、周报与 CI 来源追溯的跨时区日期边界：将查询起止时间统一转为 UTC 绝对时刻，生成 P4 候选日期范围时向两侧各放宽 14 小时以覆盖任意服务器时区与夏令时，并按返回的 Unix 时间戳精确过滤 `[from, to]`（含翻页），不再漏查或误带范围外提交",
        "周报查询不再额外前后放宽 48 小时，只传递实际时间区间，避免范围外提交占用扫描与分页上限",
        "修复「还原未修改文件」（`p4 revert -a`）对新增、删除、移动、分支、集成等保留打开状态文件的识别，不再误报结果未确认",
        "大资产（超过 16 MiB，如 .unity / .fbx）的保留状态改用文件大小、修改时间和 64 KiB 头部哈希采样校验，避免被误判为未知",
        "外部自定义提交工具正常退出后释放写操作占用租约，不再在操作记录里留下未决写锁",
        "`p4 ignores` 标记为只读；`No file(s) to resolve.` 等良性空结果 stderr 日志归为 Info，不再刷警告或错误",
      ],
      en: [
        "New shelf file comparison: selecting a shelved file on the Pending page, Shelf details page or Change details dialog now offers a Diff against the synced revision (have) or the local working copy (workspace) from the toolbar, shortcut or context menu, including edits, adds and deletes that exist only on the shelf",
        "Fixed cross-timezone date boundaries for Submitted queries, reports and CI trace: query bounds are normalized to UTC instants, the P4 candidate range is widened by 14 hours on each side to cover any server timezone and DST, and returned changelists are filtered strictly against the caller's `[from, to]` interval by their Unix timestamps, including subsequent pages",
        "Reports no longer send an extra 48-hour query margin, so out-of-range submissions no longer consume the scan and page limits",
        "Fixed Revert unchanged files (`p4 revert -a`) retention detection for files left open by add, delete, move, branch and integrate operations instead of reporting an unconfirmed result",
        "Retained state for large assets (over 16 MiB, such as .unity / .fbx) is verified with size, modification time and a bounded 64 KiB prefix hash instead of being treated as unknown",
        "A clean exit of an external custom submit tool now finishes its write-admission lease instead of leaving an unresolved fence in the operation journal",
        "`p4 ignores` is classified as read-only, and benign empty-result stderr such as `No file(s) to resolve.` is logged at Info level instead of raising warnings or errors",
      ],
    },
  },
  {
    version: "0.1.15",
    date: "2026-11-17",
    notes: {
      zh: [
        "服务器繁忙不再误判为断线：触发 Helix Core 命令并发上限时，状态栏显示「繁忙（并发上限）」并保持「可达」，只读查询自动重试两次（1 秒、3 秒退避），写操作不重试；繁忙输出只记为警告，不再弹诊断告警或刷红日志",
        "响应慢更早可见：单次超时或单次响应超过 800 毫秒即显示为「响应较慢」，不必等满 5 个样本；后台刷新失败记为警告",
        "修复 Diff 打开即「全部折叠」：WebView2 保留旧的表格行轨道会让所有行叠在同一条线上；现在每次渲染后按列内行数重建轨道，折叠策略不变",
        "右键菜单移除「更改文件类型…」（F01、F02、F07、C04、C05 五个对象）；「还原未修改文件」改为直接可点击的顶级命令",
        "右键菜单只列当前能用的动作：此前折叠在「更多操作（待接入）」里的 90 多项灰菜单不再出现，点开就是做不到的选项的日子结束了；重复或已明确不做的 17 项（例如「签出并用其他软件打开」「撤销已提交 CL」「导出日志」）已从菜单和验收清单里彻底删除",
        "搜索页新增右键菜单：搜索结果里的文件可以直接预览、看历史与修订图、比较版本、定位、复制各类路径，CL 结果可以打开详情、复制编号与描述、只刷新该类别；空白处可以复制查询条件、全选、清除选择和重新执行搜索。载荷证明不了的能力会说明原因而不是假装可用",
        "新增「比较这两个文件」：在文件列表选中两个已入库文件后右键或按差异按钮，直接并排比较两个文件的最新版本；不足两个或缺少 Depot 修订号时会说明原因而不是发出请求",
        "新增「比较所选修订」：文件历史页选中两个版本后，页面本身提供比较按钮（此前只能从右键菜单进入），在差异页也可以随时切换两侧的版本",
        "修复切工作区时界面闪一下并丢失键盘焦点：连接引导页在重新校验期间不再把整个应用拆掉重建",
        "修复待提交页失败被静默吞掉：搁置、移动、删除或刷新失败重新显示原因，不再只写进日志",
        "修复窄窗口下待提交卡片：390 像素宽时描述不再被压成零宽、「更多」菜单不再被裁到卡片外点不到",
        "修复窄窗口下 Diff 工具栏：上一个/下一个差异按钮不再被右侧控件遮住而点不到",
        "修复窗口最小化/最大化/关闭按钮被读屏软件读成孤立按钮，恢复「窗口控制」分组名称",
        "修复浏览器/演示模式里同一个文件第二次签出无声失败（Mock 返回缺少执行结果，前端误判为未确认）",
        "内部：浏览器自动化测试从 81 个中 45 个失败修复到全绿，并接入门禁（提交前跑冒烟子集，交付前跑全量）",
        "内部：Rust 侧六份各不相同的操作编号校验合并为一处；调用方传来的编号不合法时直接报错，不再静默换成新编号——此前那一次替换会让取消按钮打不中真正在跑的命令",
        "内部：缓存时效改为从统一策略表读取，修订与修订之间的 Diff 按内容寻址保留 30 分钟，不再提前 5 分钟被清掉",
      ],
      en: [
        "A busy server is no longer mistaken for a connection failure: when the Helix Core command-concurrency cap is hit, the status bar shows Busy (concurrency cap) while staying Reachable, read-only queries retry twice with backoff, write operations never retry, and busy output is logged as a warning instead of raising a diagnostic alert or painting the log red",
        "Slow responses show up sooner: a single timeout or one response above 800 ms already reads as slow without waiting for five samples; background refresh failures log as warnings",
        "Fixed the diff opening entirely folded: WebView2 kept the stale table row tracks so every row stacked on one line; the tracks are now rebuilt after each render while the folding policy stays the same",
        "Change filetype is removed from the context menu (F01, F02, F07, C04 and C05); Revert unchanged files is now a top-level command that runs directly",
        "The context menu now lists only what works right now: the ninety-odd grey entries that used to be folded into More actions (pending) no longer appear, so opening a menu no longer offers things that cannot run; seventeen duplicate or deliberately out-of-scope entries (such as Check out and open with, Undo this changelist and the log exports) are gone from both the menu and the acceptance inventory",
        "Search results have a context menu: a file result can be previewed, opened in history or the revision graph, compared, revealed and copied as any of its paths, a changelist result can open its details, copy its number and description or refresh just that category, and the empty area offers copying the query, selecting all, clearing the selection and running the search again. Anything the payload cannot prove says why instead of pretending to work",
        "New Compare these two files: select two deposited files in a file list and compare their latest versions side by side from the context menu or the diff command; the bar explains what is missing instead of sending a request when the pair is not comparable",
        "New Compare selected revisions: selecting two versions on the History page offers the comparison on the page itself (it used to be reachable only from the row menu), and the diff page lets either side be changed at any time",
        "Fixed the whole window flashing and losing keyboard focus when switching workspace: the connection gate no longer tears the application down while it re-verifies",
        "Fixed failures being swallowed on the Pending page: a failed shelf, move, delete or refresh shows its reason again instead of only going to the log",
        "Fixed Pending cards in narrow windows: at 390 pixels the description no longer collapses to zero width and the more-actions menu is no longer clipped outside the card",
        "Fixed the Diff toolbar in narrow windows: the previous/next change buttons are no longer covered by the controls beside them",
        "Fixed the minimize, maximize and close buttons reading as unrelated buttons to screen readers; the window-controls group name is back",
        "Fixed the second checkout of the same file failing silently in the browser and demo builds (the mock did not return an execution result, so the frontend treated it as unconfirmed)",
        "Internal: the browser suite went from 45 of 81 failing to green and is now part of the gate (a smoke slice before freeze, the full suite before delivery)",
        "Internal: six slightly different operation-id validators in the Rust backend are now one; an id that does not meet the rule is rejected instead of being quietly replaced with a fresh one, which used to make Cancel miss the command that was actually running",
        "Internal: cache lifetimes come from the shared policy table, so a revision-to-revision diff keeps its declared thirty minutes instead of being evicted after five",
      ],
    },
  },
  {
    version: "0.1.14",
    date: "2026-11-14",
    notes: {
      zh: [
        "同步改为一次确认：确认框打开即显示将影响的文件数与风险提示；获取最新（超过阈值）、获取指定版本与强制重新同步不再先展示服务器预览，确认后直接执行；执行中显示已处理文件数与百分比，每秒刷新已用时，可随时停止",
        "同步成功后对话框自动关闭；失败或取消时保留对话框并显示原因，可一键重试",
        "已提交 CL 支持整单拉取：展开的 CL 文件列表与 CL 详情新增「拉取到此 CL 版本…」，并提示之后的提交会被回退、该 CL 中删除的文件会从本地移除",
        "同步风险提示更明确：强制同步、按版本或按 CL 固定同步都会提示可能覆盖本地未提交修改",
        "Ctrl+G（macOS 上 Cmd+G）改为跳转到已提交 CL：打开已提交页并聚焦「转到 CL」输入框；Alt+L 仍聚焦地址栏，Diff 视图内 Ctrl+G 仍用于跳行",
        "右键菜单去重：本地目录与 Depot 目录菜单移除重复的「浏览此目录」，「在文件页中显示」保留为唯一入口",
        "操作结果判定更准：还原、撤销、重命名/移动与同步完成后补充核对服务器已打开文件列表，被还原的本地新增文件、被同步删除的文件、刚移动的文件不再误报「结果未确认」，也不再挡住下一次写操作",
        "同步部分完成时按真实结果上报：p4 因文件已打开或需要 resolve 跳过时显示「部分完成」并提示先 resolve 或还原，不再整体报失败；revert -a 有意保留的文件标注为「已保留」",
        "内部：同步确认契约新增 skipPreflight（风险确认 + 计数预览），host 与 mock 对齐；新增本地化文案与测试",
      ],
      en: [
        "Sync now asks for confirmation once: the confirmation shows the affected file count and risk notices as it opens; Get Latest above the threshold, Get Revision and force re-sync no longer show a server preview first, and a running sync shows the processed file count and percentage, ticks elapsed time every second, and can be stopped",
        "The sync dialog closes itself on success; failures and cancellations keep it open with the reason and a Retry button",
        "Submitted changelists can be fetched as a whole: an expanded CL's file list and the CL details dialog offer Get this CL revision…, warning that later submissions are reverted and files deleted in that CL are removed locally",
        "Clearer sync risk notices: force sync and revision- or CL-pinned sync warn that local uncommitted changes may be overwritten",
        "Ctrl+G (Cmd+G on macOS) now jumps to Submitted CL, opening the Submitted page and focusing the Go to CL field; Alt+L still focuses the address bar and Ctrl+G inside the Diff view still jumps to a line",
        "Context menu cleanup: the duplicate Browse folder entry is gone from the local and Depot directory menus; Show in Files remains the single entry",
        "Post-action verification is more accurate: revert, undo, rename/move and sync cross-check the server's opened-file list, so a reverted locally added file, a file the sync removed, or a freshly moved pending file no longer reports unconfirmed or blocks the next action",
        "Partially completed syncs are reported as such: when p4 skips files that are already opened or need a resolve, the result is partial with a resolve-or-revert hint instead of a failure; files that revert -a deliberately keeps open are reported as retained",
        "Internal: the sync confirmation contract gains skipPreflight (risk confirmation plus a counting preview) across host and mock, with new localized strings and tests",
      ],
    },
  },
  {
    version: "0.1.13",
    date: "2026-11-10",
    notes: {
      zh: [
        "获取最新显示真实进度：预览文件数随确认下传，任务面板显示「x/y」与「已处理 N 个文件」，并每秒刷新「已用时」",
        "任务面板的进度条可从计数推导百分比；没有可用总数时保持不确定态，不再显示假的 0%",
        "取消、超时或启动失败的任务立即从任务面板消失，不再残留",
        "设置 → 更新新增「查看更新日志」，内置 0.1.7–0.1.12 中英文发布记录",
        "新增「打开产品主页 / 打开使用文档」，链接经 host 白名单校验，被拒绝时原地提示",
        "双击工作区或待提交文件可用系统默认程序打开；仅 depot / 搁置 / 本地不存在时回退应用内预览",
        "修复 Windows 长路径前缀（\\\\?\\）泄漏到 p4 参数、已保存连接、界面标签、剪贴板和外部工具的问题；旧连接配置加载时自动修正",
        "修复设置页左侧导航滚动后不再吸顶",
        "切换标签页后恢复原来的滚动位置",
        "同步与列表更稳健：工作区根不再被 p4 where 预检误挡，目录列表的 resolve 预检超时会降级而不是整页失败",
        "内部：产品页 / Wiki 地址改为单一清单（前端与 host 共用同一文件），发布说明支持中英双语并新增校验门禁",
      ],
      en: [
        "Get Latest shows real progress: the previewed file count travels with the confirmation, the task panel shows x/y and the processed-file count, and the elapsed time ticks every second",
        "The task panel's progress bar derives a percentage from countable work; without a usable total it stays indeterminate instead of showing a fake 0%",
        "Cancelled, timed-out or failed-to-start tasks leave the task panel immediately instead of lingering",
        "Settings → Updates now includes a bundled changelog with 0.1.7–0.1.12 in Chinese and English",
        "New Open product page / Open wiki actions; links go through the host allowlist and a rejected open is reported inline",
        "Double-clicking a workspace or pending file opens it with the OS default app; depot-only, shelved or missing files fall back to the in-app preview",
        "Fixed Windows long-path prefixes leaking into p4 arguments, saved connections, UI labels, the clipboard and external tools; legacy connection profiles are corrected on load",
        "Fixed the settings navigation not staying sticky after scrolling",
        "Switching tabs restores the previous scroll position",
        "Sync and listings are more robust: the workspace root is no longer blocked by the p4 where preflight, and a directory-listing resolve timeout degrades instead of failing the page",
        "Internal: product/wiki URLs come from one shared manifest used by both the renderer and the host, and release notes are bilingual with a validation gate",
      ],
    },
  },
  {
    version: "0.1.12",
    date: "2026-11-07",
    notes: {
      zh: [
        "搜索页：结果类别从 7 类收敛为 6 类（移除 Job），改为点搜索或回车才查询，输入时不再自动触发",
        "搜索页去掉「搜索内容 / 搜索类别」标题与分割线，上下排列更紧凑；结果区铺满可用高度",
        "搜索页移除顶部信息条与模拟 / 实时徽标",
        "修复页面标题与活动栏显示本地化 key（例如 shell.search）而不是译文的问题",
        "工作区切换失败后自动重同步运行时状态，界面不再停留在旧工作区",
        "主机侧确认票据清理改为异步等待，不再阻塞异步运行时线程",
        "终端命令的 operationId 回显契约钉住；取消按钮连点只发一次取消",
        "桌面图标与标题栏品牌标更新为新的 P4 标识",
        "内部重构：9 个页面迁移到统一操作会话模型；样式收敛与字号 / 颜色 token 化；新增 IPC 接口面静态校验与分页 / 取消回归测试",
      ],
      en: [
        "Search: result categories reduced from seven to six (Job removed); queries run only on Search or Enter instead of on every keystroke",
        "Search: removed the Search content / Search categories heading and its divider, tightened the vertical layout, and let the results fill the available height",
        "Search: removed the top info strip and the simulated / live badges",
        "Fixed page titles and the activity bar showing localization keys (for example shell.search) instead of translated text",
        "Resynchronizes the runtime state after a failed workspace switch, so the UI no longer stays on the old workspace",
        "Host-side confirmation ticket cleanup now waits asynchronously instead of blocking an async runtime thread",
        "Pinned the terminal command's operationId echo contract; repeated clicks on Cancel now send one cancellation",
        "Desktop icon and titlebar brand mark updated to the new P4 identity",
        "Internal refactor: nine pages moved to the shared operation-session model; style consolidation with tokenized type scale and colors; added a static IPC surface check plus paging and cancellation regression tests",
      ],
    },
  },
  {
    version: "0.1.11",
    date: "2026-11-04",
    notes: {
      zh: [
        "文件预览支持 CSV/TSV 与 XLSX/XLSM 表格：可拖列宽、粘性表头、自定义冻结表头行数、表格右键菜单；中文 GBK 编码与多工作表切换；超大文件截断并提示原因",
        "CL 详情支持待提交 / 搁置 CL：显示真实状态徽标、只列 shelved 文件，并可「Unshelve 到新 CL…」",
        "Resolve 支持重新解决：已解决（未提交）文件显示「已解决」，可用 p4 resolve -f 基于上次结果再解",
        "Diff 默认折叠未改动上下文，同时保留每个改动块 3 行上下文；可一键「展开全部」",
        "获取最新改为「先预览再执行」：默认先跑 p4 sync -n，受影响文件超过阈值（设置里可调，默认 100）才弹确认对话框",
        "工具栏操作超时后自动解除忙碌并提示「结果未知，请刷新核对」，不再永久卡死",
        "修复待提交 CL「还原全部」后列表不刷新",
        "同步失败会显示真实 P4 原因（含 p4 where 预检），不再静默报成功",
        "操作日志超长时保留头尾，P4 报错末行不再被截断",
        "本地已修改文件允许签出 / Diff / 历史，获取最新时提示先签出或还原",
      ],
      en: [
        "File preview supports CSV/TSV and XLSX/XLSM tables: draggable column widths, sticky header, configurable frozen header rows, table context menu; GBK encoding and multi-sheet switching; oversized files truncate with the reason shown",
        "Changelist details now cover pending and shelved changelists: real status badges, shelved-only file lists, and an Unshelve to new CL action",
        "Resolve can re-resolve: already-resolved (unsubmitted) files show as resolved and can be re-resolved from the previous result with p4 resolve -f",
        "Diff folds unchanged context by default while keeping three context lines per hunk, with a one-click Expand all",
        "Get Latest now previews first: it runs p4 sync -n and only asks for confirmation when the affected file count exceeds the configurable threshold (default 100)",
        "A timed-out toolbar operation now clears the busy state and reports that the result is unknown, asking to refresh and verify, instead of hanging forever",
        "Fixed the pending changelist list not refreshing after Revert all",
        "A failed sync shows the real P4 reason (including the p4 where preflight) instead of silently reporting success",
        "Very long operation logs keep the head and tail, so the last line of a P4 error is no longer cut off",
        "Locally modified files can be checked out, diffed and have their history opened; Get Latest suggests checking out or reverting first",
      ],
    },
  },
  {
    version: "0.1.10",
    date: "2026-11-01",
    notes: {
      zh: [
        "Resolve 对话框重做：Base / 来源 / 目标 / 合并卡片，P4 原生 Diff chunks 统计，冲突块与自动合并判断，P4Merge 外部合并",
        "Diff / 合并工具与文件列表相关交互更新",
      ],
      en: [
        "Resolve dialog rebuilt: Base / source / target / merged cards, P4-native diff chunk statistics, conflict-block and auto-merge detection, and external merging with P4Merge",
        "Diff / merge tool and file-list interaction updates",
      ],
    },
  },
  {
    version: "0.1.9",
    date: "2026-10-30",
    notes: {
      zh: [
        "标签页 session：首次启动只自动打开「待提交」，之后恢复上次关闭前的标签页与激活页",
        "设置改版：单列布局 + 模块折叠 + 侧边导航；背景色可选并带动标题栏 / 工具栏 / 侧栏 / 状态栏同色系层次",
        "标题栏显示版本号",
        "P4 可执行文件 / 自定义提交工具支持文件选择按钮",
        "CL 详情文件表复用可拖列宽表格 + 独立文件名称列",
        "日志：被取消的操作显示「已取消」，不再误报 error",
        "修复 Submitted 时间筛选早 8 小时",
      ],
      en: [
        "Tab sessions: a fresh start opens Pending only; afterwards the tabs and active page from the last close are restored",
        "Settings redesign: single column with collapsible modules and side navigation; the optional background color drives matching shades across titlebar, toolbar, sidebar and status bar",
        "Titlebar shows the version number",
        "File pickers for the P4 executable and the custom submit tool",
        "Changelist detail files reuse the resizable table with a dedicated file-name column",
        "Logs: cancelled operations show as cancelled instead of a false error",
        "Fixed the Submitted time filter being eight hours early",
      ],
    },
  },
  {
    version: "0.1.8",
    notes: {
      zh: [
        "快捷键系统：P4V 键位映射、命令面板、设置里可改键 + 冲突检测 + 重启生效",
        "设置支持自定义背景色（深浅主题下保持可读）",
        "文件状态图标颜色语义统一，正常 checkout 显示绿色",
        "修复已解决冲突的 CL 被「未确认移动」永久阻止提交",
        "更新校验失败时的提示文案改为中性说明，不再误报为安装阶段失败",
      ],
      en: [
        "Keyboard shortcuts: P4V key map, command palette, rebindable in Settings with conflict detection, applied on restart",
        "Custom background color in Settings, readable in both light and dark themes",
        "Unified file-state icon colors; a normal checkout is green",
        "Fixed a changelist with resolved conflicts being permanently blocked by an unconfirmed move",
        "Update verification failures now use neutral wording instead of claiming the install stage failed",
      ],
    },
  },
  {
    version: "0.1.7",
    notes: {
      zh: [
        "首个自动更新版本：标题栏「有新版本」提示 → 下载 → 确认安装并重启（此版本需要手动安装一次）",
        "连接设置引导页可拖动、补窗口控件",
        "CL 描述 UTF-8 字符集",
        "自定义提交支持不同 CL 并发（同一 CL 独占）",
        "操作失败统一 toast",
      ],
      en: [
        "First auto-update release: titlebar update-available prompt, download, then confirm install and restart (this version still needs one manual install)",
        "Draggable connection-setup guide with window controls",
        "Changelist descriptions use UTF-8",
        "Custom submit allows different changelists concurrently (the same changelist stays exclusive)",
        "A uniform toast for failed operations",
      ],
    },
  },
];

function parts(version: string): number[] {
  return version
    .split(".")
    .map((part) => Number.parseInt(part, 10))
    .map((part) => (Number.isFinite(part) ? part : 0));
}

/** Newest semantic version first, regardless of the source array's order. */
export function releasesNewestFirst(
  releases: readonly ChangelogRelease[] = CHANGELOG,
): ChangelogRelease[] {
  return [...releases].sort((left, right) => {
    const a = parts(left.version);
    const b = parts(right.version);
    const length = Math.max(a.length, b.length);
    for (let index = 0; index < length; index += 1) {
      const difference = (b[index] ?? 0) - (a[index] ?? 0);
      if (difference !== 0) return difference;
    }
    return 0;
  });
}

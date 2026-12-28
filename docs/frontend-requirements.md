# Tether 前端（GUI）需求文档

> 组件：`tether.exe`，Tauri 2 + TypeScript + xterm.js + CodeMirror 6（`src/` + `src-tauri/`）
> 相关文档：[后台服务 daemon](daemon-requirements.md) · [管理服务器 hub](https://github.com/tongxin-77/tether-hub/blob/main/docs/requirements.md) · [使用说明](usage.md) · [路线与设计](roadmap.md) · [索引](README.md)
>
> 各功能的行为以 [usage.md](usage.md) 为准，本文只记职责边界、模块分布、非功能约束、接口与待定项。

## 1. 背景与目标

Tether 是面向个人的 Windows 多会话终端，为同时运行多个 Claude Code 等 Agent 会话而做，也可运行任意 shell。会话由常驻后台进程 `tetherd` 持有，GUI 只是**查看器**：关闭窗口不结束会话，需要时（如点击系统通知）再被唤起。后续方向见 [roadmap.md](roadmap.md)。

目标：

- 在一个窗口内管理多个本地 / SSH 远程会话，按工作区分组，切换、重命名、关闭直观。
- 终端体验接近 Windows Terminal（颜色、复制粘贴），对 Claude Code 有一等支持（状态、通知、命令补全、图片粘贴、恢复对话、MCP）。
- 看住 Agent 的改动：文件树 git 标注、变更面板与 diff 标签、编辑器、工作区搜索。
- 资源占用可控：GUI 不常驻也不影响会话；外观效果不以大量内存为代价。
- 尽量少让用户维护配置：连接、新建会话时除必要输入外不额外询问。

## 2. 范围 / 非目标

**非目标**：

- 不持有任何会话状态或 PTY（全部在 daemon）；不直接读写 `config.json`、`~/.ssh/*`、凭据管理器、`~/.claude/settings.json`、`.claude.json`（均经 daemon）。例外：「恢复 Claude 对话」由 `src-tauri` 只读 `~/.claude/projects`。
- 不做通用 IDE（见 [roadmap §5](roadmap.md#5-已做决定)）。
- 用默认程序打开的远程文件编辑后不回传（应用内编辑器保存可写回远程）；不做传输取消（见待定项）。
- 不引入 React 等 UI 框架。
- 非 Windows 平台。

## 3. 模块分布

| 区域 | 主要源码 | 用法 |
|------|----------|------|
| 进程、单实例、命令行新建会话、剪贴板文件读取 | `src-tauri/src/lib.rs` | [命令行新建会话](usage.md#命令行新建会话) |
| 与 daemon 的消息类型 | `src/protocol.ts`（对应 `proto/src/lib.rs`） | — |
| 侧栏会话列表、工作区分组、拖出独立窗口 | `src/components/sessions.ts`、`src/workspace.ts` | [会话列表](usage.md#会话列表) |
| 终端、复制粘贴、表格单元格选择、文件链接、命令补全 | `src/components/terminal.ts`、`src/term-keys.ts`、`src/table-select.ts`、`src/file-links.ts`、`src/claude-complete.ts` | [复制粘贴](usage.md#复制粘贴)、[claude 命令补全](usage.md#claude-命令补全) |
| 卡片头、分支菜单、提交历史 | `src/components/card-head.ts`、`src/git-panel.ts` | — |
| 标签页、编辑器、Markdown 预览、diff | `src/preview.ts`、`src/editor.ts`、`src/markdown.ts`、`src/diff-view.ts`、`src/syntax.ts` | [文件树](usage.md#文件树) |
| 文件树、git 标注 | `src/files.ts`、`src/file-changes.ts`、`src/file-icon.ts` | [文件树](usage.md#文件树) |
| 变更面板 | `src/components/changes.ts`、`src/changes-refresher.ts`、`src/git-source.ts` | [文件树 · 变更 diff](usage.md#文件树) |
| 工作区搜索 | `src/components/goto-file.ts`、`src/components/find-in-files.ts`、`src/search-client.ts` | [工作区搜索](usage.md#工作区搜索) |
| 设置、主机、hub、更新 | `src/components/settings.ts`、`src/hub.ts`、`src/updater.ts` | [设置](usage.md#设置)、[连接管理服务器](usage.md#连接管理服务器)、[更新](usage.md#更新) |
| SSH 交互提示 | `src/prompt.ts` | [SSH 远程会话](usage.md#ssh-远程会话) |
| 主机信息状态条 | `src/host-info.ts` | [主机信息](usage.md#主机信息) |
| 主题、透明度、多语言 | `src/themes.ts`、`src/theme-utils.ts`、`src/i18n.ts`、`src/locales/` | [外观](usage.md#外观) |

**已知限制**：Windows PowerShell 5.1 自带 PSReadLine 2.0 不支持 bracketed paste，多行粘贴会逐行执行；`claude` 补全只识别光标所在物理行，命令折行后不再识别。

## 4. 非功能需求

### 4.1 性能与资源预算（release 实测）

| 指标 | 预算 / 实测 |
|------|-------------|
| GUI 私有内存 | 基线约 160–175 MB（WebView2 主导），3 个会话约 194 MB |
| 空闲 CPU | < 0.5% |
| 窗口透明开销 | 半透明与不透明内存基本持平；除毛玻璃主题外不使用 `backdrop-filter`（约 +95 MB） |
| 语言包 | 按需加载，不增大首屏 chunk |
| 后台标签 | 不可见的文档 / diff 标签释放渲染内容 |

### 4.2 安全

- Markdown 输出必须经 DOMPurify 净化，且不加载任何图片（防跟踪 / 外联）。
- 外链仅允许 http(s)，由 daemon 校验后用默认浏览器打开。
- 不启用 Tauri asset 协议。
- 密码只在提示弹窗或主机编辑框中经管道一次性传给 daemon，GUI 不持久化、不回显。

### 4.3 兼容性

- Windows 10/11 x64，依赖 WebView2。
- 界面字体 Nunito、等宽字体 JetBrains Mono（经 @fontsource 随包内置，许可证见 [licenses/](licenses/)），回退 Cascadia Mono / Consolas / 微软雅黑。
- 更新时只替换 GUI、旧 daemon 继续运行，新 GUI 须兼容上一版 daemon；版本策略见 [daemon §4](daemon-requirements.md#4-接口gui--daemon-管道协议)。

## 5. 接口

- **GUI ↔ daemon**：命名管道 `\\.\pipe\tetherd-<用户名>`（dev：`tetherd-dev-<用户名>`），换行分隔 JSON，终端数据 base64。消息定义见 [daemon §4](daemon-requirements.md#4-接口gui--daemon-管道协议)。
- **daemon 同时只服务一个 GUI 连接**：新 GUI 连接顶替旧连接。独立窗口共用主窗口建立的这一条连接，daemon 消息广播给所有窗口，各窗口按会话 id 过滤。
- **MCP**：GUI 把各会话的编辑器状态以 `EditorContext` 上报给 daemon（防抖 300 ms），供 `get_editor_context` 使用；`open_in_editor` 由 daemon 推送 `OpenInEditor` 给 GUI。GUI 不直接对外暴露接口。
- **hub 连接**：设置中的「管理服务器」分组只编辑设置与显示状态，连接由 daemon 发起，见 [daemon §3.7](daemon-requirements.md#37-hub-客户端第二阶段)。
- **hub 接管提示**：`SessionInfo.takenOver` 为真时侧栏显示「hub 接管中」标签，当前会话被接管时终端上方显示提示条与「收回」按钮（发 `HubReclaim`）；协议见 [hub §3.3](https://github.com/tongxin-77/tether-hub/blob/main/docs/requirements.md#33-远程接管)。

## 6. 待定项

1. 重连后只恢复当前屏（daemon 的历史缓冲只发给 hub），是否在 GUI 重连时也带历史（见 [roadmap §3.2](roadmap.md#32-提问导航)）。
2. 传输不支持取消，大文件传输期间无法中止。
3. 用默认程序打开的远程文件编辑后不回传，是否需要“监视并上传”。
4. `claude` 补全为静态列表（对应 Claude Code 2.1.322），版本升级需手动同步。
5. 按会话禁止接管（hub H-3.4 待定项）未实现，目前只有按机器的开关。
6. 以下尚缺真实环境验证：命令行新建会话、远程符号链接展开、资源管理器复制文件后在文件树粘贴（CF_HDROP）、hub 设置分组与接管提示、主机指纹不一致时拒绝连接。
7. 4.1 的内存数据未随编辑器、语言包等后续功能复测。

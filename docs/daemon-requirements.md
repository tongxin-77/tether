# Tether 后台服务（daemon）需求文档

> 组件：`tetherd.exe`（`daemon/`）+ 共享协议 crate（`proto/`）
> 相关文档：[前端 GUI](frontend-requirements.md) · [管理服务器 hub](https://github.com/tongxin-77/tether-hub/blob/main/docs/requirements.md) · [使用说明](usage.md) · [路线与设计](roadmap.md) · [索引](README.md)

## 1. 背景与目标

`tetherd` 是按用户常驻的无窗口后台进程，持有该用户全部终端会话（本地 ConPTY 与 SSH channel）及其状态、vt100 屏幕。它**不是 Windows 服务**：登录自启（HKCU Run），以当前用户身份运行。GUI 只是查看器，关闭 GUI 不结束会话；需要时 daemon 唤起 GUI（如点击通知）。

目标：

- 会话生命周期与 GUI 解耦，GUI 随时接入 / 断开都能恢复画面。
- 空闲近乎零开销（内存约 1 MB 级、CPU 0%）。
- 集中承担所有敏感操作：配置、SSH 认证与凭据、known_hosts、文件系统、Claude Code settings / MCP 注册修改、系统通知。
- 第二阶段作为 hub 的客户端，上报会话并支持远程接管。

## 2. 范围 / 非目标

**范围**：管道服务、本地 / 远程会话、屏幕快照、通知检测与 toast、配置 / 最近关闭 / 未关闭会话持久化、SSH（认证 / 指纹 / 连接复用 / SFTP）、文件操作与传输、Claude Code hook 集成、MCP 服务、工作区搜索、git 查询、主机信息与内存采样、安装注册（自启 + AUMID）。

**非目标**：

- 不做 Windows Service / 多用户共享；每个用户一个 daemon。
- 不接受网络入站连接（只监听本机命名管道，含 MCP 用的 `-mcp` 管道；hub 连接为出站）。
- 不写 `~/.ssh/config`；不在未经用户点击的情况下修改 `~/.claude/settings.json`。
- 不自动启动 `claude`。
- 不保证跨版本协议兼容（GUI 与 daemon 同包发布）。

## 3. 功能需求

### 3.1 进程、管道与安装

| 编号 | 需求 | 验收标准 | 状态 |
|------|------|----------|------|
| D-1.1 | 监听 `\\.\pipe\tetherd-<用户名>`，以 first-instance 方式保证同用户只有一个 daemon，重复启动即退出 | 连续启动两次，第二个进程记录日志后退出 | 已实现 |
| D-1.2 | 同时只服务一个 GUI：新 GUI 连接顶替旧连接；首条消息为 `ClaudeEvent` 的连接视为 hook 一次性连接，处理后断开，不影响 GUI | hook 触发期间 GUI 不掉线 | 已实现 |
| D-1.3 | dev 隔离：debug 构建管道 `tetherd-dev-<用户名>`，数据目录 `%APPDATA%\tether-dev`、日志 `%LOCALAPPDATA%\tether-dev` | dev 与安装版 daemon 并存 | 已实现 |
| D-1.4 | `--install` 写 HKCU Run 自启并注册 AUMID `com.tether.app`（DisplayName “Tether”）；`--uninstall` 删除；结果写日志 | 安装后重新登录 daemon 自动运行；toast 来源显示 “Tether” | 已实现 |
| D-1.5 | 未注册 AUMID 时 toast 回退 PowerShell AUMID | 未 install 时仍能弹通知（来源显示 Windows PowerShell） | 已实现 |
| D-1.6 | 点击通知时 GUI 未运行则拉起同目录 `tether.exe --session <id>` | GUI 关闭状态下点击 toast，窗口打开并定位会话 | 已实现 |
| D-1.7 | 日志追加到 `%LOCALAPPDATA%\tether\daemon.log` | 启动、连接、错误均有记录 | 已实现 |
| D-1.8 | 打包：`scripts/tauri.mjs` 在 build 时编译 release daemon 并作为 sidecar 打入单个 NSIS 安装包（当前用户安装）；安装 / 升级只结束 `tether.exe`，把运行中的 `tetherd.exe` 改名为 `tetherd.old*.exe` 让出文件名（改名失败才结束 daemon），安装后 `--install`；卸载前结束两者并 `--uninstall` | 安装包约 3 MB，安装后 `tether.exe` 与 `tetherd.exe` 同目录；升级时会话不中断 | 已实现未实测 |
| D-1.9 | 版本握手：GUI 连接后首条消息 `Hello { version, proto }`，daemon 回 `Hello`（自身版本与 `PROTO_VERSION`）；0.1.0 daemon 不回复，GUI 1 秒超时后按旧版处理 | 版本不一致时 GUI 显示“后台进程为旧版本”提示条 | 已实现未实测 |
| D-1.10 | `Shutdown`：保存 sessions.json 后退出；GUI 重连时拉起新 `tetherd.exe` 并恢复会话。旧版 daemon 不支持时 GUI 按管道服务端进程 id 结束它 | “重启后台”后会话在原目录重开、Claude 对话 resume、SSH 重连 | 已实现未实测 |
| D-1.11 | 新 daemon 启动时删除同目录 `tetherd.old*.exe`；写入 Run 键与 Claude hooks 的路径一律为 `tetherd.exe`（不记旧文件名） | 重启后台后旧文件被清理 | 已实现未实测 |

### 3.2 会话

| 编号 | 需求 | 验收标准 | 状态 |
|------|------|----------|------|
| D-2.1 | 本地会话经 ConPTY 启动配置的 shell；环境变量 `TERM=xterm-256color`、`COLORTERM=truecolor`、`TETHER_SESSION`、`TETHER_PIPE` | 会话中 `echo $env:COLORTERM` 为 truecolor | 已实现 |
| D-2.2 | shell 配置：默认 `auto`——每次新建会话时现场探测，PowerShell 7 优先（PATH 中 `pwsh.exe` 或 `%ProgramFiles%\PowerShell\7\pwsh.exe`），否则 `powershell.exe -NoLogo`；显式配置原样尊重；命令行按空白拆分、支持双引号包裹 | 装好 pwsh 后不重启 daemon，新会话即用 pwsh | 已实现 |
| D-2.3 | 可选 shell 现场探测：自动 / Windows PowerShell / PowerShell 7 / cmd / Git Bash / WSL，存在才列出 | 未装 Git 时列表无 Git Bash | 已实现 |
| D-2.4 | `Create` 可携带一次性 `command`（仅本地），用于 winget 安装 PowerShell 7 | 安装会话运行 winget 且不改配置 | 已实现 |
| D-2.5 | 每会话维护 vt100 屏幕；GUI `Attach` 时先回快照再持续推送输出 | 关闭 GUI 期间的输出在重开后可见（当前屏） | 已实现 |
| D-2.6 | 无 GUI attach 时由 daemon 代答 `ESC[6n`（CPR），有 GUI 时交给 xterm 回答，避免重复 | 无 GUI 时启动 PowerShell 不卡住 | 已实现 |
| D-2.7 | 子进程 / channel 结束标记 exited，保留到用户关闭；会话元信息含 name、cwd、command、status、startedAt、lastActivityAt、host、claude | 退出的会话仍在列表中显示 exited | 已实现 |
| D-2.8 | 最近关闭：用户关闭会话时记录目标（本地目录 / 远程 hostId + 绝对路径），最多 10 条、按目标去重、最新在前，持久化 `recent.json`，可删除单条 | 重启 daemon 后最近关闭仍在 | 已实现 |

### 3.3 通知

| 编号 | 需求 | 验收标准 | 状态 |
|------|------|----------|------|
| D-3.1 | 检测 OSC 9（忽略 `9;4` 任务栏进度）与独立 BEL（区分 OSC 终止符），200 ms 内合并、通知后 1 秒静默 | Claude Code 设 `iterm2_with_bell` 时一次完成只弹一条 | 已实现 |
| D-3.2 | GUI 未运行、窗口失焦或会话不在前台时弹 Windows toast，并把会话状态置 waiting | 前台激活会话不弹通知 | 已实现 |
| D-3.3 | 点击仍在屏幕上的 toast：GUI 已连接则发 `Activate`，否则拉起 GUI | 见 D-1.6 | 已实现 |
| D-3.4 | 提示音：toast 一律静音（未打包程序不能用自定义 toast 音频），toast 成功弹出且 `config.sound`（默认 true）开启时用 `PlaySoundW(SND_MEMORY \| SND_ASYNC \| SND_NODEFAULT)` 播放内嵌 WAV，1 秒内只响一次；`PlaySound` 消息（试听）不受开关影响；结果写日志“播放提示音” | 被抑制的通知不响；关闭后通知无声；旧配置默认开启 | 已实现 |

### 3.4 Claude Code 集成

| 编号 | 需求 | 验收标准 | 状态 |
|------|------|----------|------|
| D-4.1 | 仅在 GUI 发 `SetClaudeHooks` 时修改 settings.json（`CLAUDE_CONFIG_DIR` 或 `%USERPROFILE%\.claude`）：写前备份 `.tether-bak-<ms>`；合并到 9 个事件（SessionStart / UserPromptSubmit / UserPromptExpansion / Notification / Stop / StopFailure / SubagentStart / SubagentStop / SessionEnd）；只含部分事件时状态报 `outdated`，重新启用补齐；保留其它键与顺序；幂等；非法 JSON 拒绝修改 | 重复启用无重复条目；移除后只删 Tether 条目及因此变空的结构 | 已实现 |
| D-4.2 | `tetherd hook` CLI：从 stdin 读 hook JSON，按 `TETHER_SESSION` / `TETHER_PIPE` 一次性发给 daemon；无输出、退出码恒 0；读 stdin 最多 1 秒，连接管道最多约 3 秒（daemon 忙或 hook 进程启动慢时 1 秒常不够），daemon 不在时立即放弃；非 Tether 会话立即退出 | 在普通终端运行 claude 不受影响、不报错 | 已实现 |
| D-4.3 | 状态机：SessionStart→Idle、UserPromptSubmit→Thinking、Notification→Waiting（带消息）、Stop→Done，StopFailure（API 错误结束本轮，代替 Stop）→Idle 并以错误说明（`error_details`，缺失时 `last_assistant_message` / `error`）弹通知，SessionEnd / 会话退出清除；Waiting 时用户按键回到 Thinking，终端自动应答（焦点进出、鼠标上报、CPR、DA、DECRQM、OSC 颜色、DCS）不算作答；按键引起的状态变化写 daemon.log（`Claude 按键：…`）。侧栏有 Claude 状态时以其为准（Stop 带通知时会话 status 也为 waiting，不显示为确认） | GUI 显示思考中 / 等待确认 / 已完成 | 已实现 |
| D-4.4 | Notification 与 Stop 按 D-3.2 条件弹 toast（标题 `<会话名> · Claude`），`idle_prompt` 不重复通知 | 一次任务完成只弹一条“任务已完成” | 已实现 |
| D-4.5 | 去重：会话有 Claude 状态或 5 秒内收到过 hook 事件时，抑制其 OSC 9 / BEL 通知；远程会话（hook 回不到本机）仍以 OSC 9 / BEL 为准 | 启用集成后本地会话不出现双通知 | 已实现 |
| D-4.6 | 后台任务：Stop 时 `background_tasks` 中仍有未结束的任务（任何类型，不含 session_crons）→ Background（带计数，不通知），SubagentStop 按其 `background_tasks`（不含自身）刷新计数、不改状态，下一次无后台任务的 Stop 才 Done + 通知（旧版无该字段时 SubagentStop 计数减一、减到 0 转 Thinking）；忽略 `agent_type` 为空的内部代理；Stop 报 0 个时清空登记，旧版无该字段时按登记计数且 30 分钟过期；SessionStart / SessionEnd / 退出重置 | 后台子代理未结束时不显示已完成、不弹通知；漏掉 SubagentStop 不会永久卡住 | 已实现 |
| D-4.7 | Claude 异常退出（未触发 SessionEnd）：内存采样（每 5 秒，不依赖 GUI 连接；无 GUI 时只采有 Claude 状态的会话，没有则不做进程快照）顺带检查本地会话进程树中是否有 Claude 进程（`claude.exe`，或 `<配置目录>\sessions\<pid>.json` 存在的进程）；思考中之后 `sessions/<pid>.json` 变为 idle（同一对话、晚于思考开始）却没收到 Stop 时读对话文件末尾 64KB 判断本轮结局（先按 cwd 推导项目目录，找不到再按 id 搜各项目目录）：最后一条真实提示之后有 `[Request interrupted by user…]` 视为 Esc 中断回到空闲（优先）；有 system `stop_hook_summary` / `turn_duration` 视为 Stop hook 未送达，合成 Stop 走 hook 同一路径（已完成、通知、刷新标题，日志 `Thinking -> Done（…按 Stop 兜底）`）；都没有时 idle 未满 30 秒先不纠正，满后按中断处理；有 Claude 状态却连续两次不见即按 SessionEnd（reason other，保留 resume）清除状态，复位 vt100 的鼠标跟踪 / 备用缓冲 / 光标 / 焦点上报 / DECCKM（保留 bracketed paste），并发 `ResetModes` 让 GUI 复位 xterm（只写本地，不发给 pty）；SSH 会话不检测 | Claude 被强制结束后侧栏状态约 10 秒内消失，鼠标移动不再回显上报序列；Stop hook 丢失时约 5～10 秒内显示已完成并通知 | 已实现未实测 |

### 3.5 SSH 远程会话

| 编号 | 需求 | 验收标准 | 状态 |
|------|------|----------|------|
| D-5.1 | russh 实现；同一主机复用一条连接（keepalive 30 s），每会话一个 channel，最后一个会话关闭后断开 | 同主机开 3 个会话只有 1 条 TCP 连接 | 已实现 |
| D-5.2 | 连接时不额外询问（除必要的密码 / 口令 / 指纹）；远程 pty 为 `xterm-256color` 并设 `COLORTERM`；默认进 home，解析为绝对路径 | 点击主机即进入远程 shell | 已实现 |
| D-5.3 | 密钥认证顺序：`keyPath` → Windows OpenSSH ssh-agent → 未配置私钥时尝试 `id_ed25519` / `id_ecdsa` / `id_rsa`；私钥口令弹窗输入不保存 | 仅 agent 中有密钥时可登录 | 已实现未实测（ssh-agent 路径） |
| D-5.4 | 密钥全部失败后回退密码认证（与 OpenSSH 一致，便于只读导入的 ssh config 主机） | 密钥不匹配的主机弹出密码框 | 已实现 |
| D-5.5 | 密码：优先用凭据管理器中已保存的（服务名 `tether`，账户 `user@host:port`），失败删除并重新询问；勾选保存才写入；**绝不明文落盘** | config.json / 日志中无密码 | 已实现 |
| D-5.5a | 设置中保存密码：`SetHostPassword{hostId, password: Secret?}` 写入 / 清除凭据管理器（dev 服务名 `tether-dev`）；Config 回复带 `passwordSaved`（有密码的主机 id）；SetConfig 按 id 比对新旧合并主机列表，账户变化迁移（目标已有不覆盖）、主机删除则删密码，旧账户仍被其它主机使用时保留 | 改端口后凭据随之迁移；删除主机后凭据消失；config.json / 日志中无密码 | 已实现 |
| D-5.6 | 服务器只开 keyboard-interactive 时用同一密码回应单个密码提示 | 仅开 KI 的服务器可登录 | 已实现未实测 |
| D-5.7 | 主机来源：config.json `hosts` + 只读解析 `~/.ssh/config`（跳过通配模式，识别 HostName / User / Port / IdentityFile，id `ssh:<alias>`）；覆盖项整条替换，删除即恢复默认；未写 User 时默认 `root`；**永不写 `~/.ssh/config`** | 编辑 / 恢复默认后 `~/.ssh/config` 修改时间不变 | 已实现 |
| D-5.8 | 按 `~/.ssh/known_hosts` 校验（非 22 端口 `[host]:port`）：未知主机经 GUI 确认后追加；不一致**直接拒绝**，无“仍然继续” | 篡改记录后连接失败并报错 | 已实现 |
| D-5.9 | 需要交互但无 GUI 时连接直接失败；提示 2 分钟无响应视为取消 | 无 GUI 时连接密码主机立即报错 | 已实现 |

### 3.6 文件系统

| 编号 | 需求 | 验收标准 | 状态 |
|------|------|----------|------|
| D-6.1 | 以 sessionId 定位后端：本地磁盘或该会话连接上懒建、复用的 SFTP；同 reqId 回复 | 远程文件树不新增 SSH 连接 | 已实现 |
| D-6.2 | 列目录（目录在前、名称排序；本地空路径列盘符）、新建、重命名、递归删除（符号链接只删链接） | 各操作返回成功 / 错误信息 | 已实现 |
| D-6.3 | 读文本（BOM / UTF-8 / 系统 ANSI 代码页解码，>20 MB 拒绝；前 8 KB 含 NUL 且无 UTF-16 BOM 判为二进制拒绝）供预览 / 编辑；回复带编码（解码有替换时为空，表示不可写回）、换行风格（CRLF / LF 取占多数者）、mtime 与大小 | 超限 / 二进制文件返回错误 | 已实现 |
| D-6.4 | 打开：本地默认程序 / 默认浏览器（https UserChoice，失败回退）；远程先下载到 `%TEMP%\tether\<user@host_port>\<路径>` | 远程文件下载后打开 | 已实现 |
| D-6.5 | 上传 / 下载：递归、同名覆盖、文件夹合并，推送累计字节进度 | 进度事件单调递增至 total | 已实现 |
| D-6.6 | `OpenUrl` 仅接受 http(s)，其它协议忽略 | `file:` / `javascript:` 链接不被打开 | 已实现 |
| D-6.7 | `FsCopy`：源为本地或 hostId（经连接池复用 / 重连，传完释放），目标为会话后端；远程 → 远程按块流式中转、不落临时文件；`keepBoth` 项在目标已有同名项时改名 `name (n).ext`（隐藏文件 / 文件夹不拆扩展名，同批次互不冲突），其余同名覆盖、文件夹合并 | 四种方向递归复制正确，进度推送至 total | 已实现 |
| D-6.8 | `FsRoot`（仅 SSH 会话）：文件树以 root 浏览，按 SSH 连接生效、连接断开即恢复。同一连接上开 exec channel 经 sudo 启动 sftp-server（依次尝试常见路径）代替 sftp 子系统，提权会话与普通会话分开缓存，关闭即丢弃；先 `sudo -n` 探测，需要密码时先试凭据管理器中保存的登录密码、再以 Prompt（`sudo`，不保存）询问最多 3 次，用 `sudo -k -S` 单独验证后再开 sftp channel；密码只经 stdin，不进命令行 / 日志 / 错误信息；失败按 sudo stderr 分类报错（需要密码 / 密码错误 / 不在 sudoers / requiretty / 无 sudo / 找不到 sftp-server），保持普通身份；状态以 `SessionInfo.fsRoot` 推送（只发 GUI） | 免密 / 密码 sudo 均可切换为 root 浏览，删除 / 上传以 root 执行；关闭或重连后恢复普通身份 | 已实现未实测 |
| D-6.9 | `FsWrite`：编辑器保存，按读取时的编码（UTF-8 / UTF-8 BOM / UTF-16 LE/BE / ANSI）与换行风格写回（换行统一转换），ANSI 代码页无法表示的字符报错、不写入；写前比对 mtime / 大小，不一致或文件已删除回 `FsSaved { conflict }` 不写入，`force` 跳过比对；本地同目录写临时文件后 `ReplaceFileW` 原子替换（保留属性 / ACL，失败退回 rename；符号链接写到目标，只读文件拒绝），远程（含 root 浏览的提权 SFTP）截断写入（非原子，保留权限）；成功回 `FsSaved` 带新 mtime / 大小 | 编码与换行往返字节不变；外部修改后保存提示冲突 | 已实现 |

### 3.7 hub 客户端（第二阶段）

| 编号 | 需求 | 验收标准 | 状态 |
|------|------|----------|------|
| D-7.1 | 主动出站 WSS 连接 hub（协议 v2，路径 `/agent`，握手头 `Authorization: Bearer <token>`），token 存凭据管理器；断线按 1 s、2 s … 60 s ±20% 退避重连，收到 welcome 后归零；401 / `proto_unsupported` / `replaced` 停在 failed 不重连；60 s 未收到任何帧判定断线 | hub 重启后客户端自动恢复；客户端无入站端口 | 已实现未实测 |
| D-7.2 | 上报会话列表与元信息（`sessions` 全量，复用 `SessionInfo`），默认不传终端内容；welcome 后立即上报，之后会话列表推送（与 GUI 侧栏同一时机）时 500 ms 防抖、内容未变不发 | hub 侧只见元信息；网络流量随会话变化而非输出量 | 已实现未实测 |
| D-7.3 | 接管（协议第 6 节）：hub `attach` 后回 `attached`（当前尺寸 + vt100 `state_formatted()` 快照），之后该会话每块输出以 `output` 推送；hub 的 `input`（base64）/ `resize`（1–1000）走与本地 GUI 相同的写入 / resize 代码；hub `detach` 后停止推送（不回消息）；会话不存在或已退出回 `attachDenied not_found`，重复 attach 重发快照；会话退出 / 关闭发 `detached exited`；GUI `HubReclaim` 发 `detached reclaimed`；hub 断线或连接重建时清空全部接管。接管状态记在 `SessionInfo.takenOver`，随 Sessions 推给 GUI（也随上报到 hub）。接管中的会话 CPR 由对端 xterm 回复，daemon 不代答 | 接管前链路无终端内容；接管期间本地 GUI 显示标识，收回后 hub 输入无效 | 已实现未实测 |
| D-7.4 | 本地开关 `hub.allowTakeover`（按机器，默认关闭）：关闭时 attach 一律回 `attachDenied disabled`；保存时关闭则对全部接管发 `detached disabled`；只改该项不重连 | 开关关闭时 hub 接管请求被拒绝 | 已实现未实测 |
| D-7.5 | hub 可选、默认关闭：设置存 `config.json` 的 `hub`（`enabled` / `address` / `allowInsecure` / `allowTakeover`），连接在独立异步任务中，未启用 / 未配置 / 失败时 daemon 其它行为不变、不阻塞启动；设置或 token 变化时重建连接；状态以 `HubStatus` 推给 GUI | 不配置 hub 时行为与此前一致；运行中关停 hub 不影响本地会话、SSH、文件树 | 已实现未实测 |
| D-7.6 | 测试连接 `TestHub`：用未保存的地址 / token 新建独立连接，DNS → TCP → TLS → 握手 → hello（`probe: true`，hub 不登记、不替换常驻连接）/ welcome（总限时 10 s）后关闭，按阶段报错，成功回耗时与 hubVersion | 各类失败给出明确阶段与原因 | 已实现未实测 |
| D-7.7 | machine-id：首次需要时生成 UUID v4 存 `%APPDATA%\tether\machine-id`（dev 为 `tether-dev`），之后不变（空或超过 64 字符时重新生成）；machineName 取 `COMPUTERNAME`，截断到 256 字符 | 重启 daemon 后 hub 中仍是同一台机器 | 已实现未实测 |
| D-7.8 | 能力位协商（proto 仍为 2）：hello 带 `caps: ["history","image"]`，welcome 的 `caps` 缺省为空集，只使用双方都声明的能力，未知能力名忽略；连接时记录、断开清空 | 旧 hub（无 caps）下行为与 0.4.x 相同，不断开 | 已实现未实测 |
| D-7.9 | 历史（能力 history）：vt100 scrollback 为 0，在 `on_scroll` 回调中把推出主屏顶部的行格式化（每行行首复位 SGR、记录是否自动折行）存入每会话环形缓冲（≤5000 行且 ≤2MB），备用屏的行丢弃，原始输出中的 `ESC[3J` 清空（处理跨块）；`attached` 带 `history`（base64）：最近 ≤3000 行且 ≤1MB，行间 `\r\n`（折行的行之后不插），接 `rows` 个 `\r\n` 把历史推入 xterm scrollback，备用屏时末尾加 `ESC[?1049h`；无历史时不推空行 | 浏览器 reset → resize → write(history) → write(snapshot) 后可回看历史且屏幕与本机一致 | 已实现未实测 |
| D-7.10 | 网页贴图（能力 image，仅本地会话）：组装 `imageBegin` / `imageChunk` / `imageEnd`（单个上传 60 s 超时、>10MB 或与声明大小不符为 `too_large`、detach / 断线清理）；校验允许接管、已被 hub 接管、本地会话（SSH 回 `unsupported`）与文件头 magic（`bad_type`）；不持锁保存到 `%TEMP%\tether-img\<uuid>.<ext>`（create_new，失败 `io`），之后把路径作为输入写入会话（含空格加双引号，会话开启 bracketed paste 时包 `ESC[200~…ESC[201~`，不加回车）并回 `imageSaved`；启动时及每小时删除超过 24 h 的文件 | 网页贴图后 Claude Code 等程序可直接引用该路径 | 已实现未实测 |
| D-7.11 | 网页关闭会话（能力 close）：hub `close`（带 requestId）→ 未允许接管回 `closeResult ok:false disabled`，会话不存在或已退出回 `not_found`；否则走与 GUI `Close` 相同的 `session::remove`（移出列表、记入最近、正被接管时发 `detached exited`、推送并保存会话列表），回 `closeResult ok:true`，后端在锁外关闭（本地结束进程、SSH 关闭通道）；不要求正被接管 | 网页关闭后会话从 hub 会话列表中消失 | 已实现未实测 |
| D-7.12 | 网页新建会话（能力 create，均复用允许接管开关，关闭时 `disabled`）：`createOptions` 回用户目录、最近目录（remote 带主机当前名称，主机已不存在的剔除）与 SSH 主机；`claudeHistory` 回该本地目录的 Claude 历史对话（与 GUI「恢复 Claude 对话…」同一实现 `proto::claude_history`，最多 50 条，`open` 为已有未退出会话在运行该对话）；`create` 本地走与 GUI 相同的 `session::create_local`（cwd 空为用户目录，目录不存在回 `error`，可带 resume），远程走 `ssh::create` 的 hub 模式（不弹任何提示，需要密码 / 口令 / 确认指纹时回 `auth_required`），主机不存在 `not_found`；成功后推送会话列表并立即上报 hub，再回 `createResult`（带 sessionId），不向 GUI 发 Activate，失败也不向 GUI 报错 | 网页新建后可直接接管；桌面端侧栏出现新会话但不切换 | 已实现未实测 |
| D-7.13 | 工作区与变更面板（能力 git，hub 协议 8.6）：`workspaces` 上报各会话所属工作区（本地为启动目录所在仓库根，规则同 GUI 侧栏的 `proto::git::find_head`；SSH 为远端仓库根）、分支与未提交文件数 / 增删行数，连接后立即算一次、会话列表变化 1 s 防抖后重算、本地每 30 s 重算，内容不变不发；`gitChanges` / `gitDiff` / `gitLog` / `gitShow` 以 sessionId 指定工作区（不接受任意目录），复用允许接管开关（关闭时 `disabled`），本地与 GUI 共用 `proto::git`，SSH 共用 `git::remote`；diff 路径须为仓库内相对路径（`bad_path`），文件最多 1000 个、diff 512 KB，SSH 会话不支持提交详情（`unsupported`） | 网页按机器 › 工作区 › 会话分组，变更面板与桌面端一致 | 已实现，已与本地 hub 联调 |
| D-7.14 | 本地目录浏览（能力 listdir，供网页新建会话选目录；启用条件同 `createOptions`，关闭时 `disabled`）：`listDir` 的 `path` 为空串时列用户目录，只接受绝对路径（相对路径回 `not_found`）；规范化（canonicalize 并去掉 `\\?\` 前缀，无尾部分隔符，盘符根保留 `C:\`）后不持锁读取，只回子目录名（跟随符号链接 / junction 判断，读不了元数据的跳过），按名称不区分大小写排序，最多 200 个、其余计入 `truncated`；`parent` 已是根时为 null，`roots` 为 GetLogicalDrives 的盘符根；失败 `not_found` / `not_dir` / `denied` / `io`；只做本地，不支持 SSH 主机 | 网页新建会话可逐级浏览本机目录 | 已实现未实测 |

实现见 `daemon/src/hub.rs`（与 State / 配置 / 凭据管理器的衔接）与 `daemon/src/hub/link.rs`（协议、建连、退避与错误分类，不依赖 daemon 其它模块，集成测试 `daemon/tests/hub.rs` 用本地 mock hub 直接测试；接管的 daemon 侧逻辑由 `hub.rs` 中的单元测试端到端覆盖）。接管上行（快照 / 输出）经无界通道交给连接任务：PTY 读线程持锁推送，不能等待网络；hub 长时间不读时内存随积压增长（与 GUI 管道相同的取舍）。WebSocket 用 tokio-tungstenite（只启用握手 / 帧编解码），TLS 用 rustls + ring provider（不引入 aws-lc-rs），根证书取 Windows 证书库（rustls-native-certs，企业自签 CA 导入系统即可用）。

协议与安全细节见 [tether-hub 需求文档](https://github.com/tongxin-77/tether-hub/blob/main/docs/requirements.md)。

### 3.8 多语言

- 支持 zh-CN（源语言、默认）、en、zh-TW、ja。GUI 在 Hello 之后及切换语言时发送 `SetLocale{locale}`（解析后的代码），daemon 按回退链归一（zh-HK / zh-MO / zh-Hant → zh-TW，其余 zh → zh-CN，ja-* → ja，其它 → en），记入 `config.json` 的 `locale` 字段（SetConfig 不修改它），重启后 GUI 未连接时也按该语言发通知；旧 daemon 忽略该消息。
- 按当前语言生成：系统通知正文、发往 GUI 的 Error / FsResult / TestHost / TestHub / ClaudeHooks 错误、Prompt 说明（SSH 密码 / 私钥口令 / 主机指纹、sudo 密码）、文件操作 / sudo / SSH / 主机信息错误、hub 连接状态原因与网页新建 / 历史的 message、shell 选项名（自动 / 命令提示符）。hub 的 reason 码不变；daemon.log 日志保持中文。
- 词条表 `daemon/src/i18n.rs`（每条四种语言同行，`tr!("key", name = value)`），引擎与语言解析在 `proto/src/i18n.rs`；单测校验译文齐全、占位符一致、源码中 `tr!` 的键与参数与表一致且无未用词条。GUI 的 Rust 侧错误文字（`src-tauri/src/i18n.rs`）启动时取 config.json 的 `locale`（没有则按 Windows 显示语言），前端经 `send` 发 SetLocale 时同步。

### 3.9 MCP

| 编号 | 需求 | 验收标准 | 状态 |
|------|------|----------|------|
| D-9.1 | `tetherd mcp`：由 MCP 客户端以 stdio 启动；initialize / ping / tools/list 在本进程回复，tools/call 经独立管道（`<主管道名>-mcp`）转给常驻 daemon，首次调用时连接、断开后下次重连；stdout 只写 JSON-RPC，日志写 daemon.log | 会话中 `claude` 的 `/mcp` 显示 tether 已连接；daemon 重启后工具调用自动恢复 | 已实现 |
| D-9.2 | 工作区解析：桥进程 Hello 带 `TETHER_SESSION`、`CLAUDE_PROJECT_DIR`、进程 cwd，daemon 据此推定工作区根（git 仓库根，不在仓库中取目录本身）；只支持本地会话；工具的路径参数规范化（解析符号链接与联接）后须在根内 | `..` 穿越、指向根外的符号链接被拒绝 | 已实现 |
| D-9.3 | 工具：`search_text`、`find_files`、`get_workspace_changes`、`get_editor_context`（读 GUI 上报的 `EditorContext`）、`open_in_editor`（推 `OpenInEditor` 给 GUI，GUI 未连接时报错）、`notify_user`（5 秒内限一次）；只读或只影响界面，不提供写文件工具；每次调用写 daemon.log | 各工具返回结果受输出预算限制，不撑爆上下文 | 已实现 |
| D-9.4 | 注册：`config.mcp`（默认开，只由 `SetMcp` 修改）开启时把 tether（dev 为 tether-dev）写入 Claude Code 用户级配置 `~/.claude.json` 的 `mcpServers`；优先 `claude mcp add-json / remove --scope user`，找不到 claude 或结果不符时退回原子改写（只动自己的条目，写前备份保留最近 3 份，替换前文件被改动则重读重试）；`McpStatus` 报已注册 / 未注册 / 路径已过期 / 错误；`--uninstall` 时移除 | 关闭后 `.claude.json` 中只少 tether 条目 | 已实现 |

### 3.10 工作区搜索

| 编号 | 需求 | 验收标准 | 状态 |
|------|------|----------|------|
| D-10.1 | ripgrep 库 crate（`ignore` + `grep-searcher` + `grep-regex`）编进 daemon，遵守 `.gitignore`，跳过二进制与超过 5 MB 的文件；全部在阻塞线程执行，不占用 `current_thread` 运行时 | 搜索期间终端输出无明显卡顿 | 已实现 |
| D-10.2 | `SearchText`：结果按文件分批推送 `SearchHits`（每 100 ms 或 50 个文件），`SearchDone` 报文件数、匹配数、耗时与是否截断 / 取消；匹配行上限 2000；新请求或 `SearchCancel` 取消旧请求 | 输入即搜时旧请求及时停止 | 已实现 |
| D-10.3 | `FindFiles`：遍历工作区文件列表并缓存（10 秒过期，最多 30 万文件），模糊匹配排序后回 `FileHits` | 大仓库中再次查找无需重新遍历 | 已实现 |
| D-10.4 | 只支持本地会话，远程会话回错误 | — | 已实现 |

### 3.11 其它

| 编号 | 需求 | 状态 |
|------|------|------|
| D-11.1 | 未关闭的会话写入 `sessions.json`，daemon 重启后本地会话在原目录重开、Claude Code 会话 `claude --resume`（带原权限模式）、SSH 会话在 GUI 接入时重连；用户关闭的会话从文件删除 | 已实现 |
| D-11.2 | `Git`：GUI 的分支、未提交变更、diff、提交历史查询，本地与 hub 共用 `proto::git`，SSH 走 `git::remote` | 已实现 |
| D-11.3 | `HostStats`：采样会话所在机器的 CPU / 内存 / GPU / 网络；本地走 Win32 API 不起子进程，远程在已有 SSH 连接上开 exec channel 读 `/proc` | 已实现 |
| D-11.4 | `Memory`：有 GUI 连接时每 5 秒采样各本地会话进程树的专用工作集，变化才推送（同时用于 D-4.7 的 Claude 进程检查） | 已实现 |

## 4. 接口：GUI ↔ daemon 管道协议

- 传输：本机命名管道 `\\.\pipe\tetherd-<用户名>`（dev：`tetherd-dev-<用户名>`），每行一条 JSON，`type` 字段区分消息，终端数据 base64。类型定义在 `proto/src/lib.rs`，GUI（Rust 侧透传 + TS 类型）与 daemon 共用。
- **GUI → daemon（ClientMsg）**：握手与生命周期（Hello / Shutdown）、会话（List / Create / Attach / Input / Resize / Rename / Close / Focus）、配置（GetConfig / SetConfig / SetHostPassword / TestHost）、交互回复（PromptReply）、文件（FsList / FsMkdir / FsCreateFile / FsRename / FsDelete / FsOpen / FsRead / FsWrite / Upload / Download / FsCopy / FsRoot）、OpenUrl、RemoveRecent、PlaySound、Claude 集成（GetClaudeHooks / SetClaudeHooks）、MCP（GetMcp / SetMcp / EditorContext）、搜索（SearchText / SearchCancel / FindFiles）、Git、HostStats、hub（SetHubToken / TestHub / HubReclaim）、界面语言（SetLocale）；`ClaudeEvent` 仅由 `tetherd hook` 一次性连接发送。
- **daemon → GUI（ServerMsg）**：Hello、Sessions（全量）、Snapshot、Output、Notify、Activate、Error、Config（含探测到的 shell、合并后主机、ssh config 原值、有已保存密码的主机 id）、Prompt、FsEntries / FsContent / FsSaved / FsResult、Transfer、Recent、ClaudeHooks、ResetModes、Memory、HostStats、Git、TestHost、McpStatus、SearchHits / SearchDone / FileHits、OpenInEditor、HubStatus（disabled / connecting / connected / failed + 原因）、TestHub（耗时 + hubVersion 或分阶段错误）；Config 另带 `hubTokenSaved`（只表示是否已保存，不含 token）。
- 文件类请求以 `reqId` 关联回复；Prompt 以 `reqId` 关联 PromptReply，`value=null` 表示取消。
- 版本策略：GUI 与 daemon 同包发布，但更新时只替换 GUI、旧 daemon 继续运行，因此新 GUI 须兼容上一版 daemon（新增消息旧 daemon 会记日志后忽略）；连接时以 Hello 交换版本（`proto::PROTO_VERSION`，0.1.0 视为 0），不一致时提示重启后台。

## 5. 非功能需求

### 5.1 性能与资源预算（release 实测）

| 指标 | 预算 / 实测 |
|------|-------------|
| 空闲内存 | 约 1.3 MB 私有 / 11 MB 工作集 |
| 空闲 CPU | 0% |
| 每会话增量 | ConPTY 约 +1–2 MB；shell 本身占大头（Windows PowerShell 约 60 MB、cmd 约 10 MB） |
| 运行时 | 单线程 tokio；不得引入常驻轮询 |

### 5.2 安全

- 只监听当前用户命名管道，无网络入站端口。
- 密码只存 Windows 凭据管理器；私钥口令不保存；日志不记录密码 / 口令。
- hub token 只存 Windows 凭据管理器（凭据名 `hub-token.tether`，dev 为 `hub-token.tether-dev`），不进 config.json、不写日志，协议中为 `Secret` 类型；hub 连接默认只允许 wss，`ws://` 明文需显式勾选。
- 不写 `~/.ssh/config`；known_hosts 只追加经用户确认的新主机，不一致直接拒绝。
- `~/.claude/settings.json` 仅在用户显式启用 / 移除时修改，且先备份。
- `OpenUrl` 仅 http(s)。

### 5.3 兼容性

- Windows 10/11 x64（ConPTY、OpenSSH agent 命名管道）。
- russh 使用 ring 后端（避免 aws-lc-rs 在 Windows 上需 cmake / nasm）。
- config.json 新增字段一律带默认值，旧配置可直接读取；解析失败使用默认配置。
- `appearance` 只含 `opacity`（窗口透明度，默认 100）；旧版背景图配置中的 `background` / `blur` 忽略，且此时旧 `opacity`（面板不透明度）不沿用、恢复默认。

## 6. 待定项

1. 管道 ACL：当前依赖默认安全描述符，是否需要显式限定当前用户 SID。
2. vt100 无回滚缓冲（scrollback 0），滚出屏幕的行只存入 hub 用的历史环形缓冲（D-7.9），GUI 重连只恢复当前屏；是否在 GUI attach 时也带历史（见 [roadmap §3.2](roadmap.md#32-提问导航)）。
3. 协议已有版本号（Hello），但除提示重启外无降级处理；引入 hub 后若 daemon 与 hub 独立升级，需要更完整的版本协商。
4. 升级时旧 daemon 继续运行，用户不重启后台则一直是旧版后台；是否需要在无会话时自动切换。
5. daemon 崩溃 / 重启后按 `sessions.json` 恢复会话（D-11.1），但运行中的进程与屏幕内容无法恢复。
6. 标为“已实现未实测”的条目需补测。

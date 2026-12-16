//! GUI 只是查看器：会话全部由后台进程 tetherd 持有，本进程通过命名管道收发协议消息。

use std::{
    io::ErrorKind,
    os::windows::{io::AsRawHandle, process::CommandExt},
    path::Path,
    process::Command,
    sync::Mutex,
    time::Duration,
};

use proto::{
    ClientMsg, ServerMsg,
    git::{self, find_head},
};
/// 已移到 proto::git，测试仍在本文件
#[cfg(test)]
use git::{DIFF_LIMIT, parse_gitdir, parse_head, valid_hash};

#[macro_use]
mod i18n;
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::windows::named_pipe::{ClientOptions, NamedPipeClient},
    sync::mpsc::{self, UnboundedSender},
};

const ERROR_PIPE_BUSY: i32 = 231;
/// 不分配控制台窗口（debug 构建的 daemon 是控制台子系统程序）
const DETACHED_PROCESS: u32 = 0x0000_0008;
const DAEMON_EXE: &str = "tetherd.exe";

/// 发往 daemon 的消息通道（连接建立后才有）
#[derive(Default)]
struct Pipe(Mutex<Option<UnboundedSender<String>>>);

/// 当前连接的 daemon 进程 id（管道服务端），供“重启后台”结束不支持 Shutdown 的旧版 daemon
#[derive(Default)]
struct DaemonPid(Mutex<Option<u32>>);

/// daemon 与 GUI 同目录（workspace 下 debug/release 产物同在 target/<profile>/）
fn spawn_daemon() {
    let Ok(exe) = std::env::current_exe() else { return };
    let path = exe.with_file_name(DAEMON_EXE);
    if let Err(e) = Command::new(&path).creation_flags(DETACHED_PROCESS).spawn() {
        eprintln!("拉起 {} 失败：{e}", path.display());
    }
}

/// 连接 daemon；管道不存在则拉起一次 daemon，随后重试约 5 秒
async fn open_pipe() -> Result<NamedPipeClient, String> {
    let name = proto::pipe_name();
    let mut spawned = false;
    for _ in 0..50 {
        match ClientOptions::new().open(&name) {
            Ok(client) => return Ok(client),
            Err(e) if e.kind() == ErrorKind::NotFound => {
                if !spawned {
                    spawned = true;
                    spawn_daemon();
                }
            }
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {}
            Err(e) => return Err(e.to_string()),
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(tr!("daemon.unreachable"))
}

/// 启动参数 `--session <id>`：启动后切到该会话
fn startup_session() -> Option<u32> {
    session_arg(&std::env::args().collect::<Vec<_>>())
}

fn session_arg(args: &[String]) -> Option<u32> {
    let i = args.iter().position(|a| a == "--session")?;
    args.get(i + 1)?.parse().ok()
}

/// 外部程序（如 workMemo）新建会话的请求：
/// `tether.exe --new --cwd <dir> [--name <title>] [--resume <claude-session-id>] [-- <command> <args...>]`。
/// 第三方不能直连 daemon 管道（会挤掉 GUI 的连接），所以经单实例转给 GUI，由前端照常发 Create
#[derive(Debug, PartialEq, Eq)]
struct NewSession {
    cwd: String,
    name: Option<String>,
    /// 恢复的 Claude 对话 id（前端按历史记录补上权限模式）
    resume: Option<String>,
    /// `--` 之后的参数拼成的命令行；与 resume 都没有时用配置的 shell
    command: Option<String>,
}

impl NewSession {
    fn to_json(&self) -> serde_json::Value {
        serde_json::json!({ "cwd": self.cwd, "name": self.name, "resume": self.resume, "command": self.command })
    }
}

/// 冷启动带 `--new` 时的请求，前端连接后取走一次（断线重连不重复新建）
struct StartupNew(Mutex<Option<NewSession>>);

/// 解析 `--new`：args 含 argv[0]，base 为调用方的当前目录（相对的 --cwd 据此解析）。没有 `--new` 时为 Ok(None)
fn new_session_arg(args: &[String], base: &Path) -> Result<Option<NewSession>, String> {
    // `--` 之后全是命令，不当作选项
    let (opts, cmd) = match args.iter().position(|a| a == "--") {
        Some(i) => (&args[..i], &args[i + 1..]),
        None => (args, &[][..]),
    };
    if !opts.iter().any(|a| a == "--new") {
        return Ok(None);
    }
    let value = |flag: &str| match opts.iter().position(|a| a == flag) {
        None => Ok(None),
        Some(i) => opts.get(i + 1).filter(|v| !v.starts_with("--")).map(Some).ok_or_else(|| tr!("cli.missing_value", flag = flag)),
    };
    let cwd = value("--cwd")?.ok_or_else(|| tr!("cli.missing_cwd"))?;
    let dir = base.join(cwd);
    if !dir.is_dir() {
        return Err(tr!("cli.bad_cwd", dir = cwd));
    }
    let name = value("--name")?.map(|n| n.trim()).filter(|n| !n.is_empty()).map(String::from);
    let resume = value("--resume")?.cloned();
    // 与 daemon 拼 `claude --resume <id>` 的校验一致，不合法的 id 在这里就报错
    if let Some(id) = resume.as_ref().filter(|id| id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')) {
        return Err(tr!("cli.bad_resume", id = id));
    }
    let command = if cmd.is_empty() { None } else { Some(join_command(cmd)?) };
    if resume.is_some() && command.is_some() {
        return Err(tr!("cli.resume_and_command"));
    }
    Ok(Some(NewSession { cwd: dir.display().to_string(), name, resume, command }))
}

/// 把命令参数拼成命令行，daemon 按空白拆分、双引号包裹还原（config::split_command，不支持引号转义）：
/// 空参数与含空白的参数加双引号，含双引号的参数无法表示，报错
fn join_command(argv: &[String]) -> Result<String, String> {
    if let Some(a) = argv.iter().find(|a| a.contains('"')) {
        return Err(tr!("cli.quote_in_command", arg = a));
    }
    let quote = |a: &String| if a.is_empty() || a.contains(char::is_whitespace) { format!("\"{a}\"") } else { a.clone() };
    Ok(argv.iter().map(quote).collect::<Vec<_>>().join(" "))
}

/// 前端注册好事件监听后调用：建立连接，daemon 消息以 `daemon` 事件转给前端，断开时发 `daemon-closed`
/// 连接后首条消息为 Hello（GUI 版本与协议版本），daemon 回 Hello；旧版 daemon 不回复，由前端超时判定
#[tauri::command]
async fn connect(app: AppHandle, pipe: State<'_, Pipe>, daemon_pid: State<'_, DaemonPid>) -> Result<Option<u32>, String> {
    let client = open_pipe().await?;
    let mut pid = 0u32;
    let ok = unsafe { windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId(client.as_raw_handle(), &mut pid) };
    *daemon_pid.0.lock().unwrap() = (ok != 0).then_some(pid);
    let (rd, mut wr) = tokio::io::split(client);
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let hello = ClientMsg::Hello { version: app.package_info().version.to_string(), proto: proto::PROTO_VERSION };
    if let Ok(json) = serde_json::to_string(&hello) {
        let _ = tx.send(json + "\n");
    }
    *pipe.0.lock().unwrap() = Some(tx);

    tauri::async_runtime::spawn(async move {
        while let Some(line) = rx.recv().await {
            if wr.write_all(line.as_bytes()).await.is_err() {
                break;
            }
        }
    });
    tauri::async_runtime::spawn(async move {
        let mut lines = BufReader::new(rd).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(msg) = serde_json::from_str::<ServerMsg>(&line) {
                let _ = app.emit("daemon", msg);
            }
        }
        let _ = app.emit("daemon-closed", ());
    });
    Ok(startup_session())
}

/// 冷启动的 `--new` 请求（只取一次）；前端在连接并取得状态后调用
#[tauri::command]
fn startup_new(state: State<'_, StartupNew>) -> Option<serde_json::Value> {
    state.0.lock().unwrap().take().map(|r| r.to_json())
}

#[tauri::command]
fn send(pipe: State<'_, Pipe>, msg: ClientMsg) {
    // 前端切换语言时发给 daemon 的 SetLocale，本进程的错误文字同步使用
    if let ClientMsg::SetLocale { locale } = &msg {
        i18n::set(locale);
    }
    let guard = pipe.0.lock().unwrap();
    if let (Some(tx), Ok(json)) = (guard.as_ref(), serde_json::to_string(&msg)) {
        let _ = tx.send(json + "\n");
    }
}

/// 结束当前连接的 daemon 进程（用于不支持 Shutdown 的旧版 daemon）；会话已持续写入 sessions.json，
/// GUI 随后重连时拉起新的 tetherd.exe 并恢复会话
#[tauri::command]
fn kill_daemon(daemon_pid: State<'_, DaemonPid>) -> Result<(), String> {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenProcess, PROCESS_TERMINATE, TerminateProcess},
    };
    let pid = daemon_pid.0.lock().unwrap().ok_or_else(|| tr!("daemon.not_connected"))?;
    unsafe {
        let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if h.is_null() {
            return Err(tr!("daemon.open_failed", pid = pid));
        }
        let ok = TerminateProcess(h, 0);
        CloseHandle(h);
        if ok == 0 { Err(tr!("daemon.kill_failed", pid = pid)) } else { Ok(()) }
    }
}

/// debug 构建（dev）不检查更新，避免开发版去安装发布版
#[tauri::command]
fn is_debug() -> bool {
    cfg!(debug_assertions)
}

/// 系统剪贴板序号：每次剪贴板内容变化递增；文件树复制时记下，粘贴时据此判断系统剪贴板是否更新过
#[tauri::command]
fn clipboard_seq() -> u32 {
    unsafe { windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber() }
}

/// Windows build 号（注册表 CurrentBuildNumber），供本地会话的 xterm 设置 windowsPty；读取失败为 None
#[tauri::command]
fn windows_build() -> Option<u32> {
    use windows_sys::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW};
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (key, name) = (wide(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion"), wide("CurrentBuildNumber"));
    let mut buf = [0u16; 32];
    // 传入缓冲区字节数，返回写入的字节数（含结尾的 0）
    let mut len = size_of_val(&buf) as u32;
    let r = unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, key.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut len)
    };
    if r != 0 {
        return None;
    }
    String::from_utf16_lossy(&buf[..len as usize / 2]).trim_end_matches('\0').parse().ok()
}

/// 目录所在 git 仓库的当前分支（分离 HEAD 时为提交哈希前 7 位）；不在仓库里或读取失败为 None。
/// 只读 .git 下的文件，不调用 git 进程
#[tauri::command]
async fn git_branch(dir: String) -> Option<String> {
    find_branch(std::path::Path::new(&dir))
}

/// 目录所在仓库的根目录与当前分支 `{root, branch}`（侧栏按仓库分组用）；不在仓库里或读取失败为 None。不调用 git 进程
#[tauri::command]
async fn git_head(dir: String) -> Option<serde_json::Value> {
    let (root, branch) = find_head(std::path::Path::new(&dir))?;
    Some(serde_json::json!({ "root": root.to_string_lossy(), "branch": branch }))
}

fn find_branch(dir: &std::path::Path) -> Option<String> {
    find_head(dir).map(|(_, branch)| branch)
}

// ---------------- git 操作（调用 git 进程） ----------------

/// 在 dir 下运行 git（proto::git::run），错误按本进程的词条表翻译
fn run_git(dir: &str, args: &[&str], limit: Option<usize>, ok: &[i32]) -> Result<(String, bool), String> {
    git::run(dir, args, limit, ok).map_err(git_error)
}

fn git_error(e: git::Error) -> String {
    match e {
        git::Error::DirNotFound(dir) => tr!("git.dir_not_found", dir = dir),
        git::Error::NotInstalled => tr!("git.not_found"),
        git::Error::Run(error) => tr!("git.run_failed", error = error),
        git::Error::Exit(status) => tr!("git.exit_failed", status = status),
        git::Error::Git(err) => err,
        git::Error::BadHash(hash) => tr!("git.bad_hash", hash = hash),
    }
}

/// 分支名参数：非空、不以 - 开头（防止被当成选项）、不含空白与控制字符
fn valid_ref_arg(s: &str) -> bool {
    !s.is_empty() && !s.starts_with('-') && !s.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// 本地与远程分支，每行 `<*| > refs/...`（* 为当前分支）
fn list_refs(dir: &str) -> Result<String, String> {
    run_git(dir, &["for-each-ref", "--format=%(HEAD) %(refname)", "refs/heads", "refs/remotes"], None, &[]).map(|r| r.0)
}

/// `git switch <name>`；track 时 name 为远程分支（如 origin/x），`git switch --track` 创建同名本地分支并跟踪
fn switch_branch(dir: &str, name: &str, track: bool) -> Result<(), String> {
    if !valid_ref_arg(name) {
        return Err(tr!("git.bad_branch", name = name));
    }
    let args: &[&str] = if track { &["switch", "--track", "--", name] } else { &["switch", "--", name] };
    run_git(dir, args, None, &[]).map(|_| ())
}

/// 当前分支最近 limit 个提交的 `git log --graph`；字段以 \x1f 分隔：图形列、完整哈希、短哈希、refs 装饰、作者、作者时间（秒）、标题
fn log_graph(dir: &str, limit: u32) -> Result<String, String> {
    let n = format!("-n{limit}");
    let args = ["log", "--graph", "--no-color", "--no-show-signature", &n, "--format=%x1f%H%x1f%h%x1f%D%x1f%an%x1f%at%x1f%s", "--"];
    run_git(dir, &args, None, &[]).map(|r| r.0)
}

/// 提交改动：(numstat, diff, diff 是否截断)
fn show_commit(dir: &str, hash: &str) -> Result<(String, String, bool), String> {
    git::show_commit(dir, hash).map_err(git_error)
}

/// 未提交改动（status + numstat）与最近 log_n 个提交的原始输出，由 GUI 解析
fn changes(dir: &str, log_n: u32) -> Result<proto::GitChanges, String> {
    git::changes(dir, log_n).map_err(git_error)
}

/// 单个文件的 diff：(内容, 是否截断)
fn file_diff(dir: &str, path: &str, untracked: bool) -> Result<(String, bool), String> {
    git::file_diff(dir, path, untracked).map_err(git_error)
}

/// 在后台线程执行阻塞的 git 调用，不占用异步运行时
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_refs(dir: String) -> Result<String, String> {
    blocking(move || list_refs(&dir)).await
}

#[tauri::command]
async fn git_switch(dir: String, name: String, track: bool) -> Result<(), String> {
    blocking(move || switch_branch(&dir, &name, track)).await
}

#[tauri::command]
async fn git_log(dir: String, limit: u32) -> Result<String, String> {
    blocking(move || log_graph(&dir, limit.clamp(1, 1000))).await
}

#[tauri::command]
async fn git_changes(dir: String, log_n: u32) -> Result<proto::GitChanges, String> {
    blocking(move || changes(&dir, log_n.clamp(1, 100))).await
}

#[tauri::command]
async fn git_file_diff(dir: String, path: String, untracked: bool) -> Result<(String, bool), String> {
    blocking(move || file_diff(&dir, &path, untracked)).await
}

#[tauri::command]
async fn git_show(dir: String, hash: String) -> Result<(String, String, bool), String> {
    blocking(move || show_commit(&dir, &hash)).await
}

/// 目录 dir 的 Claude Code 历史对话（只读其 jsonl），按修改时间倒序
#[tauri::command]
async fn claude_history(dir: String) -> Result<Vec<serde_json::Value>, String> {
    use proto::claude_history;
    blocking(move || {
        let root = claude_history::projects_dir().ok_or_else(|| tr!("claude.no_home"))?;
        let items = claude_history::list(&root, &dir).into_iter().map(|c| {
            let s = c.summary;
            serde_json::json!({ "id": c.id, "title": s.title, "mtime": c.mtime, "messages": s.messages, "permissionMode": s.permission_mode, "bypass": s.bypass })
        });
        Ok(items.collect())
    })
    .await
}

/// 系统剪贴板中资源管理器复制的文件路径（CF_HDROP）及当前序号；没有文件时为空列表
#[tauri::command]
fn clipboard_files() -> (u32, Vec<String>) {
    use windows_sys::Win32::{
        System::DataExchange::{CloseClipboard, GetClipboardData, IsClipboardFormatAvailable},
        UI::Shell::DragQueryFileW,
    };
    const CF_HDROP: u32 = 15;
    let seq = clipboard_seq();
    let mut files = Vec::new();
    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP) == 0 {
            return (seq, files);
        }
        if !open_clipboard() {
            return (seq, files);
        }
        let hdrop = GetClipboardData(CF_HDROP);
        if !hdrop.is_null() {
            let count = DragQueryFileW(hdrop, u32::MAX, std::ptr::null_mut(), 0);
            for i in 0..count {
                let len = DragQueryFileW(hdrop, i, std::ptr::null_mut(), 0);
                let mut buf = vec![0u16; len as usize + 1];
                let n = DragQueryFileW(hdrop, i, buf.as_mut_ptr(), buf.len() as u32);
                files.push(String::from_utf16_lossy(&buf[..n as usize]));
            }
        }
        CloseClipboard();
    }
    (seq, files)
}

/// 打开剪贴板；可能正被其它程序占用，短暂重试。成功后须 CloseClipboard
fn open_clipboard() -> bool {
    for _ in 0..5 {
        if unsafe { windows_sys::Win32::System::DataExchange::OpenClipboard(std::ptr::null_mut()) } != 0 {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

/// 剪贴板中的图片保存为 PNG 文件（`%TEMP%	ether-img`，由 daemon 定期清理），返回路径；无图片为 None。
/// 供 Ctrl+V 把图片路径粘贴给本地 Claude Code，代替它自己经 PowerShell 读剪贴板（慢数秒）
#[tauri::command]
async fn clipboard_image_file() -> Result<Option<String>, String> {
    blocking(|| {
        let Some(png) = clipboard_png()? else { return Ok(None) };
        let path = proto::image::save("png", &png).map_err(|e| e.to_string())?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
}

/// 剪贴板图片的 PNG 字节：优先取已注册的 "PNG" 格式原始数据（截图工具、浏览器常放），否则读位图编码
fn clipboard_png() -> Result<Option<Vec<u8>>, String> {
    let png = match clipboard_raw_png().filter(|d| proto::image::magic_ok("image/png", d)) {
        Some(d) => d,
        None => match arboard::Clipboard::new().and_then(|mut c| c.get_image()) {
            Ok(img) => encode_png(img.width as u32, img.height as u32, img.bytes.into_owned())?,
            Err(arboard::Error::ContentNotAvailable) => return Ok(None),
            Err(e) => return Err(e.to_string()),
        },
    };
    if png.len() > proto::image::MAX_BYTES {
        return Err(tr!("image.too_large", mb = proto::image::MAX_BYTES >> 20));
    }
    Ok(Some(png))
}

/// 剪贴板中 "PNG" 格式的原始数据；没有该格式或读取失败为 None
fn clipboard_raw_png() -> Option<Vec<u8>> {
    use windows_sys::Win32::System::{
        DataExchange::{CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, RegisterClipboardFormatW},
        Memory::{GlobalLock, GlobalSize, GlobalUnlock},
    };
    let name: Vec<u16> = "PNG".encode_utf16().chain([0]).collect();
    unsafe {
        let fmt = RegisterClipboardFormatW(name.as_ptr());
        if fmt == 0 || IsClipboardFormatAvailable(fmt) == 0 || !open_clipboard() {
            return None;
        }
        let mut data = None;
        let h = GetClipboardData(fmt);
        if !h.is_null() {
            let p = GlobalLock(h) as *const u8;
            if !p.is_null() {
                data = Some(std::slice::from_raw_parts(p, GlobalSize(h)).to_vec());
                GlobalUnlock(h);
            }
        }
        CloseClipboard();
        data
    }
}

/// RGBA 像素编码为 PNG
fn encode_png(width: u32, height: u32, rgba: Vec<u8>) -> Result<Vec<u8>, String> {
    let img = image::RgbaImage::from_raw(width, height, rgba).ok_or_else(|| tr!("image.incomplete"))?;
    let mut out = std::io::Cursor::new(Vec::new());
    img.write_to(&mut out, image::ImageFormat::Png).map_err(|e| e.to_string())?;
    Ok(out.into_inner())
}

/// 删除旧版背景图功能留在应用数据目录下的 `background-*` 文件（该功能已移除），只删这一前缀的文件
fn remove_legacy_backgrounds(app: &AppHandle) {
    let Ok(dir) = app.path().app_data_dir() else { return };
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let is_file = entry.file_type().is_ok_and(|t| t.is_file());
        if is_file && entry.file_name().to_string_lossy().starts_with("background-") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 关闭窗口即退出 GUI 进程，会话由 daemon 继续持有
    // debug 构建改用独立 identifier：应用数据目录、WebView2 数据（localStorage）、单实例键均与安装版隔离
    i18n::init();
    // `--new` 参数有误：报到 stderr 并以非零退出码结束，不启动（Tether 已在运行时也一样，不转交）
    let cwd = std::env::current_dir().unwrap_or_default();
    let new_req = match new_session_arg(&std::env::args().collect::<Vec<_>>(), &cwd) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("tether: {e}");
            std::process::exit(2);
        }
    };
    let mut context = tauri::generate_context!();
    if cfg!(debug_assertions) {
        let config = context.config_mut();
        config.identifier = "com.tether.app.dev".into();
        if let Some(w) = config.app.windows.first_mut() {
            w.title = "Tether (dev)".into();
        }
    }
    tauri::Builder::default()
        // 单实例须最先注册：第二个 tether.exe 直接退出，已有窗口前置；带 `--session` 时转交切换会话，带 `--new` 时转交新建会话
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            // 复用 daemon 的 Activate 处理：由会话所在窗口（主窗口或拖出的独立窗口）自行前置
            if let Some(id) = session_arg(&args) {
                let _ = app.emit("daemon", ServerMsg::Activate { id });
                return;
            }
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
            // 主窗口经已有连接新建，daemon 回 Activate 时切到新会话；出错（启动进程已校验过，极少见）复用 daemon 的 Error 提示
            match new_session_arg(&args, Path::new(&cwd)) {
                Ok(Some(r)) => {
                    let _ = app.emit("new-session", r.to_json());
                }
                Err(message) => {
                    let _ = app.emit("daemon", ServerMsg::Error { message });
                }
                Ok(None) => {}
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(Pipe::default())
        .manage(DaemonPid::default())
        .manage(StartupNew(Mutex::new(new_req)))
        .setup(|app| {
            remove_legacy_backgrounds(app.handle());
            Ok(())
        })
        // 关闭主窗口即退出 GUI（连同拖出的独立窗口），下次启动所有会话都回到主窗口
        .on_window_event(|win, event| {
            if win.label() == "main" && matches!(event, WindowEvent::Destroyed) {
                win.app_handle().exit(0);
            }
        })
        .invoke_handler(tauri::generate_handler![connect, startup_new, send, kill_daemon, is_debug, clipboard_seq, clipboard_files, clipboard_image_file, windows_build, git_branch, git_head, git_refs, git_switch, git_log, git_show, git_changes, git_file_diff, claude_history])
        .run(context)
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    #[test]
    fn encodes_png() {
        let png = super::encode_png(2, 1, vec![255, 0, 0, 255, 0, 0, 255, 128]).unwrap();
        assert!(proto::image::magic_ok("image/png", &png));
        let img = image::load_from_memory_with_format(&png, image::ImageFormat::Png).unwrap().to_rgba8();
        assert_eq!((img.width(), img.height(), img.into_raw()), (2, 1, vec![255, 0, 0, 255, 0, 0, 255, 128]));
        // 像素数据与尺寸不符
        assert!(super::encode_png(2, 2, vec![0; 4]).is_err());
    }

    /// 读真实剪贴板，手动运行：先放入一张图片再 `cargo test -p tether clipboard_image -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn clipboard_image() {
        let t = std::time::Instant::now();
        let png = super::clipboard_png().unwrap().expect("剪贴板中没有图片");
        let img = image::load_from_memory_with_format(&png, image::ImageFormat::Png).unwrap();
        println!("{}x{} {} 字节 {:?}", img.width(), img.height(), png.len(), t.elapsed());
    }

    fn argv(a: &[&str]) -> Vec<String> {
        std::iter::once("tether.exe").chain(a.iter().copied()).map(String::from).collect()
    }

    /// 含空格与中文的临时目录（各测试用不同的名字，可并行）
    fn cli_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("tether cli 测试 {tag} {}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn session_arg_still_works() {
        assert_eq!(super::session_arg(&argv(&["--session", "7"])), Some(7));
        assert_eq!(super::session_arg(&argv(&["--session", "x"])), None);
        assert_eq!(super::new_session_arg(&argv(&["--session", "7"]), std::path::Path::new("C:\\")), Ok(None));
        assert_eq!(super::new_session_arg(&argv(&[]), std::path::Path::new("C:\\")), Ok(None));
    }

    #[test]
    fn parses_new_session() {
        use super::{NewSession, new_session_arg};
        let dir = cli_dir("new");
        let d = dir.to_str().unwrap();
        let base = std::path::Path::new("C:\\");
        // 只有 --cwd：默认 shell
        assert_eq!(new_session_arg(&argv(&["--new", "--cwd", d]), base), Ok(Some(NewSession { cwd: d.into(), name: None, resume: None, command: None })));
        // --name（去掉首尾空白，空名字当作没给）与 --resume，选项顺序任意
        let r = new_session_arg(&argv(&["--resume", "0b1c-22ab", "--name", " 备忘 标题 ", "--cwd", d, "--new"]), base).unwrap().unwrap();
        assert_eq!((r.name.as_deref(), r.resume.as_deref(), r.command), (Some("备忘 标题"), Some("0b1c-22ab"), None));
        assert_eq!(new_session_arg(&argv(&["--new", "--cwd", d, "--name", " "]), base).unwrap().unwrap().name, None);
        // 只有 `--`：默认 shell
        assert_eq!(new_session_arg(&argv(&["--new", "--cwd", d, "--"]), base).unwrap().unwrap().command, None);
        // 相对路径按调用方的当前目录解析
        let parent = dir.parent().unwrap();
        let rel = dir.file_name().unwrap().to_str().unwrap();
        assert_eq!(new_session_arg(&argv(&["--new", "--cwd", rel]), parent).unwrap().unwrap().cwd, d);
    }

    #[test]
    fn parses_new_session_command() {
        use super::new_session_arg;
        let dir = cli_dir("cmd");
        let d = dir.to_str().unwrap();
        let base = std::path::Path::new("C:\\");
        let cmd = |rest: &[&str]| {
            let mut a = vec!["--new", "--cwd", d, "--"];
            a.extend_from_slice(rest);
            new_session_arg(&argv(&a), base).map(|r| r.unwrap().command)
        };
        // 含空白 / 中文 / 空参数时加双引号，daemon 按 split_command 还原
        assert_eq!(
            cmd(&["claude", "--session-id", "6f1e-ab", "-n", "备忘 标题", "整理 今天的笔记", ""]),
            Ok(Some(r#"claude --session-id 6f1e-ab -n "备忘 标题" "整理 今天的笔记" """#.into()))
        );
        // `--` 之后的 --name / --resume 属于命令，不当作 Tether 的选项
        let r = new_session_arg(&argv(&["--new", "--cwd", d, "--", "pwsh", "--name", "x", "--resume", "y"]), base).unwrap().unwrap();
        assert_eq!((r.name, r.resume, r.command.as_deref()), (None, None, Some("pwsh --name x --resume y")));
        // 含双引号的参数无法表示
        assert!(cmd(&["claude", "说 \"你好\""]).is_err());
    }

    #[test]
    fn rejects_invalid_new_session() {
        use super::new_session_arg;
        let dir = cli_dir("bad");
        let d = dir.to_str().unwrap();
        let file = dir.join("文件.txt");
        std::fs::write(&file, "").unwrap();
        let base = std::path::Path::new("C:\\");
        let err = |a: &[&str]| new_session_arg(&argv(a), base).unwrap_err();
        // 缺少 --cwd / --cwd 没有值
        assert!(err(&["--new"]).contains("--cwd"));
        assert!(err(&["--new", "--cwd"]).contains("--cwd"));
        assert!(err(&["--new", "--cwd", "--name", "x"]).contains("--cwd"));
        // 目录不存在 / 是文件
        let missing = dir.join("不存在");
        assert!(err(&["--new", "--cwd", missing.to_str().unwrap()]).contains("不存在"));
        assert!(err(&["--new", "--cwd", file.to_str().unwrap()]).contains("文件.txt"));
        // --name / --resume 缺值、不安全的 resume id、resume 与命令同时给
        assert!(err(&["--new", "--cwd", d, "--name"]).contains("--name"));
        assert!(err(&["--new", "--cwd", d, "--resume"]).contains("--resume"));
        assert!(err(&["--new", "--cwd", d, "--resume", "a1; rm -rf /"]).contains("a1; rm -rf /"));
        assert!(new_session_arg(&argv(&["--new", "--cwd", d, "--resume", "a1", "--", "claude"]), base).is_err());
    }

    #[test]
    fn reads_windows_build() {
        assert!(super::windows_build().is_some_and(|b| b > 0));
    }

    #[test]
    fn parses_head_branch() {
        assert_eq!(super::parse_head("ref: refs/heads/main\n").as_deref(), Some("main"));
        assert_eq!(super::parse_head("ref: refs/heads/feature/x\r\n").as_deref(), Some("feature/x"));
    }

    #[test]
    fn parses_detached_head() {
        assert_eq!(super::parse_head("9897eda1234567890abcdef1234567890abcdef0\n").as_deref(), Some("9897eda"));
    }

    #[test]
    fn rejects_invalid_head() {
        for s in ["", "\n", "ref: refs/heads/", "ref: refs/tags/v1", "not a hash", "abc12"] {
            assert_eq!(super::parse_head(s), None, "{s:?}");
        }
    }

    #[test]
    fn parses_gitdir() {
        use std::path::Path;
        let base = Path::new(r"C:\repo\sub");
        assert_eq!(super::parse_gitdir("gitdir: ../.git/modules/sub\n", base), Some(base.join("../.git/modules/sub")));
        assert_eq!(super::parse_gitdir("gitdir: C:/repo/.git/worktrees/wt\r\n", base), Some(Path::new("C:/repo/.git/worktrees/wt").into()));
        assert_eq!(super::parse_gitdir("nonsense", base), None);
        assert_eq!(super::parse_gitdir("gitdir: ", base), None);
    }

    /// 在临时目录下构造假仓库；每个用例独立子目录
    fn temp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("tether-git-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn finds_branch_in_git_dir_and_parents() {
        let d = temp("dir");
        std::fs::create_dir_all(d.join(".git")).unwrap();
        std::fs::write(d.join(".git/HEAD"), "ref: refs/heads/dev\n").unwrap();
        std::fs::create_dir_all(d.join("a/b")).unwrap();
        assert_eq!(super::find_branch(&d).as_deref(), Some("dev"));
        assert_eq!(super::find_branch(&d.join("a/b")).as_deref(), Some("dev"));
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn finds_branch_via_gitdir_file() {
        let d = temp("file");
        std::fs::create_dir_all(d.join("real/worktrees/wt")).unwrap();
        std::fs::write(d.join("real/worktrees/wt/HEAD"), "ref: refs/heads/feature/x\n").unwrap();
        std::fs::create_dir_all(d.join("wt/src")).unwrap();
        // 相对路径
        std::fs::write(d.join("wt/.git"), "gitdir: ../real/worktrees/wt\n").unwrap();
        assert_eq!(super::find_branch(&d.join("wt/src")).as_deref(), Some("feature/x"));
        // 绝对路径
        std::fs::write(d.join("wt/.git"), format!("gitdir: {}\n", d.join("real/worktrees/wt").display())).unwrap();
        assert_eq!(super::find_branch(&d.join("wt")).as_deref(), Some("feature/x"));
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn finds_head_root() {
        let d = temp("head");
        std::fs::create_dir_all(d.join("repo/.git")).unwrap();
        std::fs::write(d.join("repo/.git/HEAD"), "ref: refs/heads/main
").unwrap();
        std::fs::create_dir_all(d.join("repo/src/ui")).unwrap();
        let repo = d.join("repo");
        assert_eq!(super::find_head(&repo), Some((repo.clone(), "main".into())));
        assert_eq!(super::find_head(&repo.join("src/ui")), Some((repo.clone(), "main".into())));
        // worktree / submodule：根为 .git 文件所在目录，不是 gitdir 指向的目录
        std::fs::create_dir_all(d.join("real/worktrees/wt")).unwrap();
        std::fs::write(d.join("real/worktrees/wt/HEAD"), "ref: refs/heads/wt
").unwrap();
        std::fs::create_dir_all(d.join("wt/a")).unwrap();
        std::fs::write(d.join("wt/.git"), "gitdir: ../real/worktrees/wt
").unwrap();
        assert_eq!(super::find_head(&d.join("wt/a")), Some((d.join("wt"), "wt".into())));
        assert_eq!(super::find_head(&d), None);
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn none_outside_repo() {
        // 临时目录本身不在仓库里；.git 存在但没有 HEAD 也是 None
        let d = temp("none");
        assert_eq!(super::find_branch(&d), None);
        std::fs::create_dir_all(d.join("x/.git")).unwrap();
        assert_eq!(super::find_branch(&d.join("x")), None);
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn finds_this_repo_branch() {
        // 仓库根（src-tauri 的上一级）；分支随检出变化，只要求能读出
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        assert!(super::find_branch(root).is_some());
    }

    #[test]
    fn validates_git_args() {
        for s in ["main", "feature/x", "origin/feat-1", "v1.0_rc"] {
            assert!(super::valid_ref_arg(s), "{s:?}");
        }
        for s in ["", "-x", "--force", "a b", "a\nb", "a\0b"] {
            assert!(!super::valid_ref_arg(s), "{s:?}");
        }
        assert!(super::valid_hash("9897eda"));
        assert!(super::valid_hash(&"a".repeat(40)));
        for s in ["", "abc", "-abcdef", "9897edz", "HEAD~1", &"a".repeat(65)] {
            assert!(!super::valid_hash(s), "{s:?}");
        }
    }

    /// 测试仓库里执行 git（固定作者、关闭签名），失败即 panic
    fn git(dir: &std::path::Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "init.defaultBranch=main"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// 环境里没有 git 时跳过真实仓库用例
    fn has_git() -> bool {
        let ok = std::process::Command::new("git").arg("--version").output().is_ok_and(|o| o.status.success());
        if !ok {
            eprintln!("跳过：未找到 git");
        }
        ok
    }

    /// 上游仓库 up（main 两个提交、标签 v1、分支 feat 停在第一个提交）与其克隆 cl；返回 (根目录, cl)
    fn repos(name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let d = temp(name);
        let up = d.join("up");
        std::fs::create_dir_all(&up).unwrap();
        git(&up, &["init", "-q"]);
        std::fs::write(up.join("a.txt"), "1\n").unwrap();
        git(&up, &["add", "."]);
        git(&up, &["commit", "-q", "-m", "first"]);
        git(&up, &["branch", "feat"]);
        std::fs::write(up.join("a.txt"), "1\n2\n").unwrap();
        git(&up, &["commit", "-q", "-am", "second"]);
        git(&up, &["tag", "v1"]);
        git(&d, &["clone", "-q", "up", "cl"]);
        let cl = d.join("cl");
        (d, cl)
    }

    #[test]
    fn git_refs_switch_and_track() {
        if !has_git() {
            return;
        }
        let (d, cl) = repos("switch");
        let cl_s = cl.to_str().unwrap();
        let refs = super::list_refs(cl_s).unwrap();
        assert!(refs.contains("* refs/heads/main"), "{refs}");
        assert!(refs.contains("refs/remotes/origin/feat"), "{refs}");
        // 远程分支无同名本地分支：--track 创建并跟踪
        super::switch_branch(cl_s, "origin/feat", true).unwrap();
        assert_eq!(super::find_branch(&cl).as_deref(), Some("feat"));
        assert_eq!(git(&cl, &["rev-parse", "--abbrev-ref", "feat@{upstream}"]).trim(), "origin/feat");
        // 本地分支直接切换
        super::switch_branch(cl_s, "main", false).unwrap();
        assert_eq!(super::find_branch(&cl).as_deref(), Some("main"));
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn git_switch_errors() {
        if !has_git() {
            return;
        }
        let (d, cl) = repos("switch-err");
        let cl_s = cl.to_str().unwrap();
        // 未提交改动与目标分支冲突：返回 git 的错误输出，分支不变
        std::fs::write(cl.join("a.txt"), "dirty\n").unwrap();
        let err = super::switch_branch(cl_s, "origin/feat", true).unwrap_err();
        assert!(err.contains("a.txt"), "{err}");
        assert_eq!(super::find_branch(&cl).as_deref(), Some("main"));
        // 不存在的分支、以 - 开头的参数、不存在的目录
        assert!(!super::switch_branch(cl_s, "nope", false).unwrap_err().is_empty());
        assert!(super::switch_branch(cl_s, "--detach", false).is_err());
        assert!(super::list_refs(d.join("missing").to_str().unwrap()).unwrap_err().contains("目录不存在"));
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn git_log_and_show() {
        if !has_git() {
            return;
        }
        let (d, cl) = repos("log");
        let cl_s = cl.to_str().unwrap();
        let log = super::log_graph(cl_s, 200).unwrap();
        let lines: Vec<_> = log.lines().collect();
        assert_eq!(lines.len(), 2, "{log}");
        let f: Vec<_> = lines[0].split('\x1f').collect();
        assert_eq!(f[0], "* ");
        assert!(f[3].contains("HEAD -> main") && f[3].contains("tag: v1"), "{}", f[3]);
        assert_eq!(f[6], "second");
        assert_eq!(super::log_graph(cl_s, 1).unwrap().lines().count(), 1);

        let (numstat, diff, truncated) = super::show_commit(cl_s, f[1]).unwrap();
        assert_eq!(numstat.trim(), "1\t0\ta.txt");
        assert!(diff.contains("@@") && diff.contains("+2"), "{diff}");
        assert!(!truncated);
        assert!(super::show_commit(cl_s, "--help").is_err());
        assert!(super::show_commit(cl_s, &"0".repeat(40)).is_err());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn git_diff_truncated() {
        if !has_git() {
            return;
        }
        let d = temp("big");
        git(&d, &["init", "-q"]);
        // 约 1.2 MB 的新增文件，diff 超过上限
        std::fs::write(d.join("big.txt"), "0123456789abcdef0123456789abcdef\n".repeat(36_000)).unwrap();
        git(&d, &["add", "."]);
        git(&d, &["commit", "-q", "-m", "big"]);
        let head = git(&d, &["rev-parse", "--short=12", "HEAD"]);
        let (_, diff, truncated) = super::show_commit(d.to_str().unwrap(), head.trim()).unwrap();
        assert!(truncated);
        assert!(diff.len() <= super::DIFF_LIMIT && diff.ends_with('\n'), "{}", diff.len());
        std::fs::remove_dir_all(&d).unwrap();
    }

    /// -z 输出按 NUL 切成条目（去掉末尾空项）
    fn z(s: &str) -> Vec<&str> {
        s.split('\0').filter(|e| !e.is_empty()).collect()
    }

    #[test]
    fn git_changes_kinds() {
        if !has_git() {
            return;
        }
        let d = temp("changes");
        git(&d, &["init", "-q"]);
        std::fs::write(d.join("keep.txt"), "1\n2\n").unwrap();
        std::fs::write(d.join("gone.txt"), "x\n").unwrap();
        std::fs::write(d.join("old.txt"), "a\nb\nc\n").unwrap();
        std::fs::write(d.join("bin.dat"), [0u8, 1, 2]).unwrap();
        git(&d, &["add", "."]);
        git(&d, &["commit", "-q", "-m", "first"]);
        // 修改、删除、重命名（git mv）、二进制修改、未跟踪
        std::fs::write(d.join("keep.txt"), "1\n3\n4\n").unwrap();
        std::fs::remove_file(d.join("gone.txt")).unwrap();
        git(&d, &["mv", "old.txt", "new name.txt"]);
        std::fs::write(d.join("bin.dat"), [0u8, 9, 9, 9]).unwrap();
        std::fs::write(d.join("新.txt"), "u\n").unwrap();
        let c = super::changes(d.to_str().unwrap(), 5).unwrap();
        assert_eq!(c.root, d.to_str().unwrap());
        let st = z(&c.status);
        assert!(st.contains(&"# branch.head main"), "{st:?}");
        assert!(st.iter().any(|e| e.starts_with("1 .M ") && e.ends_with(" keep.txt")), "{st:?}");
        assert!(st.iter().any(|e| e.starts_with("1 .D ") && e.ends_with(" gone.txt")), "{st:?}");
        // 重命名：`2 R. … R100 <新路径>` 后紧跟原路径一项
        let i = st.iter().position(|e| e.starts_with("2 R") && e.ends_with(" new name.txt")).unwrap();
        assert_eq!(st[i + 1], "old.txt");
        assert!(st.contains(&"? 新.txt"), "{st:?}");
        // numstat：修改 2 增 1 删；删除；重命名为 `增 删 NUL 原 NUL 新`；二进制为 -；未跟踪文件不在其中
        let ns = z(&c.numstat);
        assert!(ns.contains(&"2\t1\tkeep.txt"), "{ns:?}");
        assert!(ns.contains(&"0\t1\tgone.txt"), "{ns:?}");
        assert!(ns.contains(&"-\t-\tbin.dat"), "{ns:?}");
        let r = ns.iter().position(|e| *e == "0\t0\t").unwrap();
        assert_eq!((ns[r + 1], ns[r + 2]), ("old.txt", "new name.txt"));
        assert!(!c.numstat.contains("新.txt"));
        let log: Vec<_> = c.log.lines().collect();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].split('\x1f').nth(5), Some("first"));

        // 单文件 diff：已跟踪比 HEAD；未跟踪与 /dev/null 比较（退出码 1 也算成功）
        let ds = d.to_str().unwrap();
        let (diff, truncated) = super::file_diff(ds, "keep.txt", false).unwrap();
        assert!(diff.contains("-2") && diff.contains("+4") && !truncated, "{diff}");
        let (diff, _) = super::file_diff(ds, "新.txt", true).unwrap();
        assert!(diff.contains("new file") && diff.contains("+u"), "{diff}");
        assert!(super::file_diff(ds, "missing.txt", true).is_err());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn git_changes_empty_repo() {
        if !has_git() {
            return;
        }
        let d = temp("empty");
        git(&d, &["init", "-q"]);
        let ds = d.to_str().unwrap();
        let c = super::changes(ds, 5).unwrap();
        assert!(c.status.starts_with("# branch.oid (initial)\0"), "{:?}", c.status);
        assert_eq!((c.numstat.as_str(), c.log.as_str()), ("", ""));
        // 暂存的新文件：numstat 比暂存区
        std::fs::write(d.join("a.txt"), "1\n2\n").unwrap();
        git(&d, &["add", "."]);
        let c = super::changes(ds, 5).unwrap();
        assert_eq!(z(&c.numstat), ["2\t0\ta.txt"]);
        assert!(z(&c.status).iter().any(|e| e.starts_with("1 A. ") && e.ends_with(" a.txt")));
        let (diff, _) = super::file_diff(ds, "a.txt", false).unwrap();
        assert!(diff.contains("+2"), "{diff}");
        // 不在仓库里：返回 git 的错误
        let out = temp("not-repo");
        assert!(super::changes(out.to_str().unwrap(), 5).is_err());
        std::fs::remove_dir_all(&d).unwrap();
        std::fs::remove_dir_all(&out).unwrap();
    }
}

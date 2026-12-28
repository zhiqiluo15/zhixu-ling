#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

/// Make the native Windows chrome (title bar colors + window icon) follow the page theme.
#[cfg(windows)]
mod win_chrome {
    use std::ffi::c_void;
    use std::path::Path;

    extern "system" {
        fn EnumWindows(
            lp_enum_func: unsafe extern "system" fn(*mut c_void, isize) -> i32,
            l_param: isize,
        ) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, pid: *mut u32) -> u32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn GetWindowTextW(hwnd: *mut c_void, text: *mut u16, max: i32) -> i32;
        fn DwmSetWindowAttribute(
            hwnd: *mut c_void,
            attribute: u32,
            value: *const c_void,
            size: u32,
        ) -> i32;
        fn LoadImageW(
            hinst: *mut c_void,
            name: *const u16,
            image_type: u32,
            cx: i32,
            cy: i32,
            load: u32,
        ) -> *mut c_void;
        fn SendMessageW(hwnd: *mut c_void, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn SetClassLongPtrW(hwnd: *mut c_void, nindex: i32, dwnewlong: isize) -> usize;
        fn ShowWindow(hwnd: *mut c_void, cmd_show: i32) -> i32;
        fn IsIconic(hwnd: *mut c_void) -> i32;
        fn GetForegroundWindow() -> *mut c_void;
        fn SetForegroundWindow(hwnd: *mut c_void) -> i32;
        fn SHChangeNotify(weventid: i32, uflags: u32, dwitem1: *const c_void, dwitem2: *const c_void);
    }

    const SHCNE_UPDATEITEM: i32 = 0x0000_2000;
    const SHCNE_ASSOCCHANGED: i32 = 0x0800_0000;
    const SHCNF_PATHW: u32 = 0x0005;
    const SHCNF_IDLIST: u32 = 0x0000;

    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWA_CAPTION_COLOR: u32 = 35;
    const DWMWA_TEXT_COLOR: u32 = 36;

    const IMAGE_ICON: u32 = 1;
    const LR_LOADFROMFILE: u32 = 0x0010;
    const LR_DEFAULTSIZE: u32 = 0x0040;
    const WM_SETICON: u32 = 0x0080;
    const ICON_SMALL: usize = 0;
    const ICON_BIG: usize = 1;
    const ICON_SMALL2: usize = 2;
    const GCLP_HICON: i32 = -14;
    const GCLP_HICONSM: i32 = -34;
    const SW_HIDE: i32 = 0;
    const SW_SHOW: i32 = 5;

    fn colorref(rgb: u32) -> u32 {
        let r = (rgb >> 16) & 0xff;
        let g = (rgb >> 8) & 0xff;
        let b = rgb & 0xff;
        (b << 16) | (g << 8) | r
    }

    struct Search {
        pid: u32,
        hwnd: usize,
    }

    unsafe extern "system" fn enum_proc(hwnd: *mut c_void, l_param: isize) -> i32 {
        let search = &mut *(l_param as *mut Search);
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid != search.pid || IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut buf = [0u16; 128];
        let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if len > 0 {
            let title = String::from_utf16_lossy(&buf[..len as usize]);
            if title.contains("智序之灵") {
                search.hwnd = hwnd as usize;
                return 0;
            }
        }
        1
    }

    fn find_window() -> *mut c_void {
        let mut search = Search {
            pid: std::process::id(),
            hwnd: 0,
        };
        unsafe {
            EnumWindows(enum_proc, &mut search as *mut Search as isize);
        }
        search.hwnd as *mut c_void
    }

    fn set_icon(hwnd: *mut c_void, path: &Path) -> bool {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            let big = LoadImageW(
                std::ptr::null_mut(),
                wide.as_ptr(),
                IMAGE_ICON,
                0,
                0,
                LR_LOADFROMFILE | LR_DEFAULTSIZE,
            );
            if big.is_null() {
                return false;
            }
            SendMessageW(hwnd, WM_SETICON, ICON_BIG, big as isize);
            SetClassLongPtrW(hwnd, GCLP_HICON, big as isize);
            let small = LoadImageW(
                std::ptr::null_mut(),
                wide.as_ptr(),
                IMAGE_ICON,
                16,
                16,
                LR_LOADFROMFILE,
            );
            if !small.is_null() {
                SendMessageW(hwnd, WM_SETICON, ICON_SMALL, small as isize);
                SendMessageW(hwnd, WM_SETICON, ICON_SMALL2, small as isize);
                SetClassLongPtrW(hwnd, GCLP_HICONSM, small as isize);
            }
            // Windows 11 的任务栏按钮会缓存旧图标，WM_SETICON/FlashWindow/最小化都无法让它重读；
            // 短暂隐藏再显示窗口会销毁并重建任务栏按钮，新按钮才会读取当前窗口图标。
            if IsIconic(hwnd) == 0 {
                let was_foreground = GetForegroundWindow() == hwnd;
                let prev_foreground = GetForegroundWindow();
                ShowWindow(hwnd, SW_HIDE);
                std::thread::sleep(std::time::Duration::from_millis(60));
                ShowWindow(hwnd, SW_SHOW);
                if was_foreground {
                    SetForegroundWindow(hwnd);
                } else if !prev_foreground.is_null() {
                    SetForegroundWindow(prev_foreground);
                }
            }
        }
        true
    }

    pub fn apply(theme: &str, icon_dir: &Path) -> bool {
        let (caption, text, border) = match theme {
            "warm" => (0xF8F4ECu32, 0x2B2420u32, 0xE4DCCDu32),
            _ => (0xF5F5F7u32, 0x1D1D1Fu32, 0xDEDFE4u32),
        };
        let hwnd = find_window();
        if hwnd.is_null() {
            return false;
        }
        let caption = colorref(caption);
        let text = colorref(text);
        let border = colorref(border);
        unsafe {
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_CAPTION_COLOR,
                &caption as *const u32 as *const c_void,
                4,
            );
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_TEXT_COLOR,
                &text as *const u32 as *const c_void,
                4,
            );
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR,
                &border as *const u32 as *const c_void,
                4,
            );
        }
        let icon = if theme == "warm" {
            icon_dir.join("icon.ico")
        } else {
            icon_dir.join("icon-cool.ico")
        };
        set_icon(hwnd, &icon);
        true
    }

    /// The desktop shortcut points at `<data>/desktop-icon.ico` instead of the exe resource
    /// (Windows cannot vary a shortcut's embedded icon at runtime). Keep that file in sync with
    /// the active theme and tell Explorer to reload icons when it actually changed.
    pub fn sync_desktop_icon(theme: &str, icon_dir: &Path, data_dir: &Path) -> bool {
        let source = if theme == "warm" {
            icon_dir.join("icon.ico")
        } else {
            icon_dir.join("icon-cool.ico")
        };
        let Ok(bytes) = std::fs::read(&source) else {
            return false;
        };
        let dest = data_dir.join("desktop-icon.ico");
        if let Ok(existing) = std::fs::read(&dest) {
            if existing == bytes {
                return true;
            }
        }
        if std::fs::create_dir_all(data_dir).is_err() || std::fs::write(&dest, &bytes).is_err() {
            return false;
        }
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = dest
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            SHChangeNotify(
                SHCNE_UPDATEITEM,
                SHCNF_PATHW,
                wide.as_ptr() as *const c_void,
                std::ptr::null(),
            );
            SHChangeNotify(
                SHCNE_ASSOCCHANGED,
                SHCNF_IDLIST,
                std::ptr::null(),
                std::ptr::null(),
            );
        }
        true
    }
}

/// Node gateway exits with this code after an authenticated `gateway.restart` RPC.
/// Keep in sync with `GATEWAY_RESTART_EXIT_CODE` in `src/protocol.ts`.
const GATEWAY_RESTART_EXIT_CODE: i32 = 42;

struct GatewayProcess {
    child: Mutex<Option<Child>>,
    stopping: AtomicBool,
}

impl Default for GatewayProcess {
    fn default() -> Self {
        Self {
            child: Mutex::new(None),
            stopping: AtomicBool::new(false),
        }
    }
}

fn should_respawn_gateway(exit_code: Option<i32>, stopping: bool) -> bool {
    !stopping && exit_code == Some(GATEWAY_RESTART_EXIT_CODE)
}

static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();

#[derive(Clone)]
struct GatewayTarget {
    host: String,
    port: u16,
    config_path: PathBuf,
    data_dir: PathBuf,
    root: PathBuf,
}

fn io_error(message: String) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::Other, message)
}

/// The release build uses the Windows GUI subsystem (no console), so startup failures must be
/// surfaced with a native message box instead of disappearing silently.
#[cfg(windows)]
fn show_error_box(title: &str, message: &str) {
    extern "system" {
        fn MessageBoxW(hwnd: *mut std::ffi::c_void, text: *const u16, caption: *const u16, utype: u32) -> i32;
    }
    let text: Vec<u16> = message.encode_utf16().chain(std::iter::once(0)).collect();
    let caption: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text.as_ptr(), caption.as_ptr(), 0x10);
    }
}

#[cfg(not(windows))]
fn show_error_box(title: &str, message: &str) {
    eprintln!("{title}: {message}");
}

/// Locate the application directory (src/main.ts + web/index.html) at runtime instead of
/// relying only on the compile-time path, so an installed or moved copy still finds its files.
fn app_root() -> Result<PathBuf, std::io::Error> {
    if let Ok(root) = std::env::var("ZHIXU_LING_APP_ROOT") {
        if !root.trim().is_empty() {
            return Ok(PathBuf::from(root));
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // Bundled/installed layout: Tauri resources live in <exe dir>/resources.
            // Prefer the executable's own directory tree before cwd, so launching an
            // installed build from a source checkout (or any other folder that happens
            // to contain src/main.ts) still resolves to the installed app root.
            candidates.push(dir.join("resources"));
            for ancestor in dir.ancestors() {
                candidates.push(ancestor.to_path_buf());
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd);
    }
    if let Some(dev) = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(2) {
        candidates.push(dev.to_path_buf());
    }
    for candidate in candidates {
        if candidate.join("src").join("main.ts").is_file()
            && candidate.join("web").join("index.html").is_file()
        {
            return Ok(candidate);
        }
    }
    Err(io_error(
        "无法定位智序之灵程序目录（需要包含 src/main.ts 与 web/index.html）；可设置 ZHIXU_LING_APP_ROOT"
            .to_string(),
    ))
}

/// Per-user root for config.json + data/: ZHIXU_LING_ROOT overrides; default %LOCALAPPDATA%\zhixu-ling.
fn default_user_root() -> PathBuf {
    if let Ok(root) = std::env::var("ZHIXU_LING_ROOT") {
        if !root.trim().is_empty() {
            return PathBuf::from(root);
        }
    }
    let local = std::env::var("LOCALAPPDATA")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            std::env::var("USERPROFILE")
                .ok()
                .map(|profile| Path::new(&profile).join("AppData").join("Local").to_string_lossy().into_owned())
        })
        .unwrap_or_else(|| ".".to_string());
    Path::new(&local).join("zhixu-ling")
}

fn copy_dir_all(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let target = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_all(&entry.path(), &target)?;
        } else if file_type.is_file() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// One-time copy of legacy repo-root config.json/data into the per-user root (never overwrites).
fn migrate_legacy_data(legacy_root: &Path, user_root: &Path) {
    if legacy_root == user_root {
        return;
    }
    let target_config = user_root.join("config.json");
    let target_data = user_root.join("data");
    if target_config.exists() || target_data.exists() {
        return;
    }
    let legacy_config = legacy_root.join("config.json");
    let legacy_data = legacy_root.join("data");
    if !legacy_config.exists() && !legacy_data.exists() {
        return;
    }
    if fs::create_dir_all(user_root).is_err() {
        return;
    }
    let mut migrated = true;
    if legacy_config.exists() && fs::copy(&legacy_config, &target_config).is_err() {
        migrated = false;
    }
    if migrated && legacy_data.exists() && copy_dir_all(&legacy_data, &target_data).is_err() {
        let _ = fs::remove_dir_all(&target_data);
        let _ = fs::remove_file(&target_config);
        migrated = false;
    }
    if migrated {
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let marker = serde_json::json!({
            "migratedAt": secs,
            "from": legacy_root.display().to_string(),
            "items": ["config.json", "data"]
        });
        let _ = fs::write(
            user_root.join(".legacy-migration.json"),
            format!("{marker}\n"),
        );
        append_log(
            &user_root.join("data"),
            &format!(
                "migrated legacy config/data from {} to {}",
                legacy_root.display(),
                user_root.display()
            ),
        );
    }
}

fn append_log(dir: &Path, message: &str) {
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("desktop-shell.log"))
    {
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(file, "[{secs}] {message}");
    }
}

fn log_info(message: &str) {
    if let Some(dir) = LOG_DIR.get() {
        append_log(dir, message);
    }
}

fn read_target() -> Result<GatewayTarget, std::io::Error> {
    let root = app_root()?;
    let explicit_root = std::env::var("ZHIXU_LING_ROOT")
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);
    let user_root = default_user_root();
    if !explicit_root {
        migrate_legacy_data(&root, &user_root);
    }
    let config_path = match std::env::var("ZHIXU_LING_CONFIG") {
        Ok(path) if !path.trim().is_empty() => PathBuf::from(path),
        _ => user_root.join("config.json"),
    };
    if !config_path.exists() {
        // First launch without setup: seed the per-user config from the shipped template so the
        // installer/portable build works without running scripts/setup.mjs manually.
        let template = root.join("config.example.json");
        if template.is_file() {
            if let Some(parent) = config_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Err(error) = fs::copy(&template, &config_path) {
                return Err(io_error(format!(
                    "无法创建默认配置 {}: {error}",
                    config_path.display()
                )));
            }
        }
    }
    let text = fs::read_to_string(&config_path)
        .map_err(|e| io_error(format!("无法读取网关配置 {}: {e}", config_path.display())))?;
    let value: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| io_error(format!("网关配置不是有效 JSON: {e}")))?;
    let host = value
        .get("host")
        .and_then(|v| v.as_str())
        .unwrap_or("127.0.0.1")
        .to_string();
    let port = value.get("port").and_then(|v| v.as_u64()).unwrap_or(8787) as u16;
    let data_raw = value
        .get("dataDir")
        .and_then(|v| v.as_str())
        .unwrap_or("data");
    let data_path = PathBuf::from(data_raw);
    let config_dir = config_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| user_root.clone());
    let data_dir = if data_path.is_absolute() {
        data_path
    } else {
        config_dir.join(data_path)
    };
    let _ = LOG_DIR.set(data_dir.clone());
    Ok(GatewayTarget {
        host,
        port,
        config_path,
        data_dir,
        root,
    })
}

fn probe_host(host: &str) -> &str {
    match host {
        "0.0.0.0" | "::" | "[::]" => "127.0.0.1",
        other => other,
    }
}

fn gateway_healthy(host: &str, port: u16) -> bool {
    let addr_str = format!("{}:{}", probe_host(host), port);
    let Ok(addr) = addr_str.parse::<SocketAddr>() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    let request = format!("GET /health HTTP/1.1\r\nHost: {addr_str}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200")
}

/// Read the theme the page last reported from the gateway health endpoint.
fn fetch_theme(host: &str, port: u16) -> Option<String> {
    let addr_str = format!("{}:{}", probe_host(host), port);
    let addr = addr_str.parse::<SocketAddr>().ok()?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(400)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    let request = format!("GET /health HTTP/1.1\r\nHost: {addr_str}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).ok()?;
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    if response.contains("\"theme\":\"warm\"") {
        Some("warm".to_string())
    } else if response.contains("\"theme\":\"cool\"") {
        Some("cool".to_string())
    } else {
        None
    }
}

fn spawn_gateway(target: &GatewayTarget) -> Result<(Child, PathBuf), std::io::Error> {
    fs::create_dir_all(&target.data_dir)
        .map_err(|e| io_error(format!("创建数据目录失败: {e}")))?;
    let log_path = target.data_dir.join("desktop-gateway.log");
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| io_error(format!("打开网关日志失败: {e}")))?;
    let log_err = log
        .try_clone()
        .map_err(|e| io_error(format!("复制日志句柄失败: {e}")))?;
    // Prefer an explicitly provided Node, then the runtime shipped with the app
    // (`runtime/node/node.exe`), and finally PATH `node` for source checkouts.
    let node = match std::env::var("ZHIXU_LING_NODE") {
        Ok(value) if !value.trim().is_empty() => value,
        _ => {
            let bundled = target.root.join("runtime").join("node").join("node.exe");
            if bundled.is_file() {
                bundled.to_string_lossy().into_owned()
            } else {
                "node".to_string()
            }
        }
    };
    let main_script = target.root.join("src").join("main.ts");
    let mut command = Command::new(&node);
    command
        .arg(&main_script)
        .arg("--config")
        .arg(&target.config_path)
        .current_dir(&target.root)
        .env("ZHIXU_LING_DESKTOP_CONTROL", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let child = command
        .spawn()
        .map_err(|e| io_error(format!("无法启动网关 ({node} {}): {e}", main_script.display())))?;
    Ok((child, log_path))
}

fn tail_log(log_path: &Path) -> String {
    match fs::read_to_string(log_path) {
        Ok(text) => text
            .lines()
            .rev()
            .take(12)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n"),
        Err(_) => String::new(),
    }
}

fn terminate_child(mut child: Child) {
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(b"shutdown\n");
        let _ = stdin.flush();
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => {
                if Instant::now() >= deadline {
                    if cfg!(windows) {
                        let _ = Command::new("taskkill")
                            .args(["/PID", &child.id().to_string(), "/T", "/F"])
                            .status();
                    } else {
                        let _ = child.kill();
                    }
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(_) => return,
        }
    }
}

fn supervise_gateway(handle: tauri::AppHandle, target: GatewayTarget) {
    std::thread::spawn(move || loop {
        let exit_code = {
            let state = handle.state::<GatewayProcess>();
            let Ok(mut guard) = state.child.lock() else {
                break;
            };
            let Some(child) = guard.as_mut() else {
                break;
            };
            match child.try_wait() {
                Ok(Some(status)) => {
                    let code = status.code();
                    *guard = None;
                    code
                }
                Ok(None) => {
                    drop(guard);
                    std::thread::sleep(Duration::from_millis(250));
                    continue;
                }
                Err(error) => {
                    append_log(&target.data_dir, &format!("gateway supervisor wait failed: {error}"));
                    break;
                }
            }
        };

        let state = handle.state::<GatewayProcess>();
        if !should_respawn_gateway(exit_code, state.stopping.load(Ordering::SeqCst)) {
            append_log(
                &target.data_dir,
                &format!("gateway supervisor stopped after exit code {exit_code:?}"),
            );
            break;
        }

        append_log(
            &target.data_dir,
            "gateway requested supervised restart (exit code 42); respawning",
        );
        match spawn_gateway(&target) {
            Ok((new_child, log_path)) => {
                let state = handle.state::<GatewayProcess>();
                let stopping = state.stopping.load(Ordering::SeqCst);
                if stopping {
                    terminate_child(new_child);
                    break;
                }
                let child_lock = state.child.lock();
                match child_lock {
                    Ok(mut guard) if !state.stopping.load(Ordering::SeqCst) => {
                        append_log(
                            &target.data_dir,
                            &format!("gateway respawned (pid {}), log {}", new_child.id(), log_path.display()),
                        );
                        *guard = Some(new_child);
                    }
                    _ => terminate_child(new_child),
                }
            }
            Err(error) => {
                append_log(&target.data_dir, &format!("gateway respawn failed: {error}"));
                break;
            }
        }
    });
}

fn stop_gateway(handle: &tauri::AppHandle) {
    let state = handle.state::<GatewayProcess>();
    state.stopping.store(true, Ordering::SeqCst);
    let child = state.child.lock().ok().and_then(|mut guard| guard.take());
    if let Some(child) = child {
        terminate_child(child);
    }
}

fn main() {
    std::panic::set_hook(Box::new(|info| {
        log_info(&format!("PANIC: {info}"));
    }));
    tauri::Builder::default()
        .manage(GatewayProcess::default())
        .on_window_event(|_window, event| {
            log_info(&format!("window event: {event:?}"));
        })
        .setup(|app| {
            let target = match read_target() {
                Ok(target) => target,
                Err(error) => {
                    log_info(&format!("startup failed: {error}"));
                    show_error_box("智序之灵", &format!("启动失败：{error}"));
                    std::process::exit(1);
                }
            };
            let (child, log_path) = match spawn_gateway(&target) {
                Ok(pair) => pair,
                Err(error) => {
                    log_info(&format!("gateway spawn failed: {error}"));
                    show_error_box(
                        "智序之灵",
                        &format!(
                            "无法启动网关：{error}\n\n包内未找到可用的 Node 运行时（runtime/node/node.exe），且系统 PATH 中也没有符合要求的 Node.js（24.22.3+ 或 26.13.1+）。"
                        ),
                    );
                    std::process::exit(1);
                }
            };
            {
                let state = app.state::<GatewayProcess>();
                *state.child.lock().unwrap() = Some(child);
            }

            let deadline = Instant::now() + Duration::from_secs(25);
            let mut exited_early = false;
            while Instant::now() < deadline {
                if gateway_healthy(&target.host, target.port) {
                    break;
                }
                {
                    let state = app.state::<GatewayProcess>();
                    let mut guard = state.child.lock().unwrap();
                    if let Some(child) = guard.as_mut() {
                        if let Ok(Some(status)) = child.try_wait() {
                            exited_early = true;
                            append_log(
                                &target.data_dir,
                                &format!("gateway exited early: {status}\n{}", tail_log(&log_path)),
                            );
                            break;
                        }
                    }
                }
                std::thread::sleep(Duration::from_millis(150));
            }

            if exited_early || !gateway_healthy(&target.host, target.port) {
                let child = app
                    .state::<GatewayProcess>()
                    .child
                    .lock()
                    .ok()
                    .and_then(|mut guard| guard.take());
                if let Some(child) = child {
                    terminate_child(child);
                }
                let message = format!(
                    "网关未能在限定时间内就绪: http://{}:{}/health\n{}",
                    target.host,
                    target.port,
                    tail_log(&log_path)
                );
                append_log(&target.data_dir, &message);
                show_error_box("智序之灵", &message);
                std::process::exit(1);
            }

            let url_str = format!("http://{}:{}/?shell=1", target.host, target.port);
            append_log(
                &target.data_dir,
                &format!("gateway ready at {url_str}; creating window"),
            );
            let url: Url = url_str
                .parse()
                .map_err(|e| io_error(format!("无效网关地址 {url_str}: {e}")))?;
            let webview_dir = target.data_dir.join("webview2");
            fs::create_dir_all(&webview_dir)?;
            log_info(&format!("webview data dir: {}", webview_dir.display()));
            let page_loaded = Arc::new(AtomicBool::new(false));
            let page_loaded_cb = page_loaded.clone();
            let build_result = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("智序之灵")
                .inner_size(1280.0, 860.0)
                .min_inner_size(960.0, 640.0)
                .data_directory(webview_dir)
                .on_page_load(move |_window, payload| {
                    log_info(&format!(
                        "page load: {:?} {}",
                        payload.event(),
                        payload.url()
                    ));
                    if format!("{:?}", payload.event()) == "Finished" {
                        page_loaded_cb.store(true, Ordering::SeqCst);
                    }
                })
                .build();
            if let Err(error) = build_result {
                log_info(&format!("window build failed: {error:?}"));
                let child = app
                    .state::<GatewayProcess>()
                    .child
                    .lock()
                    .ok()
                    .and_then(|mut guard| guard.take());
                if let Some(child) = child {
                    terminate_child(child);
                }
                show_error_box(
                    "智序之灵",
                    &format!("窗口创建失败：{error:?}\n\n请确认已安装 Microsoft Edge WebView2 Runtime。"),
                );
                std::process::exit(1);
            }
            log_info("window built");

            #[cfg(windows)]
            {
                let host = target.host.clone();
                let port = target.port;
                let icon_dir = target.root.join("desktop").join("src-tauri").join("icons");
                let icon_data_dir = target.data_dir.clone();
                std::thread::spawn(move || {
                    let mut last = String::new();
                    loop {
                        if let Some(theme) = fetch_theme(&host, port) {
                            if theme != last {
                                if win_chrome::apply(&theme, &icon_dir) {
                                    log_info(&format!("window chrome theme applied: {theme}"));
                                }
                                if win_chrome::sync_desktop_icon(&theme, &icon_dir, &icon_data_dir) {
                                    log_info(&format!("desktop icon synced: {theme}"));
                                }
                                last = theme;
                            }
                        }
                        std::thread::sleep(Duration::from_millis(2000));
                    }
                });
            }

            if std::env::var("ZHIXU_LING_DESKTOP_SMOKE").ok().as_deref() == Some("1") {
                let handle = app.handle().clone();
                let host = target.host.clone();
                let port = target.port;
                let data_dir = target.data_dir.clone();
                let page_loaded_check = page_loaded.clone();
                let smoke_url = url_str.clone();
                std::thread::spawn(move || {
                    let deadline = Instant::now() + Duration::from_secs(10);
                    let mut loaded = false;
                    let mut healthy = false;
                    while Instant::now() < deadline {
                        loaded = page_loaded_check.load(Ordering::SeqCst);
                        healthy = gateway_healthy(&host, port);
                        if loaded && healthy {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(200));
                    }
                    let passed = loaded && healthy;
                    append_log(
                        &data_dir,
                        &format!(
                            "desktop-smoke {} url={smoke_url} page_loaded={loaded} gateway_healthy={healthy}",
                            if passed { "PASS" } else { "FAIL" }
                        ),
                    );
                    handle.exit(if passed { 0 } else { 1 });
                });
            }

            supervise_gateway(app.handle().clone(), target.clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building 智序之灵 desktop")
        .run(|handle, event| match event {
            tauri::RunEvent::Exit => {
                log_info("run event: Exit");
                stop_gateway(handle);
            }
            tauri::RunEvent::ExitRequested { .. } => log_info("run event: ExitRequested"),
            tauri::RunEvent::WindowEvent { event, .. } => {
                log_info(&format!("run window event: {event:?}"));
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supervisor_only_respawns_explicit_restart_exit() {
        assert!(should_respawn_gateway(Some(GATEWAY_RESTART_EXIT_CODE), false));
        assert!(!should_respawn_gateway(Some(0), false));
        assert!(!should_respawn_gateway(Some(1), false));
        assert!(!should_respawn_gateway(None, false));
        assert!(!should_respawn_gateway(Some(GATEWAY_RESTART_EXIT_CODE), true));
    }
}

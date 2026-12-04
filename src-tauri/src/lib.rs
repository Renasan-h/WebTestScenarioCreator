use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, State};


#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
/// シナリオ一覧をフロントエンドへ返すための情報。
struct ScenarioEntry {
    path: String,
    name: String,
    category: String,
}

/// 対象パスがシナリオファイルの拡張子を持つか判定する。
fn is_scenario_file(path: &std::path::Path) -> bool {
    path.extension().and_then(|extension| extension.to_str()).is_some_and(|extension| extension.eq_ignore_ascii_case("pflow"))
}

/// 管理フォルダーを再帰探索し、シナリオ情報を収集する。
fn collect_scenario_files(
    base: &std::path::Path,
    folder: &std::path::Path,
    depth: usize,
    results: &mut Vec<ScenarioEntry>,
) -> Result<(), String> {
    if depth > 8 || results.len() >= 2000 { return Ok(()); }
    let entries = std::fs::read_dir(folder).map_err(|error| error.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let kind = entry.file_type().map_err(|error| error.to_string())?;
        let path = entry.path();
        if kind.is_dir() {
            if !entry.file_name().to_string_lossy().starts_with('.') {
                collect_scenario_files(base, &path, depth + 1, results)?;
            }
        } else if kind.is_file() && is_scenario_file(&path) {
            let fallback = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
            let name = std::fs::read_to_string(&path).ok()
                .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
                .and_then(|value| value.get("metadata")?.get("name")?.as_str().map(String::from))
                .filter(|value| !value.is_empty())
                .unwrap_or(fallback);
            let category = path.parent().unwrap_or(base).strip_prefix(base)
                .unwrap_or(std::path::Path::new(""))
                .to_string_lossy().replace('\\', "/");
            results.push(ScenarioEntry {
                path: path.to_string_lossy().into_owned(),
                name,
                category: if category.is_empty() { "未分類".into() } else { category },
            });
        }
    }
    Ok(())
}

#[tauri::command]
/// 指定フォルダー内のシナリオ一覧を返すIPCコマンド。
async fn list_scenario_files(directory: String) -> Result<Vec<ScenarioEntry>, String> {
    let base = std::fs::canonicalize(&directory).map_err(|error| error.to_string())?;
    if !base.is_dir() { return Err("ディレクトリを選択してください".into()); }
    let mut results = Vec::new();
    collect_scenario_files(&base, &base, 0, &mut results)?;
    results.sort_by(|a, b| a.category.cmp(&b.category).then_with(|| a.name.cmp(&b.name)));
    Ok(results)
}

#[tauri::command]
/// 指定パスのシナリオを文字列として読み込む。
async fn read_scenario_file(path: String) -> Result<String, String> {
    let file = std::path::Path::new(&path);
    if !is_scenario_file(file) { return Err(".pflow ファイルを選択してください".into()); }
    std::fs::read_to_string(file).map_err(|error| error.to_string())
}

#[tauri::command]
/// 指定パスへシナリオの内容を書き込む。
async fn write_scenario_file(path: String, content: String) -> Result<(), String> {
    let file = std::path::Path::new(&path);
    if !is_scenario_file(file) { return Err(".pflow ファイルのみ保存できます".into()); }
    std::fs::write(file, content).map_err(|error| error.to_string())
}

/// ファイル名やカテゴリ名に使用できない文字・予約名を検査する。
fn valid_scenario_name(name: &str) -> Result<(), String> {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    if name.is_empty() || name.trim() != name || name.ends_with('.') || name.starts_with('.')
        || name.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9" | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9") {
        return Err("使用できない名前です".into());
    }
    Ok(())
}

/// 分類の相対パスを解決し、管理フォルダー内にあることを確認する。
fn category_path(base: &std::path::Path, category: &str) -> Result<std::path::PathBuf, String> {
    let mut folder = base.to_path_buf();
    if !category.is_empty() {
        for part in category.split('/') {
            valid_scenario_name(part)?;
            folder.push(part);
        }
    }
    let folder = folder.canonicalize().map_err(|e| e.to_string())?;
    if !folder.starts_with(base) || !folder.is_dir() { return Err("分類フォルダーが不正です".into()); }
    Ok(folder)
}

#[tauri::command]
/// 空フォルダーを含むカテゴリ一覧を収集する。
fn list_scenario_categories(directory: String) -> Result<Vec<String>, String> {
    /// 探索深度を制限しながら子フォルダーを列挙する。
    fn visit(base: &std::path::Path, folder: &std::path::Path, depth: usize, result: &mut Vec<String>) -> Result<(), String> {
        if depth >= 8 || result.len() >= 2000 { return Ok(()); }
        for entry in std::fs::read_dir(folder).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.file_type().map_err(|e| e.to_string())?.is_dir() && !entry.file_name().to_string_lossy().starts_with('.') {
                let path = entry.path();
                result.push(path.strip_prefix(base).map_err(|e| e.to_string())?.to_string_lossy().replace('\\', "/"));
                visit(base, &path, depth + 1, result)?;
            }
        }
        Ok(())
    }
    let base = std::fs::canonicalize(directory).map_err(|e| e.to_string())?;
    let mut result = Vec::new();
    visit(&base, &base, 0, &mut result)?;
    Ok(result)
}

#[tauri::command]
/// 指定分類の下に新規フォルダーを作成する。
fn create_scenario_category(directory: String, category: String, name: String) -> Result<(), String> {
    valid_scenario_name(&name)?;
    let base = std::fs::canonicalize(directory).map_err(|e| e.to_string())?;
    std::fs::create_dir(category_path(&base, &category)?.join(name)).map_err(|e| e.to_string())
}

/// ルート直下の通常フォルダーであり、空であることを確認する。
fn empty_root_category(directory: &str, category: &str) -> Result<std::path::PathBuf, String> {
    valid_scenario_name(category)?;
    let base = std::fs::canonicalize(directory).map_err(|e| e.to_string())?;
    let folder = base.join(category);
    if !std::fs::symlink_metadata(&folder).map_err(|e| e.to_string())?.file_type().is_dir()
        || folder.canonicalize().map_err(|e| e.to_string())? != folder {
        return Err("通常のカテゴリを指定してください".into());
    }
    if std::fs::read_dir(&folder).map_err(|e| e.to_string())?.next().is_some() {
        return Err("空のカテゴリのみ操作できます".into());
    }
    Ok(folder)
}

#[tauri::command]
/// 空カテゴリを削除する。非空の場合はエラーを返す。
fn delete_scenario_category(directory: String, category: String) -> Result<(), String> {
    std::fs::remove_dir(empty_root_category(&directory, &category)?).map_err(|e| e.to_string())
}

#[tauri::command]
/// 空カテゴリの名前を変更する。同名フォルダーは上書きしない。
fn rename_scenario_category(directory: String, category: String, name: String) -> Result<(), String> {
    valid_scenario_name(&name)?;
    let source = empty_root_category(&directory, &category)?;
    if category == name { return Ok(()); }
    let destination = source.with_file_name(name);
    // 排他的にフォルダーを作成し、既存カテゴリの置き換えを防ぐ。
    std::fs::create_dir(&destination).map_err(|e| e.to_string())?;
    if let Err(e) = std::fs::remove_dir(&source) {
        let _ = std::fs::remove_dir(&destination);
        return Err(e.to_string());
    }
    Ok(())
}

#[tauri::command]
/// 管理内の通常のシナリオファイルを削除する。
fn delete_scenario_file(directory: String, path: String) -> Result<(), String> {
    let base = std::fs::canonicalize(directory).map_err(|e| e.to_string())?;
    let original = std::path::Path::new(&path);
    if !std::fs::symlink_metadata(original).map_err(|e| e.to_string())?.file_type().is_file() {
        return Err("通常のシナリオファイルを指定してください".into());
    }
    let source = original.canonicalize().map_err(|e| e.to_string())?;
    if !source.starts_with(&base) || !is_scenario_file(&source) {
        return Err("管理フォルダー外または対象外のファイルです".into());
    }
    std::fs::remove_file(source).map_err(|e| e.to_string())
}

#[tauri::command]
/// シナリオを移動または名前変更し、移動後のパスを返す。同名ファイルは上書きしない。
fn relocate_scenario_file(directory: String, path: String, category: String, name: Option<String>) -> Result<String, String> {
    let base = std::fs::canonicalize(directory).map_err(|e| e.to_string())?;
    let original = std::path::Path::new(&path);
    if !std::fs::symlink_metadata(original).map_err(|e| e.to_string())?.file_type().is_file() {
        return Err("通常のシナリオファイルを指定してください".into());
    }
    let source = original.canonicalize().map_err(|e| e.to_string())?;
    if !source.starts_with(&base) || !is_scenario_file(&source) { return Err("管理フォルダー外のファイルです".into()); }
    let folder = category_path(&base, &category)?;
    let mut bytes = std::fs::read(&source).map_err(|e| e.to_string())?;
    let destination = if let Some(name) = name {
        valid_scenario_name(&name)?;
        let mut value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        let metadata = value.get_mut("metadata").and_then(|v| v.as_object_mut()).ok_or("メタデータがありません")?;
        metadata.insert("name".into(), serde_json::Value::String(name.clone()));
        bytes = serde_json::to_vec_pretty(&value).map_err(|e| e.to_string())?;
        folder.join(format!("{name}.pflow"))
    } else {
        folder.join(source.file_name().ok_or("ファイル名がありません")?)
    };
    if destination == source { return Err("移動先または名前が現在と同じです".into()); }
    // 排他的に新規作成し、既存シナリオの上書きを防ぐ。
    let mut output = std::fs::OpenOptions::new().write(true).create_new(true).open(&destination).map_err(|e| format!("移動先を作成できません: {e}"))?;
    if let Err(e) = output.write_all(&bytes).and_then(|_| output.sync_all()) {
        drop(output);
        let _ = std::fs::remove_file(&destination);
        return Err(e.to_string());
    }
    drop(output);
    if let Err(e) = std::fs::remove_file(&source) {
        let _ = std::fs::remove_file(&destination);
        return Err(format!("元ファイルを移動できません: {e}"));
    }
    Ok(destination.to_string_lossy().into_owned())
}

#[derive(Default)]
/// ランナープロセスと停止・終了処理の共有状態。
struct RunnerState {
    child: Mutex<Option<Arc<Mutex<Child>>>>,
    stop_gate: Arc<Mutex<()>>,
    cleanup_pending: std::sync::atomic::AtomicBool,
    shutting_down: std::sync::atomic::AtomicBool,
    shutdown_complete: std::sync::atomic::AtomicBool,
}

#[derive(Debug, PartialEq, Eq)]
/// アプリ終了要求に対する処理方針。
enum ExitDecision { Begin, Wait, Allow }

impl RunnerState {
    /// 終了要求の状態を更新し、後続処理を決定する。
    fn request_exit(&self) -> ExitDecision {
        use std::sync::atomic::Ordering::SeqCst;
        if self.shutdown_complete.load(SeqCst) { return ExitDecision::Allow; }
        if self.shutting_down.swap(true, SeqCst) { ExitDecision::Wait }
        else { ExitDecision::Begin }
    }

    /// 終了処理中の新規ランナー起動を拒否する。
    fn ensure_can_start(&self) -> Result<(), String> {
        if self.shutting_down.load(std::sync::atomic::Ordering::SeqCst) {
            Err("アプリ終了処理中です".into())
        } else { Ok(()) }
    }

    // 標準入力を分離して登録することで、初期JSON送信を待たずに停止できる。
    // また、JSONより先にSTOPが送信されることを防ぐ。
    /// 初期入力を分離した状態でランナーを管理対象へ登録する。
    fn publish_runner(&self, active: &mut Option<Arc<Mutex<Child>>>, mut child: Child) -> Result<(Arc<Mutex<Child>>, std::process::ChildStdin), String> {
        let Some(input) = child.stdin.take() else {
            if let Err(error) = force_stop(&mut child) { eprintln!("Runner initialization cleanup failed: {error}"); }
            return Err("Missing stdin".into());
        };
        let child = Arc::new(Mutex::new(child));
        *active = Some(child.clone());
        Ok((child, input))
    }

    // Called with the active slot locked. Keep an unconfirmed process tracked.
    /// 対象ランナーの終了を確認して管理状態を更新する。
    fn release_finished(&self, active: &mut Option<Arc<Mutex<Child>>>, child: &Arc<Mutex<Child>>) -> Result<(), String> {
        use std::sync::atomic::Ordering::SeqCst;
        if !active.as_ref().is_some_and(|current| Arc::ptr_eq(current, child)) { return Ok(()); }
        self.cleanup_pending.store(true, SeqCst);
        if child.lock().map_err(|e| e.to_string())?.try_wait().map_err(|e| e.to_string())?.is_some() {
            *active = None;
            self.cleanup_pending.store(false, SeqCst);
        }
        Ok(())
    }

    /// アプリ終了前にランナーの停止処理を行う。
    fn cleanup_for_exit(&self, grace: std::time::Duration) -> Result<(), String> {
        let child = self.child.lock().map(|slot| slot.clone()).map_err(|e| e.to_string());
        let result = child.and_then(|child| match child {
            Some(child) => serialized_stop(&self.stop_gate, child, grace),
            None => Ok(()),
        });
        self.shutdown_complete.store(true, std::sync::atomic::Ordering::SeqCst);
        result
    }
}

#[tauri::command]
/// デバッグ制御命令を受け付けるIPCコマンド。
async fn debug_control(state: State<'_, RunnerState>, command: String) -> Result<(), String> {
    if command != "STEP" && command != "CONTINUE" { return Err("Invalid debug command".into()); }
    let child = state.child.lock().map_err(|e| e.to_string())?.clone().ok_or("実行中のシナリオがありません")?;
    tauri::async_runtime::spawn_blocking(move || send_debug_command(child, &command))
        .await.map_err(|e| e.to_string())?
}

/// ランナーの標準入力へデバッグ命令を送信する。
fn send_debug_command(child: Arc<Mutex<Child>>, command: &str) -> Result<(), String> {
    let mut input = child.lock().map_err(|e| e.to_string())?.stdin.take()
        .ok_or("制御入力が使用できません")?;
    let result = input.write_all(format!("{command}\n").as_bytes()).and_then(|_| input.flush());
    let mut process = child.lock().map_err(|e| e.to_string())?;
    if result.is_ok() && process.try_wait().map_err(|e| e.to_string())?.is_none() {
        process.stdin = Some(input);
    }
    result.map_err(|e| e.to_string())
}

// Only terminate the child owned by this run, never a process selected by name.
/// ランナープロセスの強制終了を試みる。
fn force_stop(process: &mut Child) -> Result<(), String> {
    if process.try_wait().map_err(|e| e.to_string())?.is_some() { return Ok(()); }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let status = Command::new("taskkill.exe")
            .args(["/PID", &process.id().to_string(), "/T", "/F"])
            .creation_flags(0x08000000)
            .stdout(Stdio::null()).stderr(Stdio::null()).status();
        if matches!(status, Ok(value) if value.success()) { return Ok(()); }
        if process.try_wait().map_err(|e| e.to_string())?.is_none() {
            process.kill().map_err(|e| e.to_string())?;
        }
        return Err("プロセスツリーの終了に失敗しました。ブラウザが残留している可能性があります".into());
    }
    #[cfg(not(windows))]
    process.kill().map_err(|e| e.to_string())
}

/// 猶予時間内の正常停止を試み、必要に応じて強制停止する。
fn stop_runner(child: Arc<Mutex<Child>>, grace: std::time::Duration) -> Result<(), String> {
    stop_runner_with_writer(child, grace, |input| input.write_all(b"STOP\n").and_then(|_| input.flush()))
}

/// 停止命令の送信処理を受け取り、猶予時間と終了状態を管理する。
fn stop_runner_with_writer<F>(child: Arc<Mutex<Child>>, grace: std::time::Duration, write_stop: F) -> Result<(), String>
where F: FnOnce(&mut std::process::ChildStdin) -> std::io::Result<()> + Send + 'static {

    let deadline = std::time::Instant::now() + grace;
    let mut input = {
        let mut process = child.lock().map_err(|e| e.to_string())?;
        if process.try_wait().map_err(|e| e.to_string())?.is_some() { return Ok(()); }
        match process.stdin.take() {
            Some(input) => input,
            None => return force_stop(&mut process),
        }
    };
    // The writer owns stdin, not the process lock. A blocked pipe cannot
    // prevent the deadline loop from terminating the process.
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let sent = write_stop(&mut input).is_ok();
        let _ = tx.send((sent, input));
    });
    let mut sent_input = None;
    loop {
        {
            let mut process = child.lock().map_err(|e| e.to_string())?;
            if process.try_wait().map_err(|e| e.to_string())?.is_some() { return Ok(()); }
            if sent_input.is_none() {
                match rx.try_recv() {
                    Ok((true, input)) => sent_input = Some(input),
                    Ok((false, _)) | Err(std::sync::mpsc::TryRecvError::Disconnected) => return force_stop(&mut process),
                    Err(std::sync::mpsc::TryRecvError::Empty) => {}
                }
            }
            if std::time::Instant::now() >= deadline { return force_stop(&mut process); }
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

// Serialize all stop paths without holding the active-slot or child lock.
/// 排他ロックにより停止要求を直列化する。
fn serialized_stop(gate: &Mutex<()>, child: Arc<Mutex<Child>>, grace: std::time::Duration) -> Result<(), String> {
    let _guard = gate.lock().map_err(|e| e.to_string())?;
    stop_runner(child, grace)
}

#[tauri::command]
/// ランナーの終了確認が残っているか返す。
fn runner_cleanup_pending(state: State<'_, RunnerState>) -> Result<bool, String> {
    let mut active = state.child.lock().map_err(|e| e.to_string())?;
    if state.cleanup_pending.load(std::sync::atomic::Ordering::SeqCst) {
        if let Some(child) = active.clone() {
            state.release_finished(&mut active, &child)?;
        }
    }
    Ok(state.cleanup_pending.load(std::sync::atomic::Ordering::SeqCst))
}

#[tauri::command]
/// 実行中のシナリオの停止を要求するIPCコマンド。
async fn stop_scenario(state: State<'_, RunnerState>) -> Result<(), String> {
    let child = state.child.lock().map_err(|e| e.to_string())?.clone()
        .ok_or("実行中のシナリオがありません")?;
    let gate = state.stop_gate.clone();
    let target = child.clone();
    let result = tauri::async_runtime::spawn_blocking(move || serialized_stop(&gate, child, std::time::Duration::from_secs(5)))
        .await.map_err(|e| e.to_string())?;
    let mut active = state.child.lock().map_err(|e| e.to_string())?;
    if state.cleanup_pending.load(std::sync::atomic::Ordering::SeqCst) {
        state.release_finished(&mut active, &target)?;
    }
    result
}

#[tauri::command]
/// ランナーを起動し、シナリオ入力と実行イベントの中継を行う。
async fn run_scenario(
    app: tauri::AppHandle,
    state: State<'_, RunnerState>,
    scenario_json: String,
    record: Option<bool>,
    debug: Option<bool>,
) -> Result<(), String> {
    let (child_slot, mut initial_input) = {
        let mut active = state.child.lock().map_err(|e| e.to_string())?;
        state.ensure_can_start()?;
        if state.cleanup_pending.load(std::sync::atomic::Ordering::SeqCst) {
            if let Some(previous) = active.clone() {
                state.release_finished(&mut active, &previous)?;
            }
        }
        if active.is_some() { return Err("別のシナリオが実行中です。停止を再試行してください".into()); }
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let portable = exe.parent().ok_or("実行ファイルの場所を取得できません")?.join("runtime");
        let (mut command, root) = if portable.is_dir() {
            let node = portable.join("node.exe");
            let runner = portable.join("sidecar").join("main.ts");
            if !node.is_file() || !runner.is_file() || !portable.join("node_modules").is_dir() || !portable.join("browsers").is_dir() {
                return Err("同梱ランタイムが不足しています。ZIPをすべて展開してください".into());
            }
            let mut command = Command::new(node);
            command.env("PLAYWRIGHT_BROWSERS_PATH", portable.join("browsers"));
            command.env_remove("SCENARIO_CHROMIUM_PATH");
            (command, portable)
        } else {
            // A locally built release may use the original checkout, but a
            // relocated distribution must not execute code from that checkout.
            let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
            let target = root.join("src-tauri").join("target");
            let local_build = exe.canonicalize().ok().zip(target.canonicalize().ok())
                .is_some_and(|(exe, target)| exe.starts_with(target));
            if !local_build || !root.join("sidecar").join("main.ts").is_file()
                || !root.join("node_modules").is_dir() {
                return Err("同梱runtimeフォルダーがありません。配布ZIPを展開するか、開発環境で依存関係をインストールしてください".into());
            }
            (Command::new("node"), root)
        };
        command.arg("--import").arg("tsx").arg("sidecar/main.ts").arg("--stdin");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        if record.unwrap_or(false) { command.arg("--record"); }
        if debug.unwrap_or(false) { command.arg("--debug"); }
        let child = command.current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Node runner could not start: {e}"))?;
        state.publish_runner(&mut active, child)?
    };

    let result = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        let child = child_slot.clone();
        move || -> Result<(), String> {
            let (stdout, stderr) = {
                let mut process = child.lock().map_err(|e| e.to_string())?;
                (process.stdout.take().ok_or("Missing stdout")?,
                 process.stderr.take().ok_or("Missing stderr")?)
            };
            let app_clone = app.clone();
            let output = std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    let _ = app_clone.emit("scenario-log", line);
                }
            });
            let errors = std::thread::spawn(move || {
                BufReader::new(stderr).lines().map_while(Result::ok).collect::<Vec<_>>().join("\n")
            });
            let initial = initial_input.write_all(scenario_json.as_bytes())
                .and_then(|_| initial_input.write_all(b"\n"))
                .and_then(|_| initial_input.flush());
            {
                let mut process = child.lock().map_err(|e| e.to_string())?;
                if let Err(error) = initial {
                    let _ = force_stop(&mut process);
                    return Err(error.to_string());
                }
                if process.try_wait().map_err(|e| e.to_string())?.is_none() {
                    process.stdin = Some(initial_input);
                }
            }
            let status = loop {
                let polled = child.lock().map_err(|e| e.to_string())?.try_wait().map_err(|e| e.to_string())?;
                if let Some(status) = polled { break status; }
                std::thread::sleep(std::time::Duration::from_millis(50));
            };
            let _ = output.join();
            let error_text = errors.join().unwrap_or_default();
            if status.success() { Ok(()) }
            else { Err(if error_text.is_empty() { format!("Runner exited: {status}") } else { error_text }) }
        }
    }).await.map_err(|e| e.to_string());

    // A failed setup or reader task must not leave a live runner untracked.
    if !matches!(&result, Ok(Ok(()))) {
        let gate = state.stop_gate.clone();
        let child = child_slot.clone();
        match tauri::async_runtime::spawn_blocking(move || serialized_stop(&gate, child, std::time::Duration::from_secs(5))).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => eprintln!("Runner cleanup failed: {error}"),
            Err(error) => eprintln!("Runner cleanup task failed: {error}"),
        }
    }
    // Clear only our own process, never a newer run.
    let mut active = state.child.lock().map_err(|e| e.to_string())?;
    state.release_finished(&mut active, &child_slot)?;
    result?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Tauriアプリを初期化し、IPCコマンドと終了処理を登録する。
pub fn run() {
    tauri::Builder::default()
        .manage(RunnerState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![run_scenario, stop_scenario, runner_cleanup_pending, debug_control, list_scenario_files, read_scenario_file, write_scenario_file, list_scenario_categories, create_scenario_category, relocate_scenario_file, delete_scenario_file, delete_scenario_category, rename_scenario_category])
        .build(tauri::generate_context!())
        .expect("error while building scenario studio")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                let state = app.state::<RunnerState>();
                match state.request_exit() {
                    ExitDecision::Allow => return,
                    ExitDecision::Wait => { api.prevent_exit(); return; }
                    ExitDecision::Begin => api.prevent_exit(),
                }
                let app = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let state = app.state::<RunnerState>();
                    if let Err(error) = state.cleanup_for_exit(std::time::Duration::from_secs(5)) {
                        eprintln!("Shutdown cleanup failed: {error}");
                    }
                    // Allow the exit request generated by AppHandle::exit.
                    app.exit(0);
                });
            }
        });
}

#[cfg(test)]
mod scenario_directory_tests {
    use super::*;

    #[test]
    fn finds_nested_pflow_files_and_uses_metadata_name() {
        let root = std::env::temp_dir().join(format!("scenario-index-{}", std::process::id()));
        let nested = root.join("認証");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(root.join("root.pflow"), r#"{"metadata":{"name":"トップ"}} "#).unwrap();
        std::fs::write(nested.join("login.PFLOW"), r#"{"metadata":{"name":"ログイン"}} "#).unwrap();
        std::fs::write(nested.join("notes.txt"), "not a scenario").unwrap();
        let mut results = Vec::new();
        collect_scenario_files(&root, &root, 0, &mut results).unwrap();
        assert_eq!(results.len(), 2);
        assert!(results.iter().any(|item| item.name == "トップ" && item.category == "未分類"));
        assert!(results.iter().any(|item| item.name == "ログイン" && item.category == "認証"));
        std::fs::remove_dir_all(&root).unwrap();
    }
}

#[cfg(test)]
mod runner_stop_tests {
    use super::*;
    use std::time::{Duration, Instant};

    // Node is already required by the development runner.
    fn runner(script: &str, piped: bool) -> Arc<Mutex<Child>> {
        Arc::new(Mutex::new(Command::new("node")
            .args(["-e", script])
            .stdin(if piped { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::null()).stderr(Stdio::null())
            .spawn().expect("Node.js is required for runner tests")))
    }

    fn assert_stopped(child: Arc<Mutex<Child>>, grace: Duration, expected_success: bool) {
        let result = stop_runner(child.clone(), grace);
        let deadline = Instant::now() + Duration::from_secs(3);
        let status = loop {
            let mut process = child.lock().unwrap();
            if let Some(status) = process.try_wait().unwrap() { break Some(status); }
            if Instant::now() >= deadline {
                let _ = process.kill();
                let _ = process.wait();
                break None;
            }
            drop(process);
            std::thread::sleep(Duration::from_millis(50));
        };
        result.expect("stop_runner failed");
        assert_eq!(status.expect("runner remained alive").success(), expected_success);
    }

    #[test]
    fn initial_json_precedes_stop_after_input_restored() {
        let state = RunnerState::default();
        let mut slot = state.child.lock().unwrap();
        let child = Command::new("node")
            .args(["-e", "let first=true; require('node:readline').createInterface({input:process.stdin}).on('line', line => { if(first){first=false; try { if(JSON.parse(line).name !== '日本語') process.exit(2); } catch { process.exit(3); } } else { process.exit(line === 'STOP' ? 0 : 4); } }); setTimeout(() => process.exit(9), 15000);"])
            .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let (child, mut input) = state.publish_runner(&mut slot, child).unwrap();
        drop(slot);
        input.write_all("{\"name\":\"日本語\"}\n".as_bytes()).unwrap();
        input.flush().unwrap();
        child.lock().unwrap().stdin = Some(input);
        assert_stopped(child, Duration::from_secs(5), true);
    }

    #[test]
    fn stop_during_initial_write_can_force_runner_without_stdin() {
        let state = RunnerState::default();
        let mut slot = state.child.lock().unwrap();
        let child = Command::new("node").args(["-e", "setTimeout(() => process.exit(0), 15000);"])
            .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let (child, _input) = state.publish_runner(&mut slot, child).unwrap();
        drop(slot);
        assert_stopped(child, Duration::from_secs(5), false);
    }

    #[test]
    fn missing_initial_stdin_does_not_publish_runner() {
        let state = RunnerState::default();
        let mut slot = state.child.lock().unwrap();
        let child = Command::new("node").args(["-e", "setTimeout(() => process.exit(0), 15000);"])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        assert!(state.publish_runner(&mut slot, child).is_err());
        assert!(slot.is_none());
    }

    #[test]
    fn blocked_pipe_writer_is_released_by_stop() {
        // The child deliberately never reads stdin. Its own timer bounds
        // the test even if the stop implementation regresses.
        let child = runner("setTimeout(() => process.exit(0), 15000);", true);
        let mut input = child.lock().unwrap().stdin.take().unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let writer = std::thread::spawn(move || {
            let payload = vec![b'x'; 8 * 1024 * 1024];
            started_tx.send(()).unwrap();
            let result = input.write_all(&payload);
            let _ = done_tx.send(result);
        });
        started_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        let blocked = matches!(done_rx.recv_timeout(Duration::from_millis(300)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout));
        let start = Instant::now();
        let stopped = stop_runner(child.clone(), Duration::from_millis(200));
        let elapsed = start.elapsed();
        let released = if blocked {
            matches!(done_rx.recv_timeout(Duration::from_secs(3)), Ok(Err(_)))
        } else { false };
        // Always reap the test child, including assertion failure paths.
        let status = {
            let mut process = child.lock().unwrap();
            let status = process.try_wait().unwrap();
            if status.is_none() { let _ = process.kill(); }
            status.unwrap_or_else(|| process.wait().unwrap())
        };
        writer.join().unwrap();
        assert!(blocked, "large pipe write did not block");
        stopped.expect("stop failed");
        assert!(elapsed < Duration::from_secs(10), "stop waited for the child timer");
        assert!(released, "blocked writer did not return an error");
        assert!(!status.success());
    }

    #[test]
    fn stop_writer_timeout_forces_unresponsive_runner() {
        let child = runner("setTimeout(() => process.exit(0), 15000);", true);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let grace = Duration::from_millis(300);
        let start = Instant::now();
        let result = stop_runner_with_writer(child.clone(), grace, move |input| {
            // Substitute a large write for the short STOP line to exercise
            // the same writer thread and deadline with a saturated OS pipe.
            let write = input.write_all(&vec![b'x'; 8 * 1024 * 1024]);
            let _ = done_tx.send(write.is_err());
            write
        });
        let elapsed = start.elapsed();
        let released = done_rx.recv_timeout(Duration::from_secs(3));
        let status = {
            let mut process = child.lock().unwrap();
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                if let Some(status) = process.try_wait().unwrap() { break status; }
                if Instant::now() >= deadline {
                    let _ = process.kill();
                    let _ = process.wait();
                    panic!("runner remained alive after stop");
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        };
        result.expect("stop failed");
        assert!(elapsed >= grace, "stop did not wait for the writer deadline");
        assert!(elapsed < Duration::from_secs(10), "stop waited for the child timer");
        assert_eq!(released.unwrap(), true, "writer did not report a broken pipe");
        assert!(!status.success());
    }

    #[test]
    fn debug_command_restores_input_for_stop() {
        let child = runner("let stepped=false; require('node:readline').createInterface({input:process.stdin}).on('line', line => { if(line === 'STEP') stepped=true; if(line === 'STOP') process.exit(stepped ? 0 : 2); }); setTimeout(() => process.exit(9), 15000);", true);
        send_debug_command(child.clone(), "STEP").unwrap();
        assert_stopped(child, Duration::from_secs(5), true);
    }

    #[test]
    fn unfinished_runner_remains_tracked_until_exit() {
        let state = RunnerState::default();
        let child = runner("setTimeout(() => process.exit(0), 15000);", true);
        let mut active = state.child.lock().unwrap();
        *active = Some(child.clone());
        state.release_finished(&mut active, &child).unwrap();
        assert!(active.as_ref().is_some_and(|current| Arc::ptr_eq(current, &child)));
        assert!(state.cleanup_pending.load(std::sync::atomic::Ordering::SeqCst));
        {
            let mut process = child.lock().unwrap();
            process.kill().unwrap();
            process.wait().unwrap();
        }
        state.release_finished(&mut active, &child).unwrap();
        assert!(active.is_none());
        assert!(!state.cleanup_pending.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn overlapping_stop_and_shutdown_preserve_graceful_exit() {
        let state = Arc::new(RunnerState::default());
        let child = runner("require('node:readline').createInterface({input:process.stdin}).on('line', line => { if(line === 'STOP') setTimeout(() => process.exit(0), 500); }); setTimeout(() => process.exit(9), 15000);", true);
        *state.child.lock().unwrap() = Some(child.clone());
        let other = state.clone();
        let target = child.clone();
        let first = std::thread::spawn(move || serialized_stop(&other.stop_gate, target, Duration::from_secs(5)));
        let deadline = Instant::now() + Duration::from_secs(3);
        let detached = loop {
            if child.lock().unwrap().stdin.is_none() { break true; }
            if Instant::now() >= deadline { break false; }
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(state.request_exit(), ExitDecision::Begin);
        let second = state.cleanup_for_exit(Duration::from_secs(5));
        first.join().unwrap().unwrap();
        second.unwrap();
        assert!(detached);
        assert!(child.lock().unwrap().try_wait().unwrap().unwrap().success());
        assert_eq!(state.request_exit(), ExitDecision::Allow);
    }

    #[test]
    fn stops_cooperative_runner_gracefully() {
        let child = runner("require('node:readline').createInterface({input:process.stdin}).on('line', line => { if(line === 'STOP') process.exit(0); }); setTimeout(() => process.exit(9), 15000);", true);
        assert_stopped(child, Duration::from_secs(5), true);
    }

    #[test]
    fn forces_unresponsive_runner_after_grace() {
        let child = runner("setTimeout(() => process.exit(0), 15000);", true);
        assert_stopped(child, Duration::from_millis(200), false);
    }

    #[test]
    fn forces_runner_without_stdin() {
        let child = runner("setTimeout(() => process.exit(0), 15000);", false);
        assert_stopped(child, Duration::from_secs(5), false);
    }

    #[test]
    fn shutdown_without_runner_blocks_new_runs_and_allows_exit_after_cleanup() {
        let state = RunnerState::default();
        assert!(state.ensure_can_start().is_ok());
        assert_eq!(state.request_exit(), ExitDecision::Begin);
        assert!(state.ensure_can_start().is_err());
        assert_eq!(state.request_exit(), ExitDecision::Wait);
        state.cleanup_for_exit(Duration::ZERO).unwrap();
        assert_eq!(state.request_exit(), ExitDecision::Allow);
        assert!(state.ensure_can_start().is_err());
    }

    #[test]
    fn shutdown_stops_active_runner() {
        let state = RunnerState::default();
        let child = runner("require('node:readline').createInterface({input:process.stdin}).on('line', line => { if(line === 'STOP') process.exit(0); }); setTimeout(() => process.exit(9), 15000);", true);
        *state.child.lock().unwrap() = Some(child.clone());
        assert_eq!(state.request_exit(), ExitDecision::Begin);
        state.cleanup_for_exit(Duration::from_secs(5)).unwrap();
        assert!(child.lock().unwrap().try_wait().unwrap().unwrap().success());
        assert_eq!(state.request_exit(), ExitDecision::Allow);
    }

    #[test]
    fn shutdown_forces_unresponsive_runner() {
        let state = RunnerState::default();
        let child = runner("setTimeout(() => process.exit(0), 15000);", true);
        *state.child.lock().unwrap() = Some(child.clone());
        assert_eq!(state.request_exit(), ExitDecision::Begin);
        let result = state.cleanup_for_exit(Duration::from_millis(200));
        let deadline = Instant::now() + Duration::from_secs(3);
        let status = loop {
            let mut process = child.lock().unwrap();
            if let Some(status) = process.try_wait().unwrap() { break Some(status); }
            if Instant::now() >= deadline {
                let _ = process.kill();
                let _ = process.wait();
                break None;
            }
            drop(process);
            std::thread::sleep(Duration::from_millis(50));
        };
        result.unwrap();
        assert!(!status.expect("runner remained alive").success());
        assert_eq!(state.request_exit(), ExitDecision::Allow);
    }

    #[test]
    fn stopping_exited_runner_is_idempotent() {
        let child = runner("process.exit(0);", true);
        assert!(child.lock().unwrap().wait().unwrap().success());
        assert_stopped(child, Duration::ZERO, true);
    }
}


#[cfg(test)]
mod category_management_tests {
    use super::*;
    struct Workspace(std::path::PathBuf);
    impl Workspace {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("pflow-category-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn directory(&self) -> String { self.0.to_string_lossy().into_owned() }
    }
    impl Drop for Workspace {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }
    #[test]
    fn empty_category_can_be_renamed_and_deleted() {
        let root = Workspace::new();
        create_scenario_category(root.directory(), String::new(), "認証".into()).unwrap();
        rename_scenario_category(root.directory(), "認証".into(), "検索".into()).unwrap();
        assert!(!root.0.join("認証").exists());
        assert!(root.0.join("検索").is_dir());
        delete_scenario_category(root.directory(), "検索".into()).unwrap();
        assert!(!root.0.join("検索").exists());
    }
    #[test]
    fn category_operations_preserve_existing_files_and_reject_collisions() {
        let root = Workspace::new();
        for name in ["source", "target", "occupied"] {
            create_scenario_category(root.directory(), String::new(), name.into()).unwrap();
        }
        let file = root.0.join("occupied").join("test.pflow");
        std::fs::write(&file, b"original").unwrap();
        assert!(rename_scenario_category(root.directory(), "source".into(), "target".into()).is_err());
        assert!(rename_scenario_category(root.directory(), "occupied".into(), "renamed".into()).is_err());
        assert!(delete_scenario_category(root.directory(), "occupied".into()).is_err());
        assert!(delete_scenario_category(root.directory(), "../occupied".into()).is_err());
        assert!(delete_scenario_category(root.directory(), String::new()).is_err());
        assert!(root.0.join("source").is_dir());
        assert!(root.0.join("target").is_dir());
        assert_eq!(std::fs::read(file).unwrap(), b"original");
    }
}

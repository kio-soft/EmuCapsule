use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager};

static FILE_LOCK: Mutex<()> = Mutex::new(());
static SEQUENCE: AtomicU64 = AtomicU64::new(0);

type Result<T> = std::result::Result<T, String>;

fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[derive(Deserialize)]
pub struct LocalFile {
    directory: String,
    name: String,
}

#[derive(Serialize)]
pub struct StoredFile {
    name: String,
    size: i64,
    modified: Option<u64>,
}

fn directory_path(app: &AppHandle, directory: &str) -> Result<PathBuf> {
    if directory.is_empty() {
        return app
            .path()
            .download_dir()
            .or_else(|_| app.path().app_data_dir().map(|p| p.join("downloads")))
            .map(|p| p.join("EmuCapsule"))
            .map_err(err);
    }
    let path = PathBuf::from(directory);
    if !path.is_absolute() {
        return Err("下载目录必须是绝对路径".into());
    }
    Ok(path)
}

fn file_path(app: &AppHandle, file: &LocalFile) -> Result<PathBuf> {
    let name = &file.name;
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains(':')
        || name.contains('\0')
    {
        return Err("文件名无效".into());
    }
    let path = directory_path(app, &file.directory)?.join(name);
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err("不能读写下载目录中的符号链接".into());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(err(e)),
    }
    Ok(path)
}

fn unique_suffix() -> String {
    format!(
        "{}-{}",
        std::process::id(),
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    )
}

async fn blocking<T, F>(action: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(action)
        .await
        .map_err(err)?
}

async fn locked<T, F>(action: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    blocking(move || {
        let _guard = FILE_LOCK.lock().map_err(err)?;
        action()
    })
    .await
}

#[tauri::command]
pub async fn download_check_directory(app: AppHandle, directory: String) -> Result<String> {
    locked(move || {
        let path = directory_path(&app, &directory)?;
        fs::create_dir_all(&path).map_err(err)?;
        if !path.is_dir() {
            return Err("指定的下载位置不是目录".into());
        }
        let probe = path.join(format!(".emucapsule-probe-{}.part", unique_suffix()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe)
            .map_err(err)?;
        let written = file.write_all(&[1]);
        drop(file);
        let removed = fs::remove_file(&probe);
        written.map_err(err)?;
        removed.map_err(err)?;
        path.into_os_string()
            .into_string()
            .map_err(|_| "下载目录包含无法识别的字符".into())
    })
    .await
}

#[tauri::command]
pub async fn download_size(app: AppHandle, file: LocalFile) -> Result<Option<u64>> {
    locked(move || {
        let path = file_path(&app, &file)?;
        match fs::metadata(path) {
            Ok(meta) if meta.is_file() => Ok(Some(meta.len())),
            Ok(_) => Err("目标位置不是文件".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(err(e)),
        }
    })
    .await
}

#[tauri::command]
pub async fn download_list(app: AppHandle, directory: String) -> Result<Vec<StoredFile>> {
    locked(move || {
        let path = directory_path(&app, &directory)?;
        let mut result = Vec::new();
        for entry in fs::read_dir(path).map_err(err)? {
            let entry = entry.map_err(err)?;
            let name = match entry.file_name().into_string() {
                Ok(name) => name,
                Err(_) => continue,
            };
            let meta = fs::symlink_metadata(entry.path()).map_err(err)?;
            let modified = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|time| time.as_millis() as u64);
            result.push(StoredFile {
                name,
                size: if meta.is_file() { meta.len() as i64 } else { -1 },
                modified,
            });
        }
        Ok(result)
    })
    .await
}

fn read_at(path: &Path, offset: u64, length: usize) -> Result<Vec<u8>> {
    let mut file = File::open(path).map_err(err)?;
    file.seek(SeekFrom::Start(offset)).map_err(err)?;
    let mut data = Vec::new();
    file.take(length as u64).read_to_end(&mut data).map_err(err)?;
    Ok(data)
}

#[tauri::command]
pub async fn download_read(
    app: AppHandle,
    file: LocalFile,
    offset: u64,
    length: usize,
) -> Result<Response> {
    locked(move || {
        let path = file_path(&app, &file)?;
        let data = read_at(&path, offset, length.min(4 * 1024 * 1024))?;
        Ok(Response::new(data))
    })
    .await
}

fn decode(value: &str) -> Result<String> {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("文件参数编码无效".into());
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(err)?;
            output.push(u8::from_str_radix(hex, 16).map_err(err)?);
            i += 3;
        } else {
            output.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(output).map_err(err)
}

#[tauri::command]
pub async fn download_write(app: AppHandle, request: Request<'_>) -> Result<()> {
    let header = |name: &str| -> Result<String> {
        let value = request
            .headers()
            .get(name)
            .ok_or_else(|| format!("缺少参数 {name}"))?
            .to_str()
            .map_err(err)?;
        decode(value)
    };
    let file = LocalFile {
        directory: header("x-directory")?,
        name: header("x-name")?,
    };
    let offset: u64 = header("x-offset")?.parse().map_err(err)?;
    let data = match request.body() {
        InvokeBody::Raw(data) => data.clone(),
        InvokeBody::Json(_) => return Err("下载数据格式无效".into()),
    };
    locked(move || {
        if !file.name.starts_with(".emucapsule-") || !file.name.ends_with(".part") {
            return Err("只能写入下载临时文件".into());
        }
        let path = file_path(&app, &file)?;
        let mut output = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(path)
            .map_err(err)?;
        let size = output.metadata().map_err(err)?.len();
        if size != offset {
            return Err("临时文件大小已变化".into());
        }
        output.seek(SeekFrom::Start(offset)).map_err(err)?;
        if let Err(error) = output.write_all(&data) {
            let _ = output.set_len(offset);
            return Err(err(error));
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn download_flush(app: AppHandle, file: LocalFile) -> Result<()> {
    locked(move || {
        let path = file_path(&app, &file)?;
        match OpenOptions::new().write(true).open(path) {
            Ok(file) => file.sync_all().map_err(err),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(err(e)),
        }
    })
    .await
}

#[tauri::command]
pub async fn download_remove(app: AppHandle, file: LocalFile) -> Result<()> {
    locked(move || {
        if !file.name.starts_with(".emucapsule-") || !file.name.ends_with(".part") {
            return Err("只能删除下载临时文件".into());
        }
        let path = file_path(&app, &file)?;
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(err(e)),
        }
    })
    .await
}

#[tauri::command]
pub async fn download_publish(
    app: AppHandle,
    from: LocalFile,
    to: LocalFile,
    replace: bool,
) -> Result<()> {
    locked(move || {
        if !from.name.starts_with(".emucapsule-") || !from.name.ends_with(".part") {
            return Err("发布下载文件的参数无效".into());
        }
        let source = file_path(&app, &from)?;
        let target = file_path(&app, &to)?;
        if !target.exists() {
            return publish_file(&source, &target);
        }
        if !replace {
            return Err("目标文件已存在".into());
        }
        if !target.is_file() {
            return Err("目标位置不是文件".into());
        }
        let backup = source.with_file_name(format!(
            ".emucapsule-backup-{}.part",
            unique_suffix()
        ));
        fs::rename(&target, &backup).map_err(err)?;
        if let Err(error) = publish_file(&source, &target) {
            let _ = fs::rename(&backup, &target);
            return Err(error);
        }
        let _ = fs::remove_file(backup);
        Ok(())
    })
    .await
}

fn publish_file(source: &Path, target: &Path) -> Result<()> {
    match fs::rename(source, target) {
        Ok(()) => Ok(()),
        Err(_) => {
            fs::copy(source, target).map_err(err)?;
            fs::remove_file(source).map_err(err)
        }
    }
}

fn records_path(app: &AppHandle) -> Result<PathBuf> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("downloads.json"))
        .map_err(err)
}

#[tauri::command]
pub async fn download_load_records(app: AppHandle) -> Result<Option<String>> {
    locked(move || {
        let path = records_path(&app)?;
        match fs::read_to_string(path) {
            Ok(data) => Ok(Some(data)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(err(e)),
        }
    })
    .await
}

#[tauri::command]
pub async fn download_save_records(app: AppHandle, data: String) -> Result<()> {
    locked(move || {
        serde_json::from_str::<serde_json::Value>(&data).map_err(err)?;
        let path = records_path(&app)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(err)?;
        }
        let temp = path.with_extension("json.tmp");
        {
            let mut file = File::create(&temp).map_err(err)?;
            file.write_all(data.as_bytes()).map_err(err)?;
            file.sync_all().map_err(err)?;
        }
        fs::rename(temp, path).map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn download_reveal(app: AppHandle, file: LocalFile) -> Result<()> {
    blocking(move || {
        let path = file_path(&app, &file)?;
        let directory = path.parent().ok_or_else(|| "文件路径无效".to_string())?;
        #[cfg(target_os = "windows")]
        let mut command = {
            let mut command = std::process::Command::new("explorer.exe");
            command.arg(directory);
            command
        };
        #[cfg(target_os = "macos")]
        let mut command = {
            let mut command = std::process::Command::new("open");
            command.arg(directory);
            command
        };
        #[cfg(all(unix, not(target_os = "macos")))]
        let mut command = {
            let mut command = std::process::Command::new("xdg-open");
            command.arg(directory);
            command
        };
        command.spawn().map_err(err)?;
        Ok(())
    })
    .await
}

mod downloads;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            downloads::download_check_directory,
            downloads::download_size,
            downloads::download_list,
            downloads::download_read,
            downloads::download_write,
            downloads::download_flush,
            downloads::download_remove,
            downloads::download_publish,
            downloads::download_load_records,
            downloads::download_save_records,
            downloads::download_reveal,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

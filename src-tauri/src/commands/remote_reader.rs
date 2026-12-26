use crate::services::remote_reader::{self, RemoteReaderStatus};

#[tauri::command]
pub async fn get_remote_reader_status() -> Result<RemoteReaderStatus, String> {
    remote_reader::status().await
}

#[tauri::command]
pub async fn set_remote_reader_config(
    enabled: bool,
    port: u16,
) -> Result<RemoteReaderStatus, String> {
    remote_reader::configure(enabled, port).await
}

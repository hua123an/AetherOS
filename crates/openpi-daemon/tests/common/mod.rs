use std::time::Duration;

/// Filesystem socket on Unix, local-only named pipe on Windows. No filesystem
/// existence probe: Windows pipe readiness is observable only by connecting.
pub fn endpoint(label: &str) -> String {
    let id = uuid::Uuid::new_v4().simple();
    #[cfg(windows)]
    return format!(r"\\.\pipe\openpi-test-{label}-{id}");
    #[cfg(unix)]
    std::env::temp_dir()
        .join(format!("opi-{label}-{id}.sock"))
        .to_string_lossy()
        .into_owned()
}

pub async fn connect(endpoint: &str) -> openpi_transport::LocalStream {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match openpi_transport::LocalStream::connect(endpoint).await {
                Ok(stream) => return stream,
                Err(_) => tokio::time::sleep(Duration::from_millis(20)).await,
            }
        }
    })
    .await
    .expect("daemon did not become ready within 10 seconds")
}

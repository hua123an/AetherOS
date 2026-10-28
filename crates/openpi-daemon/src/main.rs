use openpi_daemon::{run_ipc_server, Supervisor};
use openpi_scheduler::Scheduler;
use openpi_storage::Storage;
use std::path::Path;
use tracing::info;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    if std::env::var("RUST_LOG").is_err() {
        std::env::set_var("RUST_LOG", "info");
    }
    tracing_subscriber::fmt::init();

    let state_dir = openpi_engine::config::openpi_dir();
    std::fs::create_dir_all(&state_dir)?;
    let socket_path = match std::env::var("OPENPI_SOCKET_PATH") {
        Ok(endpoint) => openpi_transport::endpoint_for_path(&endpoint)?,
        Err(_) => openpi_transport::default_endpoint(&state_dir)?,
    };
    let db_path = std::env::var("OPENPI_DB_PATH")
        .unwrap_or_else(|_| state_dir.join("openpi.db").to_string_lossy().into_owned());
    let engine_mode = "native-rust";

    // Bundled backends live beside the daemon binary (Resources/openpi/bin).
    // Resolving them here keeps every consumer (scheduler, codex bridge) on the
    // same paths instead of each doing its own env-var read.
    let backends = openpi_engine::BackendPaths::resolve();
    info!("Backends: {}", backends.describe());
    if backends.codex_bin.is_none() {
        tracing::warn!(
            "codex backend missing: turns that bridge into codex will fail until \
             Resources/openpi/bin/codex or OPENPI_CODEX_BIN is present"
        );
    }
    let pi_cli_path = backends
        .pi_bin
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    info!("Starting OpenPI Daemon (Rust Native)");
    info!("Engine Mode: {}", engine_mode);
    info!("Socket: {}", socket_path);
    info!("Database: {}", db_path);

    // D5: one daemon per data directory. Taken before `Storage::open` and before
    // the IPC listener binds, because both halves of the observed duplicate were
    // damage: a second SQLite writer, and a second process owning an engine plus
    // `pi --mode rpc` children behind an endpoint nobody could reach. The lock
    // lives on the fd, so a crash or `kill -9` releases it with the process.
    let instance_lock = openpi_daemon::single_instance::InstanceLock::acquire(Path::new(&db_path))
        .inspect_err(|err| tracing::error!("{err}"))?;
    info!(
        "Single-instance lock: {} (pid {})",
        instance_lock.path().display(),
        instance_lock.pid()
    );

    let storage = Storage::open(&db_path)?;
    storage.recover_interrupted_action_cards(&chrono::Utc::now().to_rfc3339())?;
    let scheduler = Scheduler::new(storage.clone());
    let supervisor = Supervisor::new();
    let cloud = openpi_daemon::CloudSync::new(storage.clone());

    // 事件生产者：把真实系统信号（文件 / Git / 心跳）灌入事件总线
    let bus = supervisor.event_bus.clone();
    let supervisor_for_events = supervisor.clone();
    tokio::spawn(async move {
        openpi_daemon::producers::spawn_all(bus, supervisor_for_events);
    });

    // 主动服务循环：消费事件 → 决策 → 卡片 / 晨报 / 经网关执行
    let supervisor_for_proactive = supervisor.clone();
    let storage_for_proactive = storage.clone();
    tokio::spawn(async move {
        openpi_daemon::run_proactive_loop(supervisor_for_proactive, storage_for_proactive).await;
    });

    // 统一执行网关的真实分发器：把「个人层主动执行」穿透到执行核心。
    // 只读、受超时约束；返回真实 token 消耗供预算 Meter 核销。
    let dispatcher_supervisor = supervisor.clone();
    let dispatcher: openpi_daemon::gateway::Dispatcher = std::sync::Arc::new(
        move |req: openpi_daemon::gateway::PersonalExecutionRequest| {
            let sup = dispatcher_supervisor.clone();
            Box::pin(async move {
                let cwd = req.cwd.clone().unwrap_or_else(|| {
                    std::env::var("HOME")
                        .or_else(|_| std::env::var("USERPROFILE"))
                        .unwrap_or_else(|_| ".".to_string())
                });
                let timeout_secs = req.constraint.timeout_ms.div_ceil(1000).max(1);
                let text = sup
                    .run_ephemeral_subagent_with_policy(
                        &req.context,
                        "proactive-agent",
                        &cwd,
                        timeout_secs,
                        req.is_read_only,
                        Some(req.constraint.tool_call_limit as usize),
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(openpi_daemon::gateway::DispatchOutput {
                    tokens_used: (text.len() / 4) as u64,
                    text,
                })
            })
        },
    );
    supervisor.gateway.set_dispatcher(dispatcher);

    // Spawn cloud sync background loop (no-op until the renderer pushes a token)
    let cloud_for_loop = cloud.clone();
    tokio::spawn(async move {
        openpi_daemon::run_cloud_sync_loop(cloud_for_loop).await;
    });

    // LAN link for the paired phone (off unless lanEnabled; never fatal)
    let supervisor_for_lan = supervisor.clone();
    let storage_for_lan = storage.clone();
    tokio::spawn(async move {
        openpi_daemon::lan::serve(supervisor_for_lan, storage_for_lan).await;
    });

    // Spawn scheduler background loop
    let scheduler_clone = scheduler.clone();
    let supervisor_for_sched = supervisor.clone();
    let storage_clone = storage.clone();
    let pi_cli_clone = pi_cli_path.clone();
    tokio::spawn(async move {
        openpi_daemon::run_scheduler_loop(
            scheduler_clone,
            supervisor_for_sched,
            storage_clone,
            pi_cli_clone,
        )
        .await;
    });

    let supervisor_clone = supervisor.clone();
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::spawn(async move {
        #[cfg(unix)]
        let received = tokio::select! {
            result = tokio::signal::ctrl_c() => result.is_ok(),
            signal = terminate.recv() => signal.is_some(),
        };
        #[cfg(not(unix))]
        let received = tokio::signal::ctrl_c().await.is_ok();
        if received {
            info!(
                "Received termination signal, cleanly reaping all managed session subprocesses..."
            );
            supervisor_clone.shutdown_all().await;
            std::process::exit(0);
        }
    });

    // Reconcile and consolidate long-term memories at daemon startup
    tokio::spawn(async {
        if let Err(e) = openpi_engine::memory_worker::reconcile_all_session_memories() {
            tracing::warn!("Failed to reconcile session memories at startup: {:?}", e);
        }
    });

    run_ipc_server(
        &socket_path,
        supervisor,
        storage,
        scheduler,
        pi_cli_path,
        cloud,
    )
    .await?;

    Ok(())
}

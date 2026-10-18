//! Cloud data sync (phase 1).
//!
//! Mirrors the local SQLite tables `key_values` (only the `profile` key),
//! `tasks` and `task_runs` to Supabase via PostgREST + RLS.
//!
//! Auth model: the renderer owns the Supabase session (it handles refresh-token
//! rotation); it pushes the current `access_token` here. This module NEVER
//! refreshes tokens — on 401 it just records `auth_required` and waits for the
//! renderer to refresh and re-push.

use std::sync::Arc;

use anyhow::{anyhow, Result};
use openpi_storage::{Storage, TaskRecord, TaskRunRecord};
use serde_json::{json, Value};
use tokio::sync::RwLock;
use tracing::{info, warn};

const KV_TABLE: &str = "cloud_kv";
const TASKS_TABLE: &str = "cloud_tasks";
const RUNS_TABLE: &str = "cloud_task_runs";
const FILES_TABLE: &str = "cloud_files";
const CONV_TABLE: &str = "cloud_conversations";
const MSG_TABLE: &str = "cloud_messages";
const SECRETS_TABLE: &str = "cloud_secrets";
const SECRET_NAME: &str = "models";
const SECRET_PASS_KEY: &str = "cloud:secret:pass";

/// Only these `key_values` keys are ever pushed to the cloud (phase 1).
const KV_ALLOWLIST: &[&str] = &["profile"];

const SYNC_INTERVAL_SECS: u64 = 60;

#[derive(Clone, Debug)]
pub struct CloudAuth {
    pub url: String,
    pub anon_key: String,
    pub access_token: String,
    pub expires_at: i64,
    /// Verified by GET /auth/v1/user; never supplied by the renderer.
    pub user_id: String,
}

#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudStatus {
    pub configured: bool,
    pub signed_in: bool,
    pub auth_required: bool,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
    pub pushed: u64,
    pub pulled: u64,
    pub passphrase_set: bool,
}

#[derive(Clone)]
pub struct CloudSync {
    http: reqwest::Client,
    storage: Storage,
    auth: Arc<RwLock<Option<CloudAuth>>>,
    status: Arc<RwLock<CloudStatus>>,
    lock: Arc<tokio::sync::Mutex<()>>,
    leak: Arc<openpi_jev::pillars::LeakHunter>,
}

impl CloudSync {
    pub fn new(storage: Storage) -> Self {
        Self {
            http: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(20))
                .build()
                .expect("cloud http client"),
            storage,
            auth: Arc::new(RwLock::new(None)),
            status: Arc::new(RwLock::new(CloudStatus::default())),
            lock: Arc::new(tokio::sync::Mutex::new(())),
            leak: Arc::new(openpi_jev::pillars::LeakHunter::new()),
        }
    }

    pub async fn set_auth(&self, mut auth: CloudAuth) -> Result<()> {
        // Auth changes and syncs share one mutex: an old request can never finish
        // after a new account has been installed.
        let _guard = self.lock.lock().await;
        let user_id = self.verify_user(&auth).await?;
        auth.user_id = user_id;
        let owner = account_owner(&auth);
        if let Some(previous) = self.storage.get_kv("cloud:owner")? {
            if !previous.is_empty() && previous != owner {
                return Err(anyhow!("cloud account switch refused: local data belongs to another account; use a separate data directory"));
            }
        } else if self.has_legacy_cloud_state()? {
            return Err(anyhow!("cloud legacy state has no verified owner; refusing to mix it with an account (use a separate data directory)"));
        }
        self.storage.set_kv("cloud:owner", &owner)?;
        *self.auth.write().await = Some(auth);
        let mut s = self.status.write().await;
        s.configured = true;
        s.signed_in = true;
        s.auth_required = false;
        s.last_error = None;
        Ok(())
    }

    pub async fn clear_auth(&self) {
        let _guard = self.lock.lock().await;
        *self.auth.write().await = None;
        let mut s = self.status.write().await;
        s.signed_in = false;
    }

    async fn verify_user(&self, auth: &CloudAuth) -> Result<String> {
        let url = format!("{}/auth/v1/user", base_url(auth));
        let res = self
            .http
            .get(url)
            .header("apikey", &auth.anon_key)
            .header("Authorization", format!("Bearer {}", auth.access_token))
            .send()
            .await?;
        if !res.status().is_success() {
            return Err(anyhow!("auth verification failed: {}", res.status()));
        }
        let body: Value = res
            .json()
            .await
            .map_err(|e| anyhow!("auth verification invalid response: {}", e))?;
        let id = body
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!("auth verification response has no user id"))?;
        Ok(id.to_string())
    }

    fn has_legacy_cloud_state(&self) -> Result<bool> {
        Ok(self.storage.list_kv()?.iter().any(|r| {
            r.key.starts_with("cloud:")
                && !r.key.starts_with("cloud:acct:")
                && r.key != "cloud:owner"
        }))
    }

    fn scoped_key(&self, key: &str) -> String {
        let owner = self
            .storage
            .get_kv("cloud:owner")
            .ok()
            .flatten()
            .unwrap_or_default();
        format!(
            "cloud:acct:{:08x}:{}",
            fnv1a32(&owner),
            key.trim_start_matches("cloud:")
        )
    }

    pub async fn is_signed_in(&self) -> bool {
        self.auth.read().await.is_some()
    }

    pub async fn status(&self) -> CloudStatus {
        let mut s = self.status.read().await.clone();
        s.passphrase_set = self.has_passphrase();
        s
    }

    /// Set the end-to-end encryption passphrase for secrets (API keys).
    /// It is kept locally only and is never uploaded.
    pub fn set_passphrase(&self, pass: &str) -> Result<()> {
        let pass = pass.trim();
        if pass.is_empty() {
            return Err(anyhow!("passphrase must not be empty"));
        }
        self.storage
            .set_kv(&self.scoped_key(SECRET_PASS_KEY), pass)?;
        // force an encrypted re-push on the next sync
        let _ = self
            .storage
            .set_kv(&self.scoped_key("cloud:push:wm:cloud_secrets"), "");
        // A new passphrase has to re-encrypt the whole history, not just the messages
        // that come after it: rows already uploaded stay encrypted under the previous
        // key forever otherwise, and every device with the new passphrase reports
        // "wrong passphrase" for them. Clearing the per-conversation watermarks makes
        // the next sync re-push every message, overwriting those rows.
        if let Ok(rows) = self.storage.list_kv() {
            for record in rows {
                if record
                    .key
                    .starts_with(&format!("{}cloud:conv:wm:", self.scoped_key("")))
                {
                    let _ = self.storage.set_kv(&record.key, "");
                }
            }
        }
        Ok(())
    }

    pub fn clear_passphrase(&self) -> Result<()> {
        self.storage.set_kv(&self.scoped_key(SECRET_PASS_KEY), "")?;
        Ok(())
    }

    pub fn has_passphrase(&self) -> bool {
        self.storage
            .get_kv(&self.scoped_key(SECRET_PASS_KEY))
            .ok()
            .flatten()
            .map(|s| !s.is_empty())
            .unwrap_or(false)
    }

    /// Record a local deletion so it propagates on the next push.
    pub fn tombstone(&self, table: &str, id: &str) {
        let _ = self.storage.set_kv(
            &self.scoped_key(&format!("cloud:tomb:{}:{}", table, id)),
            &now_iso(),
        );
    }

    pub async fn sync_now(&self) -> Result<CloudStatus> {
        let _guard = self.lock.lock().await; // serialize auth changes and syncs

        let auth = match self.auth.read().await.clone() {
            Some(a) => a,
            None => return Ok(self.status().await),
        };

        let mut pushed = 0u64;
        let mut pulled = 0u64;
        let mut first_err: Option<String> = None;
        let mut auth_required = false;

        macro_rules! step {
            ($e:expr) => {
                match $e {
                    Ok((p, l)) => {
                        pushed += p;
                        pulled += l;
                    }
                    Err(e) => {
                        let msg = e.to_string();
                        if msg.contains("401") || msg.contains("auth_required") {
                            auth_required = true;
                        }
                        if first_err.is_none() {
                            first_err = Some(msg);
                        }
                    }
                }
            };
        }

        // key_values (allowlisted)
        step!(self.sync_kv(&auth).await);
        // tasks
        step!(self.sync_tasks(&auth).await);
        // task runs
        step!(self.sync_runs(&auth).await);
        // files: memories / skills / preferences
        step!(self.sync_files(&auth).await);
        // project memory (<repo>/.pi/memory)
        step!(self.sync_projects(&auth).await);
        // end-to-end encrypted secrets (API keys) — runs before conversations so
        // the shared salt exists when transcripts are encrypted
        step!(self.sync_secrets(&auth).await);
        // conversation transcripts (encrypted when a passphrase is set, else redacted)
        step!(self.sync_conversations(&auth).await);
        // local deletions
        step!(self.push_tombstones(&auth).await);

        let mut s = self.status.write().await;
        s.configured = true;
        s.signed_in = true;
        s.auth_required = auth_required;
        s.pushed = pushed;
        s.pulled = pulled;
        s.passphrase_set = self.has_passphrase();
        s.last_sync_at = Some(now_iso());
        s.last_error = first_err;
        Ok(s.clone())
    }

    // ── key_values ──────────────────────────────────────────────
    async fn sync_kv(&self, auth: &CloudAuth) -> Result<(u64, u64)> {
        let wm = self.wm("push", KV_TABLE);
        let mut rows = Vec::new();
        for rec in self.storage.list_kv()? {
            if !KV_ALLOWLIST.contains(&rec.key.as_str()) {
                continue;
            }
            if !newer(&rec.updated_at, &wm) {
                continue;
            }
            rows.push(json!({
                "id": rec.key,
                "value": rec.value,
                "updated_at": to_iso(&rec.updated_at),
            }));
        }
        let pushed = self.push_rows(auth, KV_TABLE, "user_id,id", &rows).await?;
        if pushed > 0 || rows.is_empty() {
            if let Some(last) = rows.last().and_then(|r| r["updated_at"].as_str()) {
                let _ = self.set_wm("push", KV_TABLE, last);
            }
        }

        let pulled = self
            .pull_rows(auth, "pull", KV_TABLE, |row| {
                let id = row["id"].as_str().unwrap_or_default().to_string();
                if id.is_empty() || !KV_ALLOWLIST.contains(&id.as_str()) {
                    return Ok(false);
                }
                if let Some(del) = row["deleted_at"].as_str() {
                    if !del.is_empty() {
                        let _ = self.storage.set_kv(&id, "");
                        return Ok(true);
                    }
                }
                let value = row["value"].as_str().unwrap_or_default();
                let updated = row["updated_at"].as_str().unwrap_or_default();
                let local = self
                    .storage
                    .get_kv(&id)?
                    .map(|_| self.local_kv_updated(&id))
                    .unwrap_or_default();
                if newer(updated, &local) {
                    self.storage.upsert_kv_raw(&id, value, updated)?;
                    return Ok(true);
                }
                Ok(false)
            })
            .await?;
        Ok((pushed, pulled))
    }

    fn local_kv_updated(&self, key: &str) -> String {
        self.storage
            .list_kv()
            .ok()
            .and_then(|v| v.into_iter().find(|r| r.key == key).map(|r| r.updated_at))
            .unwrap_or_default()
    }

    // ── tasks ───────────────────────────────────────────────────
    async fn sync_tasks(&self, auth: &CloudAuth) -> Result<(u64, u64)> {
        let wm = self.wm("push", TASKS_TABLE);
        let mut rows = Vec::new();
        for t in self.storage.list_tasks()? {
            if !newer(&t.updated_at, &wm) {
                continue;
            }
            rows.push(task_to_json(&t));
        }
        let pushed = self
            .push_rows(auth, TASKS_TABLE, "user_id,id", &rows)
            .await?;
        if let Some(last) = rows.last().and_then(|r| r["updated_at"].as_str()) {
            let _ = self.set_wm("push", TASKS_TABLE, last);
        }

        let pulled = self
            .pull_rows(auth, "pull", TASKS_TABLE, |row| {
                let id = row["id"].as_str().unwrap_or_default().to_string();
                if id.is_empty() {
                    return Ok(false);
                }
                if let Some(del) = row["deleted_at"].as_str() {
                    if !del.is_empty() {
                        self.storage
                            .delete_task(&id)
                            .map_err(|e| anyhow!("delete task {}: {}", id, e))?;
                        return Ok(true);
                    }
                }
                let updated = row["updated_at"].as_str().unwrap_or_default();
                let local = self
                    .storage
                    .get_task(&id)?
                    .map(|t| t.updated_at)
                    .unwrap_or_default();
                if newer(updated, &local) {
                    self.storage.upsert_task_raw(&task_from_json(row))?;
                    return Ok(true);
                }
                Ok(false)
            })
            .await?;
        Ok((pushed, pulled))
    }

    // ── task runs ───────────────────────────────────────────────
    async fn sync_runs(&self, auth: &CloudAuth) -> Result<(u64, u64)> {
        let wm = self.wm("push", RUNS_TABLE);
        let mut rows = Vec::new();
        let mut newest = wm.clone();
        for r in self.storage.list_all_runs()? {
            let ts = run_ts(&r);
            if !newer(&ts, &wm) {
                continue;
            }
            if newer(&ts, &newest) {
                newest = ts.clone();
            }
            rows.push(run_to_json(&r, &ts));
        }
        let pushed = self
            .push_rows(auth, RUNS_TABLE, "user_id,id", &rows)
            .await?;
        if newest != wm {
            let _ = self.set_wm("push", RUNS_TABLE, &newest);
        }

        let pulled = self
            .pull_rows(auth, "pull", RUNS_TABLE, |row| {
                let id = row["id"].as_str().unwrap_or_default().to_string();
                if id.is_empty() {
                    return Ok(false);
                }
                let updated = row["updated_at"].as_str().unwrap_or_default();
                if !newer(updated, &wm) {
                    return Ok(false);
                }
                self.storage.upsert_run_raw(&run_from_json(row))?;
                Ok(true)
            })
            .await?;
        Ok((pushed, pulled))
    }

    // ── tombstone deletes ───────────────────────────────────────
    async fn push_tombstones(&self, auth: &CloudAuth) -> Result<(u64, u64)> {
        let mut done = 0u64;
        for rec in self.storage.list_kv()? {
            let tomb_prefix = format!("{}cloud:tomb:", self.scoped_key(""));
            let Some(rest) = rec.key.strip_prefix(&tomb_prefix) else {
                continue;
            };
            let rest = rest.to_string();
            let Some((table, id)) = rest.split_once(':') else {
                continue;
            };
            let url = format!(
                "{}/rest/v1/{}?id=eq.{}",
                base_url(auth),
                table,
                urlencoding(id)
            );
            let res = self
                .http
                .patch(url)
                .header("apikey", &auth.anon_key)
                .header("Authorization", format!("Bearer {}", auth.access_token))
                .header("Content-Type", "application/json")
                .header("Prefer", "return=minimal")
                .json(&json!({ "deleted_at": rec.value }))
                .send()
                .await?;
            if res.status().is_success() {
                let _ = self.storage.set_kv(&rec.key, "");
                done += 1;
            } else if res.status().as_u16() == 401 {
                return Err(anyhow!("401 auth_required"));
            }
        }
        Ok((done, 0))
    }

    // ── primitives ──────────────────────────────────────────────
    async fn push_rows(
        &self,
        auth: &CloudAuth,
        table: &str,
        on_conflict: &str,
        rows: &[Value],
    ) -> Result<u64> {
        if rows.is_empty() {
            return Ok(0);
        }
        // 兜底：任何要进 Postgres 的字符串都不能含 NUL。正常路径（collect_files）已经在
        // 源头跳过了含 NUL 的文件，这里防的是其他表/其他调用方，避免一处 NUL 让整批失败。
        let mut nul_scrubbed = 0usize;
        let safe_rows: Vec<Value> = rows
            .iter()
            .map(|row| {
                let (clean, count) = sanitize_nul(row);
                nul_scrubbed += count;
                clean
            })
            .collect();
        if nul_scrubbed > 0 {
            warn!(
                "[CloudSync] scrubbed {} NUL byte(s) before pushing to {} (Postgres text cannot store NUL)",
                nul_scrubbed, table
            );
        }
        let url = format!(
            "{}/rest/v1/{}?on_conflict={}",
            base_url(auth),
            table,
            on_conflict
        );
        let res = self
            .http
            .post(url)
            .header("apikey", &auth.anon_key)
            .header("Authorization", format!("Bearer {}", auth.access_token))
            .header("Content-Type", "application/json")
            .header("Prefer", "resolution=merge-duplicates,return=minimal")
            .json(&safe_rows)
            .send()
            .await?;
        let status = res.status();
        if status.is_success() {
            Ok(rows.len() as u64)
        } else if status.as_u16() == 401 {
            Err(anyhow!("401 auth_required"))
        } else {
            let body = res.text().await.unwrap_or_default();
            Err(anyhow!("push {} failed: {} {}", table, status, body))
        }
    }

    async fn pull_rows<F>(
        &self,
        auth: &CloudAuth,
        wm_prefix: &str,
        table: &str,
        mut apply: F,
    ) -> Result<u64>
    where
        F: FnMut(&Value) -> Result<bool>,
    {
        let wm = self.wm(wm_prefix, table);
        let mut applied = 0u64;
        let mut next_wm = wm.clone();
        let mut offset = 0usize;
        loop {
            // Offset pagination is deliberately retained alongside updated_at ordering:
            // rows sharing a timestamp must not be dropped at a page boundary.
            let mut url = format!(
                "{}/rest/v1/{}?select=*&order=updated_at.asc,id.asc&limit=500&offset={}",
                base_url(auth),
                table,
                offset
            );
            if !wm.is_empty() {
                url.push_str(&format!("&updated_at=gte.{}", urlencoding(&to_iso(&wm))));
            }
            let res = self
                .http
                .get(url)
                .header("apikey", &auth.anon_key)
                .header("Authorization", format!("Bearer {}", auth.access_token))
                .send()
                .await?;
            let status = res.status();
            if status.as_u16() == 401 {
                return Err(anyhow!("401 auth_required"));
            }
            if !status.is_success() {
                let body = res.text().await.unwrap_or_default();
                return Err(anyhow!("pull {} failed: {} {}", table, status, body));
            }
            let rows: Vec<Value> = res.json().await.unwrap_or_default();
            let page_len = rows.len();
            if page_len == 0 {
                break;
            }
            for row in &rows {
                if apply(row)? {
                    applied += 1;
                    if let Some(ts) = row["updated_at"].as_str() {
                        if newer(ts, &next_wm) {
                            next_wm = ts.to_string();
                        }
                    }
                }
            }
            offset += page_len;
            if page_len < 500 {
                break;
            }
        }
        if next_wm != wm {
            let _ = self.set_wm(wm_prefix, table, &next_wm);
        }
        Ok(applied)
    }

    fn wm(&self, prefix: &str, table: &str) -> String {
        self.storage
            .get_kv(&self.scoped_key(&format!("cloud:wm:{}:{}", prefix, table)))
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    fn set_wm(&self, prefix: &str, table: &str, ts: &str) -> Result<()> {
        self.storage.set_kv(
            &self.scoped_key(&format!("cloud:wm:{}:{}", prefix, table)),
            ts,
        )
    }

    // ── files: memories / skills / preferences ──────────────────
    async fn sync_files(&self, auth: &CloudAuth) -> Result<(u64, u64)> {
        let root = openpi_root();
        let wm = self.wm("push", FILES_TABLE);

        let files = collect_files(&root);
        let current: std::collections::HashSet<String> =
            files.iter().map(|f| f.rel.clone()).collect();

        // Deletions: paths we pushed before that no longer exist locally.
        let manifest: Vec<String> = self
            .storage
            .get_kv(&self.scoped_key("cloud:files:manifest"))
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let deleted: Vec<String> = manifest
            .iter()
            .filter(|p| !current.contains(*p))
            .cloned()
            .collect();

        let mut rows = Vec::new();
        let mut newest = wm.clone();
        for f in &files {
            if !newer(&f.mtime, &wm) {
                continue;
            }
            if newer(&f.mtime, &newest) {
                newest = f.mtime.clone();
            }
            rows.push(json!({
                "path": f.rel,
                "content": f.content,
                "updated_at": to_iso(&f.mtime),
            }));
        }
        let mut pushed = self
            .push_rows(auth, FILES_TABLE, "user_id,path", &rows)
            .await?;
        for p in &deleted {
            pushed += self
                .patch_deleted(auth, FILES_TABLE, "path", p, &now_iso())
                .await?;
        }
        if newest != wm {
            let _ = self.set_wm("push", FILES_TABLE, &newest);
        }
        let manifest_json =
            serde_json::to_string(&current.iter().cloned().collect::<Vec<_>>()).unwrap_or_default();
        let _ = self
            .storage
            .set_kv(&self.scoped_key("cloud:files:manifest"), &manifest_json);

        let pulled = self
            .pull_rows(auth, "pull", FILES_TABLE, |row| {
                let rel = row["path"].as_str().unwrap_or_default().to_string();
                if !is_allowed_rel(&rel) {
                    return Ok(false);
                }
                if let Some(del) = row["deleted_at"].as_str() {
                    if !del.is_empty() {
                        std::fs::remove_file(root.join(&rel))
                            .map_err(|e| anyhow!("remove cloud file {}: {}", rel, e))?;
                        return Ok(true);
                    }
                }
                let updated = row["updated_at"].as_str().unwrap_or_default();
                let abs = root.join(&rel);
                let local_mtime = std::fs::metadata(&abs)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
                    .unwrap_or_default();
                if newer(updated, &local_mtime) {
                    if let Some(content) = row["content"].as_str() {
                        if let Some(parent) = abs.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        let _ = std::fs::write(&abs, content);
                        return Ok(true);
                    }
                }
                Ok(false)
            })
            .await?;

        Ok((pushed, pulled))
    }

    // ── conversation transcripts (phase 3, redacted) ────────────
    async fn sync_conversations(&self, auth: &CloudAuth) -> Result<(u64, u64)> {
        let dir = openpi_root().join("sessions");
        if !dir.is_dir() {
            return Ok((0, 0));
        }
        let mut pushed = 0u64;
        let mut pulled = 0u64;

        // Optional end-to-end encryption: with a passphrase we upload the raw
        // transcript encrypted; otherwise we fall back to lossy redaction.
        let pass = self
            .storage
            .get_kv(&self.scoped_key(SECRET_PASS_KEY))
            .ok()
            .flatten()
            .unwrap_or_default();
        let salt: Option<String> = if pass.is_empty() {
            None
        } else {
            self.fetch_secret_salt(auth)
                .await
                .ok()
                .flatten()
                .filter(|s| !s.is_empty())
        };
        let enc_key: Option<[u8; 32]> = match (&salt, pass.is_empty()) {
            (Some(s), false) => derive_key(&pass, s).ok(),
            _ => None,
        };
        let mode = if enc_key.is_some() { "enc" } else { "plain" };

        // ---- push ----
        let mut sessions: Vec<(String, std::path::PathBuf)> = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
                    continue;
                }
                if let Some(sid) = p.file_stem().and_then(|s| s.to_str()) {
                    if is_user_session_id(sid) {
                        sessions.push((sid.to_string(), p));
                    }
                }
            }
        }

        for (sid, path) in sessions {
            let Ok(content) = std::fs::read_to_string(&path) else {
                continue;
            };
            let wm: i64 = self
                .storage
                .get_kv(&self.scoped_key(&format!("cloud:conv:wm:{}:{}", sid, mode)))
                .ok()
                .flatten()
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(-1);

            let mut rows: Vec<Value> = Vec::new();
            let mut last_seq = wm;
            let mut last_ts = String::new();
            let mut first_user = String::new();
            let mut model = String::new();

            for (i, line) in content.lines().enumerate() {
                let idx = i as i64;
                if let Ok(v) = serde_json::from_str::<Value>(line) {
                    if v.get("type").and_then(|t| t.as_str()) == Some("message") {
                        let role = v
                            .get("message")
                            .and_then(|m| m.get("role"))
                            .and_then(|r| r.as_str())
                            .unwrap_or("");
                        if role == "user" && first_user.is_empty() {
                            if let Some(txt) = v
                                .get("message")
                                .and_then(|m| m.get("content"))
                                .and_then(|c| c.as_array())
                                .and_then(|a| {
                                    a.iter()
                                        .find_map(|b| b.get("text").and_then(|t| t.as_str()))
                                })
                            {
                                first_user = txt.chars().take(48).collect();
                            }
                        }
                        if let Some(m) = v
                            .get("message")
                            .and_then(|m| m.get("model"))
                            .and_then(|m| m.as_str())
                        {
                            model = m.to_string();
                        }
                    }
                    if let Some(ts) = v.get("timestamp").and_then(|t| t.as_str()) {
                        last_ts = ts.to_string();
                    }
                }

                if idx <= wm {
                    continue;
                }
                let raw: Value = serde_json::from_str(line).unwrap_or(Value::Null);
                let mid = raw
                    .get("id")
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("line-{}", idx));
                let ts = raw.get("timestamp").and_then(|t| t.as_str()).unwrap_or("");
                let ts_iso = if ts.is_empty() { now_iso() } else { to_iso(ts) };
                let payload: Value = match (&enc_key, &salt) {
                    (Some(key), Some(s)) => {
                        let nonce = random_b64(12);
                        let ct = encrypt(key, &nonce, line.as_bytes())?;
                        json!({ "__enc": { "v": 1, "salt": s, "nonce": nonce, "ct": ct } })
                    }
                    _ => {
                        // No passphrase: redact before it ever leaves the machine.
                        let redacted = self.leak.scan_and_sanitize(line).sanitized_text;
                        serde_json::from_str(&redacted)
                            .unwrap_or_else(|_| json!({ "raw": redacted }))
                    }
                };
                rows.push(json!({
                    "conversation_id": sid,
                    "message_id": mid,
                    "seq": idx,
                    "payload": payload,
                    "updated_at": ts_iso,
                }));
                last_seq = idx;
                if rows.len() >= 200 {
                    pushed += self
                        .push_rows(auth, MSG_TABLE, "user_id,conversation_id,message_id", &rows)
                        .await?;
                    rows.clear();
                }
            }
            if !rows.is_empty() {
                pushed += self
                    .push_rows(auth, MSG_TABLE, "user_id,conversation_id,message_id", &rows)
                    .await?;
            }
            if last_seq > wm {
                let _ = self.storage.set_kv(
                    &self.scoped_key(&format!("cloud:conv:wm:{}:{}", sid, mode)),
                    &last_seq.to_string(),
                );
            }

            let conv_ts = if last_ts.is_empty() {
                now_iso()
            } else {
                to_iso(&last_ts)
            };
            let conv = json!({
                "id": sid,
                "name": if first_user.is_empty() { Value::Null } else { json!(first_user) },
                "model": if model.is_empty() { Value::Null } else { json!(model) },
                "updated_at": conv_ts,
            });
            pushed += self
                .push_rows(auth, CONV_TABLE, "user_id,id", std::slice::from_ref(&conv))
                .await?;
        }

        // ---- pull ----
        let conv_wm = self.wm("pull", CONV_TABLE);
        let mut max_conv_ts = conv_wm.clone();
        let mut conv_offset = 0usize;
        loop {
            let mut url = format!(
                "{}/rest/v1/{}?select=id,updated_at&order=updated_at.asc,id.asc&limit=500&offset={}",
                base_url(auth), CONV_TABLE, conv_offset
            );
            if !conv_wm.is_empty() {
                url.push_str(&format!(
                    "&updated_at=gt.{}",
                    urlencoding(&to_iso(&conv_wm))
                ));
            }
            let res = self
                .http
                .get(url)
                .header("apikey", &auth.anon_key)
                .header("Authorization", format!("Bearer {}", auth.access_token))
                .send()
                .await?;
            let status = res.status();
            if status.as_u16() == 401 {
                return Err(anyhow!("401 auth_required"));
            }
            if !status.is_success() {
                let body = res.text().await.unwrap_or_default();
                return Err(anyhow!("pull {} failed: {} {}", CONV_TABLE, status, body));
            }
            let convs: Vec<Value> = res.json().await.unwrap_or_default();
            let page_len = convs.len();
            for c in &convs {
                let sid = c["id"].as_str().unwrap_or_default().to_string();
                if sid.is_empty() || !is_user_session_id(&sid) {
                    continue;
                }
                if let Some(ts) = c["updated_at"].as_str() {
                    if newer(ts, &max_conv_ts) {
                        max_conv_ts = ts.to_string();
                    }
                }
                pulled += self.pull_messages(auth, &sid, &pass).await?;
            }
            if page_len < 500 {
                break;
            }
            conv_offset += page_len;
        }
        if max_conv_ts != conv_wm {
            let _ = self.set_wm("pull", CONV_TABLE, &max_conv_ts);
        }

        Ok((pushed, pulled))
    }

    async fn pull_messages(&self, auth: &CloudAuth, sid: &str, pass: &str) -> Result<u64> {
        let path = openpi_root()
            .join("sessions")
            .join(format!("{}.jsonl", sid));
        let local_count = std::fs::read_to_string(&path)
            .map(|c| c.lines().count())
            .unwrap_or(0);
        let mut offset = 0usize;
        let mut rows: Vec<Value> = Vec::new();
        loop {
            let url = format!("{}/rest/v1/{}?conversation_id=eq.{}&seq=gte.{}&order=seq.asc&limit=1000&offset={}&select=seq,payload",
                base_url(auth), MSG_TABLE, urlencoding(sid), local_count, offset);
            let res = self
                .http
                .get(url)
                .header("apikey", &auth.anon_key)
                .header("Authorization", format!("Bearer {}", auth.access_token))
                .send()
                .await?;
            let status = res.status();
            if status.as_u16() == 401 {
                return Err(anyhow!("401 auth_required"));
            }
            if !status.is_success() {
                let body = res.text().await.unwrap_or_default();
                return Err(anyhow!("pull {} failed: {} {}", MSG_TABLE, status, body));
            }
            let page: Vec<Value> = res.json().await.unwrap_or_default();
            let n = page.len();
            rows.extend(page);
            if n < 1000 {
                break;
            }
            offset += n;
        }
        if rows.is_empty() {
            return Ok(0);
        }
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)?;
        use std::io::Write;
        let mut n = 0u64;
        let mut keys: std::collections::HashMap<String, [u8; 32]> =
            std::collections::HashMap::new();
        for r in &rows {
            let Some(payload) = r.get("payload") else {
                continue;
            };
            let line = if let Some(enc) = payload.get("__enc") {
                if pass.is_empty() {
                    continue; // encrypted row, but no passphrase on this device
                }
                let salt = enc
                    .get("salt")
                    .and_then(|s| s.as_str())
                    .unwrap_or_default()
                    .to_string();
                let nonce = enc
                    .get("nonce")
                    .and_then(|s| s.as_str())
                    .unwrap_or_default();
                let ct = enc.get("ct").and_then(|s| s.as_str()).unwrap_or_default();
                if salt.is_empty() || nonce.is_empty() || ct.is_empty() {
                    continue;
                }
                let key = match keys.get(&salt) {
                    Some(k) => *k,
                    None => {
                        let k = derive_key(pass, &salt)?;
                        keys.insert(salt.clone(), k);
                        k
                    }
                };
                decrypt(&key, nonce, ct)?
            } else {
                serde_json::to_string(payload).unwrap_or_default()
            };
            if writeln!(file, "{}", line).is_ok() {
                n += 1;
            }
        }
        Ok(n)
    }

    // ── end-to-end encrypted secrets (API keys) ─────────────────
    /// Encrypts `agent/models.json` (provider API keys) with a key derived from
    /// the user's local passphrase and stores only the ciphertext in the cloud.
    /// The passphrase never leaves this machine.
    async fn sync_secrets(&self, auth: &CloudAuth) -> Result<(u64, u64)> {
        let pass = self
            .storage
            .get_kv(&self.scoped_key(SECRET_PASS_KEY))
            .ok()
            .flatten()
            .unwrap_or_default();
        if pass.is_empty() {
            return Ok((0, 0));
        }
        let models_path = openpi_root().join("agent").join("models.json");
        let mut pushed = 0u64;
        let mut pulled = 0u64;

        // ---- push ----
        let content = std::fs::read_to_string(&models_path).unwrap_or_default();
        let mtime = std::fs::metadata(&models_path)
            .ok()
            .and_then(|m| m.modified().ok())
            .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
            .unwrap_or_else(now_iso);
        let last = self
            .storage
            .get_kv(&self.scoped_key("cloud:push:wm:cloud_secrets"))
            .ok()
            .flatten()
            .unwrap_or_default();
        // The salt is shared across devices so they derive the same key; it is
        // established even when there is no payload yet (empty ciphertext).
        let existing_salt = self
            .fetch_secret_salt(auth)
            .await
            .ok()
            .flatten()
            .filter(|s| !s.is_empty());
        let models_changed =
            (last.is_empty() || newer(&mtime, &last)) && !content.trim().is_empty();
        if existing_salt.is_none() || models_changed {
            let salt = existing_salt.unwrap_or_else(|| random_b64(16));
            let key = derive_key(&pass, &salt)?;
            let nonce = random_b64(12);
            let ciphertext = if content.trim().is_empty() {
                String::new()
            } else {
                encrypt(&key, &nonce, content.as_bytes())?
            };
            let ts = now_iso();
            let row = json!({
                "name": SECRET_NAME,
                "salt": salt,
                "nonce": nonce,
                "ciphertext": ciphertext,
                "updated_at": ts.clone(),
            });
            pushed += self
                .push_rows(
                    auth,
                    SECRETS_TABLE,
                    "user_id,name",
                    std::slice::from_ref(&row),
                )
                .await?;
            let _ = self
                .storage
                .set_kv(&self.scoped_key("cloud:push:wm:cloud_secrets"), &mtime);
            let _ = self.set_wm("pull", SECRETS_TABLE, &ts);
        }

        // ---- pull ----
        let wm = self.wm("pull", SECRETS_TABLE);
        let mut url = format!(
            "{}/rest/v1/{}?select=*&order=updated_at.asc&limit=10",
            base_url(auth),
            SECRETS_TABLE
        );
        if !wm.is_empty() {
            url.push_str(&format!("&updated_at=gt.{}", urlencoding(&to_iso(&wm))));
        }
        let res = self
            .http
            .get(url)
            .header("apikey", &auth.anon_key)
            .header("Authorization", format!("Bearer {}", auth.access_token))
            .send()
            .await?;
        let status = res.status();
        if status.as_u16() == 401 {
            return Err(anyhow!("401 auth_required"));
        }
        if !status.is_success() {
            let body = res.text().await.unwrap_or_default();
            return Err(anyhow!(
                "pull {} failed: {} {}",
                SECRETS_TABLE,
                status,
                body
            ));
        }
        let rows: Vec<Value> = res.json().await.unwrap_or_default();
        let mut max_ts = wm.clone();
        for row in &rows {
            if let Some(ts) = row["updated_at"].as_str() {
                if newer(ts, &max_ts) {
                    max_ts = ts.to_string();
                }
            }
            let salt = row["salt"].as_str().unwrap_or_default();
            let nonce = row["nonce"].as_str().unwrap_or_default();
            let ciphertext = row["ciphertext"].as_str().unwrap_or_default();
            if salt.is_empty() || nonce.is_empty() || ciphertext.is_empty() {
                continue;
            }
            match derive_key(&pass, salt).and_then(|k| decrypt(&k, nonce, ciphertext)) {
                Ok(plain) => {
                    let local = std::fs::read_to_string(&models_path).unwrap_or_default();
                    if plain != local {
                        if let Some(parent) = models_path.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        if std::fs::write(&models_path, &plain).is_ok() {
                            pulled += 1;
                        }
                    }
                }
                Err(e) => warn!("cloud: failed to decrypt secret '{}': {}", SECRET_NAME, e),
            }
        }
        if max_ts != wm {
            let _ = self.set_wm("pull", SECRETS_TABLE, &max_ts);
        }

        Ok((pushed, pulled))
    }

    async fn fetch_secret_salt(&self, auth: &CloudAuth) -> Result<Option<String>> {
        let url = format!(
            "{}/rest/v1/{}?name=eq.{}&select=salt&limit=1",
            base_url(auth),
            SECRETS_TABLE,
            urlencoding(SECRET_NAME)
        );
        let res = self
            .http
            .get(url)
            .header("apikey", &auth.anon_key)
            .header("Authorization", format!("Bearer {}", auth.access_token))
            .send()
            .await?;
        if !res.status().is_success() {
            return Ok(None);
        }
        let rows: Vec<Value> = res.json().await.unwrap_or_default();
        Ok(rows
            .first()
            .and_then(|r| r["salt"].as_str())
            .map(|s| s.to_string()))
    }

    /// Remember a workspace root so its `.pi/memory` can be synced later.
    pub fn record_project(&self, cwd: &str) {
        let cwd = cwd.trim();
        if cwd.is_empty() || cwd == "." {
            return;
        }
        let abs = std::fs::canonicalize(cwd)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| cwd.to_string());
        if !std::path::Path::new(&abs)
            .join(".pi")
            .join("memory")
            .is_dir()
        {
            return;
        }
        let mut list: Vec<String> = self
            .storage
            .get_kv(&self.scoped_key("cloud:projects"))
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        if list.iter().any(|p| p == &abs) {
            return;
        }
        list.push(abs);
        if list.len() > 50 {
            list.remove(0);
        }
        if let Ok(ser) = serde_json::to_string(&list) {
            let _ = self
                .storage
                .set_kv(&self.scoped_key("cloud:projects"), &ser);
        }
    }

    // ── project memory: <repo>/.pi/memory (encrypted when a passphrase is set) ──
    async fn sync_projects(&self, auth: &CloudAuth) -> Result<(u64, u64)> {
        let roots: Vec<String> = self
            .storage
            .get_kv(&self.scoped_key("cloud:projects"))
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        if roots.is_empty() {
            return Ok((0, 0));
        }

        let pass = self
            .storage
            .get_kv(&self.scoped_key(SECRET_PASS_KEY))
            .ok()
            .flatten()
            .unwrap_or_default();
        let salt: Option<String> = if pass.is_empty() {
            None
        } else {
            self.fetch_secret_salt(auth)
                .await
                .ok()
                .flatten()
                .filter(|s| !s.is_empty())
        };
        let enc_key: Option<[u8; 32]> = match (&salt, pass.is_empty()) {
            (Some(s), false) => derive_key(&pass, s).ok(),
            _ => None,
        };

        let mut pushed = 0u64;
        let mut pulled = 0u64;

        // ---- push ----
        let wm = self.wm("push-projects", FILES_TABLE);
        let mut rows = Vec::new();
        let mut newest = wm.clone();
        for root in &roots {
            let pi = std::path::Path::new(root).join(".pi").join("memory");
            if !pi.is_dir() {
                continue;
            }
            let key = project_key(root);
            let mut files = Vec::new();
            collect_project_files(&pi, &pi, &mut files);
            for f in files {
                if !newer(&f.mtime, &wm) {
                    continue;
                }
                if newer(&f.mtime, &newest) {
                    newest = f.mtime.clone();
                }
                let content = match (&enc_key, &salt) {
                    (Some(k), Some(s)) => {
                        let nonce = random_b64(12);
                        let ct = encrypt(k, &nonce, f.content.as_bytes())?;
                        json!({ "__enc": { "v": 1, "salt": s, "nonce": nonce, "ct": ct } })
                            .to_string()
                    }
                    _ => f.content.clone(),
                };
                rows.push(json!({
                    "path": format!("projects/{}/{}", key, f.rel),
                    "content": content,
                    "updated_at": to_iso(&f.mtime),
                }));
            }
        }
        if !rows.is_empty() {
            pushed += self
                .push_rows(auth, FILES_TABLE, "user_id,path", &rows)
                .await?;
        }
        if newest != wm {
            let _ = self.set_wm("push-projects", FILES_TABLE, &newest);
        }

        // ---- pull ----
        let roots_by_key: std::collections::HashMap<String, String> =
            roots.iter().map(|r| (project_key(r), r.clone())).collect();
        pulled += self
            .pull_rows(auth, "pull-projects", FILES_TABLE, |row| {
                let Some(path) = row["path"].as_str() else {
                    return Ok(false);
                };
                let Some(rest) = path.strip_prefix("projects/") else {
                    return Ok(false);
                };
                let Some((key, rel)) = rest.split_once('/') else {
                    return Ok(false);
                };
                if rel.contains("..") {
                    return Ok(false);
                }
                let Some(root) = roots_by_key.get(key) else {
                    return Ok(false); // project not present on this machine
                };
                let abs = std::path::Path::new(root)
                    .join(".pi")
                    .join("memory")
                    .join(rel);
                if let Some(del) = row["deleted_at"].as_str() {
                    if !del.is_empty() {
                        std::fs::remove_file(&abs)
                            .map_err(|e| anyhow!("remove project file {}: {}", path, e))?;
                        return Ok(true);
                    }
                }
                let updated = row["updated_at"].as_str().unwrap_or_default();
                let local_mtime = std::fs::metadata(&abs)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
                    .unwrap_or_default();
                if !newer(updated, &local_mtime) {
                    return Ok(false);
                }
                let Some(content) = row["content"].as_str() else {
                    return Ok(false);
                };
                let plain = if content.trim_start().starts_with("{\"__enc\"") {
                    let Ok(v) = serde_json::from_str::<Value>(content) else {
                        return Ok(false);
                    };
                    if pass.is_empty() {
                        return Ok(false);
                    }
                    let enc = &v["__enc"];
                    let salt = enc["salt"].as_str().unwrap_or_default();
                    let nonce = enc["nonce"].as_str().unwrap_or_default();
                    let ct = enc["ct"].as_str().unwrap_or_default();
                    if salt.is_empty() || nonce.is_empty() || ct.is_empty() {
                        return Ok(false);
                    }
                    match derive_key(&pass, salt).and_then(|k| decrypt(&k, nonce, ct)) {
                        Ok(p) => p,
                        Err(_) => return Ok(false),
                    }
                } else {
                    content.to_string()
                };
                if let Some(parent) = abs.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                Ok(std::fs::write(&abs, plain).is_ok())
            })
            .await?;

        Ok((pushed, pulled))
    }

    async fn patch_deleted(
        &self,
        auth: &CloudAuth,
        table: &str,
        col: &str,
        key: &str,
        ts: &str,
    ) -> Result<u64> {
        let url = format!(
            "{}/rest/v1/{}?{}=eq.{}",
            base_url(auth),
            table,
            col,
            urlencoding(key)
        );
        let res = self
            .http
            .patch(url)
            .header("apikey", &auth.anon_key)
            .header("Authorization", format!("Bearer {}", auth.access_token))
            .header("Content-Type", "application/json")
            .header("Prefer", "return=minimal")
            .json(&json!({ "deleted_at": ts }))
            .send()
            .await?;
        if res.status().as_u16() == 401 {
            return Err(anyhow!("401 auth_required"));
        }
        if !res.status().is_success() {
            let status = res.status();
            let body = res.text().await.unwrap_or_default();
            return Err(anyhow!("delete {} failed: {} {}", table, status, body));
        }
        Ok(1)
    }
}

/// Background sync loop: every 60s, if signed in, run a sync.
pub async fn run_cloud_sync_loop(cloud: CloudSync) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(SYNC_INTERVAL_SECS)).await;
        if !cloud.is_signed_in().await {
            continue;
        }
        match cloud.sync_now().await {
            Ok(st) => {
                if let Some(err) = st.last_error {
                    warn!("[CloudSync] sync completed with error: {}", err);
                } else {
                    info!(
                        "[CloudSync] synced (pushed {}, pulled {})",
                        st.pushed, st.pulled
                    );
                }
            }
            Err(e) => warn!("[CloudSync] sync failed: {}", e),
        }
    }
}

// ── helpers ─────────────────────────────────────────────────────

fn account_owner(auth: &CloudAuth) -> String {
    format!(
        "{:08x}",
        fnv1a32(&format!(
            "{}\0{}",
            auth.url.trim_end_matches('/'),
            auth.user_id
        ))
    )
}

fn base_url(auth: &CloudAuth) -> String {
    auth.url.trim_end_matches('/').to_string()
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// Normalize a local RFC3339 timestamp to a PostgREST-friendly UTC RFC3339.
fn to_iso(s: &str) -> String {
    match chrono::DateTime::parse_from_rfc3339(s) {
        Ok(dt) => dt.with_timezone(&chrono::Utc).to_rfc3339(),
        Err(_) => s.to_string(),
    }
}

/// true when `a` is strictly newer than `b` (empty `b` counts as older).
fn newer(a: &str, b: &str) -> bool {
    if a.is_empty() {
        return false;
    }
    if b.is_empty() {
        return true;
    }
    match (
        chrono::DateTime::parse_from_rfc3339(a),
        chrono::DateTime::parse_from_rfc3339(b),
    ) {
        (Ok(x), Ok(y)) => x > y,
        _ => a > b,
    }
}

fn urlencoding(s: &str) -> String {
    // Minimal percent-encoding for query values (timestamps / ids).
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b':' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn run_ts(r: &TaskRunRecord) -> String {
    r.finished_at
        .clone()
        .or_else(|| r.started_at.clone())
        .unwrap_or_else(|| r.created_at.clone())
}

fn task_to_json(t: &TaskRecord) -> Value {
    json!({
        "id": t.id,
        "title": t.title,
        "prompt": t.prompt,
        "cwd": t.cwd,
        "schedule": t.schedule,
        "status": t.status,
        "next_run_at": t.next_run_at,
        "model": t.model,
        "steps": t.steps,
        "created_at": t.created_at,
        "updated_at": to_iso(&t.updated_at),
    })
}

fn task_from_json(row: &Value) -> TaskRecord {
    let s = |k: &str| row[k].as_str().map(|x| x.to_string());
    TaskRecord {
        id: s("id").unwrap_or_default(),
        title: s("title").unwrap_or_default(),
        prompt: s("prompt").unwrap_or_default(),
        cwd: s("cwd"),
        schedule: s("schedule").unwrap_or_else(|| "{}".into()),
        status: s("status").unwrap_or_else(|| "active".into()),
        next_run_at: s("next_run_at"),
        created_at: s("created_at").unwrap_or_else(now_iso),
        updated_at: s("updated_at").unwrap_or_else(now_iso),
        model: s("model"),
        steps: s("steps"),
    }
}

fn run_to_json(r: &TaskRunRecord, ts: &str) -> Value {
    json!({
        "id": r.id,
        "task_id": r.task_id,
        "status": r.status,
        "trigger": r.trigger,
        "created_at": r.created_at,
        "started_at": r.started_at,
        "finished_at": r.finished_at,
        "exit_code": r.exit_code,
        "result": r.result,
        "error": r.error,
        "attempt": r.attempt,
        "updated_at": to_iso(ts),
    })
}

fn run_from_json(row: &Value) -> TaskRunRecord {
    let s = |k: &str| row[k].as_str().map(|x| x.to_string());
    TaskRunRecord {
        id: s("id").unwrap_or_default(),
        task_id: s("task_id").unwrap_or_default(),
        status: s("status").unwrap_or_else(|| "unknown".into()),
        trigger: s("trigger").unwrap_or_else(|| "cloud".into()),
        created_at: s("created_at").unwrap_or_else(now_iso),
        started_at: s("started_at"),
        finished_at: s("finished_at"),
        exit_code: row["exit_code"].as_i64().map(|n| n as i32),
        result: s("result"),
        error: s("error"),
        attempt: row["attempt"].as_i64().map(|n| n as i32),
    }
}

// ── file collection (phase 2: memories / skills / preferences) ──

struct SyncFile {
    rel: String,
    content: String,
    mtime: String,
}

const FILE_MAX_BYTES: u64 = 256 * 1024;

fn openpi_root() -> std::path::PathBuf {
    if let Ok(p) = std::env::var("OPENPI_DIR") {
        return std::path::PathBuf::from(p);
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    std::path::PathBuf::from(home).join(".openpi")
}

/// Allowlist of paths (relative to ~/.openpi) that may ever be synced.
/// Explicitly excludes secrets (models.json, auth.json), sessions, runs, logs.
fn is_allowed_rel(rel: &str) -> bool {
    if rel.contains("..") || rel.starts_with('/') {
        return false;
    }
    if rel.starts_with("memories/") || rel.starts_with("agent/skills/") {
        return true;
    }
    matches!(
        rel,
        "agent/settings.json"
            | "agent/app_settings.json"
            | "agent/HANDBOOK.md"
            | "agent/MEMORY.md"
            | "agent/profile.json"
    )
}

/// Exclude internal sessions (subagents, scheduled-task runs) from cloud sync.
fn is_user_session_id(sid: &str) -> bool {
    !sid.starts_with("subagent-") && !sid.starts_with("task-session-")
}

// ── crypto helpers (end-to-end encrypted secrets) ───────────────

fn b64(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn unb64(s: &str) -> Result<Vec<u8>> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .map_err(|e| anyhow!("base64: {}", e))
}

fn random_b64(n: usize) -> String {
    use rand::RngCore;
    let mut buf = vec![0u8; n];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    b64(&buf)
}

/// Argon2id(passphrase, salt) -> 32-byte key.
fn derive_key(pass: &str, salt_b64: &str) -> Result<[u8; 32]> {
    let salt = unb64(salt_b64)?;
    let mut key = [0u8; 32];
    argon2::Argon2::default()
        .hash_password_into(pass.as_bytes(), &salt, &mut key)
        .map_err(|e| anyhow!("argon2: {}", e))?;
    Ok(key)
}

fn encrypt(key: &[u8; 32], nonce_b64: &str, plain: &[u8]) -> Result<String> {
    use aes_gcm::aead::{Aead, KeyInit};
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(key).map_err(|e| anyhow!("cipher: {}", e))?;
    let nonce = unb64(nonce_b64)?;
    let ciphertext = cipher
        .encrypt(aes_gcm::Nonce::from_slice(&nonce), plain)
        .map_err(|e| anyhow!("encrypt: {}", e))?;
    Ok(b64(&ciphertext))
}

fn decrypt(key: &[u8; 32], nonce_b64: &str, ct_b64: &str) -> Result<String> {
    use aes_gcm::aead::{Aead, KeyInit};
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(key).map_err(|e| anyhow!("cipher: {}", e))?;
    let nonce = unb64(nonce_b64)?;
    let ciphertext = unb64(ct_b64)?;
    let plain = cipher
        .decrypt(aes_gcm::Nonce::from_slice(&nonce), ciphertext.as_ref())
        .map_err(|e| anyhow!("decrypt: {}", e))?;
    String::from_utf8(plain).map_err(|e| anyhow!("utf8: {}", e))
}

/// Portable project identity: prefer the git remote (same across machines and
/// checkout paths), fall back to a hash of the absolute path.
fn project_key(root: &str) -> String {
    let remote = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["remote", "get-url", "origin"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());
    let (name, basis) = match remote {
        Some(r) => {
            let n = r
                .trim_end_matches(".git")
                .rsplit(['/', ':'])
                .next()
                .unwrap_or("repo")
                .to_string();
            (n, r)
        }
        None => {
            let n = std::path::Path::new(root)
                .file_name()
                .and_then(|x| x.to_str())
                .unwrap_or("project")
                .to_string();
            (n, root.to_string())
        }
    };
    let safe: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    format!("{}-{:08x}", safe, fnv1a32(&basis))
}

fn fnv1a32(s: &str) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for b in s.as_bytes() {
        h ^= *b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h
}

/// Collect `.pi/memory` text files, skipping derived artifacts and backups.
fn collect_project_files(dir: &std::path::Path, base: &std::path::Path, out: &mut Vec<SyncFile>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name == "backups" || name == "archive" {
                continue;
            }
            collect_project_files(&path, base, out);
            continue;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if !matches!(ext, "md" | "json" | "txt") {
            continue;
        }
        if meta.len() == 0 || meta.len() > FILE_MAX_BYTES {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(rel_path) = path.strip_prefix(base) else {
            continue;
        };
        let rel = rel_path.to_string_lossy().replace('\\', "/");
        let mtime = meta
            .modified()
            .ok()
            .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
            .unwrap_or_else(now_iso);
        out.push(SyncFile {
            rel,
            content,
            mtime,
        });
    }
}

fn collect_files(root: &std::path::Path) -> Vec<SyncFile> {
    let mut out = Vec::new();
    for sub in ["memories", "agent"] {
        let dir = root.join(sub);
        if dir.is_dir() {
            walk_dir(root, &dir, &mut out);
        }
    }
    out
}

fn walk_dir(root: &std::path::Path, dir: &std::path::Path, out: &mut Vec<SyncFile>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            walk_dir(root, &path, out);
            continue;
        }
        let Ok(rel_path) = path.strip_prefix(root) else {
            continue;
        };
        let rel = rel_path.to_string_lossy().replace('\\', "/");
        if !is_allowed_rel(&rel) {
            continue;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if !matches!(
            ext,
            "md" | "json" | "txt" | "py" | "sh" | "js" | "ts" | "toml" | "yaml" | "yml"
        ) {
            continue;
        }
        if meta.len() == 0 || meta.len() > FILE_MAX_BYTES {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        // NUL 是合法 UTF-8，能通过 read_to_string，却会被 Postgres 的 text 列拒绝，
        // 让**整批** push 失败。这些文件（例如内嵌真实 NUL 的 payload 参考文档）里的
        // NUL 有语义，剥离会篡改内容，所以直接不同步、只记一条日志。
        if has_nul(&content) {
            warn!(
                "[CloudSync] skip {}: {} NUL byte(s), which Postgres text cannot store",
                rel,
                content.matches('\0').count()
            );
            continue;
        }
        let mtime = meta
            .modified()
            .ok()
            .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
            .unwrap_or_else(now_iso);
        out.push(SyncFile {
            rel,
            content,
            mtime,
        });
    }
}

/// Postgres 的 `text` 列**不接受 NUL 字节**（`22P05 unsupported Unicode escape
/// sequence`），而 `\0` 是合法 UTF-8，`read_to_string` 会照单全收。真机上
/// `~/.openpi/agent/skills/...` 里有几份渗透测试 payload 参考文档内嵌了真实 NUL，
/// 结果是**整批 `cloud_files` push 全挂**（每 80s 报一次 400），所以必须显式处理。
fn has_nul(s: &str) -> bool {
    s.as_bytes().contains(&0)
}

/// 兜底替换：NUL → U+FFFD，保证任何走到 PostgREST 的字符串都能落库。
fn strip_nul(s: &str) -> String {
    s.replace('\0', "\u{FFFD}")
}

/// 递归清洗一个 JSON 值里的 NUL，返回 (清洗后的值, 替换掉的 NUL 个数)。
fn sanitize_nul(value: &Value) -> (Value, usize) {
    match value {
        Value::String(s) if has_nul(s) => (Value::String(strip_nul(s)), s.matches('\0').count()),
        Value::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            let mut count = 0;
            for item in items {
                let (v, n) = sanitize_nul(item);
                out.push(v);
                count += n;
            }
            (Value::Array(out), count)
        }
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            let mut count = 0;
            for (key, val) in map {
                let (v, n) = sanitize_nul(val);
                out.insert(key.clone(), v);
                count += n;
            }
            (Value::Object(out), count)
        }
        other => (other.clone(), 0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_owner_binds_url_and_verified_user() {
        let base = CloudAuth {
            url: "https://one.example".into(),
            anon_key: "a".into(),
            access_token: "t".into(),
            expires_at: 0,
            user_id: "user-a".into(),
        };
        let mut other_user = base.clone();
        other_user.user_id = "user-b".into();
        let mut other_url = base.clone();
        other_url.url = "https://two.example".into();
        assert_ne!(account_owner(&base), account_owner(&other_user));
        assert_ne!(account_owner(&base), account_owner(&other_url));
    }

    #[test]
    fn nul_bytes_are_detected_and_stripped() {
        assert!(!has_nul("plain markdown"));
        assert!(has_nul("payload file\u{0}with embedded nul"));
        assert_eq!(strip_nul("a\u{0}b\u{0}"), "a\u{FFFD}b\u{FFFD}");
    }

    #[test]
    fn sanitize_nul_walks_nested_json_and_counts_replacements() {
        let row = json!({
            "path": "agent/skills/x.md",
            "content": "line\u{0}one",
            "tags": ["a\u{0}", "clean"],
            "meta": { "note": "ok", "raw": "\u{0}" },
            "size": 12,
        });
        let (clean, count) = sanitize_nul(&row);
        assert_eq!(
            count, 3,
            "content / tags[0] / meta.raw 三处共 3 个 NUL 都应被计入"
        );
        assert!(!clean.to_string().contains('\u{0}'));
        assert_eq!(clean["content"], json!("line\u{FFFD}one"));
        assert_eq!(clean["meta"]["note"], json!("ok"));
        assert_eq!(clean["size"], json!(12));
    }

    #[test]
    fn sanitize_nul_leaves_clean_rows_untouched() {
        let row = json!({ "path": "agent/settings.json", "content": "{}" });
        let (clean, count) = sanitize_nul(&row);
        assert_eq!(count, 0);
        assert_eq!(clean, row);
    }

    #[test]
    fn collect_files_skips_files_containing_nul() {
        // 真机上就是这类文件（`agent/skills/...` 里内嵌 NUL 的 payload 参考文档）让整批 push 400。
        // 路径要落在 is_allowed_rel 的白名单内，否则这个测试证明不了任何事。
        let root = std::env::temp_dir().join(format!("openpi-nul-test-{}", std::process::id()));
        let dir = root.join("agent").join("skills");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("good.md"), "# fine\n").unwrap();
        std::fs::write(dir.join("bad.md"), "# payload\n\u{0}\u{0}\n").unwrap();
        std::fs::write(dir.join("binary.png"), [0u8, 1, 2]).unwrap(); // 扩展名不在白名单

        let files = collect_files(&root);
        let names: Vec<&str> = files.iter().map(|f| f.rel.as_str()).collect();
        assert!(
            names.contains(&"agent/skills/good.md"),
            "正常文件必须同步: {names:?}"
        );
        assert!(
            !names.iter().any(|n| n.ends_with("bad.md")),
            "含 NUL 的文件必须被跳过: {names:?}"
        );
        assert!(!names.iter().any(|n| n.ends_with(".png")));
        assert!(files.iter().all(|f| !has_nul(&f.content)));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn print_reference_envelope() {
        // Prints a real envelope produced by the Rust side so the browser path can be
        // checked against it. Run with --nocapture.
        let salt: Vec<u8> = (0u8..16).collect();
        let salt_b64 = b64(&salt);
        let key = derive_key("openpi-compat", &salt_b64).unwrap();
        let nonce_b64 = b64(&[7u8; 12]);
        let ct = encrypt(&key, &nonce_b64, b"HELLO-OPENPI").unwrap();
        println!("ENVELOPE salt={} nonce={} ct={}", salt_b64, nonce_b64, ct);
    }

    #[test]
    fn key_derivation_is_deterministic() {
        let salt = random_b64(16);
        let a = derive_key("correct horse battery staple", &salt).unwrap();
        let b = derive_key("correct horse battery staple", &salt).unwrap();
        assert_eq!(a, b);
        assert_ne!(a, derive_key("different passphrase", &salt).unwrap());
    }

    #[test]
    fn argon2_matches_the_browser_implementation() {
        // Cross-implementation vector: the mobile app derives the same key in the
        // browser with hash-wasm. The parameters come from argon2::Argon2::default()
        // — Argon2id, v0x13, t=2, m=19456 KiB, p=1 — and the browser side must use
        // exactly those. Getting t_cost wrong (3 reads as more secure) silently
        // produces a different key and every synced transcript fails to decrypt.
        let salt: Vec<u8> = (0u8..16).collect();
        let key = derive_key("openpi-compat", &b64(&salt)).unwrap();
        let hex: String = key.iter().map(|byte| format!("{:02x}", byte)).collect();
        assert_eq!(
            hex, "47554913fd14f8e59def5a0c18eb2fb6cabd65829623f94db625d8b86750e04e",
            "rust argon2id drifted from the value the browser derives"
        );
    }

    #[test]
    fn encrypt_decrypt_round_trip() {
        let salt = random_b64(16);
        let key = derive_key("hunter2", &salt).unwrap();
        let nonce = random_b64(12);
        let plain = r#"{"hello":"世界","key":"sk-secret"}"#;
        let ct = encrypt(&key, &nonce, plain.as_bytes()).unwrap();
        assert_ne!(ct, plain);
        assert_eq!(decrypt(&key, &nonce, &ct).unwrap(), plain);
    }

    #[test]
    fn wrong_passphrase_cannot_decrypt() {
        let salt = random_b64(16);
        let nonce = random_b64(12);
        let ct = encrypt(&derive_key("right", &salt).unwrap(), &nonce, b"payload").unwrap();
        assert!(decrypt(&derive_key("wrong", &salt).unwrap(), &nonce, &ct).is_err());
    }

    #[test]
    fn tampered_ciphertext_is_rejected() {
        let salt = random_b64(16);
        let key = derive_key("pw", &salt).unwrap();
        let nonce = random_b64(12);
        let ct = encrypt(&key, &nonce, b"payload").unwrap();
        let mut bytes = unb64(&ct).unwrap();
        bytes[0] ^= 0xff;
        assert!(decrypt(&key, &nonce, &b64(&bytes)).is_err()); // GCM auth tag catches it
    }

    #[test]
    fn project_key_matches_across_checkout_paths() {
        let tmp = std::env::temp_dir().join(format!("openpi-proj-{}", uuid::Uuid::new_v4()));
        let setup = |dir: &std::path::Path| {
            std::fs::create_dir_all(dir).ok()?;
            for args in [
                vec!["init"],
                vec![
                    "remote",
                    "add",
                    "origin",
                    "https://example.com/acme/rocket.git",
                ],
            ] {
                let ok = std::process::Command::new("git")
                    .arg("-C")
                    .arg(dir)
                    .args(&args)
                    .output()
                    .map(|o| o.status.success())
                    .unwrap_or(false);
                if !ok {
                    return None;
                }
            }
            Some(())
        };
        let a = tmp.join("a");
        let b = tmp.join("b");
        if setup(&a).is_none() || setup(&b).is_none() {
            let _ = std::fs::remove_dir_all(&tmp);
            return; // git unavailable — skip
        }
        let key_a = project_key(a.to_str().unwrap());
        let key_b = project_key(b.to_str().unwrap());
        // Same remote, different checkout paths -> same key, so another machine matches.
        assert_eq!(key_a, key_b);
        assert!(key_a.starts_with("rocket-"), "unexpected key: {}", key_a);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}

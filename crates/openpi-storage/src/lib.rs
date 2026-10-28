use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct Storage {
    conn: Arc<Mutex<Connection>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub cwd: Option<String>,
    pub schedule: String,
    pub status: String,
    pub next_run_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub model: Option<String>,
    pub steps: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRunRecord {
    pub id: String,
    pub task_id: String,
    pub status: String,
    pub trigger: String,
    pub created_at: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub exit_code: Option<i32>,
    pub result: Option<String>,
    pub error: Option<String>,
    pub attempt: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStepRunRecord {
    pub id: String,
    pub run_id: String,
    pub step_id: String,
    pub status: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryRecord {
    pub id: String,
    pub cwd: String,
    pub scope: String,
    #[serde(rename = "type")]
    pub entry_type: String,
    pub key: String,
    pub value: String,
    pub body: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KvRecord {
    pub key: String,
    pub value: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CasStats {
    pub blob_count: usize,
    pub total_ref_count: usize,
    pub unique_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalMemoryRecord {
    pub id: String,
    pub category: String, // profile | preference | project | decision | experience | feedback | temporary
    pub content: String,
    pub source: String,
    pub confidence: f32,
    pub importance: f32,
    pub access_count: i64,
    pub created_at: String,
    pub updated_at: String,
    pub last_accessed_at: Option<String>,
    pub expires_at: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub related_entities: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalGoalRecord {
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    pub status: String, // draft | active | blocked | waiting | completed | cancelled
    pub priority: i32,
    pub source: String,
    pub progress: f32,
    #[serde(default)]
    pub constraints: Vec<String>,
    #[serde(default)]
    pub success_criteria: Vec<String>,
    pub active_session_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub deadline: Option<String>,
}

/// 主动服务产生的可交互行动卡片 (Action Card)，由 `proactive_loop` 落库。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionCardRecord {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub action_type: String,
    /// 任意 JSON 载荷，以字符串形式持久化。
    #[serde(default)]
    pub payload: String,
    /// open | running | dismissed | acted | failed
    pub status: String,
    pub created_at: String,
    #[serde(default)]
    pub execution: Option<ActionCardExecutionRecord>,
}

/// 每张建议卡只启动一次；回执独立存储，不被主动轮询的 upsert 覆盖。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionCardExecutionRecord {
    pub status: String,
    pub started_at: String,
    pub finished_at: Option<String>,
    pub result: Option<String>,
    pub error: Option<String>,
    pub tokens_used: Option<u64>,
    pub duration_ms: Option<u64>,
}

impl Storage {
    pub fn in_memory() -> anyhow::Result<Self> {
        let conn = Connection::open_in_memory()?;
        let storage = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        storage.init_schema()?;
        Ok(storage)
    }

    pub fn open<P: AsRef<Path>>(path: P) -> anyhow::Result<Self> {
        if let Some(parent) = path.as_ref().parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;",
        )?;
        let storage = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        storage.init_schema()?;
        Ok(storage)
    }

    fn init_schema(&self) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS tasks (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                prompt TEXT NOT NULL,
                cwd TEXT,
                schedule TEXT NOT NULL,
                status TEXT NOT NULL,
                next_run_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                model TEXT,
                steps TEXT
            );

            CREATE TABLE IF NOT EXISTS task_runs (
                id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL,
                status TEXT NOT NULL,
                trigger TEXT NOT NULL,
                created_at TEXT NOT NULL,
                started_at TEXT,
                finished_at TEXT,
                exit_code INTEGER,
                result TEXT,
                error TEXT,
                attempt INTEGER DEFAULT 1,
                FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS task_step_runs (
                id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL,
                step_id TEXT NOT NULL,
                status TEXT NOT NULL,
                started_at TEXT,
                finished_at TEXT,
                exit_code INTEGER,
                error TEXT,
                FOREIGN KEY (run_id) REFERENCES task_runs(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS memory_entries (
                id TEXT PRIMARY KEY,
                cwd TEXT NOT NULL,
                scope TEXT NOT NULL,
                entry_type TEXT NOT NULL,
                key TEXT NOT NULL,
                value TEXT NOT NULL,
                body TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE (cwd, scope, entry_type, key)
            );

            CREATE TABLE IF NOT EXISTS key_values (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS cas_blobs (
                hash TEXT PRIMARY KEY,
                content BLOB NOT NULL,
                size_bytes INTEGER NOT NULL,
                ref_count INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS personal_memories (
                id TEXT PRIMARY KEY,
                category TEXT NOT NULL,
                content TEXT NOT NULL,
                source TEXT NOT NULL,
                confidence REAL NOT NULL,
                importance REAL NOT NULL,
                access_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                last_accessed_at TEXT,
                expires_at TEXT,
                tags TEXT NOT NULL DEFAULT '[]',
                related_entities TEXT NOT NULL DEFAULT '[]'
            );
            CREATE INDEX IF NOT EXISTS idx_personal_memories_cat ON personal_memories(category);
            CREATE INDEX IF NOT EXISTS idx_personal_memories_imp ON personal_memories(importance DESC);

            CREATE TABLE IF NOT EXISTS personal_goals (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                description TEXT,
                status TEXT NOT NULL,
                priority INTEGER NOT NULL DEFAULT 1,
                source TEXT NOT NULL,
                progress REAL NOT NULL DEFAULT 0.0,
                constraints TEXT NOT NULL DEFAULT '[]',
                success_criteria TEXT NOT NULL DEFAULT '[]',
                active_session_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                deadline TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_personal_goals_status ON personal_goals(status);

            CREATE TABLE IF NOT EXISTS action_cards (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                summary TEXT NOT NULL,
                action_type TEXT NOT NULL,
                payload TEXT NOT NULL DEFAULT '{}',
                status TEXT NOT NULL DEFAULT 'open',
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_action_cards_status ON action_cards(status);
            CREATE TABLE IF NOT EXISTS action_card_executions (
                card_id TEXT PRIMARY KEY REFERENCES action_cards(id),
                status TEXT NOT NULL,
                started_at TEXT NOT NULL,
                finished_at TEXT,
                result TEXT,
                error TEXT,
                tokens_used INTEGER,
                duration_ms INTEGER
            );

            -- Crew (群聊): a group thread fans one operator message out to several
            -- agent sessions in parallel, then the chief session closes the round.
            CREATE TABLE IF NOT EXISTS crew_threads (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                chief_session_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS crew_members (
                thread_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                label TEXT NOT NULL,
                model TEXT NOT NULL DEFAULT '',
                joined_at TEXT NOT NULL,
                PRIMARY KEY (thread_id, session_id)
            );

            CREATE TABLE IF NOT EXISTS crew_messages (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                sender TEXT NOT NULL,
                kind TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_crew_messages_thread ON crew_messages(thread_id, created_at);",
        )?;
        // 群聊成员最初只存会话 id；现在成员是「模型」，需要补列。CREATE TABLE
        // IF NOT EXISTS 不会给已有表加列，所以这里做一次幂等的列探测。
        let has_model = conn
            .prepare("PRAGMA table_info(crew_members)")?
            .query_map([], |row| row.get::<_, String>(1))?
            .filter_map(Result::ok)
            .any(|column| column == "model");
        if !has_model {
            conn.execute(
                "ALTER TABLE crew_members ADD COLUMN model TEXT NOT NULL DEFAULT ''",
                [],
            )?;
        }

        // One-time cleanup of four tables that never had a writer. `sessions` /
        // `session_history` had zero INSERTs in the codebase and
        // `session_events` / `session_graph_state` lost their CREATE TABLE long
        // ago — on a live install all four held 0 rows while the real transcript
        // lived in `~/.openpi/sessions/<id>.jsonl`. Dropping them here stops the
        // next contributor from trusting a schema that carries no data.
        conn.execute_batch(
            "DROP TABLE IF EXISTS session_events;
             DROP TABLE IF EXISTS session_graph_state;
             DROP TABLE IF EXISTS session_history;
             DROP TABLE IF EXISTS sessions;",
        )?;
        Ok(())
    }

    // --- Tasks operations ---
    pub fn insert_task(&self, task: &TaskRecord) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO tasks (id, title, prompt, cwd, schedule, status, next_run_at, created_at, updated_at, model, steps)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                task.id,
                task.title,
                task.prompt,
                task.cwd,
                task.schedule,
                task.status,
                task.next_run_at,
                task.created_at,
                task.updated_at,
                task.model,
                task.steps,
            ],
        )?;
        Ok(())
    }

    pub fn list_tasks(&self) -> anyhow::Result<Vec<TaskRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, title, prompt, cwd, schedule, status, next_run_at, created_at, updated_at, model, steps FROM tasks ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(TaskRecord {
                id: row.get(0)?,
                title: row.get(1)?,
                prompt: row.get(2)?,
                cwd: row.get(3)?,
                schedule: row.get(4)?,
                status: row.get(5)?,
                next_run_at: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
                model: row.get(9)?,
                steps: row.get(10)?,
            })
        })?;

        let mut tasks = Vec::new();
        for r in rows {
            tasks.push(r?);
        }
        Ok(tasks)
    }

    pub fn get_task(&self, id: &str) -> anyhow::Result<Option<TaskRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, title, prompt, cwd, schedule, status, next_run_at, created_at, updated_at, model, steps FROM tasks WHERE id = ?1",
        )?;
        let task = stmt
            .query_row(params![id], |row| {
                Ok(TaskRecord {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    prompt: row.get(2)?,
                    cwd: row.get(3)?,
                    schedule: row.get(4)?,
                    status: row.get(5)?,
                    next_run_at: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                    model: row.get(9)?,
                    steps: row.get(10)?,
                })
            })
            .optional()?;
        Ok(task)
    }

    pub fn delete_task(&self, id: &str) -> anyhow::Result<bool> {
        let conn = self.conn.lock().unwrap();
        let count = conn.execute("DELETE FROM tasks WHERE id = ?1", params![id])?;
        Ok(count > 0)
    }

    pub fn set_task_paused(&self, id: &str, paused: bool) -> anyhow::Result<bool> {
        let conn = self.conn.lock().unwrap();
        let status = if paused { "paused" } else { "active" };
        let count = conn.execute(
            "UPDATE tasks SET status = ?1 WHERE id = ?2",
            params![status, id],
        )?;
        Ok(count > 0)
    }

    // --- Task Runs ---
    pub fn insert_run(&self, run: &TaskRunRecord) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO task_runs (id, task_id, status, trigger, created_at, started_at, finished_at, exit_code, result, error, attempt)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![run.id, run.task_id, run.status, run.trigger, run.created_at,
                run.started_at, run.finished_at, run.exit_code, run.result, run.error, run.attempt],
        )?;
        Ok(())
    }

    /// Atomically claim a run and consume a due slot across daemon processes.
    pub fn claim_task_run(
        &self,
        run: &TaskRunRecord,
        due_before: Option<&str>,
        next_run_at: Option<&str>,
        next_status: Option<&str>,
    ) -> anyhow::Result<Option<TaskRunRecord>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let task: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT status, next_run_at FROM tasks WHERE id = ?1",
                params![run.task_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((status, scheduled_at)) = task else {
            return Ok(None);
        };
        if status != "active"
            || due_before.is_some_and(|cutoff| scheduled_at.as_deref().is_none_or(|at| at > cutoff))
        {
            return Ok(None);
        }
        let existing: Option<TaskRunRecord> = tx
            .query_row(
                "SELECT id, task_id, status, trigger, created_at, started_at, finished_at,
             exit_code, result, error, attempt FROM task_runs
             WHERE task_id = ?1 AND status = 'running' ORDER BY created_at ASC LIMIT 1",
                params![run.task_id],
                |row| {
                    Ok(TaskRunRecord {
                        id: row.get(0)?,
                        task_id: row.get(1)?,
                        status: row.get(2)?,
                        trigger: row.get(3)?,
                        created_at: row.get(4)?,
                        started_at: row.get(5)?,
                        finished_at: row.get(6)?,
                        exit_code: row.get(7)?,
                        result: row.get(8)?,
                        error: row.get(9)?,
                        attempt: row.get(10)?,
                    })
                },
            )
            .optional()?;
        if let Some(existing) = existing {
            tx.commit()?;
            return Ok(Some(existing));
        }
        tx.execute(
            "INSERT INTO task_runs (id, task_id, status, trigger, created_at, started_at,
             finished_at, exit_code, result, error, attempt) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![run.id, run.task_id, run.status, run.trigger, run.created_at, run.started_at,
                run.finished_at, run.exit_code, run.result, run.error, run.attempt],
        )?;
        if let Some(st) = next_status {
            tx.execute(
                "UPDATE tasks SET next_run_at = ?1, status = ?2, updated_at = ?3 WHERE id = ?4",
                params![
                    next_run_at,
                    st,
                    chrono::Utc::now().to_rfc3339(),
                    run.task_id
                ],
            )?;
        } else if next_run_at.is_some() {
            tx.execute(
                "UPDATE tasks SET next_run_at = ?1, updated_at = ?2 WHERE id = ?3",
                params![next_run_at, chrono::Utc::now().to_rfc3339(), run.task_id],
            )?;
        }
        tx.commit()?;
        Ok(Some(run.clone()))
    }

    pub fn list_runs_for_task(&self, task_id: &str) -> anyhow::Result<Vec<TaskRunRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, task_id, status, trigger, created_at, started_at, finished_at, exit_code, result, error, attempt
             FROM task_runs WHERE task_id = ?1 ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map(params![task_id], |row| {
            Ok(TaskRunRecord {
                id: row.get(0)?,
                task_id: row.get(1)?,
                status: row.get(2)?,
                trigger: row.get(3)?,
                created_at: row.get(4)?,
                started_at: row.get(5)?,
                finished_at: row.get(6)?,
                exit_code: row.get(7)?,
                result: row.get(8)?,
                error: row.get(9)?,
                attempt: row.get(10)?,
            })
        })?;

        let mut runs = Vec::new();
        for r in rows {
            runs.push(r?);
        }
        Ok(runs)
    }

    pub fn cancel_run(&self, run_id: &str) -> anyhow::Result<Option<TaskRunRecord>> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE task_runs SET status = 'cancelled', finished_at = ?1, error = 'Cancelled by user' WHERE id = ?2",
            rusqlite::params![now, run_id],
        )?;
        let mut stmt = conn.prepare(
            "SELECT id, task_id, status, trigger, created_at, started_at, finished_at, exit_code, result, error, attempt
             FROM task_runs WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(rusqlite::params![run_id], |row| {
            Ok(TaskRunRecord {
                id: row.get(0)?,
                task_id: row.get(1)?,
                status: row.get(2)?,
                trigger: row.get(3)?,
                created_at: row.get(4)?,
                started_at: row.get(5)?,
                finished_at: row.get(6)?,
                exit_code: row.get(7)?,
                result: row.get(8)?,
                error: row.get(9)?,
                attempt: row.get(10)?,
            })
        })?;
        if let Some(r) = rows.next() {
            Ok(Some(r?))
        } else {
            Ok(None)
        }
    }

    pub fn get_run(&self, run_id: &str) -> anyhow::Result<Option<TaskRunRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, task_id, status, trigger, created_at, started_at, finished_at, exit_code, result, error, attempt
             FROM task_runs WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(rusqlite::params![run_id], |row| {
            Ok(TaskRunRecord {
                id: row.get(0)?,
                task_id: row.get(1)?,
                status: row.get(2)?,
                trigger: row.get(3)?,
                created_at: row.get(4)?,
                started_at: row.get(5)?,
                finished_at: row.get(6)?,
                exit_code: row.get(7)?,
                result: row.get(8)?,
                error: row.get(9)?,
                attempt: row.get(10)?,
            })
        })?;
        if let Some(r) = rows.next() {
            Ok(Some(r?))
        } else {
            Ok(None)
        }
    }

    pub fn get_due_tasks(&self, now: &str) -> anyhow::Result<Vec<TaskRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, title, prompt, cwd, schedule, status, next_run_at, created_at, updated_at, model, steps
             FROM tasks
             WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?1
             ORDER BY next_run_at ASC",
        )?;
        let rows = stmt.query_map(params![now], |row| {
            Ok(TaskRecord {
                id: row.get(0)?,
                title: row.get(1)?,
                prompt: row.get(2)?,
                cwd: row.get(3)?,
                schedule: row.get(4)?,
                status: row.get(5)?,
                next_run_at: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
                model: row.get(9)?,
                steps: row.get(10)?,
            })
        })?;

        let mut tasks = Vec::new();
        for r in rows {
            tasks.push(r?);
        }
        Ok(tasks)
    }

    pub fn update_task_next_run(
        &self,
        task_id: &str,
        next_run: Option<&str>,
        status: Option<&str>,
    ) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        if let Some(st) = status {
            conn.execute(
                "UPDATE tasks SET next_run_at = ?1, status = ?2, updated_at = ?3 WHERE id = ?4",
                params![next_run, st, now, task_id],
            )?;
        } else {
            conn.execute(
                "UPDATE tasks SET next_run_at = ?1, updated_at = ?2 WHERE id = ?3",
                params![next_run, now, task_id],
            )?;
        }
        Ok(())
    }

    pub fn update_run_finish(
        &self,
        run_id: &str,
        status: &str,
        exit_code: i32,
        result: Option<&str>,
        error: Option<&str>,
        finished_at: &str,
    ) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE task_runs
             SET status = ?1, exit_code = ?2, result = ?3, error = ?4, finished_at = ?5
             WHERE id = ?6 AND status != 'cancelled'",
            params![status, exit_code, result, error, finished_at, run_id],
        )?;
        Ok(())
    }

    // --- Task Step Runs ---
    pub fn insert_step_run(&self, step_run: &TaskStepRunRecord) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO task_step_runs (id, run_id, step_id, status, started_at, finished_at, exit_code, error)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                step_run.id,
                step_run.run_id,
                step_run.step_id,
                step_run.status,
                step_run.started_at,
                step_run.finished_at,
                step_run.exit_code,
                step_run.error,
            ],
        )?;
        Ok(())
    }

    pub fn update_step_run_finish(
        &self,
        id: &str,
        status: &str,
        exit_code: i32,
        error: Option<&str>,
        finished_at: &str,
    ) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE task_step_runs
             SET status = ?1, exit_code = ?2, error = ?3, finished_at = ?4
             WHERE id = ?5",
            params![status, exit_code, error, finished_at, id],
        )?;
        Ok(())
    }

    pub fn list_step_runs_for_run(&self, run_id: &str) -> anyhow::Result<Vec<TaskStepRunRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, run_id, step_id, status, started_at, finished_at, exit_code, error
             FROM task_step_runs WHERE run_id = ?1 ORDER BY started_at ASC",
        )?;
        let rows = stmt.query_map(params![run_id], |row| {
            Ok(TaskStepRunRecord {
                id: row.get(0)?,
                run_id: row.get(1)?,
                step_id: row.get(2)?,
                status: row.get(3)?,
                started_at: row.get(4)?,
                finished_at: row.get(5)?,
                exit_code: row.get(6)?,
                error: row.get(7)?,
            })
        })?;

        let mut steps = Vec::new();
        for r in rows {
            steps.push(r?);
        }
        Ok(steps)
    }

    // --- Memory Operations ---
    pub fn upsert_memory(&self, rec: &MemoryRecord) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO memory_entries (id, cwd, scope, entry_type, key, value, body, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(cwd, scope, entry_type, key) DO UPDATE SET
             value = excluded.value,
             body = excluded.body,
             updated_at = excluded.updated_at",
            params![
                rec.id,
                rec.cwd,
                rec.scope,
                rec.entry_type,
                rec.key,
                rec.value,
                rec.body,
                rec.created_at,
                rec.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn list_memory(&self, cwd: &str, scope: Option<&str>) -> anyhow::Result<Vec<MemoryRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut results = Vec::new();

        if let Some(s) = scope {
            let mut stmt = conn.prepare(
                "SELECT id, cwd, scope, entry_type, key, value, body, created_at, updated_at
                 FROM memory_entries WHERE cwd = ?1 AND scope = ?2 ORDER BY updated_at DESC",
            )?;
            let rows = stmt.query_map(params![cwd, s], |row| {
                Ok(MemoryRecord {
                    id: row.get(0)?,
                    cwd: row.get(1)?,
                    scope: row.get(2)?,
                    entry_type: row.get(3)?,
                    key: row.get(4)?,
                    value: row.get(5)?,
                    body: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            })?;
            for r in rows {
                results.push(r?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, cwd, scope, entry_type, key, value, body, created_at, updated_at
                 FROM memory_entries WHERE cwd = ?1 ORDER BY updated_at DESC",
            )?;
            let rows = stmt.query_map(params![cwd], |row| {
                Ok(MemoryRecord {
                    id: row.get(0)?,
                    cwd: row.get(1)?,
                    scope: row.get(2)?,
                    entry_type: row.get(3)?,
                    key: row.get(4)?,
                    value: row.get(5)?,
                    body: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                })
            })?;
            for r in rows {
                results.push(r?);
            }
        }

        Ok(results)
    }

    pub fn delete_memory(
        &self,
        cwd: &str,
        scope: Option<&str>,
        entry_type: &str,
        key: &str,
    ) -> anyhow::Result<bool> {
        let conn = self.conn.lock().unwrap();
        let count = if let Some(s) = scope {
            conn.execute(
                "DELETE FROM memory_entries WHERE cwd = ?1 AND scope = ?2 AND entry_type = ?3 AND key = ?4",
                params![cwd, s, entry_type, key],
            )?
        } else {
            conn.execute(
                "DELETE FROM memory_entries WHERE cwd = ?1 AND entry_type = ?2 AND key = ?3",
                params![cwd, entry_type, key],
            )?
        };
        Ok(count > 0)
    }

    // --- Personal Memory Operations (Personal Agent OS) ---
    pub fn upsert_personal_memory(&self, rec: &PersonalMemoryRecord) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        let tags_json = serde_json::to_string(&rec.tags).unwrap_or_else(|_| "[]".to_string());
        let entities_json =
            serde_json::to_string(&rec.related_entities).unwrap_or_else(|_| "[]".to_string());
        conn.execute(
            "INSERT INTO personal_memories (
                id, category, content, source, confidence, importance,
                access_count, created_at, updated_at, last_accessed_at, expires_at,
                tags, related_entities
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
                category = excluded.category,
                content = excluded.content,
                source = excluded.source,
                confidence = excluded.confidence,
                importance = excluded.importance,
                access_count = excluded.access_count,
                updated_at = excluded.updated_at,
                last_accessed_at = excluded.last_accessed_at,
                expires_at = excluded.expires_at,
                tags = excluded.tags,
                related_entities = excluded.related_entities",
            params![
                rec.id,
                rec.category,
                rec.content,
                rec.source,
                rec.confidence,
                rec.importance,
                rec.access_count,
                rec.created_at,
                rec.updated_at,
                rec.last_accessed_at,
                rec.expires_at,
                tags_json,
                entities_json,
            ],
        )?;
        Ok(())
    }

    pub fn get_personal_memory(&self, id: &str) -> anyhow::Result<Option<PersonalMemoryRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, category, content, source, confidence, importance,
                    access_count, created_at, updated_at, last_accessed_at, expires_at,
                    tags, related_entities
             FROM personal_memories WHERE id = ?1",
        )?;
        let res = stmt
            .query_row(params![id], |row| {
                let tags_str: String = row.get(11)?;
                let entities_str: String = row.get(12)?;
                Ok(PersonalMemoryRecord {
                    id: row.get(0)?,
                    category: row.get(1)?,
                    content: row.get(2)?,
                    source: row.get(3)?,
                    confidence: row.get(4)?,
                    importance: row.get(5)?,
                    access_count: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                    last_accessed_at: row.get(9)?,
                    expires_at: row.get(10)?,
                    tags: serde_json::from_str(&tags_str).unwrap_or_default(),
                    related_entities: serde_json::from_str(&entities_str).unwrap_or_default(),
                })
            })
            .optional()?;
        Ok(res)
    }

    pub fn list_personal_memories(
        &self,
        category: Option<&str>,
        min_importance: Option<f32>,
        limit: usize,
    ) -> anyhow::Result<Vec<PersonalMemoryRecord>> {
        Ok(self
            .list_personal_memories_page(category, min_importance, limit, 0)?
            .0)
    }

    pub fn list_personal_memories_page(
        &self,
        category: Option<&str>,
        min_importance: Option<f32>,
        limit: usize,
        offset: usize,
    ) -> anyhow::Result<(Vec<PersonalMemoryRecord>, usize)> {
        let conn = self.conn.lock().unwrap();
        let min_imp = min_importance.unwrap_or(0.0);
        let total: i64 = conn.query_row(
            "SELECT COUNT(*) FROM personal_memories WHERE (?1 IS NULL OR category = ?1)
             AND importance >= ?2 AND (expires_at IS NULL OR expires_at >= strftime('%Y-%m-%dT%H:%M:%fZ'))",
            params![category, min_imp], |row| row.get(0),
        )?;
        let mut stmt = conn.prepare(
            "SELECT id, category, content, source, confidence, importance,
                    access_count, created_at, updated_at, last_accessed_at, expires_at, tags, related_entities
             FROM personal_memories
             WHERE (?1 IS NULL OR category = ?1) AND importance >= ?2
               AND (expires_at IS NULL OR expires_at >= strftime('%Y-%m-%dT%H:%M:%fZ'))
             ORDER BY importance DESC, updated_at DESC, id ASC LIMIT ?3 OFFSET ?4",
        )?;
        let rows = stmt.query_map(
            params![
                category,
                min_imp,
                i64::try_from(limit)?,
                i64::try_from(offset)?
            ],
            |row| {
                let tags_str: String = row.get(11)?;
                let entities_str: String = row.get(12)?;
                Ok(PersonalMemoryRecord {
                    id: row.get(0)?,
                    category: row.get(1)?,
                    content: row.get(2)?,
                    source: row.get(3)?,
                    confidence: row.get(4)?,
                    importance: row.get(5)?,
                    access_count: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                    last_accessed_at: row.get(9)?,
                    expires_at: row.get(10)?,
                    tags: serde_json::from_str(&tags_str).unwrap_or_default(),
                    related_entities: serde_json::from_str(&entities_str).unwrap_or_default(),
                })
            },
        )?;
        Ok((rows.collect::<Result<Vec<_>, _>>()?, total as usize))
    }

    pub fn touch_personal_memory(&self, id: &str, accessed_at: &str) -> anyhow::Result<bool> {
        let conn = self.conn.lock().unwrap();
        let rows = conn.execute(
            "UPDATE personal_memories
             SET access_count = access_count + 1, last_accessed_at = ?2
             WHERE id = ?1 AND (expires_at IS NULL OR expires_at >= ?2)",
            params![id, accessed_at],
        )?;
        Ok(rows > 0)
    }

    pub fn delete_personal_memory(&self, id: &str) -> anyhow::Result<bool> {
        let conn = self.conn.lock().unwrap();
        let rows = conn.execute("DELETE FROM personal_memories WHERE id = ?1", params![id])?;
        Ok(rows > 0)
    }

    pub fn clean_expired_personal_memories(&self, now_iso: &str) -> anyhow::Result<usize> {
        let conn = self.conn.lock().unwrap();
        let rows = conn.execute(
            "DELETE FROM personal_memories WHERE expires_at IS NOT NULL AND expires_at < ?1",
            params![now_iso],
        )?;
        Ok(rows)
    }

    // --- Personal Goal Operations (Personal Agent OS) ---
    pub fn upsert_personal_goal(&self, goal: &PersonalGoalRecord) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        let constraints_json =
            serde_json::to_string(&goal.constraints).unwrap_or_else(|_| "[]".to_string());
        let criteria_json =
            serde_json::to_string(&goal.success_criteria).unwrap_or_else(|_| "[]".to_string());
        conn.execute(
            "INSERT INTO personal_goals (
                id, title, description, status, priority, source,
                progress, constraints, success_criteria, active_session_id,
                created_at, updated_at, deadline
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                description = excluded.description,
                status = excluded.status,
                priority = excluded.priority,
                source = excluded.source,
                progress = excluded.progress,
                constraints = excluded.constraints,
                success_criteria = excluded.success_criteria,
                active_session_id = excluded.active_session_id,
                updated_at = excluded.updated_at,
                deadline = excluded.deadline",
            params![
                goal.id,
                goal.title,
                goal.description,
                goal.status,
                goal.priority,
                goal.source,
                goal.progress,
                constraints_json,
                criteria_json,
                goal.active_session_id,
                goal.created_at,
                goal.updated_at,
                goal.deadline,
            ],
        )?;
        Ok(())
    }

    pub fn get_personal_goal(&self, id: &str) -> anyhow::Result<Option<PersonalGoalRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, title, description, status, priority, source,
                    progress, constraints, success_criteria, active_session_id,
                    created_at, updated_at, deadline
             FROM personal_goals WHERE id = ?1",
        )?;
        let res = stmt
            .query_row(params![id], |row| {
                let c_str: String = row.get(7)?;
                let sc_str: String = row.get(8)?;
                Ok(PersonalGoalRecord {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    description: row.get(2)?,
                    status: row.get(3)?,
                    priority: row.get(4)?,
                    source: row.get(5)?,
                    progress: row.get(6)?,
                    constraints: serde_json::from_str(&c_str).unwrap_or_default(),
                    success_criteria: serde_json::from_str(&sc_str).unwrap_or_default(),
                    active_session_id: row.get(9)?,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                    deadline: row.get(12)?,
                })
            })
            .optional()?;
        Ok(res)
    }

    pub fn list_personal_goals(
        &self,
        status: Option<&str>,
        limit: usize,
    ) -> anyhow::Result<Vec<PersonalGoalRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut results = Vec::new();
        if let Some(s) = status {
            let mut stmt = conn.prepare(
                "SELECT id, title, description, status, priority, source,
                        progress, constraints, success_criteria, active_session_id,
                        created_at, updated_at, deadline
                 FROM personal_goals
                 WHERE status = ?1
                 ORDER BY priority DESC, updated_at DESC
                 LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![s, limit as i64], |row| {
                let c_str: String = row.get(7)?;
                let sc_str: String = row.get(8)?;
                Ok(PersonalGoalRecord {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    description: row.get(2)?,
                    status: row.get(3)?,
                    priority: row.get(4)?,
                    source: row.get(5)?,
                    progress: row.get(6)?,
                    constraints: serde_json::from_str(&c_str).unwrap_or_default(),
                    success_criteria: serde_json::from_str(&sc_str).unwrap_or_default(),
                    active_session_id: row.get(9)?,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                    deadline: row.get(12)?,
                })
            })?;
            for r in rows {
                results.push(r?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, title, description, status, priority, source,
                        progress, constraints, success_criteria, active_session_id,
                        created_at, updated_at, deadline
                 FROM personal_goals
                 ORDER BY priority DESC, updated_at DESC
                 LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![limit as i64], |row| {
                let c_str: String = row.get(7)?;
                let sc_str: String = row.get(8)?;
                Ok(PersonalGoalRecord {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    description: row.get(2)?,
                    status: row.get(3)?,
                    priority: row.get(4)?,
                    source: row.get(5)?,
                    progress: row.get(6)?,
                    constraints: serde_json::from_str(&c_str).unwrap_or_default(),
                    success_criteria: serde_json::from_str(&sc_str).unwrap_or_default(),
                    active_session_id: row.get(9)?,
                    created_at: row.get(10)?,
                    updated_at: row.get(11)?,
                    deadline: row.get(12)?,
                })
            })?;
            for r in rows {
                results.push(r?);
            }
        }
        Ok(results)
    }

    pub fn update_personal_goal_progress(
        &self,
        id: &str,
        progress: f32,
        status: Option<&str>,
        updated_at: &str,
    ) -> anyhow::Result<bool> {
        let conn = self.conn.lock().unwrap();
        let rows = if let Some(st) = status {
            conn.execute(
                "UPDATE personal_goals SET progress = ?2, status = ?3, updated_at = ?4 WHERE id = ?1",
                params![id, progress, st, updated_at],
            )?
        } else {
            conn.execute(
                "UPDATE personal_goals SET progress = ?2, updated_at = ?3 WHERE id = ?1",
                params![id, progress, updated_at],
            )?
        };
        Ok(rows > 0)
    }

    pub fn delete_personal_goal(&self, id: &str) -> anyhow::Result<bool> {
        let conn = self.conn.lock().unwrap();
        let rows = conn.execute("DELETE FROM personal_goals WHERE id = ?1", params![id])?;
        Ok(rows > 0)
    }

    // --- Action Card Operations (Proactive Engine) ---
    pub fn upsert_action_card(&self, card: &ActionCardRecord) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        // 注意：冲突时刻意**不覆盖 status** —— 用户忽略过的卡片不应被下一次
        // 轮询（同 id upsert）重新置为 open，否则「忽略」等于没点。
        // created_at 同样保留首次发现的时间，避免同一问题在活动流里反复置顶。
        conn.execute(
            "INSERT INTO action_cards (id, title, summary, action_type, payload, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                summary = excluded.summary,
                action_type = excluded.action_type,
                payload = excluded.payload",
            params![
                card.id,
                card.title,
                card.summary,
                card.action_type,
                card.payload,
                card.status,
                card.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn list_action_cards(
        &self,
        status: Option<&str>,
        limit: usize,
    ) -> anyhow::Result<Vec<ActionCardRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut results = Vec::new();
        let row_mapper = Self::action_card_from_row;
        if let Some(s) = status {
            let mut stmt = conn.prepare(
                "SELECT c.id, c.title, c.summary, c.action_type, c.payload, c.status, c.created_at,
                        e.status, e.started_at, e.finished_at, e.result, e.error, e.tokens_used, e.duration_ms
                 FROM action_cards c LEFT JOIN action_card_executions e ON e.card_id = c.id
                 WHERE c.status = ?1
                 ORDER BY COALESCE(e.finished_at, e.started_at, c.created_at) DESC, c.id LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![s, limit as i64], row_mapper)?;
            for r in rows {
                results.push(r?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT c.id, c.title, c.summary, c.action_type, c.payload, c.status, c.created_at,
                        e.status, e.started_at, e.finished_at, e.result, e.error, e.tokens_used, e.duration_ms
                 FROM action_cards c LEFT JOIN action_card_executions e ON e.card_id = c.id
                 ORDER BY COALESCE(e.finished_at, e.started_at, c.created_at) DESC, c.id LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![limit as i64], row_mapper)?;
            for r in rows {
                results.push(r?);
            }
        }
        Ok(results)
    }

    fn action_card_from_row(row: &rusqlite::Row) -> rusqlite::Result<ActionCardRecord> {
        let execution_status: Option<String> = row.get(7)?;
        Ok(ActionCardRecord {
            id: row.get(0)?,
            title: row.get(1)?,
            summary: row.get(2)?,
            action_type: row.get(3)?,
            payload: row.get(4)?,
            status: row.get(5)?,
            created_at: row.get(6)?,
            execution: match execution_status {
                Some(status) => Some(ActionCardExecutionRecord {
                    status,
                    started_at: row.get(8)?,
                    finished_at: row.get(9)?,
                    result: row.get(10)?,
                    error: row.get(11)?,
                    tokens_used: row.get(12)?,
                    duration_ms: row.get(13)?,
                }),
                None => None,
            },
        })
    }

    pub fn get_action_card(&self, id: &str) -> anyhow::Result<Option<ActionCardRecord>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.query_row(
            "SELECT c.id, c.title, c.summary, c.action_type, c.payload, c.status, c.created_at,
                    e.status, e.started_at, e.finished_at, e.result, e.error, e.tokens_used, e.duration_ms
             FROM action_cards c LEFT JOIN action_card_executions e ON e.card_id = c.id
             WHERE c.id = ?1",
            params![id], Self::action_card_from_row,
        ).optional()?)
    }

    /// SQLite 事务内同时更新卡片和回执；多个客户端/连接也只能有一个胜出。
    pub fn claim_action_card(&self, id: &str, started_at: &str) -> anyhow::Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let rows = tx.execute(
            "UPDATE action_cards SET status = 'running' WHERE id = ?1 AND status = 'open'",
            params![id],
        )?;
        if rows == 0 {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO action_card_executions (card_id, status, started_at) VALUES (?1, 'running', ?2)",
            params![id, started_at],
        )?;
        tx.commit()?;
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn finish_action_card(
        &self,
        id: &str,
        success: bool,
        result: Option<&str>,
        error: Option<&str>,
        tokens_used: u64,
        duration_ms: u64,
        finished_at: &str,
    ) -> anyhow::Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let rows = tx.execute(
            "UPDATE action_card_executions
             SET status = ?2, finished_at = ?3, result = ?4, error = ?5, tokens_used = ?6, duration_ms = ?7
             WHERE card_id = ?1 AND status = 'running'",
            params![id, if success { "succeeded" } else { "failed" }, finished_at,
                result, error, tokens_used, duration_ms],
        )?;
        if rows == 0 {
            return Ok(false);
        }
        let updated = tx.execute(
            "UPDATE action_cards SET status = ?2 WHERE id = ?1 AND status = 'running'",
            params![id, if success { "acted" } else { "failed" }],
        )?;
        anyhow::ensure!(
            updated == 1,
            "action card execution state changed unexpectedly"
        );
        tx.commit()?;
        Ok(true)
    }

    /// 仅在 daemon 启动时调用。上次进程未留下完成回执，不能推断为成功或自动重试。
    pub fn recover_interrupted_action_cards(&self, now: &str) -> anyhow::Result<usize> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE action_card_executions SET status = 'failed', finished_at = ?1,
             error = 'Execution interrupted; no completion receipt was recorded. Outcome unknown.'
             WHERE status = 'running'",
            params![now],
        )?;
        let rows = tx.execute(
            "UPDATE action_cards SET status = 'failed' WHERE status = 'running'",
            [],
        )?;
        tx.commit()?;
        Ok(rows)
    }

    pub fn dismiss_action_card(&self, id: &str) -> anyhow::Result<bool> {
        let conn = self.conn.lock().unwrap();
        let rows = conn.execute(
            "UPDATE action_cards SET status = 'dismissed' WHERE id = ?1 AND status = 'open'",
            params![id],
        )?;
        Ok(rows > 0)
    }

    // --- Key-Value store (profiles, settings) ---
    pub fn get_kv(&self, key: &str) -> anyhow::Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT value FROM key_values WHERE key = ?1")?;
        let res = stmt.query_row(params![key], |row| row.get(0)).optional()?;
        Ok(res)
    }

    pub fn set_kv(&self, key: &str, value: &str) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO key_values (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![key, value, now],
        )?;
        Ok(())
    }

    // --- Cloud sync helpers (used by openpi-daemon::cloud_sync) ---

    /// Upsert a key/value row preserving the caller-supplied `updated_at`
    /// (used when applying rows pulled from the cloud, so LWW stays correct).
    pub fn upsert_kv_raw(&self, key: &str, value: &str, updated_at: &str) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO key_values (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![key, value, updated_at],
        )?;
        Ok(())
    }

    pub fn list_kv(&self) -> anyhow::Result<Vec<KvRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT key, value, updated_at FROM key_values")?;
        let rows = stmt.query_map([], |row| {
            Ok(KvRecord {
                key: row.get(0)?,
                value: row.get(1)?,
                updated_at: row.get(2)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    // ---------------------------------------------------------
    // CAS (Content-Addressable Storage) & Session History
    // ---------------------------------------------------------

    /// Stores a payload in CAS by SHA-256 hash. If it already exists, increments ref_count.
    /// Returns (hash, is_newly_inserted).
    pub fn put_cas_blob(&self, content: &[u8]) -> anyhow::Result<(String, bool)> {
        use sha2::{Digest, Sha256};
        let hash = format!("{:x}", Sha256::digest(content));
        let now = chrono::Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();

        let updated = conn.execute(
            "UPDATE cas_blobs SET ref_count = ref_count + 1 WHERE hash = ?1",
            params![hash],
        )?;

        if updated > 0 {
            Ok((hash, false))
        } else {
            conn.execute(
                "INSERT INTO cas_blobs (hash, content, size_bytes, ref_count, created_at)
                 VALUES (?1, ?2, ?3, 1, ?4)",
                params![hash, content, content.len() as i64, now],
            )?;
            Ok((hash, true))
        }
    }

    /// Retrieves CAS blob content by SHA-256 hash.
    pub fn get_cas_blob(&self, hash: &str) -> anyhow::Result<Option<Vec<u8>>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT content FROM cas_blobs WHERE hash = ?1")?;
        let res = stmt.query_row(params![hash], |row| row.get(0)).optional()?;
        Ok(res)
    }

    /// Returns storage-level CAS statistics (blob count, total ref count, total unique bytes).
    pub fn get_cas_stats(&self) -> anyhow::Result<CasStats> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT COUNT(*), COALESCE(SUM(ref_count), 0), COALESCE(SUM(size_bytes), 0)
             FROM cas_blobs",
        )?;
        stmt.query_row([], |row| {
            Ok(CasStats {
                blob_count: row.get::<_, i64>(0)? as usize,
                total_ref_count: row.get::<_, i64>(1)? as usize,
                unique_bytes: row.get::<_, i64>(2)? as usize,
            })
        })
        .map_err(Into::into)
    }

    /// Upsert a task by id preserving the given `updated_at`/`created_at`.
    pub fn upsert_task_raw(&self, task: &TaskRecord) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO tasks (id, title, prompt, cwd, schedule, status, next_run_at, created_at, updated_at, model, steps)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
                 title = excluded.title,
                 prompt = excluded.prompt,
                 cwd = excluded.cwd,
                 schedule = excluded.schedule,
                 status = excluded.status,
                 next_run_at = excluded.next_run_at,
                 updated_at = excluded.updated_at,
                 model = excluded.model,
                 steps = excluded.steps",
            params![
                task.id,
                task.title,
                task.prompt,
                task.cwd,
                task.schedule,
                task.status,
                task.next_run_at,
                task.created_at,
                task.updated_at,
                task.model,
                task.steps,
            ],
        )?;
        Ok(())
    }

    pub fn list_all_runs(&self) -> anyhow::Result<Vec<TaskRunRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, task_id, status, trigger, created_at, started_at, finished_at, exit_code, result, error, attempt
             FROM task_runs ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(TaskRunRecord {
                id: row.get(0)?,
                task_id: row.get(1)?,
                status: row.get(2)?,
                trigger: row.get(3)?,
                created_at: row.get(4)?,
                started_at: row.get(5)?,
                finished_at: row.get(6)?,
                exit_code: row.get(7)?,
                result: row.get(8)?,
                error: row.get(9)?,
                attempt: row.get(10)?,
            })
        })?;
        let mut runs = Vec::new();
        for r in rows {
            runs.push(r?);
        }
        Ok(runs)
    }

    /// Upsert a task run by id preserving the given timestamps.
    pub fn upsert_run_raw(&self, run: &TaskRunRecord) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO task_runs (id, task_id, status, trigger, created_at, started_at, finished_at, exit_code, result, error, attempt)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
                 status = excluded.status,
                 started_at = excluded.started_at,
                 finished_at = excluded.finished_at,
                 exit_code = excluded.exit_code,
                 result = excluded.result,
                 error = excluded.error,
                 attempt = excluded.attempt",
            params![
                run.id,
                run.task_id,
                run.status,
                run.trigger,
                run.created_at,
                run.started_at,
                run.finished_at,
                run.exit_code,
                run.result,
                run.error,
                run.attempt,
            ],
        )?;
        Ok(())
    }
}

/// 群聊消息 id 的进程内序号：时间戳在同一纳秒内可能重复，序号保证唯一。
static CREW_MESSAGE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 群聊线程：一条群消息会扇出给多个成员会话并行作答，再由主脑会话收尾。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrewThread {
    pub id: String,
    pub title: String,
    pub chief_session_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrewMember {
    pub thread_id: String,
    pub session_id: String,
    pub label: String,
    /// 成员使用的模型键（`provider/model`）。每个成员一个模型、一个独立会话。
    #[serde(default)]
    pub model: String,
    pub joined_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrewMessage {
    pub id: String,
    pub thread_id: String,
    /// `"user"`，或成员会话 id（主脑也用它自己的会话 id，`kind` 区分收尾调度表）。
    pub sender: String,
    /// `text` | `dispatch` | `note`
    pub kind: String,
    pub content: String,
    pub created_at: String,
}

impl Storage {
    pub fn create_crew_thread(
        &self,
        id: &str,
        title: &str,
        chief_session_id: Option<&str>,
        members: &[(String, String, String)],
    ) -> anyhow::Result<()> {
        let now = chrono::Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO crew_threads (id, title, chief_session_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)
             ON CONFLICT(id) DO UPDATE SET title = excluded.title, chief_session_id = excluded.chief_session_id, updated_at = excluded.updated_at",
            params![id, title, chief_session_id, now],
        )?;
        for (session_id, label, model) in members {
            conn.execute(
                "INSERT INTO crew_members (thread_id, session_id, label, model, joined_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(thread_id, session_id) DO UPDATE SET label = excluded.label, model = excluded.model",
                params![id, session_id, label, model, now],
            )?;
        }
        Ok(())
    }

    pub fn list_crew_threads(&self) -> anyhow::Result<Vec<CrewThread>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, title, chief_session_id, created_at, updated_at FROM crew_threads ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(CrewThread {
                id: row.get(0)?,
                title: row.get(1)?,
                chief_session_id: row.get(2)?,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
            })
        })?;
        let mut threads = Vec::new();
        for row in rows {
            threads.push(row?);
        }
        Ok(threads)
    }

    pub fn get_crew_thread(&self, id: &str) -> anyhow::Result<Option<CrewThread>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, title, chief_session_id, created_at, updated_at FROM crew_threads WHERE id = ?1",
        )?;
        let thread = stmt
            .query_row(params![id], |row| {
                Ok(CrewThread {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    chief_session_id: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                })
            })
            .optional()?;
        Ok(thread)
    }

    pub fn crew_members(&self, thread_id: &str) -> anyhow::Result<Vec<CrewMember>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT thread_id, session_id, label, model, joined_at FROM crew_members WHERE thread_id = ?1 ORDER BY joined_at, session_id",
        )?;
        let rows = stmt.query_map(params![thread_id], |row| {
            Ok(CrewMember {
                thread_id: row.get(0)?,
                session_id: row.get(1)?,
                label: row.get(2)?,
                model: row.get(3)?,
                joined_at: row.get(4)?,
            })
        })?;
        let mut members = Vec::new();
        for row in rows {
            members.push(row?);
        }
        Ok(members)
    }

    /// 记录「这条对话里某个模型对应的隔离会话」，供后续 @ 调度复用。
    pub fn upsert_crew_member(
        &self,
        thread_id: &str,
        session_id: &str,
        label: &str,
        model: &str,
    ) -> anyhow::Result<()> {
        let now = chrono::Utc::now().to_rfc3339();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO crew_members (thread_id, session_id, label, model, joined_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(thread_id, session_id) DO UPDATE SET label = excluded.label, model = excluded.model",
            params![thread_id, session_id, label, model, now],
        )?;
        Ok(())
    }

    pub fn remove_crew_member(&self, thread_id: &str, session_id: &str) -> anyhow::Result<bool> {        let conn = self.conn.lock().unwrap();
        let count = conn.execute(
            "DELETE FROM crew_members WHERE thread_id = ?1 AND session_id = ?2",
            params![thread_id, session_id],
        )?;
        Ok(count > 0)
    }

    pub fn delete_crew_thread(&self, id: &str) -> anyhow::Result<bool> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM crew_messages WHERE thread_id = ?1", params![id])?;
        conn.execute("DELETE FROM crew_members WHERE thread_id = ?1", params![id])?;
        let count = conn.execute("DELETE FROM crew_threads WHERE id = ?1", params![id])?;
        Ok(count > 0)
    }

    pub fn append_crew_message(
        &self,
        thread_id: &str,
        sender: &str,
        kind: &str,
        content: &str,
    ) -> anyhow::Result<CrewMessage> {
        let message = CrewMessage {
            id: format!(
                "crewmsg-{}-{}",
                chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default(),
                CREW_MESSAGE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            ),
            thread_id: thread_id.to_string(),
            sender: sender.to_string(),
            kind: kind.to_string(),
            content: content.to_string(),
            created_at: chrono::Utc::now().to_rfc3339(),
        };
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO crew_messages (id, thread_id, sender, kind, content, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                message.id,
                message.thread_id,
                message.sender,
                message.kind,
                message.content,
                message.created_at
            ],
        )?;
        conn.execute(
            "UPDATE crew_threads SET updated_at = ?2 WHERE id = ?1",
            params![thread_id, message.created_at],
        )?;
        Ok(message)
    }

    pub fn list_crew_messages(&self, thread_id: &str) -> anyhow::Result<Vec<CrewMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, thread_id, sender, kind, content, created_at FROM crew_messages WHERE thread_id = ?1 ORDER BY created_at, id",
        )?;
        let rows = stmt.query_map(params![thread_id], |row| {
            Ok(CrewMessage {
                id: row.get(0)?,
                thread_id: row.get(1)?,
                sender: row.get(2)?,
                kind: row.get(3)?,
                content: row.get(4)?,
                created_at: row.get(5)?,
            })
        })?;
        let mut messages = Vec::new();
        for row in rows {
            messages.push(row?);
        }
        Ok(messages)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_storage_crud() {
        let storage = Storage::in_memory().unwrap();
        let now = chrono::Utc::now().to_rfc3339();

        let task = TaskRecord {
            id: "t1".into(),
            title: "Task 1".into(),
            prompt: "Test prompt".into(),
            cwd: Some("/tmp".into()),
            schedule: r#"{"kind":"once","runAt":"2026-09-14T20:00:00Z"}"#.into(),
            status: "active".into(),
            next_run_at: None,
            created_at: now.clone(),
            updated_at: now.clone(),
            model: None,
            steps: None,
        };

        storage.insert_task(&task).unwrap();
        let tasks = storage.list_tasks().unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, "t1");

        storage.set_task_paused("t1", true).unwrap();
        let fetched = storage.get_task("t1").unwrap().unwrap();
        assert_eq!(fetched.status, "paused");

        // Test memory
        let mem = MemoryRecord {
            id: "m1".into(),
            cwd: "/tmp".into(),
            scope: "project".into(),
            entry_type: "fact".into(),
            key: "framework".into(),
            value: "React".into(),
            body: Some("Used for UI".into()),
            created_at: now.clone(),
            updated_at: now,
        };
        storage.upsert_memory(&mem).unwrap();
        let memories = storage.list_memory("/tmp", None).unwrap();
        assert_eq!(memories.len(), 1);
        assert_eq!(memories[0].value, "React");

        storage.delete_task("t1").unwrap();
        assert!(storage.get_task("t1").unwrap().is_none());
    }

    #[test]
    fn test_storage_due_tasks_and_runs() {
        let storage = Storage::in_memory().unwrap();
        let now = chrono::Utc::now();
        let past = (now - chrono::Duration::minutes(5)).to_rfc3339();
        let future = (now + chrono::Duration::minutes(5)).to_rfc3339();

        let task1 = TaskRecord {
            id: "t-due".into(),
            title: "Due Task".into(),
            prompt: "Run due".into(),
            cwd: None,
            schedule: r#"{"kind":"once"}"#.into(),
            status: "active".into(),
            next_run_at: Some(past.clone()),
            created_at: past.clone(),
            updated_at: past.clone(),
            model: None,
            steps: None,
        };
        let task2 = TaskRecord {
            id: "t-future".into(),
            title: "Future Task".into(),
            prompt: "Run future".into(),
            cwd: None,
            schedule: r#"{"kind":"once"}"#.into(),
            status: "active".into(),
            next_run_at: Some(future),
            created_at: past.clone(),
            updated_at: past.clone(),
            model: None,
            steps: None,
        };
        storage.insert_task(&task1).unwrap();
        storage.insert_task(&task2).unwrap();

        let due = storage.get_due_tasks(&now.to_rfc3339()).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].id, "t-due");

        // Test update next run
        storage
            .update_task_next_run("t-due", None, Some("completed"))
            .unwrap();
        let updated = storage.get_task("t-due").unwrap().unwrap();
        assert_eq!(updated.status, "completed");
        assert!(updated.next_run_at.is_none());

        // Test run update finish
        let run = TaskRunRecord {
            id: "r1".into(),
            task_id: "t-due".into(),
            status: "running".into(),
            trigger: "cron".into(),
            created_at: past.clone(),
            started_at: Some(past.clone()),
            finished_at: None,
            exit_code: None,
            result: None,
            error: None,
            attempt: Some(1),
        };
        storage.insert_run(&run).unwrap();
        storage
            .update_run_finish(
                "r1",
                "succeeded",
                0,
                Some("done output"),
                None,
                &now.to_rfc3339(),
            )
            .unwrap();
        let fetched_run = storage.get_run("r1").unwrap().unwrap();
        assert_eq!(fetched_run.status, "succeeded");
        assert_eq!(fetched_run.exit_code, Some(0));
        assert_eq!(fetched_run.result.as_deref(), Some("done output"));

        // Test step run
        let step_run = TaskStepRunRecord {
            id: "sr1".into(),
            run_id: "r1".into(),
            step_id: "step-1".into(),
            status: "running".into(),
            started_at: Some(past),
            finished_at: None,
            exit_code: None,
            error: None,
        };
        storage.insert_step_run(&step_run).unwrap();
        storage
            .update_step_run_finish("sr1", "succeeded", 0, None, &now.to_rfc3339())
            .unwrap();
        let step_runs = storage.list_step_runs_for_run("r1").unwrap();
        assert_eq!(step_runs.len(), 1);
        assert_eq!(step_runs[0].status, "succeeded");
    }

    fn cancellation_run_storage() -> Storage {
        let storage = Storage::in_memory().unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        storage
            .insert_task(&TaskRecord {
                id: "task".into(),
                title: "Cancellation regression".into(),
                prompt: "Fixture only".into(),
                cwd: None,
                schedule: r#"{"kind":"once"}"#.into(),
                status: "active".into(),
                next_run_at: None,
                created_at: now.clone(),
                updated_at: now,
                model: None,
                steps: None,
            })
            .unwrap();
        storage
    }

    #[test]
    fn test_late_run_finish_does_not_overwrite_cancelled() {
        let storage = cancellation_run_storage();
        let now = chrono::Utc::now().to_rfc3339();
        let run = TaskRunRecord {
            id: "r-late-finish".into(),
            task_id: "task".into(),
            status: "running".into(),
            trigger: "manual".into(),
            created_at: now.clone(),
            started_at: Some(now),
            finished_at: None,
            exit_code: None,
            result: None,
            error: None,
            attempt: Some(1),
        };
        storage.insert_run(&run).unwrap();
        storage.cancel_run(&run.id).unwrap();

        storage
            .update_run_finish(
                &run.id,
                "succeeded",
                0,
                Some("late result"),
                None,
                &chrono::Utc::now().to_rfc3339(),
            )
            .unwrap();

        let fetched = storage.get_run(&run.id).unwrap().unwrap();
        assert_eq!(fetched.status, "cancelled");
        assert_eq!(fetched.exit_code, None);
        assert_eq!(fetched.result, None);
    }

    #[test]
    fn test_concurrent_cancel_and_finish_leave_run_cancelled() {
        use std::sync::{Arc, Barrier};
        use std::thread;

        for iteration in 0..32 {
            let storage = cancellation_run_storage();
            let now = chrono::Utc::now().to_rfc3339();
            let run = TaskRunRecord {
                id: format!("r-concurrent-{iteration}"),
                task_id: "task".into(),
                status: "running".into(),
                trigger: "manual".into(),
                created_at: now.clone(),
                started_at: Some(now),
                finished_at: None,
                exit_code: None,
                result: None,
                error: None,
                attempt: Some(1),
            };
            storage.insert_run(&run).unwrap();

            let barrier = Arc::new(Barrier::new(2));
            let cancel_storage = storage.clone();
            let cancel_id = run.id.clone();
            let cancel_barrier = barrier.clone();
            let cancel = thread::spawn(move || {
                cancel_barrier.wait();
                cancel_storage.cancel_run(&cancel_id).unwrap();
            });
            let finish_storage = storage.clone();
            let finish_id = run.id.clone();
            let finish_barrier = barrier;
            let finish = thread::spawn(move || {
                finish_barrier.wait();
                finish_storage
                    .update_run_finish(
                        &finish_id,
                        "succeeded",
                        0,
                        Some("late result"),
                        None,
                        &chrono::Utc::now().to_rfc3339(),
                    )
                    .unwrap();
            });
            cancel.join().unwrap();
            finish.join().unwrap();

            assert_eq!(
                storage.get_run(&run.id).unwrap().unwrap().status,
                "cancelled"
            );
        }
    }

    #[test]
    fn dead_session_tables_are_not_in_the_schema() {
        // `sessions` / `session_history` had zero INSERTs and
        // `session_events` / `session_graph_state` had already lost their DDL:
        // on a live install all four held 0 rows while the transcript lived in
        // JSONL. init_schema() drops them so nobody trusts an empty schema.
        let storage = Storage::in_memory().unwrap();
        let conn = storage.conn.lock().unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'table'
                   AND name IN ('sessions','session_history','session_events','session_graph_state')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0, "dead session tables must stay dropped");
    }

    #[test]
    fn test_cas_deduplication() {
        let storage = Storage::in_memory().unwrap();
        let payload = "console.log('identical across 100 turns');";

        let (hash1, inserted1) = storage.put_cas_blob(payload.as_bytes()).unwrap();
        assert!(inserted1, "first insert should be new");

        let (hash2, inserted2) = storage.put_cas_blob(payload.as_bytes()).unwrap();
        assert_eq!(hash1, hash2);
        assert!(
            !inserted2,
            "duplicate payload should reuse hash without re-inserting"
        );

        let stats = storage.get_cas_stats().unwrap();
        assert_eq!(stats.blob_count, 1);
        assert_eq!(stats.total_ref_count, 2);

        let recovered = storage.get_cas_blob(&hash1).unwrap().unwrap();
        assert_eq!(String::from_utf8(recovered).unwrap(), payload);
    }

    #[test]
    fn test_personal_memories_crud() {
        let storage = Storage::in_memory().unwrap();
        let mem = PersonalMemoryRecord {
            id: "mem-1".into(),
            category: "preference".into(),
            content: "Always run clippy with -D warnings".into(),
            source: "session-abc".into(),
            confidence: 0.95,
            importance: 0.9,
            access_count: 0,
            created_at: "2026-10-07T22:00:00Z".into(),
            updated_at: "2026-10-07T22:00:00Z".into(),
            last_accessed_at: None,
            expires_at: Some("2026-10-08T00:00:00Z".into()),
            tags: vec!["rust".into(), "clippy".into()],
            related_entities: vec!["openpi".into()],
        };

        storage.upsert_personal_memory(&mem).unwrap();
        let fetched = storage.get_personal_memory("mem-1").unwrap().unwrap();
        assert_eq!(fetched.category, "preference");
        assert_eq!(fetched.tags, vec!["rust", "clippy"]);
        assert_eq!(fetched.importance, 0.9);

        // Touch memory
        storage
            .touch_personal_memory("mem-1", "2026-10-07T22:30:00Z")
            .unwrap();
        let touched = storage.get_personal_memory("mem-1").unwrap().unwrap();
        assert_eq!(touched.access_count, 1);
        assert_eq!(
            touched.last_accessed_at.as_deref(),
            Some("2026-10-07T22:30:00Z")
        );

        // List
        let list = storage
            .list_personal_memories(Some("preference"), Some(0.8), 10)
            .unwrap();
        assert_eq!(list.len(), 0);

        // Expire test
        let cleaned = storage
            .clean_expired_personal_memories("2026-10-07T21:00:00Z")
            .unwrap();
        assert_eq!(cleaned, 0);
        let cleaned_after = storage
            .clean_expired_personal_memories("2026-10-08T01:00:00Z")
            .unwrap();
        assert_eq!(cleaned_after, 1);
        assert!(storage.get_personal_memory("mem-1").unwrap().is_none());
    }

    #[test]
    fn test_personal_goals_crud() {
        let storage = Storage::in_memory().unwrap();
        let goal = PersonalGoalRecord {
            id: "goal-1".into(),
            title: "Build Personal Agent OS".into(),
            description: Some("Upgrade memory and proactive engine".into()),
            status: "active".into(),
            priority: 5,
            source: "user_explicit".into(),
            progress: 0.25,
            constraints: vec!["freeze execution core".into()],
            success_criteria: vec!["all unit tests pass".into()],
            active_session_id: Some("session-xyz".into()),
            created_at: "2026-10-07T22:00:00Z".into(),
            updated_at: "2026-10-07T22:00:00Z".into(),
            deadline: Some("2026-10-31T00:00:00Z".into()),
        };

        storage.upsert_personal_goal(&goal).unwrap();
        let fetched = storage.get_personal_goal("goal-1").unwrap().unwrap();
        assert_eq!(fetched.title, "Build Personal Agent OS");
        assert_eq!(fetched.progress, 0.25);
        assert_eq!(fetched.constraints, vec!["freeze execution core"]);

        storage
            .update_personal_goal_progress("goal-1", 0.75, Some("active"), "2026-10-07T22:45:00Z")
            .unwrap();
        let updated = storage.get_personal_goal("goal-1").unwrap().unwrap();
        assert_eq!(updated.progress, 0.75);

        let list = storage.list_personal_goals(Some("active"), 10).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "goal-1");

        storage.delete_personal_goal("goal-1").unwrap();
        assert!(storage.get_personal_goal("goal-1").unwrap().is_none());
    }

    #[test]
    fn test_action_cards_crud() {
        let storage = Storage::in_memory().unwrap();
        let card = ActionCardRecord {
            id: "card-1".into(),
            title: "未提交变更审查".into(),
            summary: "3 个文件有改动".into(),
            action_type: "git_uncommitted".into(),
            payload: "{\"changedFiles\":3}".into(),
            status: "open".into(),
            created_at: "2026-10-08T08:00:00Z".into(),
            execution: None,
        };
        storage.upsert_action_card(&card).unwrap();

        let open = storage.list_action_cards(Some("open"), 10).unwrap();
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].title, "未提交变更审查");

        // 幂等 upsert（同 id 覆盖，不新增）
        let mut updated = card.clone();
        updated.summary = "4 个文件有改动".into();
        storage.upsert_action_card(&updated).unwrap();
        assert_eq!(
            storage.list_action_cards(Some("open"), 10).unwrap().len(),
            1
        );

        // dismiss 后不再出现在 open 列表
        assert!(storage.dismiss_action_card("card-1").unwrap());
        assert!(storage
            .list_action_cards(Some("open"), 10)
            .unwrap()
            .is_empty());
        assert_eq!(storage.list_action_cards(None, 10).unwrap().len(), 1);

        // 关键回归：忽略之后，同一 id 的轮询 upsert 不能把卡片「复活」成 open，
        // 否则用户点「忽略」等于没点（GitPoller 每分钟都会重新上报同一情境）。
        storage.upsert_action_card(&updated).unwrap();
        assert!(storage
            .list_action_cards(Some("open"), 10)
            .unwrap()
            .is_empty());
        let all = storage.list_action_cards(None, 10).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].status, "dismissed");
        // 但内容仍然被最新一次上报刷新。
        assert_eq!(all[0].summary, "4 个文件有改动");
        // 首次发现时间保持不变，避免同一问题在活动流里反复置顶。
        assert_eq!(all[0].created_at, "2026-10-08T08:00:00Z");
    }
}

#[cfg(test)]
mod memory_pagination_regressions {
    use super::*;
    #[test]
    fn category_filter_precedes_stable_pagination_beyond_default_fifty() {
        let storage = Storage::in_memory().unwrap();
        for i in 0..130 {
            storage
                .upsert_personal_memory(&PersonalMemoryRecord {
                    id: format!("page-{i:03}"),
                    category: if i < 65 { "preference" } else { "fact" }.into(),
                    content: "fixture".into(),
                    source: "test".into(),
                    confidence: 1.0,
                    importance: 0.8,
                    access_count: 0,
                    created_at: "2026-01-01T00:00:00Z".into(),
                    updated_at: "2026-01-01T00:00:00Z".into(),
                    last_accessed_at: None,
                    expires_at: None,
                    tags: vec![],
                    related_entities: vec![],
                })
                .unwrap();
        }
        let mut ids = std::collections::HashSet::new();
        for offset in (0..72).step_by(12) {
            let (page, total) = storage
                .list_personal_memories_page(Some("fact"), Some(0.7), 12, offset)
                .unwrap();
            assert_eq!(total, 65);
            assert_eq!(page.len(), 12.min(65_usize.saturating_sub(offset)));
            for memory in page {
                assert_eq!(memory.category, "fact");
                assert!(ids.insert(memory.id));
            }
        }
        assert_eq!(ids.len(), 65);
        let (page, total) = storage
            .list_personal_memories_page(Some("fact"), None, 12, 72)
            .unwrap();
        assert!(page.is_empty());
        assert_eq!(total, 65);
        let (page, total) = storage
            .list_personal_memories_page(None, Some(0.9), 12, 0)
            .unwrap();
        assert!(page.is_empty());
        assert_eq!(total, 0);
        assert_eq!(
            storage
                .list_personal_memories(None, None, 50)
                .unwrap()
                .len(),
            50
        );
    }
}

#[cfg(test)]
mod action_receipt_regressions {
    use super::*;

    fn card(id: &str) -> ActionCardRecord {
        ActionCardRecord {
            id: id.into(),
            title: "Review project".into(),
            summary: "Review changes".into(),
            action_type: "git_uncommitted".into(),
            payload: "{\"cwd\":\"/project\"}".into(),
            status: "open".into(),
            created_at: "2026-10-01T00:00:00Z".into(),
            execution: None,
        }
    }

    static DB_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    struct TestDb(std::path::PathBuf);
    impl TestDb {
        fn new() -> Self {
            let counter = DB_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "openpi-receipt-{}-{}-{}.db",
                std::process::id(),
                counter,
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            Self(path)
        }
    }
    impl Drop for TestDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
            let _ = std::fs::remove_file(format!("{}-wal", self.0.display()));
            let _ = std::fs::remove_file(format!("{}-shm", self.0.display()));
        }
    }

    #[test]
    fn receipt_survives_reopen_and_polling_cannot_overwrite_it() {
        let db = TestDb::new();
        {
            let storage = Storage::open(&db.0).unwrap();
            storage.upsert_action_card(&card("one")).unwrap();
            assert!(storage
                .claim_action_card("one", "2026-10-18T01:00:00Z")
                .unwrap());
            assert!(!storage.dismiss_action_card("one").unwrap());
            assert!(storage
                .finish_action_card(
                    "one",
                    true,
                    Some("Actual review\n完整结果"),
                    None,
                    42,
                    350,
                    "2026-10-18T01:00:01Z"
                )
                .unwrap());
            assert!(!storage
                .finish_action_card("one", false, None, Some("late failure"), 0, 0, "later")
                .unwrap());
            assert!(!storage.dismiss_action_card("one").unwrap());
            storage.upsert_action_card(&card("one")).unwrap();
            storage
                .upsert_action_card(&ActionCardRecord {
                    created_at: "2026-10-17T00:00:00Z".into(),
                    ..card("newer-card")
                })
                .unwrap();
        }
        let storage = Storage::open(&db.0).unwrap();
        let restored = storage.get_action_card("one").unwrap().unwrap();
        assert_eq!(restored.status, "acted");
        let receipt = restored.execution.unwrap();
        assert_eq!(receipt.status, "succeeded");
        assert_eq!(receipt.result.as_deref(), Some("Actual review\n完整结果"));
        assert_eq!(receipt.error, None);
        assert_eq!(receipt.tokens_used, Some(42));
        assert_eq!(receipt.duration_ms, Some(350));
        assert_eq!(receipt.finished_at.as_deref(), Some("2026-10-18T01:00:01Z"));
        assert_eq!(storage.list_action_cards(None, 1).unwrap()[0].id, "one");
        assert!(!storage.claim_action_card("one", "later").unwrap());
    }

    #[test]
    fn only_one_independent_connection_can_claim_a_card() {
        let db = TestDb::new();
        let storage = Storage::open(&db.0).unwrap();
        storage.upsert_action_card(&card("one")).unwrap();
        let other = Storage::open(&db.0).unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let tasks: Vec<_> = [storage.clone(), other]
            .into_iter()
            .map(|s| {
                let b = barrier.clone();
                std::thread::spawn(move || {
                    b.wait();
                    s.claim_action_card("one", "2026-10-18T01:00:00Z").unwrap()
                })
            })
            .collect();
        let won = tasks
            .into_iter()
            .map(|t| usize::from(t.join().unwrap()))
            .sum::<usize>();
        assert_eq!(won, 1);
        assert_eq!(
            storage.get_action_card("one").unwrap().unwrap().status,
            "running"
        );
        assert_eq!(
            storage
                .get_action_card("one")
                .unwrap()
                .unwrap()
                .execution
                .unwrap()
                .status,
            "running"
        );
    }

    #[test]
    fn failure_and_interrupted_execution_never_become_success_or_restart() {
        let db = TestDb::new();
        {
            let storage = Storage::open(&db.0).unwrap();
            for id in ["failed", "interrupted", "untouched", "ignored"] {
                storage.upsert_action_card(&card(id)).unwrap();
            }
            assert!(storage.dismiss_action_card("ignored").unwrap());
            assert!(!storage.claim_action_card("ignored", "start").unwrap());
            assert!(!storage.claim_action_card("missing", "start").unwrap());
            assert!(!storage
                .finish_action_card("untouched", true, Some("fabricated"), None, 0, 0, "end")
                .unwrap());
            assert!(storage.claim_action_card("failed", "start").unwrap());
            assert!(storage
                .finish_action_card(
                    "failed",
                    false,
                    None,
                    Some("Execution timed out"),
                    0,
                    100,
                    "end"
                )
                .unwrap());
            assert!(storage.claim_action_card("interrupted", "start").unwrap());
        }
        let storage = Storage::open(&db.0).unwrap();
        assert_eq!(
            storage
                .recover_interrupted_action_cards("restarted")
                .unwrap(),
            1
        );
        assert_eq!(
            storage.recover_interrupted_action_cards("again").unwrap(),
            0
        );
        for id in ["failed", "interrupted"] {
            let restored = storage.get_action_card(id).unwrap().unwrap();
            assert_eq!(restored.status, "failed");
            let receipt = restored.execution.unwrap();
            assert_eq!(receipt.status, "failed");
            assert!(receipt.error.is_some());
            assert!(receipt.result.is_none());
            assert!(!storage.claim_action_card(id, "retry").unwrap());
            assert!(!storage.dismiss_action_card(id).unwrap());
        }
        assert_eq!(
            storage
                .get_action_card("untouched")
                .unwrap()
                .unwrap()
                .status,
            "open"
        );
        assert_eq!(
            storage.get_action_card("ignored").unwrap().unwrap().status,
            "dismissed"
        );
    }

    #[test]
    fn existing_database_keeps_legacy_cards_without_inventing_receipts() {
        let db = TestDb::new();
        {
            let old = Connection::open(&db.0).unwrap();
            old.execute_batch("CREATE TABLE action_cards (
                id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, action_type TEXT NOT NULL,
                payload TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL);
                INSERT INTO action_cards VALUES ('legacy', 'Review', 'Summary', 'review', '{}', 'acted', '2026-10-01');").unwrap();
        }
        let storage = Storage::open(&db.0).unwrap();
        let legacy = storage.get_action_card("legacy").unwrap().unwrap();
        assert_eq!(legacy.status, "acted");
        assert!(legacy.execution.is_none());
        assert!(!storage.claim_action_card("legacy", "now").unwrap());
        assert_eq!(storage.list_action_cards(None, 10).unwrap().len(), 1);
    }
}

#[cfg(test)]
mod crew_tests {
    use super::*;

    #[test]
    fn crew_threads_round_trip_and_delete_cascades() {
        let storage = Storage::in_memory().unwrap();
        storage
            .create_crew_thread(
                "crew-1",
                "产品群",
                Some("crew-s-chief"),
                &[
                    (
                        "crew-s-chief".to_string(),
                        "参谋长".to_string(),
                        "anthropic/claude".to_string(),
                    ),
                    (
                        "crew-s-a".to_string(),
                        "研究员".to_string(),
                        "openai/gpt".to_string(),
                    ),
                ],
            )
            .unwrap();

        let threads = storage.list_crew_threads().unwrap();
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0].title, "产品群");
        assert_eq!(threads[0].chief_session_id.as_deref(), Some("crew-s-chief"));
        let members = storage.crew_members("crew-1").unwrap();
        assert_eq!(members.len(), 2);
        assert!(members.iter().any(|member| member.model == "openai/gpt"));

        storage
            .append_crew_message("crew-1", "user", "text", "今天推进什么")
            .unwrap();
        let member = storage
            .append_crew_message("crew-1", "crew-s-a", "text", "我这边查完了")
            .unwrap();
        assert!(member.id.starts_with("crewmsg-"));
        let messages = storage.list_crew_messages("crew-1").unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].sender, "crew-s-a");
        assert_eq!(messages[1].kind, "text");

        assert!(storage.delete_crew_thread("crew-1").unwrap());
        assert!(storage.list_crew_messages("crew-1").unwrap().is_empty());
        assert!(storage.crew_members("crew-1").unwrap().is_empty());
        assert!(storage.get_crew_thread("crew-1").unwrap().is_none());
    }

    #[test]
    fn crew_member_upsert_keeps_one_row_per_session() {
        let storage = Storage::in_memory().unwrap();
        storage
            .create_crew_thread("crew-2", "群", None, &[("crew-s-a".into(), "旧名".into(), "m1".into())])
            .unwrap();
        storage
            .create_crew_thread("crew-2", "群", None, &[("crew-s-a".into(), "新名".into(), "m2".into())])
            .unwrap();
        let members = storage.crew_members("crew-2").unwrap();
        assert_eq!(members.len(), 1);
        assert_eq!(members[0].label, "新名");
        assert_eq!(members[0].model, "m2");
        assert!(storage.remove_crew_member("crew-2", "crew-s-a").unwrap());
        assert!(storage.crew_members("crew-2").unwrap().is_empty());
    }
}

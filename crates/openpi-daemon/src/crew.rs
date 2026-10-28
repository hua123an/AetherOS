//! 对话内多 agent 调度（@ 单个 / @所有人）。
//!
//! 形态：不建群、不另开线程。操作者在**当前对话**里 @ 一个或多个模型，消息被
//! 分发给这些模型并行作答，每份回答都以带署名的 assistant 消息**写回这条对话
//! 自己的会话日志** —— 因此对话流、历史回放、刷新后的一致性全部沿用既有链路。
//!
//! 隔离：每个被 @ 的模型在每条对话里有自己的会话（`crew-session-*`）和沙盒目录
//! `~/.openpi/crew/<conversationId>/<model-slug>`，互相看不到对方的上下文。

use std::time::Duration;

use openpi_engine::session_journal::SessionJournal;
use openpi_storage::Storage;
use serde_json::{json, Value};
use tokio::task::JoinSet;
use tokio::time::timeout;
use tracing::{info, warn};

use crate::supervisor::Supervisor;

/// 单个被 @ 的 agent 一轮回答的上限。
const MEMBER_TIMEOUT: Duration = Duration::from_secs(180);

/// 被 @ 时注入的指令：只答这一条，别替别人说话。
pub fn mention_directive(label: &str, question: &str) -> String {
    format!(
        "操作者在对话里点名让你（{}）回答：「{}」\n\
         只回答这一个问题，简洁直接；不要模拟其他人，也不要输出与问题无关的寒暄。",
        label, question
    )
}

/// 写回对话日志时的署名前缀，让人一眼看出这句是谁说的。
pub fn signature_prefix(label: &str, model: &str) -> String {
    format!("「@{} · {}」\n", label, model)
}

/// 在一个既有会话里跑一轮并取回最终助手文本。
async fn prompt_and_collect(
    supervisor: &Supervisor,
    session_id: &str,
    model: Option<&str>,
    cwd: &str,
    directive: &str,
) -> anyhow::Result<String> {
    // 订阅必须发生在 prompt 之前：turn 可能很快结束，晚订阅会漏掉 message_end。
    let mut rx = supervisor.subscribe_events();
    supervisor
        .engine
        .prompt_with_policy(session_id, directive, cwd, model, false, None)
        .await?;

    let wait = async {
        let mut text = String::new();
        let mut error: Option<String> = None;
        loop {
            let (sid, event) = match rx.recv().await {
                Ok(event) => event,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    anyhow::bail!("调度事件流丢失事件")
                }
                Err(e) => anyhow::bail!("调度事件流已关闭: {}", e),
            };
            if sid != session_id {
                continue;
            }
            match event.get("type").and_then(Value::as_str).unwrap_or("") {
                "stream_error" => {
                    error = Some(
                        event
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("agent 执行失败")
                            .to_string(),
                    );
                }
                "message_end" => {
                    if event.pointer("/message/role").and_then(Value::as_str) != Some("assistant") {
                        continue;
                    }
                    if let Some(parts) = event.pointer("/message/content").and_then(Value::as_array)
                    {
                        text = parts
                            .iter()
                            .filter_map(|part| part.get("text").and_then(Value::as_str))
                            .collect::<Vec<_>>()
                            .join("");
                    }
                }
                "agent_settled" => {
                    if let Some(e) = error {
                        anyhow::bail!(e);
                    }
                    if event.get("status").and_then(Value::as_str) != Some("succeeded") {
                        anyhow::bail!("这一轮没有成功结束");
                    }
                    if text.trim().is_empty() {
                        anyhow::bail!("没有给出回答");
                    }
                    return Ok(text);
                }
                _ => {}
            }
        }
    };

    match timeout(MEMBER_TIMEOUT, wait).await {
        Ok(result) => result,
        Err(_) => {
            let _ = supervisor.engine.abort_and_wait(session_id).await;
            anyhow::bail!("回答超时")
        }
    }
}

fn slug(value: &str) -> String {
    value
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

/// 为 (对话, 模型) 准备一个隔离会话：已有就复用，没有就建会话 + 沙盒目录。
async fn ensure_agent_session(
    supervisor: &Supervisor,
    storage: &Storage,
    conversation_id: &str,
    model: &str,
    label: &str,
) -> anyhow::Result<String> {
    let existing = storage
        .crew_members(conversation_id)?
        .into_iter()
        .find(|member| member.model == model);
    if let Some(member) = existing {
        return Ok(member.session_id);
    }
    let conversation_slug = &conversation_id[..conversation_id.len().min(16)];
    let session_id = format!("crew-session-{}-{}", conversation_slug, slug(model));
    let sandbox = crate::supervisor::openpi_dir()
        .join("crew")
        .join(conversation_id)
        .join(slug(model));
    std::fs::create_dir_all(&sandbox)?;
    supervisor
        .create_session(
            session_id.clone(),
            sandbox.to_string_lossy().to_string(),
            openpi_proto::SessionMode::Chat,
            Some(model.to_string()),
            Some(format!("{}（协作）", label)),
            Some(false),
        )
        .await?;
    storage.upsert_crew_member(conversation_id, &session_id, label, model)?;
    Ok(session_id)
}

/// 在一条对话里执行一次 @ 调度：先把操作者的话写进日志，再把每个被 @ 的 agent
/// 的回答并行取回并逐条追加成 assistant 消息。
pub async fn run_conversation_dispatch(
    supervisor: Supervisor,
    storage: Storage,
    conversation_id: String,
    text: String,
    mentions: Vec<(String, String)>,
) -> anyhow::Result<()> {
    if mentions.is_empty() {
        anyhow::bail!("没有可调度的 agent");
    }
    // 用户这句话先落日志：后续回答都追加在它后面，顺序天然正确。
    SessionJournal::open(&conversation_id).append_user_message(&text)?;
    emit(
        &supervisor,
        &conversation_id,
        json!({ "type": "dispatch_member_start", "label": "你", "sessionId": "user" }),
    );

    let mut set: JoinSet<(String, String, anyhow::Result<String>)> = JoinSet::new();
    for (model, label) in mentions {
        let supervisor = supervisor.clone();
        let storage = storage.clone();
        let conversation_id = conversation_id.clone();
        let directive = mention_directive(&label, &text);
        set.spawn(async move {
            let session_id =
                match ensure_agent_session(&supervisor, &storage, &conversation_id, &model, &label)
                    .await
                {
                    Ok(session_id) => session_id,
                    Err(error) => return (label, model, Err(error)),
                };
            if supervisor.is_session_running(&session_id).await {
                return (
                    label,
                    model,
                    Err(anyhow::anyhow!("这个 agent 正在处理上一条，稍后再 @ 它")),
                );
            }
            let cwd = supervisor
                .get_session(&session_id)
                .await
                .map(|info| info.cwd)
                .unwrap_or_else(|| ".".to_string());
            let result =
                prompt_and_collect(&supervisor, &session_id, Some(&model), &cwd, &directive).await;
            (label, model, result)
        });
    }

    while let Some(joined) = set.join_next().await {
        let Ok((label, model, result)) = joined else {
            continue;
        };
        let (body, failed) = match result {
            Ok(text) => (text, false),
            Err(error) => (format!("（{}）", error), true),
        };
        let content = format!("{}{}", signature_prefix(&label, &model), body);
        // 逐条写回对话日志：这就是「在对话里使用多个 agent」的落点。
        let provider = model.split('/').next().unwrap_or("");
        if let Err(error) = SessionJournal::open(&conversation_id).append_assistant_message(
            &content,
            "",
            &[],
            provider,
            &model,
            0,
            0,
            0,
            0,
            "end_turn",
        ) {
            warn!("append dispatch answer failed: {}", error);
        }
        emit(
            &supervisor,
            &conversation_id,
            json!({
                "type": "dispatch_member_done",
                "label": label,
                "model": model,
                "failed": failed,
                "text": content,
            }),
        );
    }

    emit(
        &supervisor,
        &conversation_id,
        json!({ "type": "dispatch_done" }),
    );
    info!("conversation dispatch finished for {}", conversation_id);
    Ok(())
}

fn emit(supervisor: &Supervisor, conversation_id: &str, event: Value) {
    // 走对话自己的事件通道：桌面端现有的「按会话订阅 + 收到后重新拉取」链路直接生效。
    let _ = supervisor
        .event_tx
        .send((conversation_id.to_string(), event));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directive_keeps_the_question_and_blocks_roleplay() {
        let text = mention_directive("Qwen", "这个方案有什么风险？");
        assert!(text.contains("这个方案有什么风险？"));
        assert!(text.contains("Qwen"));
        assert!(text.contains("不要模拟其他人"));
    }

    #[test]
    fn signature_names_both_agent_and_model() {
        assert_eq!(
            signature_prefix("Qwen", "gateway/Qwen/Qwen3.7-Flash"),
            "「@Qwen · gateway/Qwen/Qwen3.7-Flash」\n"
        );
    }

    #[test]
    fn slug_is_path_safe() {
        assert_eq!(
            slug("gateway/Qwen/Qwen3.7-Flash"),
            "gateway-Qwen-Qwen3-7-Flash"
        );
    }
}

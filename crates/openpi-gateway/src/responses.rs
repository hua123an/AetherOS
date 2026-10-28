//! OpenAI **Responses API** ↔ Chat Completions 适配器（L1 模型平面）。
//!
//! codex 0.16x 起只讲 Responses API（`wire_api = "responses"`，chat 协议已
//! 从上游移除），而 OpenPI 网关的上游（cline / command-code）都只提供
//! Chat Completions。本模块在网关内做双向翻译：
//!
//! ```text
//! codex ──POST /v1/responses──▶ [responses_to_chat] ──▶ 上游 chat SSE
//! codex ◀──Responses SSE────── [chat_chunk → responses events] ◀──────┘
//! ```
//!
//! 设计约束：
//! * codex 的 turn 状态机以 `response.output_item.done` 为权威——message 与
//!   function_call item 的 done 事件必须结构完整；delta 事件只喂实时 UI。
//! * reasoning delta 不透传（chat 上游的 reasoning_content 无法映射为
//!   Responses 的 reasoning item；codex 对未知事件类型的容忍度未契约化，
//!   宁可不发）。
//! * 凭据/计费口径不变：照走 `route()` 的上游与 inbound 鉴权。

use bytes::Bytes;
use serde_json::{json, Value};

/// Responses 请求 → Chat Completions 请求。纯函数，可单测。
pub fn responses_to_chat(reqv: &Value) -> Value {
    let mut messages: Vec<Value> = Vec::new();

    if let Some(instructions) = reqv.get("instructions").and_then(Value::as_str) {
        if !instructions.is_empty() {
            messages.push(json!({ "role": "system", "content": instructions }));
        }
    }

    match reqv.get("input") {
        Some(Value::String(text)) => {
            messages.push(json!({ "role": "user", "content": text }));
        }
        Some(Value::Array(items)) => {
            for item in items {
                let item_type = item.get("type").and_then(Value::as_str).unwrap_or("message");
                match item_type {
                    "message" => {
                        let role = item
                            .get("role")
                            .and_then(Value::as_str)
                            .unwrap_or("user")
                            .to_string();
                        let text = content_text_of(item.get("content"));
                        // assistant 的历史文本按 output_text 语义回填；user 按
                        // input_text。两者在 chat 侧都是纯文本 content。
                        messages.push(json!({ "role": role, "content": text }));
                    }
                    "function_call" => {
                        let name = item.get("name").and_then(Value::as_str).unwrap_or("");
                        let arguments = item.get("arguments").and_then(Value::as_str).unwrap_or("");
                        let call_id = item.get("call_id").and_then(Value::as_str).unwrap_or("");
                        messages.push(json!({
                            "role": "assistant",
                            "content": Value::Null,
                            "tool_calls": [{
                                "id": call_id,
                                "type": "function",
                                "function": { "name": name, "arguments": arguments }
                            }]
                        }));
                    }
                    "function_call_output" => {
                        let call_id =
                            item.get("call_id").and_then(Value::as_str).unwrap_or("");
                        let output = match item.get("output") {
                            Some(Value::String(t)) => t.clone(),
                            Some(other) => other.to_string(),
                            None => String::new(),
                        };
                        messages.push(json!({
                            "role": "tool",
                            "tool_call_id": call_id,
                            "content": output
                        }));
                    }
                    // reasoning 等非消息 item 不进 chat 历史。
                    _ => {}
                }
            }
        }
        _ => {}
    }

    let mut chat = json!({
        "model": reqv.get("model").cloned().unwrap_or(Value::Null),
        "messages": messages,
        "stream": reqv.get("stream").and_then(Value::as_bool).unwrap_or(false),
    });

    if let Some(tools) = reqv.get("tools").and_then(Value::as_array) {
        let converted: Vec<Value> = tools
            .iter()
            .filter_map(|t| {
                // Responses 工具是扁平的 {type:"function", name, description,
                // parameters}；chat 侧包一层 function。
                if t.get("type").and_then(Value::as_str) != Some("function") {
                    return None;
                }
                Some(json!({
                    "type": "function",
                    "function": {
                        "name": t.get("name")?,
                        "description": t.get("description").cloned().unwrap_or(Value::Null),
                        "parameters": t.get("parameters").cloned().unwrap_or(json!({ "type": "object" })),
                    }
                }))
            })
            .collect();
        if !converted.is_empty() {
            chat["tools"] = Value::Array(converted);
        }
    }
    for key in ["temperature", "top_p"] {
        if let Some(v) = reqv.get(key) {
            chat[key] = v.clone();
        }
    }
    if let Some(max) = reqv.get("max_output_tokens").and_then(Value::as_u64) {
        chat["max_tokens"] = json!(max);
    }
    chat
}

fn content_text_of(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(t)) => t.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| {
                let ptype = p.get("type").and_then(Value::as_str)?;
                if ptype == "input_text" || ptype == "output_text" || ptype == "text" {
                    p.get("text").and_then(Value::as_str).map(str::to_string)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

// ═══════════════ chat SSE → Responses SSE 翻译状态机 ═══════════════

/// 翻译器的会话内状态（一个 response 一个实例）。
#[derive(Debug, Default)]
pub struct ResponsesStreamState {
    created_sent: bool,
    message_item_open: bool,
    text: String,
    /// chat tool_calls index → 累积的 function_call item。
    tool_calls: std::collections::BTreeMap<u64, ToolCallAcc>,
    next_output_index: u64,
    response_id: String,
    /// 最后一个带 usage 的 chat chunk。上游把 usage 放在**独立的尾部 chunk**
    /// 里（choices 为空），不在 delta 里——不记住它，Responses 的 usage 就永远是 0，
    /// codex 会因此完全看不到 token 账与缓存命中（上下文压缩也随之失灵）。
    pub(crate) usage: Option<Value>,
}

#[derive(Debug, Default, Clone)]
struct ToolCallAcc {
    id: String,
    name: String,
    arguments: String,
    added: bool,
    output_index: u64,
    /// 本 chunk 待发的参数增量（增量语义：只含新追加部分）。
    pending_delta: String,
}

fn event_bytes(kind: &str, mut payload: Value) -> Bytes {
    payload["type"] = json!(kind);
    Bytes::from(format!("event: {kind}\ndata: {payload}\n\n"))
}

/// 把一个 chat SSE chunk 翻译成 0..n 个 Responses 事件。纯函数，可单测。
pub fn translate_chat_chunk(chunk: &Value, state: &mut ResponsesStreamState) -> Vec<Bytes> {
    let mut out = Vec::new();

    if !state.created_sent {
        state.created_sent = true;
        state.response_id = format!("resp_{}", uuid::Uuid::new_v4().simple());
        out.push(event_bytes(
            "response.created",
            json!({
                "response": {
                    "id": state.response_id,
                    "object": "response",
                    "status": "in_progress",
                    "output": [],
                }
            }),
        ));
        state.message_item_open = true;
        out.push(event_bytes(
            "response.output_item.added",
            json!({
                "output_index": 0,
                "item": {
                    "type": "message",
                    "id": format!("msg_{}", state.response_id),
                    "status": "in_progress",
                    "role": "assistant",
                    "content": [],
                }
            }),
        ));
    }

    // usage 记在 chunk 顶层。上游常在末尾**单独**发一个 usage chunk（choices 为空），
    // 所以这一段必须放在 choices 取值之前，否则那段 usage 永远拿不到。
    if let Some(usage) = chunk.get("usage") {
        if !usage.is_null() {
            state.usage = Some(usage.clone());
        }
    }

    let Some(choice) = chunk.get("choices").and_then(Value::as_array).and_then(|c| c.first())
    else {
        return out;
    };
    let delta = choice.get("delta");

    // 文本增量
    if let Some(t) = delta.and_then(|d| d.get("content")).and_then(Value::as_str) {
        if !t.is_empty() {
            state.text.push_str(t);
            out.push(event_bytes(
                "response.output_text.delta",
                json!({
                    "item_id": format!("msg_{}", state.response_id),
                    "output_index": 0,
                    "content_index": 0,
                    "delta": t,
                }),
            ));
        }
    }

    // 工具调用增量（按 chat 的 index 累积）
    if let Some(calls) = delta.and_then(|d| d.get("tool_calls")).and_then(Value::as_array) {
        for call in calls {
            let idx = call.get("index").and_then(Value::as_u64).unwrap_or(0);
            let acc = state.tool_calls.entry(idx).or_insert_with(|| ToolCallAcc {
                output_index: {
                    state.next_output_index += 1;
                    state.next_output_index
                },
                ..Default::default()
            });
            if let Some(id) = call.get("id").and_then(Value::as_str) {
                if !id.is_empty() {
                    acc.id = id.to_string();
                }
            }
            if let Some(f) = call.get("function") {
                if let Some(name) = f.get("name").and_then(Value::as_str) {
                    if !name.is_empty() && acc.name.is_empty() {
                        acc.name = name.to_string();
                    }
                }
                if let Some(args) = f.get("arguments").and_then(Value::as_str) {
                    // 先记住旧长度再拼接：delta 只发增量，不发全量（发全量会让
                    // 客户端把参数拼成乱码）。
                    let before = acc.arguments.len();
                    acc.arguments.push_str(args);
                    let delta = acc.arguments[before..].to_string();
                    acc.pending_delta = delta;
                }
            }
            if !acc.added && !acc.name.is_empty() {
                acc.added = true;
                out.push(event_bytes(
                    "response.output_item.added",
                    json!({
                        "output_index": acc.output_index,
                        "item": {
                            "type": "function_call",
                            "id": format!("fc_{}_{}", state.response_id, idx),
                            "call_id": acc.id,
                            "name": acc.name,
                            "arguments": "",
                            "status": "in_progress",
                        }
                    }),
                ));
            }
            if acc.added && !acc.pending_delta.is_empty() {
                out.push(event_bytes(
                    "response.function_call_arguments.delta",
                    json!({
                        "item_id": format!("fc_{}_{}", state.response_id, idx),
                        "output_index": acc.output_index,
                        "delta": std::mem::take(&mut acc.pending_delta),
                    }),
                ));
            }
        }
    }

    // 收尾：finish_reason 或 [DONE] 时补齐 done/completed 事件。
    let finished = choice
        .get("finish_reason")
        .map(|f| !f.is_null())
        .unwrap_or(false);
    if finished {
        out.extend(finish_events(state, choice.get("usage"), false));
    }
    out
}

/// `[DONE]` / 流结束时的收尾事件（usage 从最后一个 chunk 的 usage 取）。
pub fn finish_events(state: &mut ResponsesStreamState, usage: Option<&Value>, from_done: bool) -> Vec<Bytes> {
    let mut out = Vec::new();
    let _ = from_done;
    if state.message_item_open {
        state.message_item_open = false;
        out.push(event_bytes(
            "response.output_item.done",
            json!({
                "output_index": 0,
                "item": {
                    "type": "message",
                    "id": format!("msg_{}", state.response_id),
                    "status": "completed",
                    "role": "assistant",
                    "content": [{
                        "type": "output_text",
                        "text": state.text,
                        "annotations": []
                    }]
                }
            }),
        ));
    }
    let mut output = Vec::new();
    for (idx, acc) in std::mem::take(&mut state.tool_calls) {
        if acc.name.is_empty() {
            continue;
        }
        // codex 的 turn 状态机只从 `response.output_item.done` 注册工具调用
        // （completed 事件里的 output 数组不是入口）——每个 function_call 都
        // 必须有独立的 done 事件，否则工具永远不会被执行。
        out.push(event_bytes(
            "response.output_item.done",
            json!({
                "output_index": acc.output_index,
                "item": {
                    "type": "function_call",
                    "id": format!("fc_{}_{}", state.response_id, idx),
                    "call_id": acc.id,
                    "name": acc.name,
                    "arguments": acc.arguments,
                    "status": "completed",
                }
            }),
        ));
        output.push(json!({
            "type": "function_call",
            "id": format!("fc_{}_{}", state.response_id, idx),
            "call_id": acc.id,
            "name": acc.name,
            "arguments": acc.arguments,
            "status": "completed",
        }));
    }
    // message item 排最前（codex 只关心 output_item.done 的结构）。
    output.insert(
        0,
        json!({
            "type": "message",
            "id": format!("msg_{}", state.response_id),
            "status": "completed",
            "role": "assistant",
            "content": [{
                "type": "output_text",
                "text": state.text,
                "annotations": []
            }]
        }),
    );
    // 显式 usage 优先，否则用流里记住的最后一份。
    let usage = usage.or(state.usage.as_ref());
    let usage_json = match usage {
        Some(u) => {
            let get = |keys: &[&str]| {
                keys.iter()
                    .find_map(|k| u.get(*k).and_then(Value::as_u64))
                    .unwrap_or(0)
            };
            // 缓存命中必须如实回传：codex 从
            // `usage.input_tokens_details.cached_tokens` 读它，写死 0 会让 codex
            // 既看不到缓存收益、也无法据此做上下文压缩决策。
            let cached = u
                .pointer("/prompt_tokens_details/cached_tokens")
                .and_then(Value::as_u64)
                .or_else(|| {
                    u.pointer("/input_tokens_details/cached_tokens")
                        .and_then(Value::as_u64)
                })
                .unwrap_or(0);
            let cache_write = u
                .pointer("/prompt_tokens_details/cache_write_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let reasoning = u
                .pointer("/completion_tokens_details/reasoning_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            json!({
                "input_tokens": get(&["prompt_tokens", "input_tokens", "input"]),
                "output_tokens": get(&["completion_tokens", "output_tokens", "output"]),
                "total_tokens": get(&["total_tokens"]),
                "input_tokens_details": {
                    "cached_tokens": cached,
                    "cache_write_tokens": cache_write,
                },
                "output_tokens_details": { "reasoning_tokens": reasoning },
            })
        }
        None => json!({
            "input_tokens": 0,
            "output_tokens": 0,
            "total_tokens": 0,
            "input_tokens_details": { "cached_tokens": 0, "cache_write_tokens": 0 },
            "output_tokens_details": { "reasoning_tokens": 0 },
        }),
    };
    out.push(event_bytes(
        "response.completed",
        json!({
            "response": {
                "id": state.response_id,
                "object": "response",
                "status": "completed",
                "output": output,
                "usage": usage_json,
            }
        }),
    ));
    out.push(Bytes::from_static(b"data: [DONE]\n\n"));
    out
}

/// 非流式：把完整 chat JSON 组装成 Responses 响应对象。
pub fn chat_json_to_responses(chat: &Value) -> Value {
    let mut state = ResponsesStreamState {
        created_sent: true,
        response_id: format!("resp_{}", uuid::Uuid::new_v4().simple()),
        ..Default::default()
    };
    let choice = chat
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .cloned()
        .unwrap_or(Value::Null);
    // 复用流式状态机逐段喂（内容与工具调用逻辑保持单一实现）。
    let mut events = translate_chat_chunk(&json!({ "choices": [choice] }), &mut state);
    events.extend(finish_events(&mut state, chat.get("usage"), true));
    // 从 completed 事件里取 response 对象。
    for e in events {
        if let Ok(v) = serde_json::from_slice::<Value>(&e) {
            if v.get("type").and_then(Value::as_str) == Some("response.completed") {
                return v;
            }
        }
    }
    json!({})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn string_input_becomes_a_single_user_message() {
        let chat = responses_to_chat(&json!({
            "model": "m1",
            "instructions": "be brief",
            "input": "hi",
            "stream": true
        }));
        assert_eq!(chat["messages"][0]["role"], "system");
        assert_eq!(chat["messages"][0]["content"], "be brief");
        assert_eq!(chat["messages"][1]["role"], "user");
        assert_eq!(chat["messages"][1]["content"], "hi");
        assert_eq!(chat["stream"], true);
    }

    #[test]
    fn function_call_roundtrip_maps_to_tool_messages() {
        let chat = responses_to_chat(&json!({
            "model": "m1",
            "input": [
                {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "run ls"}]},
                {"type": "function_call", "call_id": "call_1", "name": "bash", "arguments": "{\"cmd\":\"ls\"}"},
                {"type": "function_call_output", "call_id": "call_1", "output": "file.txt"}
            ]
        }));
        let msgs = chat["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[1]["tool_calls"][0]["id"], "call_1");
        assert_eq!(msgs[1]["tool_calls"][0]["function"]["name"], "bash");
        assert_eq!(msgs[2]["role"], "tool");
        assert_eq!(msgs[2]["tool_call_id"], "call_1");
        assert_eq!(msgs[2]["content"], "file.txt");
    }

    #[test]
    fn tools_are_wrapped_into_chat_function_shape() {
        let chat = responses_to_chat(&json!({
            "model": "m1",
            "input": "hi",
            "tools": [{"type": "function", "name": "bash", "description": "run", "parameters": {"type": "object"}}]
        }));
        let tool = &chat["tools"][0];
        assert_eq!(tool["type"], "function");
        assert_eq!(tool["function"]["name"], "bash");
        assert_eq!(tool["function"]["parameters"]["type"], "object");
    }

    /// 上游把 usage 放在**独立的尾部 chunk**（choices 为空）里。适配器必须记住
    /// 并如实回传，否则 codex 的 token 账恒为 0（含缓存命中），它的上下文压缩
    /// 与用量统计一起失灵。
    #[test]
    fn usage_from_a_trailing_chunk_reaches_the_completed_event() {
        let mut state = ResponsesStreamState::default();
        translate_chat_chunk(
            &json!({
                "choices": [{"delta": {"content": "hi"}, "index": 0}],
            }),
            &mut state,
        );
        // 尾部 usage chunk：choices 为空
        translate_chat_chunk(
            &json!({
                "choices": [],
                "usage": {
                    "prompt_tokens": 9039,
                    "completion_tokens": 14,
                    "total_tokens": 9053,
                    "prompt_tokens_details": { "cached_tokens": 8910 },
                    "completion_tokens_details": { "reasoning_tokens": 11 },
                },
            }),
            &mut state,
        );
        let out = finish_events(&mut state, None, true);
        let completed = out
            .iter()
            .map(|b| std::str::from_utf8(b).unwrap())
            .find(|b| b.contains("response.completed"))
            .expect("completed event");
        assert!(completed.contains("\"input_tokens\":9039"), "{completed}");
        assert!(completed.contains("\"output_tokens\":14"), "{completed}");
        assert!(completed.contains("\"cached_tokens\":8910"), "{completed}");
        assert!(completed.contains("\"reasoning_tokens\":11"), "{completed}");
    }

    #[test]
    fn text_deltas_produce_created_added_and_completed_events() {
        let mut state = ResponsesStreamState::default();
        let mut out = translate_chat_chunk(
            &json!({"choices": [{"delta": {"content": "he"}, "finish_reason": null}]}),
            &mut state,
        );
        out.extend(translate_chat_chunk(
            &json!({"choices": [{"delta": {"content": "llo"}, "finish_reason": "stop"}],
                     "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}}),
            &mut state,
        ));
        let kinds: Vec<String> = out
            .iter()
            .filter_map(|b| {
                // 每个 Bytes = "event: X\ndata: {json}\n\n"，取 data 行解析。
                let text = std::str::from_utf8(b).unwrap();
                let data_line = text.lines().find(|l| l.starts_with("data: "))?;
                serde_json::from_str::<Value>(&data_line[6..])
                    .ok()?
                    .get("type")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .collect();
        assert_eq!(
            kinds,
            vec![
                "response.created",
                "response.output_item.added",
                "response.output_text.delta",
                "response.output_text.delta",
                "response.output_item.done",
                "response.completed",
            ]
        );
        // completed 事件带 usage 与完整 output（倒数第二，最后是 [DONE]）
        let completed = out
            .iter()
            .map(|b| std::str::from_utf8(b).unwrap())
            .find(|b| b.contains("response.completed"))
            .expect("completed event must exist");
        assert!(completed.contains("input_tokens"), "{completed}");
        assert!(completed.contains("output_text"), "{completed}");
    }

    #[test]
    fn tool_call_stream_emits_function_call_items() {
        let mut state = ResponsesStreamState::default();
        let mut out = translate_chat_chunk(
            &json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_9",
                "function": {"name": "bash", "arguments": "{\"c"}}]}}]}),
            &mut state,
        );
        out.extend(translate_chat_chunk(
            &json!({"choices": [{"delta": {"tool_calls": [{"index": 0,
                "function": {"arguments": "md\":\"ls\"}"}}]}, "finish_reason": "tool_calls"}]}),
            &mut state,
        ));
        let joined: String = out.iter().map(|b| std::str::from_utf8(b).unwrap()).collect();
        assert!(joined.contains("response.output_item.added"), "{joined}");
        assert!(joined.contains("function_call"), "{joined}");
        assert!(joined.contains("response.function_call_arguments.delta"), "{joined}");
        // 增量语义：拼接所有 arguments delta 必须等于完整参数（发全量会重复）。
        let args: String = out
            .iter()
            .filter_map(|b| std::str::from_utf8(b).unwrap().lines().find_map(|l| {
                if !l.starts_with("data: ") {
                    return None;
                }
                let v: Value = serde_json::from_str(&l[6..]).ok()?;
                v.get("delta").and_then(Value::as_str).map(str::to_string)
            }))
            .collect();
        assert_eq!(args, "{\"cmd\":\"ls\"}");
    }
}

use reqwest::blocking::{Client, Response};
use reqwest::header::RETRY_AFTER;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::{
    InputMessage, InputToolCall, ProviderClient, ProviderEvent, ProviderRequest, ProviderResponse,
};

pub const DEFAULT_OPENAI_BASE_URL: &str = "https://api.openai.com/v1";
pub const DEFAULT_XAI_BASE_URL: &str = "https://api.x.ai/v1";
pub const DEFAULT_PROVIDER_MAX_RETRIES: u32 = 2;
const MAX_PROVIDER_MAX_RETRIES: u32 = 5;
const MAX_RETRY_AFTER_SECS: u64 = 120;
const MAX_BACKOFF_MILLIS: u64 = 8_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenAiCompatProfile {
    pub capabilities: crate::ModelCapabilities,
    pub provider_name: String,
    pub api_key_env: String,
    pub base_url_env: Option<String>,
    pub base_url: String,
    pub timeout_ms: u64,
    pub streaming: bool,
    pub max_retries: u32,
    pub reasoning_effort: Option<String>,
}

impl OpenAiCompatProfile {
    #[must_use]
    pub fn openai() -> Self {
        Self {
            provider_name: "OpenAI".to_string(),
            api_key_env: "OPENAI_API_KEY".to_string(),
            base_url_env: Some("OPENAI_BASE_URL".to_string()),
            base_url: DEFAULT_OPENAI_BASE_URL.to_string(),
            timeout_ms: 90_000,
            capabilities: Default::default(),
            streaming: true,
            max_retries: DEFAULT_PROVIDER_MAX_RETRIES,
            reasoning_effort: None,
        }
    }

    #[must_use]
    pub fn xai() -> Self {
        Self {
            provider_name: "xAI".to_string(),
            api_key_env: "XAI_API_KEY".to_string(),
            base_url_env: Some("XAI_BASE_URL".to_string()),
            base_url: DEFAULT_XAI_BASE_URL.to_string(),
            timeout_ms: 90_000,
            capabilities: Default::default(),
            streaming: true,
            max_retries: DEFAULT_PROVIDER_MAX_RETRIES,
            reasoning_effort: None,
        }
    }

    #[must_use]
    pub fn custom(
        provider_name: impl Into<String>,
        api_key_env: impl Into<String>,
        base_url: impl Into<String>,
        base_url_env: Option<String>,
    ) -> Self {
        Self {
            provider_name: provider_name.into(),
            api_key_env: api_key_env.into(),
            base_url_env,
            base_url: base_url.into(),
            timeout_ms: 90_000,
            capabilities: Default::default(),
            streaming: true,
            max_retries: DEFAULT_PROVIDER_MAX_RETRIES,
            reasoning_effort: None,
        }
    }

    #[must_use]
    pub fn with_timeout_ms(mut self, timeout_ms: u64) -> Self {
        self.timeout_ms = timeout_ms;
        self
    }

    #[must_use]
    pub fn with_streaming(mut self, streaming: bool) -> Self {
        self.streaming = streaming;
        self
    }

    #[must_use]
    pub fn with_max_retries(mut self, max_retries: u32) -> Self {
        self.max_retries = max_retries.min(MAX_PROVIDER_MAX_RETRIES);
        self
    }

    #[must_use]
    pub fn resolved_base_url(&self) -> String {
        self.base_url_env
            .as_ref()
            .and_then(|name| std::env::var(name).ok())
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| self.base_url.clone())
    }
}

#[must_use]
pub fn default_openai_profile_for_model(model: &str) -> OpenAiCompatProfile {
    let lower = model.trim().to_ascii_lowercase();
    if lower.starts_with("grok") || lower.starts_with("xai") {
        OpenAiCompatProfile::xai()
    } else {
        OpenAiCompatProfile::openai()
    }
}

#[derive(Debug, Clone)]
pub struct OpenAiCompatClient {
    http: Client,
    profile: OpenAiCompatProfile,
    api_key: String,
}

impl OpenAiCompatClient {
    pub fn from_profile(profile: OpenAiCompatProfile) -> Result<Self, String> {
        let api_key =
            std::env::var(&profile.api_key_env).map_err(|_| missing_api_key_message(&profile))?;
        Self::from_profile_with_key(profile, api_key)
    }

    pub fn from_profile_with_key(
        profile: OpenAiCompatProfile,
        api_key: String,
    ) -> Result<Self, String> {
        profile.capabilities.validate()?;
        if api_key.trim().is_empty() {
            return Err(missing_api_key_message(&profile));
        }

        Ok(Self {
            http: crate::provider_http_client_builder()
                .timeout(Duration::from_millis(profile.timeout_ms))
                .build()
                .map_err(|error| error.to_string())?,
            profile,
            api_key,
        })
    }

    fn send(
        &self,
        request: &ProviderRequest,
        stream: bool,
        deepseek_json: bool,
    ) -> Result<Response, String> {
        let mut body = build_chat_completion_request(request, stream);
        if self.profile.capabilities.supports_images == Some(false)
            && request.messages.iter().any(|m| !m.image_urls.is_empty())
        {
            return Err(
                "model_capability_error: this model is configured without image input".into(),
            );
        }
        if let Some(limit) = self
            .profile
            .capabilities
            .max_output_tokens
            .filter(|limit| *limit > 0)
        {
            body["max_tokens"] = json!(request.max_output_tokens.unwrap_or(limit).min(limit));
        }
        if self.profile.capabilities.requires_reasoning_content {
            if let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) {
                for message in messages.iter_mut().filter(|m| m["role"] == "assistant") {
                    if let Some(object) = message.as_object_mut() {
                        object.entry("reasoning_content").or_insert(json!(""));
                    }
                }
            }
        }
        if let Some(effort) = &self.profile.reasoning_effort {
            body["reasoning_effort"] = effort.clone().into();
        }
        if deepseek_json {
            body["thinking"] = json!({"type":"disabled"});
            body["response_format"] = json!({"type":"json_object"});
            body.as_object_mut()
                .expect("completion request is an object")
                .remove("reasoning_effort");
        }
        let attempts = self.profile.max_retries.saturating_add(1);
        for attempt in 0..attempts {
            let result = self
                .http
                .post(self.request_url())
                .bearer_auth(&self.api_key)
                .json(&body)
                .send();
            match result {
                Ok(response)
                    if should_retry_response(&response) && attempt < self.profile.max_retries =>
                {
                    std::thread::sleep(retry_delay(&response, attempt));
                }
                Ok(response) if should_retry_response(&response) => {
                    return Err(format!(
                        "{}; automatic retries exhausted after {attempts} attempts",
                        http_response_error(response, &self.profile)
                    ));
                }
                Ok(response) => return Ok(response),
                // A gateway can close the socket before sending headers. Reqwest
                // reports that as a request error even if connect() succeeded.
                // Retry this request only. Stream reads and tools stay outside this loop.
                Err(e) if retryable_transport_error(&e) && attempt < self.profile.max_retries => {
                    std::thread::sleep(retry_delay_without_response(attempt));
                }
                Err(e) if e.is_timeout() => {
                    return Err(format!(
                        "provider_timeout: request timed out after {attempts} attempts"
                    ));
                }
                Err(e) if retryable_transport_error(&e) => {
                    return Err(format!(
                        "provider_connection: no HTTP response after {attempts} attempts; check provider URL, proxy and network"
                    ));
                }
                Err(_) => {
                    return Err(
                        "provider_request: could not send request; check provider URL, headers and redirects"
                            .into(),
                    );
                }
            }
        }
        Err("provider_connection: automatic retries exhausted".into())
    }

    fn request_url(&self) -> String {
        format!(
            "{}/chat/completions",
            self.profile.resolved_base_url().trim_end_matches('/')
        )
    }

    pub fn execute_deepseek_json(
        &mut self,
        request: ProviderRequest,
    ) -> Result<ProviderResponse, String> {
        self.complete(request, true)
    }

    fn complete(
        &mut self,
        request: ProviderRequest,
        deepseek_json: bool,
    ) -> Result<ProviderResponse, String> {
        let _permit = crate::request_permit::RequestPermit::acquire(
            &self.profile.resolved_base_url(),
            self.profile
                .capabilities
                .max_concurrent_requests
                .unwrap_or(64),
            self.profile.timeout_ms,
        )?;
        let response = self.send(&request, false, deepseek_json)?;
        let payload = read_success_payload(response, &self.profile)?;
        normalize_chat_completion_payload(&payload)
    }
}

fn retryable_transport_error(error: &reqwest::Error) -> bool {
    !error.is_builder()
        && !error.is_redirect()
        && (error.is_timeout() || error.is_connect() || error.is_request())
}

fn is_retryable_status(status: u16) -> bool {
    matches!(status, 408 | 409 | 429 | 500..=599)
}

fn should_retry_response(response: &Response) -> bool {
    match response
        .headers()
        .get("x-should-retry")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
    {
        Some("true") => return true,
        Some("false") => return false,
        _ => {}
    }
    let retry_after_too_long = response
        .headers()
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .is_some_and(|seconds| seconds > MAX_RETRY_AFTER_SECS);
    !retry_after_too_long && is_retryable_status(response.status().as_u16())
}

fn retry_delay(response: &Response, attempt: u32) -> Duration {
    response
        .headers()
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|seconds| *seconds <= MAX_RETRY_AFTER_SECS)
        .map(Duration::from_secs)
        .unwrap_or_else(|| retry_delay_without_response(attempt))
}

fn retry_delay_without_response(attempt: u32) -> Duration {
    let base = 500_u64
        .saturating_mul(1_u64 << attempt.min(4))
        .min(MAX_BACKOFF_MILLIS);
    let jitter = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(1_000, |time| 750 + u64::from(time.subsec_nanos() % 251));
    Duration::from_millis(base.saturating_mul(jitter) / 1_000)
}

impl ProviderClient for OpenAiCompatClient {
    fn identity(&self) -> Option<String> {
        Some(format!(
            "{}@{}",
            self.profile.provider_name,
            self.profile.resolved_base_url()
        ))
    }
    fn execute(&mut self, request: ProviderRequest) -> Result<ProviderResponse, String> {
        self.complete(request, false)
    }

    fn stream_execute(&mut self, request: ProviderRequest) -> Result<Vec<ProviderEvent>, String> {
        self.stream_execute_with(request, &mut |_event| {})
    }

    fn stream_execute_with(
        &mut self,
        request: ProviderRequest,
        on_event: &mut dyn FnMut(&ProviderEvent),
    ) -> Result<Vec<ProviderEvent>, String> {
        self.stream_json_with(request, false, on_event)
    }
}

impl OpenAiCompatClient {
    pub fn stream_json_with(
        &mut self,
        request: ProviderRequest,
        deepseek_json: bool,
        on_event: &mut dyn FnMut(&ProviderEvent),
    ) -> Result<Vec<ProviderEvent>, String> {
        if !self.profile.streaming {
            let events = self.complete(request, deepseek_json)?.events;
            for event in &events {
                on_event(event);
            }
            return Ok(events);
        }
        let _permit = crate::request_permit::RequestPermit::acquire(
            &self.profile.resolved_base_url(),
            self.profile
                .capabilities
                .max_concurrent_requests
                .unwrap_or(64),
            self.profile.timeout_ms,
        )?;
        let response = self.send(&request, true, deepseek_json)?;
        read_stream_events(response, &self.profile, on_event)
    }
}

// Runtime input_tokens excludes cache reads/writes. All buckets are disjoint.
fn normalize_usage(usage: &Map<String, Value>) -> ProviderEvent {
    let total = parse_u32_field(usage, "prompt_tokens");
    let details = if usage.contains_key("prompt_tokens_details") {
        "prompt_tokens_details"
    } else {
        "input_tokens_details"
    };
    let read = parse_cached_tokens(usage, details, "cached_tokens").min(total);
    let write = parse_cached_tokens(usage, details, "cache_write_tokens").min(total - read);
    ProviderEvent::Usage {
        input_tokens: total - read - write,
        output_tokens: parse_u32_field(usage, "completion_tokens"),
        cache_creation_input_tokens: write,
        cache_read_input_tokens: read,
    }
}

fn missing_api_key_message(profile: &OpenAiCompatProfile) -> String {
    format!(
        "{} API key is missing. Set {}.",
        profile.provider_name, profile.api_key_env
    )
}

fn read_success_payload(
    response: Response,
    profile: &OpenAiCompatProfile,
) -> Result<Value, String> {
    let status = response.status();
    if !status.is_success() {
        return Err(http_response_error(response, profile));
    }
    response.json::<Value>().map_err(|error| error.to_string())
}

fn build_chat_completion_request(request: &ProviderRequest, stream: bool) -> Value {
    let system_messages = request.system_prompt.iter().map(|content| {
        json!({
            "role": "system",
            "content": content,
        })
    });
    let conversation_messages = request.messages.iter().map(build_chat_completion_message);
    let mut root = json!({
        "model": request.model,
        "messages": system_messages.chain(conversation_messages).collect::<Vec<_>>(),
        "stream": stream,
    });

    if let Some(limit) = request.max_output_tokens {
        root["max_tokens"] = json!(limit);
    }
    if stream {
        root["stream_options"] = json!({
            "include_usage": true
        });
    }

    if !request.tools.is_empty() {
        root["tools"] = Value::Array(
            request
                .tools
                .iter()
                .map(|tool| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": tool.name,
                            "description": tool.description,
                            "parameters": tool.input_schema,
                        }
                    })
                })
                .collect(),
        );
        root["tool_choice"] = Value::String("auto".to_string());
    }

    root
}

fn build_chat_completion_message(message: &InputMessage) -> Value {
    let mut object = Map::new();
    for (field, text) in &message.reasoning {
        if matches!(
            field.as_str(),
            "reasoning_content" | "reasoning" | "reasoning_text"
        ) && message.role == "assistant"
        {
            object.insert(field.clone(), Value::String(text.clone()));
        }
    }
    object.insert("role".to_string(), Value::String(message.role.clone()));
    object.insert(
        "content".to_string(),
        message
            .content
            .as_ref()
            .map_or(Value::Null, |value| Value::String(value.clone())),
    );

    if message.role == "user" && !message.image_urls.is_empty() {
        let mut blocks =
            vec![json!({"type":"text","text":message.content.as_deref().unwrap_or("Screenshot")})];
        blocks.extend(
            message
                .image_urls
                .iter()
                .map(|url| json!({"type":"image_url","image_url":{"url":url}})),
        );
        object.insert("content".into(), Value::Array(blocks));
    }
    if message.role == "assistant" && !message.tool_calls.is_empty() {
        object.insert(
            "tool_calls".to_string(),
            Value::Array(
                message
                    .tool_calls
                    .iter()
                    .map(render_tool_call)
                    .collect::<Vec<_>>(),
            ),
        );
    }

    if message.role == "tool" {
        if let Some(tool_call_id) = &message.tool_call_id {
            object.insert(
                "tool_call_id".to_string(),
                Value::String(tool_call_id.clone()),
            );
        }
    }

    Value::Object(object)
}

fn render_tool_call(tool_call: &InputToolCall) -> Value {
    json!({
        "id": tool_call.id,
        "type": "function",
        "function": {
            "name": tool_call.name,
            "arguments": tool_call.input.to_string(),
        }
    })
}

fn normalize_chat_completion_payload(payload: &Value) -> Result<ProviderResponse, String> {
    let Some(message) = payload
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("message"))
    else {
        return Err("provider response missing choices[0].message".to_string());
    };

    let mut events = Vec::new();
    if let Some((field, text)) = reasoning_fragment(message) {
        events.push(ProviderEvent::ReasoningDelta { text, field });
    }
    for fragment in extract_text_fragments(message.get("content")) {
        events.push(ProviderEvent::TextDelta(fragment));
    }

    if let Some(tool_calls) = message.get("tool_calls").and_then(Value::as_array) {
        for tool_call in tool_calls {
            let Some(id) = tool_call.get("id").and_then(Value::as_str) else {
                return Err("provider tool call missing id".to_string());
            };
            let Some(name) = tool_call
                .get("function")
                .and_then(Value::as_object)
                .and_then(|function| function.get("name"))
                .and_then(Value::as_str)
            else {
                return Err("provider tool call missing function.name".to_string());
            };
            let input = tool_call
                .get("function")
                .and_then(Value::as_object)
                .and_then(|function| function.get("arguments"))
                .and_then(Value::as_str)
                .map(parse_tool_arguments)
                .transpose()?
                .unwrap_or_else(|| json!({}));

            events.push(ProviderEvent::ToolCall {
                id: id.to_string(),
                name: name.to_string(),
                input,
            });
        }
    }

    if let Some(usage) = payload.get("usage").and_then(Value::as_object) {
        events.push(normalize_usage(usage));
    }

    if let Some(reason) = payload
        .pointer("/choices/0/finish_reason")
        .and_then(Value::as_str)
    {
        events.push(ProviderEvent::Finish {
            reason: reason.into(),
        });
    }
    events.push(ProviderEvent::MessageStop);
    Ok(ProviderResponse { events })
}

#[derive(Debug, Default)]
struct StreamState {
    done: bool,
    finish_reason: Option<String>,
    events: Vec<ProviderEvent>,
    tool_calls: BTreeMap<usize, StreamToolCallState>,
    usage: Option<ProviderEvent>,
}

#[derive(Debug, Default)]
struct StreamToolCallState {
    id: Option<String>,
    name: Option<String>,
    arguments: String,
}

fn read_stream_events(
    response: Response,
    profile: &OpenAiCompatProfile,
    on_event: &mut dyn FnMut(&ProviderEvent),
) -> Result<Vec<ProviderEvent>, String> {
    let status = response.status();
    if !status.is_success() {
        return Err(http_response_error(response, profile));
    }

    let mut state = StreamState::default();
    parse_sse_stream(BufReader::new(response), &mut state, on_event)?;
    state.finish(on_event)
}

fn parse_sse_stream(
    reader: impl BufRead,
    state: &mut StreamState,
    on_event: &mut dyn FnMut(&ProviderEvent),
) -> Result<(), String> {
    let mut event_lines = Vec::new();
    for line in reader.lines() {
        let line = line.map_err(|error| error.to_string())?;
        if line.is_empty() {
            flush_sse_event(&mut event_lines, state, on_event)?;
            if state.done {
                return Ok(());
            }
            continue;
        }
        event_lines.push(line);
    }
    flush_sse_event(&mut event_lines, state, on_event)
}

fn flush_sse_event(
    lines: &mut Vec<String>,
    state: &mut StreamState,
    on_event: &mut dyn FnMut(&ProviderEvent),
) -> Result<(), String> {
    if lines.is_empty() {
        return Ok(());
    }

    let payload = lines
        .iter()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(str::trim_start)
        .collect::<Vec<_>>()
        .join("\n");
    lines.clear();

    if payload == "[DONE]" {
        state.done = true;
        return Ok(());
    }
    if payload.is_empty() {
        return Ok(());
    }

    let chunk: Value = serde_json::from_str(&payload)
        .map_err(|error| format!("invalid provider SSE chunk: {error}"))?;
    state.apply_chunk(&chunk, on_event)
}

impl StreamState {
    fn apply_chunk(
        &mut self,
        chunk: &Value,
        on_event: &mut dyn FnMut(&ProviderEvent),
    ) -> Result<(), String> {
        if let Some(error) = chunk.get("error") {
            return Err(format!("provider_stream_error: {error}"));
        }
        if let Some(usage) = chunk.get("usage").and_then(Value::as_object) {
            self.usage = Some(normalize_usage(usage));
        }

        let Some(choices) = chunk.get("choices").and_then(Value::as_array) else {
            return Ok(());
        };

        for choice in choices {
            if choice.get("index").and_then(Value::as_u64).unwrap_or(0) != 0 {
                continue;
            }
            if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                self.finish_reason = Some(reason.into());
            }
            let Some(delta) = choice.get("delta").and_then(Value::as_object) else {
                continue;
            };

            if let Some((field, text)) = reasoning_fragment(&Value::Object(delta.clone())) {
                let event = ProviderEvent::ReasoningDelta { text, field };
                on_event(&event);
                self.events.push(event);
            }
            if let Some(content) = delta.get("content") {
                for fragment in extract_text_fragments(Some(content)) {
                    let event = ProviderEvent::TextDelta(fragment);
                    on_event(&event);
                    self.events.push(event);
                }
            }

            if let Some(tool_calls) = delta.get("tool_calls").and_then(Value::as_array) {
                for tool_call in tool_calls {
                    let index = tool_call
                        .get("index")
                        .and_then(Value::as_u64)
                        .and_then(|value| usize::try_from(value).ok())
                        .unwrap_or(0);
                    let state = self.tool_calls.entry(index).or_default();
                    let function = tool_call.get("function");
                    on_event(&ProviderEvent::ToolCallDelta {
                        index,
                        id: tool_call
                            .get("id")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        name: function
                            .and_then(|f| f.get("name"))
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        arguments_delta: function
                            .and_then(|f| f.get("arguments"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .into(),
                    });
                    if let Some(id) = tool_call.get("id").and_then(Value::as_str) {
                        state.id = Some(id.to_string());
                    }
                    if let Some(function) = tool_call.get("function").and_then(Value::as_object) {
                        if let Some(name) = function.get("name").and_then(Value::as_str) {
                            state.name = Some(name.to_string());
                        }
                        if let Some(arguments) = function.get("arguments").and_then(Value::as_str) {
                            state.arguments.push_str(arguments);
                        }
                    }
                }
            }
        }

        Ok(())
    }

    fn finish(
        mut self,
        on_event: &mut dyn FnMut(&ProviderEvent),
    ) -> Result<Vec<ProviderEvent>, String> {
        if !self.done && self.finish_reason.is_none() {
            return Err("provider_stream_interrupted: stream ended before a completion marker; received output was preserved".into());
        }
        for (_index, tool_call) in self.tool_calls {
            let id = tool_call
                .id
                .ok_or_else(|| "provider stream tool call missing id".to_string())?;
            let name = tool_call
                .name
                .ok_or_else(|| "provider stream tool call missing name".to_string())?;
            let input = parse_tool_arguments(&tool_call.arguments)?;
            let event = ProviderEvent::ToolCall { id, name, input };
            on_event(&event);
            self.events.push(event);
        }
        if let Some(usage) = self.usage {
            on_event(&usage);
            self.events.push(usage);
        }
        if let Some(reason) = self.finish_reason {
            let event = ProviderEvent::Finish { reason };
            on_event(&event);
            self.events.push(event);
        }
        let stop = ProviderEvent::MessageStop;
        on_event(&stop);
        self.events.push(stop);
        Ok(self.events)
    }
}

fn reasoning_fragment(value: &Value) -> Option<(String, String)> {
    let fields = ["reasoning_content", "reasoning", "reasoning_text"];
    fields
        .iter()
        .find_map(|field| {
            value
                .get(*field)
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(|text| (field.to_string(), text.to_string()))
        })
        .or_else(|| {
            fields
                .iter()
                .find(|field| value.get(**field).is_some_and(Value::is_string))
                .map(|field| (field.to_string(), String::new()))
        })
}

#[cfg(test)]
mod response_regressions {
    use super::*;

    #[test]
    fn eof_without_completion_is_interrupted() {
        let mut state = StreamState::default();
        parse_sse_stream(
            std::io::Cursor::new("data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n"),
            &mut state,
            &mut |_| {},
        )
        .unwrap();
        assert!(state
            .finish(&mut |_| {})
            .unwrap_err()
            .contains("provider_stream_interrupted"));
    }

    #[test]
    fn reasoning_precedes_answer_and_aliases_are_not_duplicated() {
        let mut state = StreamState::default();
        state.apply_chunk(&json!({"choices":[{"delta":{"reasoning_content":"think","reasoning":"think","content":"answer"},"finish_reason":"stop"}]}), &mut |_| {}).unwrap();
        let events = state.finish(&mut |_| {}).unwrap();
        assert!(
            matches!(&events[0], ProviderEvent::ReasoningDelta { text, .. } if text == "think")
        );
        assert!(matches!(&events[1], ProviderEvent::TextDelta(text) if text == "answer"));
        assert!(matches!(&events[2], ProviderEvent::Finish { reason } if reason == "stop"));
    }

    #[test]
    fn stream_errors_and_output_limits_are_distinct() {
        let mut state = StreamState::default();
        assert!(state
            .apply_chunk(&json!({"error":{"message":"overloaded"}}), &mut |_| {})
            .is_err());
        state
            .apply_chunk(
                &json!({"choices":[{"delta":{"content":"short"},"finish_reason":"length"}]}),
                &mut |_| {},
            )
            .unwrap();
        assert!(state
            .finish(&mut |_| {})
            .unwrap()
            .iter()
            .any(|e| matches!(e, ProviderEvent::Finish { reason } if reason == "length")));
    }
}

fn parse_tool_arguments(value: &str) -> Result<Value, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(trimmed)
        .map_err(|error| format!("provider tool arguments are not valid JSON: {error}"))
}

fn extract_text_fragments(value: Option<&Value>) -> Vec<String> {
    let Some(value) = value else {
        return Vec::new();
    };

    match value {
        Value::Null => Vec::new(),
        Value::String(text) => (!text.is_empty())
            .then_some(text.clone())
            .into_iter()
            .collect(),
        Value::Array(items) => items
            .iter()
            .filter_map(|item| match item {
                Value::Object(object) => object
                    .get("text")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn parse_u32_field(object: &Map<String, Value>, key: &str) -> u32 {
    object
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .unwrap_or(0)
}

fn parse_cached_tokens(object: &Map<String, Value>, container: &str, field: &str) -> u32 {
    object
        .get(container)
        .and_then(Value::as_object)
        .map_or(0, |details| parse_u32_field(details, field))
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;
    use std::time::Duration;

    use reqwest::blocking::Client;
    use serde_json::json;

    use crate::{InputMessage, InputToolCall, ProviderEvent, ProviderRequest, ToolDefinition};

    use super::{
        build_chat_completion_request, default_openai_profile_for_model,
        normalize_chat_completion_payload, OpenAiCompatClient, OpenAiCompatProfile,
        DEFAULT_OPENAI_BASE_URL,
    };

    fn test_request() -> ProviderRequest {
        ProviderRequest {
            model: "test-model".to_string(),
            max_output_tokens: Some(16),
            system_prompt: Vec::new(),
            messages: vec![InputMessage {
                reasoning: Default::default(),
                role: "user".to_string(),
                content: Some("hello".to_string()),
                image_urls: Vec::new(),
                tool_calls: Vec::new(),
                tool_call_id: None,
            }],
            tools: Vec::new(),
        }
    }

    fn start_http_sequence(statuses: Vec<u16>) -> (String, thread::JoinHandle<usize>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock provider");
        let address = listener.local_addr().expect("mock address");
        let handle = thread::spawn(move || {
            let mut count = 0;
            for status in statuses {
                let (mut stream, _) = listener.accept().expect("accept request");
                let mut request = Vec::new();
                let mut byte = [0_u8; 1];
                while !request.ends_with(b"\r\n\r\n") {
                    stream.read_exact(&mut byte).expect("read request header");
                    request.push(byte[0]);
                }
                let header = String::from_utf8_lossy(&request);
                let content_length = header
                    .lines()
                    .find_map(|line| {
                        line.strip_prefix("content-length:")
                            .or_else(|| line.strip_prefix("Content-Length:"))
                    })
                    .and_then(|value| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                let mut body = vec![0_u8; content_length];
                stream.read_exact(&mut body).expect("read request body");
                if status == 0 {
                    // Drop an accepted request before writing any HTTP response.
                    count += 1;
                    continue;
                }
                let (reason, response_body) = if status == 200 {
                    ("OK", r#"{"choices":[{"message":{"content":"ok"}}]}"#)
                } else {
                    ("Temporary Error", r#"{"error":"temporary"}"#)
                };
                write!(
                    stream,
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nRetry-After: 0\r\nConnection: close\r\n\r\n{response_body}",
                    response_body.len()
                )
                .expect("write response");
                count += 1;
            }
            count
        });
        (format!("http://{address}"), handle)
    }

    fn mock_client(base_url: String, max_retries: u32) -> OpenAiCompatClient {
        let profile = OpenAiCompatProfile::custom("Mock", "MOCK_API_KEY", base_url, None)
            .with_timeout_ms(2_000)
            .with_max_retries(max_retries);
        OpenAiCompatClient {
            http: Client::builder()
                .timeout(Duration::from_secs(2))
                .build()
                .expect("http client"),
            profile,
            api_key: "test".to_string(),
        }
    }

    #[test]
    fn chooses_xai_profile_for_grok_models() {
        let profile = default_openai_profile_for_model("grok-3");
        assert_eq!(profile.provider_name, "xAI");
        assert_eq!(profile.api_key_env, "XAI_API_KEY");
    }

    #[test]
    fn serializes_tool_history_for_openai_compat_requests() {
        let payload = build_chat_completion_request(
            &ProviderRequest {
                max_output_tokens: None,
                model: "gpt-5.4-mini".to_string(),
                system_prompt: vec!["system".to_string()],
                messages: vec![
                    InputMessage {
                        reasoning: Default::default(),
                        image_urls: Vec::new(),
                        role: "assistant".to_string(),
                        content: Some("Planning".to_string()),
                        tool_calls: vec![InputToolCall {
                            id: "call-1".to_string(),
                            name: "read_file".to_string(),
                            input: json!({"path": "README.md"}),
                        }],
                        tool_call_id: None,
                    },
                    InputMessage {
                        reasoning: Default::default(),
                        image_urls: Vec::new(),
                        role: "tool".to_string(),
                        content: Some("{\"content\":\"ok\"}".to_string()),
                        tool_calls: Vec::new(),
                        tool_call_id: Some("call-1".to_string()),
                    },
                ],
                tools: vec![ToolDefinition {
                    name: "read_file".to_string(),
                    description: Some("Read a file".to_string()),
                    input_schema: json!({"type": "object"}),
                }],
            },
            false,
        );

        assert_eq!(payload["messages"][0]["role"], "system");
        assert_eq!(payload["messages"][1]["role"], "assistant");
        assert_eq!(
            payload["messages"][1]["tool_calls"][0]["function"]["name"],
            "read_file"
        );
        assert_eq!(payload["messages"][2]["tool_call_id"], "call-1");
    }

    #[test]
    fn normalizes_text_and_tool_calls_from_response() {
        let response = normalize_chat_completion_payload(&json!({
            "choices": [{
                "message": {
                    "role": "assistant",
                    "content": "Need a tool.",
                    "tool_calls": [{
                        "id": "call-1",
                        "type": "function",
                        "function": {
                            "name": "read_file",
                            "arguments": "{\"path\":\"README.md\"}"
                        }
                    }]
                }
            }],
            "usage": {
                "prompt_tokens": 12,
                "completion_tokens": 8,
                "input_tokens_details": {
                    "cached_tokens": 3
                }
            }
        }))
        .expect("normalized");

        assert!(matches!(
            &response.events[0],
            ProviderEvent::TextDelta(text) if text == "Need a tool."
        ));
        assert!(matches!(
            &response.events[1],
            ProviderEvent::ToolCall { name, .. } if name == "read_file"
        ));
        assert!(matches!(
            &response.events[2],
            ProviderEvent::Usage { input_tokens, output_tokens, cache_read_input_tokens, .. }
                if *input_tokens == 9 && *output_tokens == 8 && *cache_read_input_tokens == 3
        ));
    }

    #[test]
    fn resolves_default_openai_base_url_when_env_is_absent() {
        let profile = OpenAiCompatProfile::openai();
        assert_eq!(profile.base_url, DEFAULT_OPENAI_BASE_URL);
        assert_eq!(profile.max_retries, 2);
    }

    #[test]
    fn retries_disconnect_before_headers_until_success() {
        let (base_url, server) = start_http_sequence(vec![0, 0, 200]);
        let response = mock_client(base_url, 2)
            .send(&test_request(), true, false)
            .expect("gateway recovered");
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(server.join().unwrap(), 3);
    }

    #[test]
    fn disconnect_respects_zero_and_limited_retries() {
        for retries in [0, 1] {
            let attempts = retries as usize + 1;
            let (base_url, server) = start_http_sequence(vec![0; attempts]);
            let error = mock_client(base_url, retries)
                .send(&test_request(), false, false)
                .expect_err("gateway closed");
            assert!(error.starts_with("provider_connection:"));
            assert!(error.contains(&format!("after {attempts} attempts")));
            assert_eq!(server.join().unwrap(), attempts);
        }
    }

    #[test]
    fn invalid_header_is_not_a_transient_connection_error() {
        let mut client = mock_client("http://127.0.0.1:1".into(), 2);
        client.api_key = "invalid\nsecret".into();
        let error = client.send(&test_request(), true, false).unwrap_err();
        assert!(error.starts_with("provider_request:"));
        assert!(!error.contains("secret"));
    }

    #[test]
    fn retries_transient_http_errors_until_success() {
        let (base_url, server) = start_http_sequence(vec![504, 503, 200]);
        let client = mock_client(base_url, 2);
        let response = client
            .send(&test_request(), false, false)
            .expect("eventual success");
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(server.join().expect("server complete"), 3);
    }

    #[test]
    fn reports_retry_exhaustion_for_transient_http_errors() {
        let (base_url, server) = start_http_sequence(vec![504, 504, 504]);
        let client = mock_client(base_url, 2);
        let error = client
            .send(&test_request(), false, false)
            .expect_err("retry exhaustion");
        assert!(error.contains("HTTP 504"));
        assert!(error.contains("after 3 attempts"));
        assert_eq!(server.join().expect("server complete"), 3);
    }

    #[test]
    fn does_not_retry_non_transient_http_errors() {
        let (base_url, server) = start_http_sequence(vec![400]);
        let client = mock_client(base_url, 2);
        let response = client
            .send(&test_request(), false, false)
            .expect("raw response");
        assert_eq!(response.status().as_u16(), 400);
        assert_eq!(server.join().expect("server complete"), 1);
    }

    #[test]
    fn parses_streaming_sse_chunks_into_runtime_events() {
        let stream = [
            "data: {\"choices\":[{\"delta\":{\"content\":\"Need \"}}]}",
            "",
            "data: {\"choices\":[{\"delta\":{\"content\":\"tool\"}}]}",
            "",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call-1\",\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"path\\\":\\\"README\"}}]}}]}",
            "",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\".md\\\"}\"}}]}}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":6}}",
            "",
            "data: [DONE]",
            "",
        ]
        .join("\n");
        let mut state = super::StreamState::default();
        super::parse_sse_stream(std::io::Cursor::new(stream), &mut state, &mut |_event| {})
            .expect("parse stream");
        let events = state.finish(&mut |_event| {}).expect("finish events");

        assert!(matches!(
            &events[0],
            ProviderEvent::TextDelta(text) if text == "Need "
        ));
        assert!(matches!(
            &events[1],
            ProviderEvent::TextDelta(text) if text == "tool"
        ));
        assert!(matches!(
            &events[2],
            ProviderEvent::ToolCall { name, input, .. }
                if name == "read_file" && input["path"] == "README.md"
        ));
        assert!(matches!(
            &events[3],
            ProviderEvent::Usage { input_tokens, output_tokens, .. }
                if *input_tokens == 10 && *output_tokens == 6
        ));
        assert!(matches!(events.last(), Some(ProviderEvent::MessageStop)));
    }
}

fn http_error(status: u16, profile: &OpenAiCompatProfile) -> String {
    let (kind, hint) = match status {
        401 | 403 => ("authentication", "check API key and model access"),
        404 => ("endpoint", "check base URL and model name"),
        408 => ("timeout", "provider did not answer in time"),
        409 => ("conflict", "provider reported a temporary conflict"),
        429 => ("rate_limit", "wait or check quota"),
        400 | 422 => (
            "capability",
            "check model tools, vision and reasoning settings",
        ),
        500..=599 => ("unavailable", "provider is temporarily unavailable"),
        _ => ("http", "check provider settings"),
    };
    format!(
        "provider_{kind}: {} HTTP {status}; {hint}",
        profile.provider_name
    )
}

fn http_response_error(response: Response, profile: &OpenAiCompatProfile) -> String {
    let mut message = http_error(response.status().as_u16(), profile);
    if let Some(request_id) = response
        .headers()
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        message.push_str("; request id ");
        message.push_str(request_id);
    }
    if matches!(response.status().as_u16(), 400 | 413 | 422) {
        use std::io::Read;
        let mut body = String::new();
        let _ = response.take(8192).read_to_string(&mut body);
        let lower = body.to_ascii_lowercase();
        if [
            "context_length_exceeded",
            "context_window_exceeded",
            "maximum context length",
            "prompt too long",
            "model_context_window_exceeded",
        ]
        .iter()
        .any(|s| lower.contains(s))
        {
            return format!(
                "provider_context_overflow: {} input exceeded the model context window",
                profile.provider_name
            );
        }
    }
    message
}

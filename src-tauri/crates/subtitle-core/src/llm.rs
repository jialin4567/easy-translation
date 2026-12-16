//! 大模型反向代理（对应原 Next.js `/api/llm-proxy`）。
//!
//! 桌面版没有浏览器同源限制，但仍需保留服务端的全部安全约束：
//! - 仅允许 `http` / `https`；
//! - **禁用自动重定向**（`Policy::none()`），任何 3xx 直接拒绝，避免 API Key 被带到
//!   第三方地址；
//! - 请求超时（默认 180s）与响应体上限（默认 20MB），防止慢模型/异常上游拖垮桌面进程；
//! - 透传上游 `status` / `contentType` / `body`，让前端继续识别 413 / 429 / 504 自动重试；
//! - 额外请求头白名单与原版一致，绝不把任意头透传给上游。

use std::collections::HashMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};

pub const DEFAULT_TIMEOUT_MS: u64 = 180_000;
pub const MIN_TIMEOUT_MS: u64 = 1_000;
pub const MAX_TIMEOUT_MS: u64 = 600_000;
pub const MAX_RESPONSE_BYTES: usize = 20 * 1024 * 1024;

/// 与原版 `/api/llm-proxy` 一致：只有这些额外请求头允许透传。
pub const ALLOWED_EXTRA_HEADERS: [&str; 4] = [
    "http-referer",
    "x-title",
    "openai-organization",
    "openai-project",
];

/// 前端 `llm_request` 的入参。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmRequest {
    pub target_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    pub payload: serde_json::Value,
    #[serde(default)]
    pub extra_headers: Option<HashMap<String, String>>,
}

/// 上游响应：字段与前端 `LlmProxyResponse` 对齐。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LlmResponse {
    pub status: u16,
    pub content_type: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<String>,
}

/// 代理错误。`status` / `code` 与 Node 版响应体 `{ error: { code, message } }` 对齐，
/// Tauri 命令直接把它作为 `Err` 返回，前端可据 `code` 决定是否重试。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LlmError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl LlmError {
    pub fn new(status: u16, code: &str, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.to_string(),
            message: message.into(),
        }
    }

    fn invalid_url(message: impl Into<String>) -> Self {
        Self::new(400, "INVALID_URL", message)
    }

    fn invalid_payload(message: impl Into<String>) -> Self {
        Self::new(400, "INVALID_PAYLOAD", message)
    }
}

impl std::fmt::Display for LlmError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}（{}）", self.message, self.code)
    }
}

impl std::error::Error for LlmError {}

/// 代理客户端。保持 `reqwest::Client` 常驻以复用连接池（50+ 批次翻译时效果明显）。
#[derive(Debug, Clone)]
pub struct LlmClient {
    client: reqwest::Client,
    timeout: Duration,
    max_response_bytes: usize,
}

impl Default for LlmClient {
    fn default() -> Self {
        Self::from_env()
    }
}

impl LlmClient {
    /// 读取 `LLM_PROXY_TIMEOUT_MS`（1s–10min），默认 180s。
    pub fn from_env() -> Self {
        let timeout_ms = read_timeout_env();
        Self::new(timeout_ms, MAX_RESPONSE_BYTES).expect("默认 reqwest 客户端应当构建成功")
    }

    /// 显式指定超时与响应上限，便于单测构造极小上限。
    pub fn new(timeout_ms: u64, max_response_bytes: usize) -> Result<Self, LlmError> {
        let timeout = Duration::from_millis(timeout_ms.clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS));
        let client = reqwest::Client::builder()
            .timeout(timeout)
            // 关键：绝不跟随重定向，防止 API Key 泄露到第三方主机。
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| {
                LlmError::new(
                    500,
                    "CLIENT_INIT_FAILED",
                    format!("初始化 HTTP 客户端失败：{error}"),
                )
            })?;
        Ok(Self {
            client,
            timeout,
            max_response_bytes: max_response_bytes.max(1),
        })
    }

    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    pub fn max_response_bytes(&self) -> usize {
        self.max_response_bytes
    }

    /// 校验目标地址：仅允许 http/https，且必须带 host。
    pub fn validate_target(target_url: &str) -> Result<reqwest::Url, LlmError> {
        let trimmed = target_url.trim();
        if trimmed.is_empty() {
            return Err(LlmError::invalid_url("缺少有效的 targetUrl 参数"));
        }
        let url = reqwest::Url::parse(trimmed)
            .map_err(|_| LlmError::invalid_url("targetUrl 不是合法的 URL"))?;
        match url.scheme() {
            "http" | "https" => {}
            scheme => {
                return Err(LlmError::invalid_url(format!(
                    "仅支持 http/https 目标地址（当前为 {scheme}）"
                )))
            }
        }
        if url.host_str().unwrap_or("").is_empty() {
            return Err(LlmError::invalid_url("targetUrl 缺少主机名"));
        }
        Ok(url)
    }

    /// 把前端额外请求头按白名单塞进 HeaderMap。
    fn build_headers(&self, request: &LlmRequest) -> Result<reqwest::header::HeaderMap, LlmError> {
        use reqwest::header::{
            HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE,
        };

        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));

        if let Some(api_key) = request.api_key.as_deref().map(str::trim) {
            if !api_key.is_empty() {
                let value = HeaderValue::from_str(&format!("Bearer {api_key}"))
                    .map_err(|_| LlmError::new(400, "INVALID_API_KEY", "apiKey 含非法字符"))?;
                headers.insert(AUTHORIZATION, value);
            }
        }

        if let Some(extra) = &request.extra_headers {
            for (key, value) in extra {
                let lower = key.trim().to_ascii_lowercase();
                if !ALLOWED_EXTRA_HEADERS.contains(&lower.as_str()) {
                    continue;
                }
                if lower.is_empty() || value.is_empty() {
                    continue;
                }
                let name = HeaderName::from_bytes(lower.as_bytes()).map_err(|_| {
                    LlmError::new(400, "INVALID_HEADER", format!("额外请求头不合法：{key}"))
                })?;
                let value = HeaderValue::from_str(value).map_err(|_| {
                    LlmError::new(
                        400,
                        "INVALID_HEADER",
                        format!("额外请求头取值不合法：{key}"),
                    )
                })?;
                headers.insert(name, value);
            }
        }

        Ok(headers)
    }

    /// 执行一次代理请求。`payload` 必须是 JSON object（数组/标量直接拒绝，与原版一致）。
    pub async fn request(&self, request: LlmRequest) -> Result<LlmResponse, LlmError> {
        let url = Self::validate_target(&request.target_url)?;
        if !request.payload.is_object() {
            return Err(LlmError::invalid_payload("payload 必须是 JSON 对象"));
        }
        let headers = self.build_headers(&request)?;
        let body = serde_json::to_string(&request.payload)
            .map_err(|error| LlmError::invalid_payload(format!("payload 无法序列化：{error}")))?;

        let response = self
            .client
            .post(url)
            .headers(headers)
            .body(body)
            .send()
            .await
            .map_err(map_request_error)?;

        let status = response.status();

        // 未开启自动重定向时，3xx 会作为普通响应返回；这里主动拦截。
        if status.is_redirection() {
            return Err(LlmError::new(
                403,
                "REDIRECT_BLOCKED",
                "目标接口返回了 HTTP 重定向，代理出于安全策略已拦截",
            ));
        }

        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
            .unwrap_or_else(|| "application/json; charset=utf-8".to_string());

        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);

        if let Some(length) = response.content_length() {
            if length > self.max_response_bytes as u64 {
                return Err(LlmError::new(
                    413,
                    "RESPONSE_TOO_LARGE",
                    "上游响应体超出大小限制",
                ));
            }
        }

        let mut response = response;
        let mut buffer: Vec<u8> = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(map_request_error)? {
            if buffer.len() + chunk.len() > self.max_response_bytes {
                return Err(LlmError::new(
                    413,
                    "RESPONSE_TOO_LARGE",
                    "上游响应体超出大小限制",
                ));
            }
            buffer.extend_from_slice(&chunk);
        }

        Ok(LlmResponse {
            status: status.as_u16(),
            content_type,
            body: String::from_utf8_lossy(&buffer).into_owned(),
            retry_after,
        })
    }
}

fn read_timeout_env() -> u64 {
    std::env::var("LLM_PROXY_TIMEOUT_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|value| value.clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS))
        .unwrap_or(DEFAULT_TIMEOUT_MS)
}

fn map_request_error(error: reqwest::Error) -> LlmError {
    if error.is_timeout() {
        return LlmError::new(
            504,
            "GATEWAY_TIMEOUT",
            "上游大模型响应超时。如使用本地 Ollama/慢模型，可调大环境变量 LLM_PROXY_TIMEOUT_MS 或减小每批条数",
        );
    }
    if error.is_redirect() {
        return LlmError::new(
            403,
            "REDIRECT_BLOCKED",
            "目标接口返回了 HTTP 重定向，代理出于安全策略已拦截",
        );
    }
    if error.is_connect() {
        return LlmError::new(
            502,
            "UPSTREAM_FETCH_ERROR",
            format!("连接上游服务失败：{error}"),
        );
    }
    LlmError::new(
        502,
        "UPSTREAM_FETCH_ERROR",
        format!("上游请求失败：{error}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[derive(Debug, Clone)]
    struct CapturedRequest {
        head: String,
        body: String,
    }

    /// 极简 mock 上游：读取一个请求（按 Content-Length 读完 body），返回固定响应。
    async fn spawn_mock(
        status_line: &'static str,
        headers: &'static str,
        body: &'static str,
        delay_ms: u64,
    ) -> (String, Arc<Mutex<Option<CapturedRequest>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let captured = Arc::new(Mutex::new(None));
        let captured_clone = Arc::clone(&captured);

        tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let mut buffer = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                match socket.read(&mut chunk).await {
                    Ok(0) => break,
                    Ok(read) => {
                        buffer.extend_from_slice(&chunk[..read]);
                        if let Some(end) = find_header_end(&buffer) {
                            let head = String::from_utf8_lossy(&buffer[..end]).to_string();
                            let content_length = parse_content_length(&head);
                            if buffer.len() >= end + 4 + content_length {
                                let body = String::from_utf8_lossy(
                                    &buffer[end + 4..end + 4 + content_length],
                                )
                                .to_string();
                                *captured_clone.lock().expect("lock") =
                                    Some(CapturedRequest { head, body });
                                break;
                            }
                        }
                    }
                    Err(_) => return,
                }
            }

            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }

            let response = format!(
                "{status_line}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = socket.write_all(response.as_bytes()).await;
            let _ = socket.shutdown().await;
        });

        (format!("http://127.0.0.1:{}", addr.port()), captured)
    }

    fn find_header_end(buffer: &[u8]) -> Option<usize> {
        buffer.windows(4).position(|window| window == b"\r\n\r\n")
    }

    fn parse_content_length(head: &str) -> usize {
        for line in head.lines() {
            if let Some((name, value)) = line.split_once(':') {
                if name.eq_ignore_ascii_case("content-length") {
                    return value.trim().parse().unwrap_or(0);
                }
            }
        }
        0
    }

    fn sample_request(url: String) -> LlmRequest {
        LlmRequest {
            target_url: url,
            api_key: Some("sk-test-secret".to_string()),
            payload: serde_json::json!({"model": "x", "messages": []}),
            extra_headers: Some(HashMap::from([
                (
                    "HTTP-Referer".to_string(),
                    "https://example.com".to_string(),
                ),
                ("X-Title".to_string(), "protocol".to_string()),
                ("X-Not-Allowed".to_string(), "leak".to_string()),
            ])),
        }
    }

    #[test]
    fn validates_scheme_and_host() {
        for bad in [
            "",
            "file:///etc/passwd",
            "ftp://example.com",
            "javascript:alert(1)",
        ] {
            let error = LlmClient::validate_target(bad).unwrap_err();
            assert_eq!(error.status, 400);
            assert_eq!(error.code, "INVALID_URL", "应当拒绝 {bad:?}");
        }
        assert!(LlmClient::validate_target("http://127.0.0.1:11434/v1/chat/completions").is_ok());
        assert!(LlmClient::validate_target("https://api.deepseek.com/chat/completions").is_ok());
    }

    #[test]
    fn rejects_non_object_payload() {
        let client = LlmClient::new(5_000, 1024).unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let error = runtime
            .block_on(client.request(LlmRequest {
                target_url: "http://127.0.0.1:1/chat/completions".to_string(),
                api_key: None,
                payload: serde_json::json!([1, 2, 3]),
                extra_headers: None,
            }))
            .unwrap_err();
        assert_eq!(error.code, "INVALID_PAYLOAD");
    }

    #[tokio::test]
    async fn forwards_allowed_headers_and_api_key() {
        let (url, captured) = spawn_mock(
            "HTTP/1.1 200 OK",
            "Content-Type: application/json\r\n",
            "{\"ok\":true}",
            0,
        )
        .await;
        let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
        let response = client.request(sample_request(url)).await.unwrap();

        assert_eq!(response.status, 200);
        assert_eq!(response.content_type, "application/json");
        assert_eq!(response.body, "{\"ok\":true}");
        assert_eq!(response.retry_after, None);

        let captured = captured.lock().unwrap().clone().expect("captured request");
        assert!(captured
            .head
            .to_ascii_lowercase()
            .contains("authorization: bearer sk-test-secret"));
        assert!(captured
            .head
            .to_ascii_lowercase()
            .contains("http-referer: https://example.com"));
        assert!(captured
            .head
            .to_ascii_lowercase()
            .contains("x-title: protocol"));
        assert!(!captured.head.to_ascii_lowercase().contains("x-not-allowed"));
        assert!(captured.body.contains("\"model\":\"x\""));
    }

    #[tokio::test]
    async fn passes_through_upstream_status_and_body() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 429 Too Many Requests",
            "Content-Type: application/json; charset=utf-8\r\nRetry-After: 1\r\n",
            "{\"error\":\"rate limited\"}",
            0,
        )
        .await;
        let client = LlmClient::new(5_000, 1024 * 1024).unwrap();
        let response = client.request(sample_request(url)).await.unwrap();
        assert_eq!(response.status, 429);
        assert_eq!(response.content_type, "application/json; charset=utf-8");
        assert_eq!(response.body, "{\"error\":\"rate limited\"}");
        assert_eq!(response.retry_after.as_deref(), Some("1"));
    }

    #[tokio::test]
    async fn extracts_retry_after_header_and_omits_when_absent() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 429 Too Many Requests",
            "Content-Type: application/json\r\nRetry-After:   7   \r\n",
            "{}",
            0,
        )
        .await;
        let client = LlmClient::new(5_000, 1024).unwrap();
        let response = client.request(sample_request(url)).await.unwrap();
        assert_eq!(response.retry_after.as_deref(), Some("7"));

        let serialized = serde_json::to_value(&LlmResponse {
            status: 200,
            content_type: "application/json".to_string(),
            body: "{}".to_string(),
            retry_after: None,
        })
        .unwrap();
        assert!(serialized.get("retryAfter").is_none());
    }

    #[tokio::test]
    async fn blocks_redirects_to_protect_api_key() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 302 Found",
            "Location: http://evil.example/steal\r\n",
            "",
            0,
        )
        .await;
        let client = LlmClient::new(5_000, 1024).unwrap();
        let error = client.request(sample_request(url)).await.unwrap_err();
        assert_eq!(error.status, 403);
        assert_eq!(error.code, "REDIRECT_BLOCKED");
    }

    #[tokio::test]
    async fn times_out_slow_upstream() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 200 OK",
            "Content-Type: application/json\r\n",
            "{}",
            2_000,
        )
        .await;
        let client = LlmClient::new(1_000, 1024).unwrap();
        let error = client.request(sample_request(url)).await.unwrap_err();
        assert_eq!(error.status, 504);
        assert_eq!(error.code, "GATEWAY_TIMEOUT");
    }

    #[tokio::test]
    async fn rejects_oversized_response() {
        let (url, _) = spawn_mock(
            "HTTP/1.1 200 OK",
            "Content-Type: application/json\r\n",
            "0123456789012345678901234567890123456789",
            0,
        )
        .await;
        let client = LlmClient::new(5_000, 16).unwrap();
        let error = client.request(sample_request(url)).await.unwrap_err();
        assert_eq!(error.status, 413);
        assert_eq!(error.code, "RESPONSE_TOO_LARGE");
    }

    #[tokio::test]
    async fn maps_connection_failure_to_502() {
        let client = LlmClient::new(1_000, 1024).unwrap();
        let error = client
            .request(LlmRequest {
                target_url: "http://127.0.0.1:1/chat/completions".to_string(),
                api_key: None,
                payload: serde_json::json!({}),
                extra_headers: None,
            })
            .await
            .unwrap_err();
        assert_eq!(error.status, 502);
        assert_eq!(error.code, "UPSTREAM_FETCH_ERROR");
    }
}

//! Track B MCP v2 Streamable HTTP 传输层（基于 `hyper` HTTP/1.1 + `axum 0.8` 路由）与优雅停服封装。
//!
//! 每个 `POST /mcp` 请求独立携带鉴权与协议版本；传输层在连接层维护请求头
//! 绝对超时、Keep-Alive 空闲超时与协议级 `Cache-Control: no-store`，在请求边界维护
//! 并发额度、请求体上限、鉴权代次原子准入与取消链路。

use std::collections::HashMap;
use std::error::Error as StdError;
use std::future::Future;
use std::io::IoSlice;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use hyper::body::{Body as HyperBody, Bytes, Frame, Incoming, SizeHint};
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Notify, OwnedSemaphorePermit, Semaphore};
use tokio::task::{AbortHandle, JoinHandle, JoinSet};
use tokio::time::Instant as TokioInstant;

use super::auth::{authorize_mcp_request, constant_time_eq, AuthRejection};
use super::protocol::{
    self, handle_json_rpc_with_control, AdmissionReject, AuthAdmissionGate, CancelSource,
    DispatchControl, McpProtocolVersion,
};
use super::types::{McpAuthHandle, McpAuthSnapshot};
use super::McpContext;

/// 单个 `POST /mcp` 请求体上限（12 MiB，覆盖 PGS 默认 10 MB ASS 上限）。
pub const MAX_MCP_BODY_BYTES: usize = 12 * 1024 * 1024;
/// 单个 HTTP 请求头（含请求行）最大字节数。
pub const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
/// 同时在途的 `POST /mcp` 请求数上限。
pub const DEFAULT_MAX_CONCURRENT_REQUESTS: usize = 32;
/// 单个 `POST /mcp` 分发（含工具执行）默认超时。
pub const DEFAULT_DISPATCH_TIMEOUT: Duration = Duration::from_secs(60);
/// 单个 `POST /mcp` 请求体读取默认超时。
pub const DEFAULT_BODY_TIMEOUT: Duration = Duration::from_secs(30);
/// 单个 HTTP 请求头读取默认绝对超时（不因分片慢速发送而重置）。
pub const DEFAULT_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(15);
/// Keep-Alive 空闲连接默认超时。
pub const DEFAULT_CONNECTION_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

const DEFAULT_MAX_CONNECTIONS: usize = 32;
const MAX_REJECT_CONNECTIONS: usize = 8;
const REJECT_RESPONSE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_WIRE_ERROR_HEADER_BYTES: usize = 8 * 1024;

const OVERLOAD_RESPONSE: &[u8] = b"HTTP/1.1 503 Service Unavailable\r\n\
Retry-After: 1\r\n\
Cache-Control: no-store\r\n\
Connection: close\r\n\
Content-Length: 19\r\n\
\r\n\
service unavailable";

/// MCP v2 HTTP 传输层共享上下文。
pub struct McpHttpServerContext {
    pub(crate) mcp_ctx: McpContext,
    pub(crate) admission: Arc<AuthAdmissionGate>,
    pub(crate) root_cancel: CancelSource,
    pub(crate) blocking_permits: Arc<Semaphore>,
    pub(crate) in_flight_permits: Arc<Semaphore>,
    pub(crate) max_connections: usize,
    pub(crate) dispatch_timeout: Duration,
    pub(crate) body_timeout: Duration,
    pub(crate) header_read_timeout: Duration,
    pub(crate) connection_idle_timeout: Duration,
    accepting: AtomicBool,
    #[cfg(test)]
    pub(crate) before_dispatch_admission_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    #[cfg(test)]
    pub(crate) post_cancel_shutdown_delay: Option<Duration>,
    #[cfg(test)]
    pub(crate) sync_shutdown_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl McpHttpServerContext {
    /// 以初始鉴权快照与共享阻塞额度构造上下文。
    pub fn new(mcp_ctx: McpContext, auth: McpAuthHandle, blocking_permits: Arc<Semaphore>) -> Self {
        let initial = read_auth_handle(&auth);
        let root_cancel = CancelSource::new();
        let admission = Arc::new(AuthAdmissionGate::new_with_snapshot(
            root_cancel.clone(),
            initial,
        ));
        Self {
            mcp_ctx,
            admission,
            root_cancel,
            blocking_permits,
            in_flight_permits: Arc::new(Semaphore::new(DEFAULT_MAX_CONCURRENT_REQUESTS)),
            max_connections: DEFAULT_MAX_CONNECTIONS,
            dispatch_timeout: DEFAULT_DISPATCH_TIMEOUT,
            body_timeout: DEFAULT_BODY_TIMEOUT,
            header_read_timeout: DEFAULT_HEADER_READ_TIMEOUT,
            connection_idle_timeout: DEFAULT_CONNECTION_IDLE_TIMEOUT,
            accepting: AtomicBool::new(true),
            #[cfg(test)]
            before_dispatch_admission_hook: None,
            #[cfg(test)]
            post_cancel_shutdown_delay: None,
            #[cfg(test)]
            sync_shutdown_hook: Mutex::new(None),
        }
    }

    /// 设置同时在途请求上限。
    pub fn with_max_concurrent_requests(mut self, max: usize) -> Self {
        self.in_flight_permits = Arc::new(Semaphore::new(max));
        self
    }

    /// 设置最大 TCP 连接数。
    pub fn with_max_connections(mut self, max: usize) -> Self {
        self.max_connections = max;
        self
    }

    /// 设置单请求分发超时。
    pub fn with_dispatch_timeout(mut self, timeout: Duration) -> Self {
        self.dispatch_timeout = timeout;
        self
    }

    /// 设置单请求体读取超时。
    pub fn with_body_timeout(mut self, timeout: Duration) -> Self {
        self.body_timeout = timeout;
        self
    }

    /// 设置单请求头读取绝对超时。
    pub fn with_header_read_timeout(mut self, timeout: Duration) -> Self {
        self.header_read_timeout = timeout;
        self
    }

    /// 设置空闲连接超时。
    pub fn with_connection_idle_timeout(mut self, timeout: Duration) -> Self {
        self.connection_idle_timeout = timeout;
        self
    }

    /// 读取当前与准入门严格同步的最新鉴权快照。
    pub fn current_auth(&self) -> Arc<McpAuthSnapshot> {
        self.admission
            .current_snapshot()
            .expect("McpHttpServerContext always initializes auth snapshot")
    }

    /// 原子热替换鉴权快照并推进准入门；快照发布、代次递增与旧代次撤销在
    /// `AuthAdmissionGate` 同一临界区内完成。
    pub fn replace_auth(&self, next: McpAuthSnapshot) -> Result<Arc<McpAuthSnapshot>, String> {
        self.admission.replace_auth_snapshot(next)
    }

    /// 停止接纳新请求并拒绝尚未进入分发边界的旧请求。
    pub fn stop_accepting(&self) {
        self.accepting.store(false, Ordering::SeqCst);
        self.admission.stop_accepting();
    }

    /// 当前是否仍接纳新请求。
    pub fn is_accepting(&self) -> bool {
        self.accepting.load(Ordering::SeqCst)
    }

    /// 当前配置的请求头读取绝对超时。
    pub fn header_read_timeout(&self) -> Duration {
        self.header_read_timeout
    }

    /// 当前配置的空闲连接超时。
    pub fn connection_idle_timeout(&self) -> Duration {
        self.connection_idle_timeout
    }
}

fn read_auth_handle(handle: &McpAuthHandle) -> Arc<McpAuthSnapshot> {
    handle
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// 构造 MCP HTTP 路由：健康检查、`POST /mcp` 传输与 `GET/DELETE /mcp` 405。
pub fn build_router(ctx: Arc<McpHttpServerContext>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route(
            "/mcp",
            post(handle_mcp_post)
                .get(handle_mcp_method_not_allowed)
                .delete(handle_mcp_method_not_allowed),
        )
        .fallback(not_found)
        .layer(DefaultBodyLimit::max(MAX_MCP_BODY_BYTES))
        .layer(middleware::from_fn(ensure_no_store))
        .with_state(ctx)
}

async fn ensure_no_store(request: Request, next: Next) -> Response {
    with_no_store(next.run(request).await)
}

async fn health(State(ctx): State<Arc<McpHttpServerContext>>) -> Response {
    let payload = serde_json::json!({
        "ok": true,
        "service": protocol::SERVER_NAME,
        "version": ctx.mcp_ctx.app_version,
        "running": ctx.is_accepting(),
    });
    let body = serde_json::to_vec(&payload).unwrap_or_else(|_| br#"{"ok":true}"#.to_vec());
    with_no_store(
        (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/json")],
            body,
        )
            .into_response(),
    )
}

async fn not_found() -> Response {
    with_no_store(plain_status(StatusCode::NOT_FOUND, "not found"))
}

async fn handle_mcp_method_not_allowed() -> Response {
    let mut response = plain_status(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
    response
        .headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static("POST"));
    with_no_store(response)
}

async fn handle_mcp_post(
    State(ctx): State<Arc<McpHttpServerContext>>,
    request: Request,
) -> Response {
    let response = handle_mcp_post_inner(&ctx, request).await;
    with_no_store(response)
}

async fn handle_mcp_post_inner(ctx: &McpHttpServerContext, request: Request) -> Response {
    // 1. 在途请求准入：耗尽时立即 503 + Retry-After，不读取请求体。
    let Ok(_in_flight_permit) = Arc::clone(&ctx.in_flight_permits).try_acquire_owned() else {
        let mut response = plain_status(StatusCode::SERVICE_UNAVAILABLE, "service unavailable");
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
        return response;
    };

    // 2. 每个请求只从统一鉴权准入门克隆一次快照，后续校验与分发使用同一不可变快照。
    let req_snapshot = ctx.current_auth();
    let (parts, body) = request.into_parts();

    // 3. 5 步鉴权与安全头校验（query -> Origin -> Host -> Authorization -> Version）。
    let protocol_version =
        match authorize_mcp_request(&parts.headers, parts.uri.query(), &req_snapshot) {
            Ok(version) => version,
            Err(rejection) => return auth_rejection_response(rejection),
        };

    // 4. Content-Type 必须唯一、为 application/json 且参数满足严格 RFC 语法。
    if !is_json_content_type(&parts.headers) {
        return plain_status(StatusCode::UNSUPPORTED_MEDIA_TYPE, "unsupported media type");
    }

    // 5. Accept 严格媒体范围与 q 值语法解析。
    if !accept_allows_json(&parts.headers) {
        return plain_status(StatusCode::NOT_ACCEPTABLE, "not acceptable");
    }

    // 6. 已开始停服时不再读取请求体。
    if !ctx.is_accepting() {
        return plain_status(StatusCode::SERVICE_UNAVAILABLE, "service unavailable");
    }

    // 7. Content-Length 快速拒绝。
    if let Some(value) = parts.headers.get(header::CONTENT_LENGTH) {
        if let Ok(text) = value.to_str() {
            if let Ok(length) = text.trim().parse::<u64>() {
                if length > MAX_MCP_BODY_BYTES as u64 {
                    return plain_status(StatusCode::PAYLOAD_TOO_LARGE, "payload too large");
                }
            }
        }
    }

    // 8. 带超时的有界请求体读取，同时响应强停根取消，精确区分停服/超时/超限/读取错误。
    let mut root_token = ctx.root_cancel.token();
    let body_bytes = tokio::select! {
        biased;
        _ = root_token.cancelled() => {
            return plain_status(StatusCode::SERVICE_UNAVAILABLE, "service unavailable");
        }
        read_res = tokio::time::timeout(ctx.body_timeout, to_bytes(body, MAX_MCP_BODY_BYTES)) => {
            match read_res {
                Err(_) => return plain_status(StatusCode::REQUEST_TIMEOUT, "request timeout"),
                Ok(Err(error)) => {
                    if is_length_limit_error(&error) {
                        return plain_status(StatusCode::PAYLOAD_TOO_LARGE, "payload too large");
                    }
                    return plain_status(StatusCode::BAD_REQUEST, "bad request");
                }
                Ok(Ok(bytes)) => {
                    if bytes.len() > MAX_MCP_BODY_BYTES {
                        return plain_status(StatusCode::PAYLOAD_TOO_LARGE, "payload too large");
                    }
                    bytes
                }
            }
        }
    };

    #[cfg(test)]
    if let Some(hook) = &ctx.before_dispatch_admission_hook {
        hook();
    }

    // 9. 分发边界复核：在同一个门锁内完成准入判定并取得与判定同源的最新快照。
    let req_cancel = match ctx
        .admission
        .admit_request_with_snapshot(req_snapshot.generation, req_snapshot.access_mode)
    {
        Ok(cancel) => cancel,
        Err((AdmissionReject::Stopped, _)) => {
            return plain_status(StatusCode::SERVICE_UNAVAILABLE, "service unavailable")
        }
        Err((
            AdmissionReject::GenerationMismatch | AdmissionReject::AccessModeMismatch,
            latest,
        )) => {
            let token_changed = match &latest {
                None => true,
                Some(snap) => {
                    snap.token.is_empty()
                        || !constant_time_eq(snap.token.as_bytes(), req_snapshot.token.as_bytes())
                }
            };
            if token_changed {
                return auth_rejection_response(AuthRejection {
                    status: StatusCode::UNAUTHORIZED,
                    message: "unauthorized",
                    www_authenticate: true,
                });
            }
            return auth_rejection_response(AuthRejection {
                status: StatusCode::FORBIDDEN,
                message: "forbidden",
                www_authenticate: false,
            });
        }
    };

    // 10. 构造带鉴权闸门与版本上下文的单次分发控制。
    let control = DispatchControl::new_with_auth(
        Arc::clone(&ctx.blocking_permits),
        req_cancel,
        ctx.dispatch_timeout,
        Arc::clone(&ctx.admission),
        req_snapshot.generation,
        req_snapshot.access_mode,
        McpProtocolVersion::from_header(protocol_version.as_deref()),
    );

    // 11. 协议分发与响应映射。
    let response = handle_json_rpc_with_control(&ctx.mcp_ctx, &body_bytes, control).await;
    let status = StatusCode::from_u16(response.status).unwrap_or(StatusCode::OK);
    match response.body {
        None => status.into_response(),
        Some(bytes) => {
            (status, [(header::CONTENT_TYPE, "application/json")], bytes).into_response()
        }
    }
}

fn is_ows(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t')
}

fn skip_ows(bytes: &[u8], mut pos: usize) -> usize {
    while pos < bytes.len() && is_ows(bytes[pos]) {
        pos += 1;
    }
    pos
}

fn is_tchar(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        )
}

fn is_http_token(bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.iter().copied().all(is_tchar)
}

fn trim_ows(mut bytes: &[u8]) -> &[u8] {
    while let Some((&first, rest)) = bytes.split_first() {
        if is_ows(first) {
            bytes = rest;
        } else {
            break;
        }
    }
    while let Some((&last, rest)) = bytes.split_last() {
        if is_ows(last) {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

fn parse_quoted_string(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut pos = start + 1;
    while pos < bytes.len() {
        match bytes[pos] {
            b'"' => return Some(pos + 1),
            b'\\' => {
                pos += 1;
                let escaped = *bytes.get(pos)?;
                if !(escaped == b'\t'
                    || escaped == b' '
                    || (0x21..=0x7E).contains(&escaped)
                    || escaped >= 0x80)
                {
                    return None;
                }
                pos += 1;
            }
            byte => {
                if !(byte == b'\t'
                    || byte == b' '
                    || byte == 0x21
                    || (0x23..=0x5B).contains(&byte)
                    || (0x5D..=0x7E).contains(&byte)
                    || byte >= 0x80)
                {
                    return None;
                }
                pos += 1;
            }
        }
    }
    None
}

enum ParsedParam<'a> {
    Empty,
    Pair {
        name: &'a [u8],
        raw_value: &'a [u8],
        quoted: bool,
    },
}

fn parse_media_parameter<'a>(bytes: &'a [u8], mut pos: usize) -> Option<(ParsedParam<'a>, usize)> {
    pos = skip_ows(bytes, pos);
    if pos >= bytes.len() || matches!(bytes[pos], b';' | b',') {
        return Some((ParsedParam::Empty, pos));
    }
    let name_start = pos;
    while pos < bytes.len() && is_tchar(bytes[pos]) {
        pos += 1;
    }
    let name = &bytes[name_start..pos];
    if name.is_empty() || bytes.get(pos) != Some(&b'=') {
        return None;
    }
    pos += 1;
    let val_start = pos;
    let (raw_value, quoted) = if bytes.get(pos) == Some(&b'"') {
        let end = parse_quoted_string(bytes, pos)?;
        pos = end;
        (&bytes[val_start..end], true)
    } else {
        while pos < bytes.len() && is_tchar(bytes[pos]) {
            pos += 1;
        }
        if pos == val_start {
            return None;
        }
        (&bytes[val_start..pos], false)
    };
    pos = skip_ows(bytes, pos);
    if pos < bytes.len() && !matches!(bytes[pos], b';' | b',') {
        return None;
    }
    Some((
        ParsedParam::Pair {
            name,
            raw_value,
            quoted,
        },
        pos,
    ))
}

fn parse_qvalue(bytes: &[u8]) -> Option<u16> {
    match bytes {
        b"0" | b"0." => Some(0),
        b"1" | b"1." => Some(1000),
        _ if bytes.starts_with(b"0.") => {
            let frac = &bytes[2..];
            if frac.len() > 3 || !frac.iter().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let mut val: u16 = 0;
            let mut scale = 100u16;
            for &digit in frac {
                val += u16::from(digit - b'0') * scale;
                scale /= 10;
            }
            Some(val)
        }
        _ if bytes.starts_with(b"1.") => {
            let frac = &bytes[2..];
            if frac.len() > 3 || !frac.iter().all(|&b| b == b'0') {
                return None;
            }
            Some(1000)
        }
        _ => None,
    }
}

fn is_json_content_type(headers: &HeaderMap) -> bool {
    let mut values = headers.get_all(header::CONTENT_TYPE).iter();
    let Some(value) = values.next() else {
        return false;
    };
    if values.next().is_some() {
        return false;
    }
    let Ok(text) = value.to_str() else {
        return false;
    };
    let bytes = text.as_bytes();
    let head_end = bytes.iter().position(|&b| b == b';').unwrap_or(bytes.len());
    let media_type = trim_ows(&bytes[..head_end]);
    if !media_type.eq_ignore_ascii_case(b"application/json") {
        return false;
    }

    let mut pos = head_end;
    while pos < bytes.len() {
        if bytes[pos] != b';' {
            return false;
        }
        pos += 1;
        let Some((param, next_pos)) = parse_media_parameter(bytes, pos) else {
            return false;
        };
        let _ = param;
        pos = next_pos;
    }
    true
}

fn accept_allows_json(headers: &HeaderMap) -> bool {
    let mut found_entry = false;
    let mut best_specificity: u8 = 0;
    let mut best_q: Option<u16> = None;

    for value in headers.get_all(header::ACCEPT) {
        let Ok(text) = value.to_str() else {
            return false;
        };
        let bytes = text.as_bytes();
        let mut pos = 0usize;
        loop {
            pos = skip_ows(bytes, pos);
            if pos >= bytes.len() {
                break;
            }
            if bytes[pos] == b',' {
                pos += 1;
                continue;
            }
            found_entry = true;

            let range_start = pos;
            while pos < bytes.len() && !matches!(bytes[pos], b';' | b',') {
                pos += 1;
            }
            let media_range = trim_ows(&bytes[range_start..pos]);
            let Some(slash) = media_range.iter().position(|&b| b == b'/') else {
                return false;
            };
            let media_type = &media_range[..slash];
            let media_subtype = &media_range[slash + 1..];
            if !is_http_token(media_type) || !is_http_token(media_subtype) {
                return false;
            }
            if media_type == b"*" && media_subtype != b"*" {
                return false;
            }

            let specificity = if media_range.eq_ignore_ascii_case(b"application/json") {
                3
            } else if media_range.eq_ignore_ascii_case(b"application/*") {
                2
            } else if media_range == b"*/*" {
                1
            } else {
                0
            };

            let mut q = 1000u16;
            let mut seen_q = false;
            let mut has_non_q_param = false;

            while pos < bytes.len() && bytes[pos] == b';' {
                pos += 1;
                let Some((param, next_pos)) = parse_media_parameter(bytes, pos) else {
                    return false;
                };
                pos = next_pos;
                if let ParsedParam::Pair {
                    name,
                    raw_value,
                    quoted,
                } = param
                {
                    if name.eq_ignore_ascii_case(b"q") {
                        if seen_q || quoted {
                            return false;
                        }
                        let Some(parsed_q) = parse_qvalue(raw_value) else {
                            return false;
                        };
                        seen_q = true;
                        q = parsed_q;
                    } else {
                        has_non_q_param = true;
                    }
                }
            }

            if pos < bytes.len() {
                if bytes[pos] != b',' {
                    return false;
                }
                pos += 1;
            }

            if specificity > 0 && !has_non_q_param {
                if specificity > best_specificity {
                    best_specificity = specificity;
                    best_q = Some(q);
                } else if specificity == best_specificity {
                    best_q = Some(best_q.map_or(q, |current| current.max(q)));
                }
            }
        }
    }

    if !found_entry {
        return true;
    }
    best_q.is_some_and(|q| q > 0)
}

fn is_length_limit_error(error: &(dyn StdError + 'static)) -> bool {
    let mut current: Option<&(dyn StdError + 'static)> = Some(error);
    while let Some(source) = current {
        if source.to_string().contains("length limit exceeded")
            || format!("{source:?}").contains("LengthLimitError")
        {
            return true;
        }
        current = source.source();
    }
    false
}

fn auth_rejection_response(rejection: AuthRejection) -> Response {
    let mut builder = Response::builder()
        .status(rejection.status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8");
    if rejection.www_authenticate {
        builder = builder.header(header::WWW_AUTHENTICATE, "Bearer");
    }
    builder
        .body(Body::from(rejection.message))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn plain_status(status: StatusCode, message: &'static str) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        message,
    )
        .into_response()
}

fn with_no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ConnPhase {
    ReadingHead,
    InRequest,
    IdleKeepAlive,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BodyFraming {
    None,
    Fixed(u64),
    Chunked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ChunkState {
    SizeLine {
        saw_digit: bool,
        size: u64,
        in_ext: bool,
        saw_cr: bool,
    },
    Data(u64),
    DataCr,
    DataLf,
    TrailerLine {
        empty_line: bool,
        saw_cr: bool,
    },
    Done,
    Invalid,
}

#[derive(Clone, Copy, Debug)]
struct ChunkedFrameScanner {
    state: ChunkState,
}

impl ChunkedFrameScanner {
    fn new() -> Self {
        Self {
            state: ChunkState::SizeLine {
                saw_digit: false,
                size: 0,
                in_ext: false,
                saw_cr: false,
            },
        }
    }

    fn is_done(&self) -> bool {
        self.state == ChunkState::Done
    }

    fn feed(&mut self, data: &[u8]) -> usize {
        let mut idx = 0usize;
        while idx < data.len() {
            match self.state {
                ChunkState::Done => return idx,
                ChunkState::Invalid => return data.len(),
                ChunkState::Data(rem) => {
                    let avail = (data.len() - idx) as u64;
                    let take = rem.min(avail);
                    idx += take as usize;
                    let left = rem - take;
                    if left == 0 {
                        self.state = ChunkState::DataCr;
                    } else {
                        self.state = ChunkState::Data(left);
                    }
                }
                ChunkState::DataCr => {
                    if data[idx] == b'\r' {
                        self.state = ChunkState::DataLf;
                        idx += 1;
                    } else {
                        self.state = ChunkState::Invalid;
                        return data.len();
                    }
                }
                ChunkState::DataLf => {
                    if data[idx] == b'\n' {
                        self.state = ChunkState::SizeLine {
                            saw_digit: false,
                            size: 0,
                            in_ext: false,
                            saw_cr: false,
                        };
                        idx += 1;
                    } else {
                        self.state = ChunkState::Invalid;
                        return data.len();
                    }
                }
                ChunkState::SizeLine {
                    mut saw_digit,
                    mut size,
                    mut in_ext,
                    mut saw_cr,
                } => {
                    let b = data[idx];
                    idx += 1;
                    if saw_cr {
                        if b == b'\n' && saw_digit {
                            self.state = if size == 0 {
                                ChunkState::TrailerLine {
                                    empty_line: true,
                                    saw_cr: false,
                                }
                            } else {
                                ChunkState::Data(size)
                            };
                        } else {
                            self.state = ChunkState::Invalid;
                            return data.len();
                        }
                    } else if b == b'\r' {
                        saw_cr = true;
                        self.state = ChunkState::SizeLine {
                            saw_digit,
                            size,
                            in_ext,
                            saw_cr,
                        };
                    } else if in_ext {
                        if b == b'\n' {
                            self.state = ChunkState::Invalid;
                            return data.len();
                        }
                    } else if b == b';' || matches!(b, b' ' | b'\t') {
                        if !saw_digit {
                            self.state = ChunkState::Invalid;
                            return data.len();
                        }
                        in_ext = true;
                        self.state = ChunkState::SizeLine {
                            saw_digit,
                            size,
                            in_ext,
                            saw_cr,
                        };
                    } else if let Some(digit) = (b as char).to_digit(16) {
                        let Some(next) = size
                            .checked_mul(16)
                            .and_then(|v| v.checked_add(u64::from(digit)))
                        else {
                            self.state = ChunkState::Invalid;
                            return data.len();
                        };
                        size = next;
                        saw_digit = true;
                        self.state = ChunkState::SizeLine {
                            saw_digit,
                            size,
                            in_ext,
                            saw_cr,
                        };
                    } else {
                        self.state = ChunkState::Invalid;
                        return data.len();
                    }
                }
                ChunkState::TrailerLine {
                    mut empty_line,
                    mut saw_cr,
                } => {
                    let b = data[idx];
                    idx += 1;
                    if saw_cr {
                        if b == b'\n' {
                            if empty_line {
                                self.state = ChunkState::Done;
                                return idx;
                            }
                            self.state = ChunkState::TrailerLine {
                                empty_line: true,
                                saw_cr: false,
                            };
                        } else {
                            self.state = ChunkState::Invalid;
                            return data.len();
                        }
                    } else if b == b'\r' {
                        saw_cr = true;
                        self.state = ChunkState::TrailerLine { empty_line, saw_cr };
                    } else if b == b'\n' {
                        self.state = ChunkState::Invalid;
                        return data.len();
                    } else {
                        empty_line = false;
                        self.state = ChunkState::TrailerLine { empty_line, saw_cr };
                    }
                }
            }
        }
        data.len()
    }
}

#[derive(Clone, Copy, Debug)]
enum BodyCursor {
    Done,
    Fixed(u64),
    Chunked(ChunkedFrameScanner),
}

impl BodyCursor {
    fn from_framing(framing: BodyFraming) -> Self {
        match framing {
            BodyFraming::None | BodyFraming::Fixed(0) => Self::Done,
            BodyFraming::Fixed(n) => Self::Fixed(n),
            BodyFraming::Chunked => Self::Chunked(ChunkedFrameScanner::new()),
        }
    }

    fn is_done(&self) -> bool {
        match self {
            Self::Done => true,
            Self::Fixed(0) => true,
            Self::Fixed(_) => false,
            Self::Chunked(scanner) => scanner.is_done(),
        }
    }

    fn consume(&mut self, data: &[u8], max_take: usize) -> usize {
        let bounded = &data[..data.len().min(max_take)];
        match self {
            Self::Done => 0,
            Self::Fixed(rem) => {
                let take = (*rem).min(bounded.len() as u64) as usize;
                *rem -= take as u64;
                if *rem == 0 {
                    *self = Self::Done;
                }
                take
            }
            Self::Chunked(scanner) => {
                let take = scanner.feed(bounded);
                if scanner.is_done() {
                    *self = Self::Done;
                }
                take
            }
        }
    }
}

struct ConnTiming {
    phase: ConnPhase,
    reading_body: bool,
    req_seq: u64,
    body_framing: BodyFraming,
    deadline: Option<TokioInstant>,
    response_ready: bool,
    header_read_timeout: Duration,
    idle_timeout: Duration,
}

struct ConnectionControl {
    timing: Mutex<ConnTiming>,
    notify: Notify,
}

impl ConnectionControl {
    fn new(header_read_timeout: Duration, idle_timeout: Duration) -> Arc<Self> {
        Arc::new(Self {
            timing: Mutex::new(ConnTiming {
                phase: ConnPhase::ReadingHead,
                reading_body: false,
                req_seq: 0,
                body_framing: BodyFraming::None,
                deadline: Some(TokioInstant::now() + header_read_timeout),
                response_ready: false,
                header_read_timeout,
                idle_timeout,
            }),
            notify: Notify::new(),
        })
    }

    fn head_deadline_expired(&self) -> bool {
        let guard = self
            .timing
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.phase == ConnPhase::ReadingHead
            && guard.deadline.is_some_and(|d| TokioInstant::now() >= d)
    }

    fn on_bytes_read(&self) {
        let changed = {
            let mut guard = self
                .timing
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.phase == ConnPhase::IdleKeepAlive {
                guard.phase = ConnPhase::ReadingHead;
                guard.deadline = Some(TokioInstant::now() + guard.header_read_timeout);
                true
            } else {
                false
            }
        };
        if changed {
            self.notify.notify_one();
        }
    }

    fn enter_request(&self, body_framing: BodyFraming) {
        {
            let mut guard = self
                .timing
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.phase = ConnPhase::InRequest;
            guard.req_seq = guard.req_seq.wrapping_add(1);
            guard.body_framing = body_framing;
            guard.reading_body = !matches!(body_framing, BodyFraming::None | BodyFraming::Fixed(0));
            guard.deadline = None;
            guard.response_ready = false;
        }
        self.notify.notify_one();
    }

    fn finish_request_body(&self) {
        let mut guard = self
            .timing
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.phase == ConnPhase::InRequest {
            guard.reading_body = false;
        }
    }

    fn mark_response_ready(&self) {
        let mut guard = self
            .timing
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.phase == ConnPhase::InRequest {
            guard.reading_body = false;
            guard.response_ready = true;
        }
    }

    fn on_flushed(&self, has_buffered_next: bool) -> bool {
        let completed_response = {
            let mut guard = self
                .timing
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.phase == ConnPhase::InRequest && guard.response_ready {
                guard.reading_body = false;
                guard.response_ready = false;
                if has_buffered_next {
                    guard.phase = ConnPhase::ReadingHead;
                    guard.deadline = Some(TokioInstant::now() + guard.header_read_timeout);
                } else {
                    guard.phase = ConnPhase::IdleKeepAlive;
                    guard.deadline = Some(TokioInstant::now() + guard.idle_timeout);
                }
                true
            } else {
                false
            }
        };
        if completed_response {
            self.notify.notify_one();
        }
        completed_response
    }

    fn request_state(&self) -> (ConnPhase, bool, u64, BodyFraming) {
        let guard = self
            .timing
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (
            guard.phase,
            guard.reading_body,
            guard.req_seq,
            guard.body_framing,
        )
    }

    fn current_deadline(&self) -> Option<TokioInstant> {
        let guard = self
            .timing
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.phase {
            ConnPhase::ReadingHead | ConnPhase::IdleKeepAlive => guard.deadline,
            ConnPhase::InRequest => None,
        }
    }
}

async fn wait_for_connection_deadline(ctrl: &ConnectionControl) {
    loop {
        let notified = ctrl.notify.notified();
        let deadline = ctrl.current_deadline();
        match deadline {
            None => notified.await,
            Some(dl) => {
                tokio::select! {
                    _ = tokio::time::sleep_until(dl) => {
                        if let Some(current) = ctrl.current_deadline() {
                            if TokioInstant::now() >= current {
                                return;
                            }
                        }
                    }
                    _ = notified => {}
                }
            }
        }
    }
}

struct TrackedBody {
    inner: Body,
    ctrl: Arc<ConnectionControl>,
}

impl TrackedBody {
    fn new(inner: Body, ctrl: Arc<ConnectionControl>) -> Self {
        Self { inner, ctrl }
    }
}

impl Drop for TrackedBody {
    fn drop(&mut self) {
        self.ctrl.mark_response_ready();
    }
}

impl HyperBody for TrackedBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        Pin::new(&mut self.inner).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

struct TrackedIncomingBody {
    inner: Incoming,
    ctrl: Arc<ConnectionControl>,
}

impl Drop for TrackedIncomingBody {
    fn drop(&mut self) {
        self.ctrl.finish_request_body();
    }
}

impl HyperBody for TrackedIncomingBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let res = Pin::new(&mut self.inner).poll_frame(cx);
        if matches!(res, Poll::Ready(None)) || self.inner.is_end_stream() {
            self.ctrl.finish_request_body();
        }
        res
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

#[derive(Clone)]
struct McpConnectionService {
    router: Router,
    ctrl: Arc<ConnectionControl>,
}

impl hyper::service::Service<hyper::Request<Incoming>> for McpConnectionService {
    type Response = hyper::Response<TrackedBody>;
    type Error = std::convert::Infallible;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn call(&self, req: hyper::Request<Incoming>) -> Self::Future {
        let body_framing = match req.body().size_hint().exact() {
            Some(0) => BodyFraming::None,
            Some(len) => BodyFraming::Fixed(len),
            None => BodyFraming::Chunked,
        };
        self.ctrl.enter_request(body_framing);
        let ctrl = Arc::clone(&self.ctrl);
        let tracked_req = req.map(|incoming| {
            Body::new(TrackedIncomingBody {
                inner: incoming,
                ctrl: Arc::clone(&ctrl),
            })
        });
        let hyper_svc = TowerToHyperService::new(self.router.clone());
        let fut = hyper::service::Service::call(&hyper_svc, tracked_req);
        Box::pin(async move {
            let response = fut.await?;
            Ok(response.map(|body| TrackedBody::new(body, ctrl)))
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OutgoingState {
    ExpectingHead,
    InBody,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReqHeadLineState {
    LeadingEmpty { saw_cr: bool },
    InLine { saw_cr: bool },
    AtLineStart { saw_cr: bool },
}

#[derive(Clone, Copy, Debug)]
struct ReqHeadLineScanner {
    state: ReqHeadLineState,
}

impl ReqHeadLineScanner {
    fn new() -> Self {
        Self {
            state: ReqHeadLineState::LeadingEmpty { saw_cr: false },
        }
    }

    fn reset(&mut self) {
        self.state = ReqHeadLineState::LeadingEmpty { saw_cr: false };
    }

    /// 匹配 `httparse` 对 HTTP/1 请求头的空行结束规则（支持 `\r\n\r\n`、`\r\n\n`、`\n\r\n` 与 `\n\n`，
    /// 并跳过请求行前导空行，支持跨次 `poll_read` 分片边界）。
    fn feed(&mut self, data: &[u8]) -> Option<usize> {
        for (idx, &b) in data.iter().enumerate() {
            match self.state {
                ReqHeadLineState::LeadingEmpty { saw_cr } => {
                    if saw_cr {
                        if b == b'\n' {
                            self.state = ReqHeadLineState::LeadingEmpty { saw_cr: false };
                        } else if b == b'\r' {
                            self.state = ReqHeadLineState::LeadingEmpty { saw_cr: true };
                        } else {
                            self.state = ReqHeadLineState::InLine { saw_cr: false };
                        }
                    } else if b == b'\r' {
                        self.state = ReqHeadLineState::LeadingEmpty { saw_cr: true };
                    } else if b == b'\n' {
                        self.state = ReqHeadLineState::LeadingEmpty { saw_cr: false };
                    } else {
                        self.state = ReqHeadLineState::InLine { saw_cr: false };
                    }
                }
                ReqHeadLineState::InLine { saw_cr } => {
                    if saw_cr {
                        if b == b'\n' {
                            self.state = ReqHeadLineState::AtLineStart { saw_cr: false };
                        } else if b == b'\r' {
                            self.state = ReqHeadLineState::InLine { saw_cr: true };
                        } else {
                            self.state = ReqHeadLineState::InLine { saw_cr: false };
                        }
                    } else if b == b'\r' {
                        self.state = ReqHeadLineState::InLine { saw_cr: true };
                    } else if b == b'\n' {
                        self.state = ReqHeadLineState::AtLineStart { saw_cr: false };
                    }
                }
                ReqHeadLineState::AtLineStart { saw_cr } => {
                    if saw_cr {
                        if b == b'\n' {
                            return Some(idx + 1);
                        } else if b == b'\r' {
                            self.state = ReqHeadLineState::InLine { saw_cr: true };
                        } else {
                            self.state = ReqHeadLineState::InLine { saw_cr: false };
                        }
                    } else if b == b'\r' {
                        self.state = ReqHeadLineState::AtLineStart { saw_cr: true };
                    } else if b == b'\n' {
                        return Some(idx + 1);
                    } else {
                        self.state = ReqHeadLineState::InLine { saw_cr: false };
                    }
                }
            }
        }
        None
    }
}

struct ConnectionIo {
    stream: TcpStream,
    _permit: OwnedSemaphorePermit,
    ctrl: Arc<ConnectionControl>,
    active_req_seq: u64,
    body_cursor: BodyCursor,
    read_stash: Vec<u8>,
    read_stash_offset: usize,
    req_head_scanner: ReqHeadLineScanner,
    outgoing_state: OutgoingState,
    wire_head_buf: Vec<u8>,
    pending_write: Vec<u8>,
    pending_offset: usize,
}

impl ConnectionIo {
    fn new(stream: TcpStream, permit: OwnedSemaphorePermit, ctrl: Arc<ConnectionControl>) -> Self {
        Self {
            stream,
            _permit: permit,
            ctrl,
            active_req_seq: 0,
            body_cursor: BodyCursor::Done,
            read_stash: Vec::new(),
            read_stash_offset: 0,
            req_head_scanner: ReqHeadLineScanner::new(),
            outgoing_state: OutgoingState::ExpectingHead,
            wire_head_buf: Vec::new(),
            pending_write: Vec::new(),
            pending_offset: 0,
        }
    }

    fn has_buffered_read(&self) -> bool {
        self.read_stash_offset < self.read_stash.len()
    }

    fn clear_read_stash_if_empty(&mut self) {
        if self.read_stash_offset >= self.read_stash.len() {
            self.read_stash.clear();
            self.read_stash_offset = 0;
        }
    }

    fn poll_drain_pending(&mut self, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        while self.pending_offset < self.pending_write.len() {
            let n = match Pin::new(&mut self.stream)
                .poll_write(cx, &self.pending_write[self.pending_offset..])
            {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                Poll::Ready(Ok(0)) => {
                    return Poll::Ready(Err(std::io::Error::from(std::io::ErrorKind::WriteZero)));
                }
                Poll::Ready(Ok(n)) => n,
            };
            self.pending_offset += n;
        }
        self.pending_write.clear();
        self.pending_offset = 0;
        Poll::Ready(Ok(()))
    }

    fn process_wire_head_buf(&mut self) {
        while let Some(end_idx) = find_header_end(&self.wire_head_buf) {
            if is_interim_1xx_head(&self.wire_head_buf[..end_idx]) {
                let split = end_idx + 4;
                self.pending_write
                    .extend_from_slice(&self.wire_head_buf[..split]);
                self.wire_head_buf.drain(..split);
                continue;
            }
            let raw = std::mem::take(&mut self.wire_head_buf);
            let rewritten = inject_no_store_header(&raw);
            self.pending_write.extend_from_slice(&rewritten);
            self.outgoing_state = OutgoingState::InBody;
            return;
        }
    }

    fn finalize_wire_head_buf(&mut self) {
        if self.wire_head_buf.is_empty() {
            return;
        }
        self.process_wire_head_buf();
        if !self.wire_head_buf.is_empty() {
            let raw = std::mem::take(&mut self.wire_head_buf);
            self.pending_write.extend_from_slice(&raw);
            self.outgoing_state = OutgoingState::InBody;
        }
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn is_interim_1xx_head(head: &[u8]) -> bool {
    head.starts_with(b"HTTP/1.") && head.get(8) == Some(&b' ') && head.get(9) == Some(&b'1')
}

fn header_block_has_cache_control(headers: &[u8]) -> bool {
    headers.split(|&b| b == b'\n').skip(1).any(|line| {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(colon) = line.iter().position(|&b| b == b':') else {
            return false;
        };
        trim_ows(&line[..colon]).eq_ignore_ascii_case(b"cache-control")
    })
}

fn inject_no_store_header(raw: &[u8]) -> Vec<u8> {
    let Some(end_idx) = find_header_end(raw) else {
        return raw.to_vec();
    };
    if !raw.starts_with(b"HTTP/1.") || header_block_has_cache_control(&raw[..end_idx]) {
        return raw.to_vec();
    }
    const INSERT: &[u8] = b"\r\nCache-Control: no-store";
    let mut out = Vec::with_capacity(raw.len() + INSERT.len());
    out.extend_from_slice(&raw[..end_idx]);
    out.extend_from_slice(INSERT);
    out.extend_from_slice(&raw[end_idx..]);
    out
}

impl AsyncRead for ConnectionIo {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        if self.ctrl.head_deadline_expired() {
            return Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "request header timeout",
            )));
        }
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }

        let (phase, reading_body, req_seq, body_framing) = self.ctrl.request_state();
        if phase == ConnPhase::InRequest {
            self.req_head_scanner.reset();
            if self.active_req_seq != req_seq {
                self.active_req_seq = req_seq;
                self.body_cursor = BodyCursor::from_framing(body_framing);
            }
            if reading_body && !self.body_cursor.is_done() {
                if self.has_buffered_read() {
                    let start = self.read_stash_offset;
                    let mut cursor = self.body_cursor;
                    let take = cursor.consume(&self.read_stash[start..], buf.remaining());
                    self.body_cursor = cursor;
                    if take > 0 {
                        buf.put_slice(&self.read_stash[start..start + take]);
                        self.read_stash_offset = start + take;
                        self.clear_read_stash_if_empty();
                        return Poll::Ready(Ok(()));
                    }
                } else {
                    let mut tmp = [0u8; 8192];
                    let max_read = buf.remaining().min(tmp.len());
                    let n = {
                        let mut tmp_rb = ReadBuf::new(&mut tmp[..max_read]);
                        match Pin::new(&mut self.stream).poll_read(cx, &mut tmp_rb) {
                            Poll::Pending => return Poll::Pending,
                            Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                            Poll::Ready(Ok(())) => tmp_rb.filled().len(),
                        }
                    };
                    if n == 0 {
                        return Poll::Ready(Ok(()));
                    }
                    let data = &tmp[..n];
                    let deliver_len = self.body_cursor.consume(data, buf.remaining());
                    buf.put_slice(&data[..deliver_len]);
                    if deliver_len < n {
                        self.read_stash.extend_from_slice(&data[deliver_len..]);
                        self.read_stash_offset = 0;
                    }
                    return Poll::Ready(Ok(()));
                }
            }
            if self.has_buffered_read() {
                return Poll::Pending;
            }
            let mut tmp = [0u8; 8192];
            let max_read = buf.remaining().min(tmp.len());
            let n = {
                let mut tmp_rb = ReadBuf::new(&mut tmp[..max_read]);
                match Pin::new(&mut self.stream).poll_read(cx, &mut tmp_rb) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                    Poll::Ready(Ok(())) => tmp_rb.filled().len(),
                }
            };
            if n == 0 {
                return Poll::Ready(Ok(()));
            }
            self.read_stash.extend_from_slice(&tmp[..n]);
            self.read_stash_offset = 0;
            return Poll::Pending;
        }

        if self.has_buffered_read() {
            let start = self.read_stash_offset;
            let avail_len = self.read_stash.len() - start;
            let max_scan = avail_len.min(buf.remaining());
            let mut scanner = self.req_head_scanner;
            let deliver_len = match scanner.feed(&self.read_stash[start..start + max_scan]) {
                Some(end) => {
                    scanner.reset();
                    end
                }
                None => max_scan,
            };
            self.req_head_scanner = scanner;
            buf.put_slice(&self.read_stash[start..start + deliver_len]);
            self.read_stash_offset = start + deliver_len;
            self.clear_read_stash_if_empty();
            return Poll::Ready(Ok(()));
        }

        let mut tmp = [0u8; 8192];
        let max_read = buf.remaining().min(tmp.len());
        let n = {
            let mut tmp_rb = ReadBuf::new(&mut tmp[..max_read]);
            match Pin::new(&mut self.stream).poll_read(cx, &mut tmp_rb) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                Poll::Ready(Ok(())) => tmp_rb.filled().len(),
            }
        };
        if n == 0 {
            return Poll::Ready(Ok(()));
        }

        let data = &tmp[..n];
        let deliver_len = match self.req_head_scanner.feed(data) {
            Some(end) => {
                self.req_head_scanner.reset();
                end
            }
            None => n,
        };
        buf.put_slice(&data[..deliver_len]);
        if deliver_len < n {
            self.read_stash.extend_from_slice(&data[deliver_len..]);
            self.read_stash_offset = 0;
        }
        self.ctrl.on_bytes_read();
        Poll::Ready(Ok(()))
    }
}

impl AsyncWrite for ConnectionIo {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        if self.pending_offset < self.pending_write.len() {
            match self.poll_drain_pending(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                Poll::Ready(Ok(())) => {}
            }
        }
        if buf.is_empty() {
            return Poll::Ready(Ok(0));
        }

        if self.outgoing_state == OutgoingState::InBody {
            return Pin::new(&mut self.stream).poll_write(cx, buf);
        }

        if self.wire_head_buf.len() + buf.len() > MAX_WIRE_ERROR_HEADER_BYTES {
            self.finalize_wire_head_buf();
            if self.pending_offset < self.pending_write.len() {
                if let Poll::Ready(Err(e)) = self.poll_drain_pending(cx) {
                    return Poll::Ready(Err(e));
                }
            }
            if self.pending_offset >= self.pending_write.len() {
                return Pin::new(&mut self.stream).poll_write(cx, buf);
            }
            self.pending_write.extend_from_slice(buf);
            if let Poll::Ready(Err(e)) = self.poll_drain_pending(cx) {
                return Poll::Ready(Err(e));
            }
            return Poll::Ready(Ok(buf.len()));
        }

        self.wire_head_buf.extend_from_slice(buf);
        self.process_wire_head_buf();
        if self.pending_offset < self.pending_write.len() {
            if let Poll::Ready(Err(e)) = self.poll_drain_pending(cx) {
                return Poll::Ready(Err(e));
            }
        }
        Poll::Ready(Ok(buf.len()))
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        let first = bufs
            .iter()
            .find(|slice| !slice.is_empty())
            .map(|slice| &**slice)
            .unwrap_or(&[]);
        self.poll_write(cx, first)
    }

    fn is_write_vectored(&self) -> bool {
        false
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        if !self.wire_head_buf.is_empty() {
            self.finalize_wire_head_buf();
        }
        if self.pending_offset < self.pending_write.len() {
            match self.poll_drain_pending(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                Poll::Ready(Ok(())) => {}
            }
        }
        match Pin::new(&mut self.stream).poll_flush(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(e)) => Poll::Ready(Err(e)),
            Poll::Ready(Ok(())) => {
                let has_buffered_next = self.has_buffered_read();
                if self.ctrl.on_flushed(has_buffered_next) {
                    self.req_head_scanner.reset();
                    self.outgoing_state = OutgoingState::ExpectingHead;
                }
                Poll::Ready(Ok(()))
            }
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        if !self.wire_head_buf.is_empty() {
            self.finalize_wire_head_buf();
        }
        if self.pending_offset < self.pending_write.len() {
            match self.poll_drain_pending(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                Poll::Ready(Ok(())) => {}
            }
        }
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

struct TaskMapGuard {
    id: u64,
    handles: Arc<Mutex<HashMap<u64, AbortHandle>>>,
}

impl Drop for TaskMapGuard {
    fn drop(&mut self) {
        self.handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.id);
    }
}

fn spawn_tracked_task<F>(
    tasks: &mut JoinSet<u64>,
    next_id: &AtomicU64,
    handles: &Arc<Mutex<HashMap<u64, AbortHandle>>>,
    fut: F,
) where
    F: Future<Output = ()> + Send + 'static,
{
    spawn_tracked_task_with_hook(tasks, next_id, handles, fut, None::<fn()>)
}

fn spawn_tracked_task_with_hook<F, H>(
    tasks: &mut JoinSet<u64>,
    next_id: &AtomicU64,
    handles: &Arc<Mutex<HashMap<u64, AbortHandle>>>,
    fut: F,
    before_insert_hook: Option<H>,
) where
    F: Future<Output = ()> + Send + 'static,
    H: FnOnce(),
{
    let id = next_id.fetch_add(1, Ordering::Relaxed);
    let handles_clone = Arc::clone(handles);
    let mut guard = handles
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let abort_handle = tasks.spawn(async move {
        let _guard = TaskMapGuard {
            id,
            handles: handles_clone,
        };
        fut.await;
        id
    });
    if let Some(hook) = before_insert_hook {
        hook();
    }
    guard.insert(id, abort_handle);
}

fn reap_finished_tracked_tasks(
    tasks: &mut JoinSet<u64>,
    handles: &Arc<Mutex<HashMap<u64, AbortHandle>>>,
) {
    let mut reaped_ids = Vec::new();
    let mut had_abort_or_panic = false;
    while let Some(res) = tasks.try_join_next() {
        match res {
            Ok(id) => reaped_ids.push(id),
            Err(_) => had_abort_or_panic = true,
        }
    }
    if !reaped_ids.is_empty() || had_abort_or_panic {
        let mut guard = handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for id in reaped_ids {
            guard.remove(&id);
        }
        if had_abort_or_panic {
            guard.retain(|_, handle| !handle.is_finished());
        }
    }
}

async fn drain_tracked_tasks(
    tasks: &mut JoinSet<u64>,
    handles: &Arc<Mutex<HashMap<u64, AbortHandle>>>,
) {
    while let Some(res) = tasks.join_next().await {
        let mut guard = handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match res {
            Ok(id) => {
                guard.remove(&id);
            }
            Err(_) => {
                guard.retain(|_, handle| !handle.is_finished());
            }
        }
    }
}

async fn wait_graceful_signal(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
}

async fn serve_http1_connection(
    stream: TcpStream,
    permit: OwnedSemaphorePermit,
    router: Router,
    ctx: Arc<McpHttpServerContext>,
    mut graceful_rx: watch::Receiver<bool>,
    force_close: CancelSource,
) {
    let ctrl = ConnectionControl::new(ctx.header_read_timeout, ctx.connection_idle_timeout);
    let io = TokioIo::new(ConnectionIo::new(stream, permit, Arc::clone(&ctrl)));
    let service = McpConnectionService {
        router,
        ctrl: Arc::clone(&ctrl),
    };
    let mut builder = http1::Builder::new();
    builder
        .timer(TokioTimer::new())
        .header_read_timeout(None)
        .max_header_size(MAX_HTTP_HEADER_BYTES)
        .writev(false);

    let mut conn = std::pin::pin!(builder.serve_connection(io, service));
    let mut force_token = force_close.token();
    let mut root_token = ctx.root_cancel.token();
    let mut graceful_sent = false;

    loop {
        tokio::select! {
            biased;
            _ = force_token.cancelled() => {
                break;
            }
            _ = root_token.cancelled() => {
                break;
            }
            _ = wait_for_connection_deadline(&ctrl) => {
                break;
            }
            res = &mut conn => {
                let _ = res;
                break;
            }
            _ = wait_graceful_signal(&mut graceful_rx), if !graceful_sent => {
                graceful_sent = true;
                conn.as_mut().graceful_shutdown();
            }
        }
    }
}

/// 无锁/独立于外层 `op_lock` 的停服与强取消控制句柄。
#[derive(Clone)]
pub struct McpServerControlHandle {
    ctx: Arc<McpHttpServerContext>,
    graceful_tx: watch::Sender<bool>,
    force_close: CancelSource,
    worker_handles: Arc<Mutex<HashMap<u64, AbortHandle>>>,
}

impl McpServerControlHandle {
    /// 立即停止接纳并发送优雅停服信号（幂等，不等待任务退出）。
    pub fn signal_shutdown(&self) {
        self.ctx.stop_accepting();
        let _ = self.graceful_tx.send(true);
    }

    /// 立即触发根取消、连接强关闭与工作任务中止（幂等，不等待任务退出）。
    pub fn force_cancel(&self) {
        self.signal_shutdown();
        self.ctx.root_cancel.cancel();
        self.force_close.cancel();
        abort_workers_map(&self.worker_handles);
    }
}

fn abort_workers_map(worker_handles: &Mutex<HashMap<u64, AbortHandle>>) {
    let handles: Vec<AbortHandle> = {
        let mut guard = worker_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.drain().map(|(_, handle)| handle).collect()
    };
    for handle in handles {
        handle.abort();
    }
}

/// 运行中的内嵌 MCP HTTP 服务句柄。
pub struct RunningMcpHttpServer {
    local_addr: SocketAddr,
    ctx: Arc<McpHttpServerContext>,
    graceful_tx: watch::Sender<bool>,
    force_close: CancelSource,
    worker_handles: Arc<Mutex<HashMap<u64, AbortHandle>>>,
    server_task: Mutex<Option<JoinHandle<()>>>,
}

impl RunningMcpHttpServer {
    /// 在已绑定的 `TcpListener` 上启动服务。
    pub fn start_on_listener(
        listener: TcpListener,
        ctx: Arc<McpHttpServerContext>,
    ) -> Result<Self, String> {
        let local_addr = listener
            .local_addr()
            .map_err(|error| format!("读取 MCP 监听地址失败：{error}"))?;
        let router = build_router(Arc::clone(&ctx));
        let (graceful_tx, mut graceful_rx) = watch::channel(false);
        let force_close = CancelSource::new();
        let force_close_for_loop = force_close.clone();
        let worker_handles = Arc::new(Mutex::new(HashMap::new()));
        let worker_handles_for_loop = Arc::clone(&worker_handles);
        let ctx_for_loop = Arc::clone(&ctx);

        let server_task = tokio::spawn(async move {
            let conn_permits = Arc::new(Semaphore::new(ctx_for_loop.max_connections));
            let reject_permits = Arc::new(Semaphore::new(MAX_REJECT_CONNECTIONS));
            let mut tasks: JoinSet<u64> = JoinSet::new();
            let next_task_id = AtomicU64::new(1);

            loop {
                reap_finished_tracked_tasks(&mut tasks, &worker_handles_for_loop);

                tokio::select! {
                    biased;
                    _ = wait_graceful_signal(&mut graceful_rx) => {
                        break;
                    }
                    accept_res = listener.accept() => {
                        match accept_res {
                            Ok((stream, _addr)) => {
                                match Arc::clone(&conn_permits).try_acquire_owned() {
                                    Ok(permit) => {
                                        let _ = stream.set_nodelay(true);
                                        let router = router.clone();
                                        let ctx = Arc::clone(&ctx_for_loop);
                                        let conn_graceful = graceful_rx.clone();
                                        let conn_force = force_close_for_loop.clone();
                                        spawn_tracked_task(
                                            &mut tasks,
                                            &next_task_id,
                                            &worker_handles_for_loop,
                                            serve_http1_connection(
                                                stream,
                                                permit,
                                                router,
                                                ctx,
                                                conn_graceful,
                                                conn_force,
                                            ),
                                        );
                                    }
                                    Err(_) => {
                                        if let Ok(reject_permit) =
                                            Arc::clone(&reject_permits).try_acquire_owned()
                                        {
                                            let reject_force = force_close_for_loop.clone();
                                            let mut reject_root = ctx_for_loop.root_cancel.token();
                                            spawn_tracked_task(
                                                &mut tasks,
                                                &next_task_id,
                                                &worker_handles_for_loop,
                                                async move {
                                                    let _reject_permit = reject_permit;
                                                    let mut stream = stream;
                                                    let mut force_token = reject_force.token();
                                                    tokio::select! {
                                                        biased;
                                                        _ = force_token.cancelled() => {}
                                                        _ = reject_root.cancelled() => {}
                                                        _ = tokio::time::timeout(
                                                            REJECT_RESPONSE_TIMEOUT,
                                                            async {
                                                                let _ = stream.write_all(OVERLOAD_RESPONSE).await;
                                                                let _ = stream.shutdown().await;
                                                            },
                                                        ) => {}
                                                    }
                                                },
                                            );
                                        } else {
                                            drop(stream);
                                        }
                                    }
                                }
                            }
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(20)).await;
                            }
                        }
                    }
                }
            }

            // 停服信号到达后立即释放监听 socket，不再接受任何新 TCP 连接。
            drop(listener);

            drain_tracked_tasks(&mut tasks, &worker_handles_for_loop).await;

            #[cfg(test)]
            {
                let hook = ctx_for_loop
                    .sync_shutdown_hook
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone();
                if let Some(hook) = hook {
                    hook();
                }
            }

            #[cfg(test)]
            if let Some(delay) = ctx_for_loop.post_cancel_shutdown_delay {
                if ctx_for_loop.root_cancel.is_cancelled() {
                    tokio::time::sleep(delay).await;
                }
            }
        });

        Ok(Self {
            local_addr,
            ctx,
            graceful_tx,
            force_close,
            worker_handles,
            server_task: Mutex::new(Some(server_task)),
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn ctx(&self) -> &Arc<McpHttpServerContext> {
        &self.ctx
    }

    #[cfg(test)]
    pub(crate) fn worker_handle_count(&self) -> usize {
        self.worker_handles
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }

    /// 获取独立于服务所有权的停服/强取消控制句柄。
    pub fn control_handle(&self) -> McpServerControlHandle {
        McpServerControlHandle {
            ctx: Arc::clone(&self.ctx),
            graceful_tx: self.graceful_tx.clone(),
            force_close: self.force_close.clone(),
            worker_handles: Arc::clone(&self.worker_handles),
        }
    }

    /// 立即停止接纳并发送优雅停服信号（幂等，不等待任务退出）。
    pub fn signal_shutdown(&self) {
        self.ctx.stop_accepting();
        let _ = self.graceful_tx.send(true);
    }

    /// 立即触发根取消、连接强关闭与工作任务中止（幂等，不等待任务退出）。
    pub fn force_cancel(&self) {
        self.signal_shutdown();
        self.ctx.root_cancel.cancel();
        self.force_close.cancel();
        self.abort_all_workers();
    }

    fn abort_all_workers(&self) {
        abort_workers_map(&self.worker_handles);
    }

    /// 优雅停服并在 `timeout` 内等待在途 HTTP 请求自然排空。
    ///
    /// 1. 立即停止接纳并关闭监听 socket（此时不触发 `root_cancel`）；
    /// 2. 将强取消收尾宽限预算保留在总 `timeout` 截止时间之内（绝不额外超时）；
    /// 3. 优雅等待期结束后触发 `root_cancel` 与连接层强制关闭，并在剩余预算内等待取消链收尾；
    /// 4. 到达截止时间后立即触发 `force_cancel` 与 `handle.abort()` 并返回 `false`（绝不无界等待阻塞的同步任务）。
    pub async fn shutdown_and_wait(self, timeout: Duration) -> bool {
        self.shutdown_until(TokioInstant::now() + timeout).await
    }

    pub(crate) async fn shutdown_until(self, deadline: TokioInstant) -> bool {
        self.signal_shutdown();
        let handle = self
            .server_task
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        let Some(mut handle) = handle else {
            return true;
        };
        let remaining = deadline.saturating_duration_since(TokioInstant::now());
        if remaining.is_zero() {
            self.force_cancel();
            handle.abort();
            return false;
        }
        let cancel_grace = Duration::from_millis(50).min(remaining.saturating_mul(2) / 3);
        let graceful_deadline = deadline.checked_sub(cancel_grace).unwrap_or(deadline);
        match tokio::time::timeout_at(graceful_deadline, &mut handle).await {
            Ok(Ok(())) => true,
            Ok(Err(_)) => false,
            Err(_) => {
                self.ctx.root_cancel.cancel();
                self.force_close.cancel();
                match tokio::time::timeout_at(deadline, &mut handle).await {
                    Ok(_) => {
                        self.abort_all_workers();
                    }
                    Err(_) => {
                        self.abort_all_workers();
                        handle.abort();
                    }
                }
                false
            }
        }
    }
}

impl Drop for RunningMcpHttpServer {
    fn drop(&mut self) {
        self.signal_shutdown();
        self.ctx.root_cancel.cancel();
        self.force_close.cancel();
        self.abort_all_workers();
        if let Some(handle) = self
            .server_task
            .get_mut()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
        {
            handle.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::auth::default_allowed_hosts;
    use crate::mcp::types::{McpAccessMode, McpAuthSnapshot};
    use crate::paths::AppPaths;
    use crate::pgs::{
        EngineRenderResult, PgsEngineConfig, PgsEngineError, PgsEngineId, PgsFps, PgsJobInput,
        PgsJobManager, PgsJobStatus, PgsLimits, PgsRenderer, PgsResolution,
    };
    use reqwest::StatusCode as ClientStatus;
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::RwLock;
    use tokio::io::AsyncReadExt;

    const TEST_TOKEN: &str = "mcp-v2-test-token-0123456789abcdef";

    struct TestServer {
        server: RunningMcpHttpServer,
        ctx: Arc<McpHttpServerContext>,
        client: reqwest::Client,
        base_url: String,
        token: String,
        addr: SocketAddr,
        _dir: tempfile::TempDir,
    }

    impl TestServer {
        fn url(&self, path: &str) -> String {
            format!("{}{}", self.base_url, path)
        }

        async fn post_mcp(
            &self,
            body: impl Into<reqwest::Body>,
            headers: &[(&str, &str)],
        ) -> reqwest::Response {
            let has_authorization = headers
                .iter()
                .any(|(name, _)| name.eq_ignore_ascii_case("authorization"));
            let mut request = self
                .client
                .post(self.url("/mcp"))
                .header(header::CONTENT_TYPE.as_str(), "application/json")
                .header(
                    header::ACCEPT.as_str(),
                    "application/json, text/event-stream",
                );
            if !has_authorization {
                request = request.header(
                    header::AUTHORIZATION.as_str(),
                    format!("Bearer {}", self.token),
                );
            }
            for (name, value) in headers {
                request = request.header(*name, *value);
            }
            request.body(body).send().await.expect("发送 /mcp 请求失败")
        }

        async fn post_json(&self, payload: Value) -> reqwest::Response {
            let body = serde_json::to_vec(&payload).expect("序列化 JSON 失败");
            self.post_mcp(body, &[]).await
        }

        async fn post_json_with_token(&self, token: &str, payload: Value) -> reqwest::Response {
            let body = serde_json::to_vec(&payload).expect("序列化 JSON 失败");
            let auth = format!("Bearer {token}");
            self.post_mcp(body, &[("authorization", auth.as_str())])
                .await
        }

        async fn shutdown(self) -> bool {
            let TestServer {
                server,
                client,
                _dir,
                ..
            } = self;
            drop(client);
            let result = server.shutdown_and_wait(Duration::from_secs(3)).await;
            drop(_dir);
            result
        }
    }

    fn mock_renderer(content: &'static [u8]) -> PgsRenderer {
        Arc::new(move |context: crate::pgs::PgsRenderContext| {
            Box::pin(async move {
                let output_path = context.work_dir.join("render.sup");
                tokio::fs::write(&output_path, content).await.unwrap();
                Ok::<EngineRenderResult, PgsEngineError>(EngineRenderResult {
                    output_path,
                    size_bytes: content.len() as u64,
                })
            })
        })
    }

    fn make_mcp_context(renderer: Option<PgsRenderer>) -> (tempfile::TempDir, McpContext) {
        let dir = tempfile::tempdir().expect("tempdir");
        let paths = AppPaths::portable(dir.path());
        paths.ensure_runtime_dirs().expect("runtime dirs");
        let limits = PgsLimits::default();
        let engine_config = PgsEngineConfig::from_map(
            &HashMap::new(),
            &paths.pgs_tmp_dir,
            "x86_64-unknown-linux-gnu",
        );
        let pgs = Arc::new(PgsJobManager::new(
            paths.clone(),
            paths.pgs_tmp_dir.clone(),
            limits,
            engine_config,
            renderer,
        ));
        let ctx = McpContext {
            app_version: "1.0.0-test".to_string(),
            paths,
            pgs,
        };
        (dir, ctx)
    }

    async fn start_server_with(
        token: &str,
        access_mode: McpAccessMode,
        renderer: Option<PgsRenderer>,
        configure: impl FnOnce(&mut McpHttpServerContext),
    ) -> TestServer {
        let (dir, mcp_ctx) = make_mcp_context(renderer);
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("绑定测试监听端口失败");
        let addr = listener.local_addr().expect("读取测试监听地址失败");
        let snapshot = McpAuthSnapshot::new(token, access_mode, default_allowed_hosts(addr));
        let auth: McpAuthHandle = Arc::new(RwLock::new(Arc::new(snapshot)));
        let blocking_permits = Arc::new(Semaphore::new(protocol::MAX_BLOCKING_TASKS));
        let mut ctx = McpHttpServerContext::new(mcp_ctx, auth, blocking_permits);
        configure(&mut ctx);
        let ctx = Arc::new(ctx);
        let server =
            RunningMcpHttpServer::start_on_listener(listener, Arc::clone(&ctx)).expect("启动服务");
        let base_url = format!("http://{}", server.local_addr());
        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("创建测试 HTTP 客户端失败");
        TestServer {
            server,
            ctx,
            client,
            base_url,
            token: token.to_string(),
            addr,
            _dir: dir,
        }
    }

    async fn start_default_server(token: &str) -> TestServer {
        start_server_with(
            token,
            McpAccessMode::ReadOnly,
            Some(mock_renderer(b"SUP-DATA")),
            |_| {},
        )
        .await
    }

    async fn start_read_write_server(token: &str) -> TestServer {
        start_server_with(
            token,
            McpAccessMode::ReadWrite,
            Some(mock_renderer(b"SUP-DATA")),
            |_| {},
        )
        .await
    }

    fn sample_ass() -> String {
        "[Script Info]\nTitle: sample\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Microsoft YaHei,64,&H00FFFFFF&,&H00FFFFFF&,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,20,20,20,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hello\n".to_string()
    }

    fn large_ass(min_bytes: usize) -> String {
        let mut ass = sample_ass();
        let line = "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hello world\n";
        while ass.len() < min_bytes {
            ass.push_str(line);
        }
        ass
    }

    async fn json_body(response: reqwest::Response) -> Value {
        let text = response.text().await.expect("读取响应体失败");
        serde_json::from_str(&text)
            .unwrap_or_else(|err| panic!("响应不是合法 JSON：{err}; body={text}"))
    }

    async fn raw_request(addr: SocketAddr, request: &str, timeout: Duration) -> String {
        let mut stream = TcpStream::connect(addr)
            .await
            .expect("建立原始 TCP 连接失败");
        stream
            .write_all(request.as_bytes())
            .await
            .expect("写入原始 HTTP 请求失败");
        let mut response = Vec::new();
        let _ = tokio::time::timeout(timeout, stream.read_to_end(&mut response)).await;
        String::from_utf8_lossy(&response).into_owned()
    }

    fn assert_header_value(
        response_headers: &reqwest::header::HeaderMap,
        name: &str,
        expected: &str,
    ) {
        assert_eq!(
            response_headers
                .get(name)
                .and_then(|value| value.to_str().ok()),
            Some(expected),
            "header {name} mismatch"
        );
    }

    #[tokio::test]
    async fn health_and_method_contract() {
        let env = start_default_server(TEST_TOKEN).await;
        let addr = env.addr;

        let resp = env
            .client
            .get(env.url("/health"))
            .send()
            .await
            .expect("GET /health");
        assert_eq!(resp.status(), ClientStatus::OK);
        assert_header_value(resp.headers(), "content-type", "application/json");
        assert_header_value(resp.headers(), "cache-control", "no-store");
        let health = json_body(resp).await;
        assert_eq!(health["ok"], true);
        assert_eq!(health["service"], "subtitle-master");
        assert_eq!(health["version"], "1.0.0-test");
        assert_eq!(health["running"], true);

        let resp = env
            .client
            .get(env.url("/mcp"))
            .send()
            .await
            .expect("GET /mcp");
        assert_eq!(resp.status(), ClientStatus::METHOD_NOT_ALLOWED);
        assert_header_value(resp.headers(), "allow", "POST");
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(resp.text().await.unwrap(), "method not allowed");

        let resp = env
            .client
            .delete(env.url("/mcp"))
            .send()
            .await
            .expect("DELETE /mcp");
        assert_eq!(resp.status(), ClientStatus::METHOD_NOT_ALLOWED);
        assert_header_value(resp.headers(), "allow", "POST");
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(resp.text().await.unwrap(), "method not allowed");

        assert!(env.shutdown().await, "优雅停服应在超时前完成");
        let rebound = TcpListener::bind(addr).await;
        assert!(rebound.is_ok(), "停服后应释放原监听端口");
    }

    #[tokio::test]
    async fn auth_chain_and_security_headers_over_tcp() {
        let env = start_default_server(TEST_TOKEN).await;
        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;

        // 1) query 凭证 -> 400。
        let resp = env
            .client
            .post(format!("{}?token=abc", env.url("/mcp")))
            .header(header::CONTENT_TYPE.as_str(), "application/json")
            .header(header::ACCEPT.as_str(), "application/json")
            .header(
                header::AUTHORIZATION.as_str(),
                format!("Bearer {}", env.token),
            )
            .body(ping)
            .send()
            .await
            .expect("query 凭证请求");
        assert_eq!(resp.status(), ClientStatus::BAD_REQUEST);
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(resp.text().await.unwrap(), "bad request");

        // 2) 非法 Origin -> 403。
        let resp = env
            .post_mcp(ping, &[("origin", "https://evil.example")])
            .await;
        assert_eq!(resp.status(), ClientStatus::FORBIDDEN);
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(resp.text().await.unwrap(), "forbidden");

        // 3) 非法 Host -> 403。
        let resp = env.post_mcp(ping, &[("host", "evil.example:37421")]).await;
        assert_eq!(resp.status(), ClientStatus::FORBIDDEN);
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(resp.text().await.unwrap(), "forbidden");

        // 4) 缺少 Bearer -> 401 + WWW-Authenticate: Bearer。
        let resp = env
            .client
            .post(env.url("/mcp"))
            .header(header::CONTENT_TYPE.as_str(), "application/json")
            .header(header::ACCEPT.as_str(), "application/json")
            .body(ping)
            .send()
            .await
            .expect("无鉴权请求");
        assert_eq!(resp.status(), ClientStatus::UNAUTHORIZED);
        assert_header_value(resp.headers(), "www-authenticate", "Bearer");
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(resp.text().await.unwrap(), "unauthorized");

        // 错误 Token -> 401 且不回显。
        let wrong_token = "wrong-token-must-not-echo";
        let resp = env
            .post_mcp(ping, &[("authorization", &format!("Bearer {wrong_token}"))])
            .await;
        assert_eq!(resp.status(), ClientStatus::UNAUTHORIZED);
        assert_header_value(resp.headers(), "www-authenticate", "Bearer");
        assert_header_value(resp.headers(), "cache-control", "no-store");
        let body = resp.text().await.expect("读取 401 响应体失败");
        assert!(!body.contains(wrong_token));

        // 5) 非法 MCP-Protocol-Version -> 400；合法版本放行。
        let resp = env
            .post_mcp(ping, &[("mcp-protocol-version", "2024-11-05")])
            .await;
        assert_eq!(resp.status(), ClientStatus::BAD_REQUEST);
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(resp.text().await.unwrap(), "bad request");

        let resp = env
            .post_mcp(ping, &[("mcp-protocol-version", "2025-03-26")])
            .await;
        assert_eq!(resp.status(), ClientStatus::OK);
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(
            json_body(resp).await,
            json!({"jsonrpc": "2.0", "id": 1, "result": {}})
        );

        assert!(env.shutdown().await);
    }

    #[tokio::test]
    async fn content_type_and_accept_transport_guards() {
        let env = start_default_server(TEST_TOKEN).await;
        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;

        // 非法 Content-Type -> 415。
        let resp = env
            .client
            .post(env.url("/mcp"))
            .header(header::CONTENT_TYPE.as_str(), "text/plain")
            .header(header::ACCEPT.as_str(), "application/json")
            .header(
                header::AUTHORIZATION.as_str(),
                format!("Bearer {}", env.token),
            )
            .body(ping)
            .send()
            .await
            .expect("非法 Content-Type 请求");
        assert_eq!(resp.status(), ClientStatus::UNSUPPORTED_MEDIA_TYPE);
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(resp.text().await.unwrap(), "unsupported media type");

        // 缺少 Content-Type -> 415。
        let resp = env
            .client
            .post(env.url("/mcp"))
            .header(header::ACCEPT.as_str(), "application/json")
            .header(
                header::AUTHORIZATION.as_str(),
                format!("Bearer {}", env.token),
            )
            .body(ping)
            .send()
            .await
            .expect("缺少 Content-Type 请求");
        assert_eq!(resp.status(), ClientStatus::UNSUPPORTED_MEDIA_TYPE);
        assert_header_value(resp.headers(), "cache-control", "no-store");

        // 重复 Content-Type -> 415。
        let raw_duplicate = format!(
            "POST /mcp HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            env.addr,
            env.token,
            ping.len(),
            ping
        );
        let raw = raw_request(env.addr, &raw_duplicate, Duration::from_secs(2)).await;
        assert!(raw.starts_with("HTTP/1.1 415"), "raw response: {raw}");
        assert!(raw.to_ascii_lowercase().contains("cache-control: no-store"));
        assert!(raw.ends_with("unsupported media type"));

        // 非法 Accept -> 406。
        let resp = env
            .client
            .post(env.url("/mcp"))
            .header(header::CONTENT_TYPE.as_str(), "application/json")
            .header(header::ACCEPT.as_str(), "text/event-stream")
            .header(
                header::AUTHORIZATION.as_str(),
                format!("Bearer {}", env.token),
            )
            .body(ping)
            .send()
            .await
            .expect("非法 Accept 请求");
        assert_eq!(resp.status(), ClientStatus::NOT_ACCEPTABLE);
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(resp.text().await.unwrap(), "not acceptable");

        // 具体度更高的 application/json;q=0 覆盖 */*;q=1 -> 406。
        for accept in [
            "application/json;q=0, */*;q=1",
            "application/json;profile=example;q=1, */*;q=0",
        ] {
            let resp = env
                .client
                .post(env.url("/mcp"))
                .header(header::CONTENT_TYPE.as_str(), "application/json")
                .header(header::ACCEPT.as_str(), accept)
                .header(
                    header::AUTHORIZATION.as_str(),
                    format!("Bearer {}", env.token),
                )
                .body(ping)
                .send()
                .await
                .expect("Accept 拒绝请求");
            assert_eq!(
                resp.status(),
                ClientStatus::NOT_ACCEPTABLE,
                "accept={accept}"
            );
            assert_header_value(resp.headers(), "cache-control", "no-store");
        }

        // 带非 q 参数不匹配无参数响应，由 */*;q=1 决定 -> 200。
        let resp = env
            .client
            .post(env.url("/mcp"))
            .header(header::CONTENT_TYPE.as_str(), "application/json")
            .header(
                header::ACCEPT.as_str(),
                "application/json;profile=example;q=0, */*;q=1",
            )
            .header(
                header::AUTHORIZATION.as_str(),
                format!("Bearer {}", env.token),
            )
            .body(ping)
            .send()
            .await
            .expect("带 profile 参数 Accept q=0 请求");
        assert_eq!(resp.status(), ClientStatus::OK);

        // application/* 通配且 q>0 -> 200 application/json。
        let resp = env
            .client
            .post(env.url("/mcp"))
            .header(header::CONTENT_TYPE.as_str(), "application/json")
            .header(header::ACCEPT.as_str(), "application/*;q=0.5")
            .header(
                header::AUTHORIZATION.as_str(),
                format!("Bearer {}", env.token),
            )
            .body(ping)
            .send()
            .await
            .expect("application/* Accept 请求");
        assert_eq!(resp.status(), ClientStatus::OK);
        assert_header_value(resp.headers(), "content-type", "application/json");
        assert_header_value(resp.headers(), "cache-control", "no-store");

        // 严格 RFC 参数语法：畸形 Content-Type 参数不等请求体立即返回 415。
        let raw_bad_ct = format!(
            "POST /mcp HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json; not-a-parameter\r\nAccept: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n",
            env.addr, env.token
        );
        let raw = raw_request(env.addr, &raw_bad_ct, Duration::from_millis(500)).await;
        assert!(raw.starts_with("HTTP/1.1 415"), "raw response: {raw}");
        assert!(raw.to_ascii_lowercase().contains("cache-control: no-store"));
        assert!(raw.ends_with("unsupported media type"));

        // 严格 qvalue 语法与重复 q 拒绝：不等请求体立即返回 406。
        for bad_accept in [
            "application/json;q=1e-1",
            "application/json;q=0;q=1",
            "application/json;q=1.0000",
            "application/json;q=\"0.5\"",
        ] {
            let raw_bad_accept = format!(
                "POST /mcp HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nAccept: {bad_accept}\r\nContent-Length: 100\r\nConnection: close\r\n\r\n",
                env.addr, env.token
            );
            let raw = raw_request(env.addr, &raw_bad_accept, Duration::from_millis(500)).await;
            assert!(
                raw.starts_with("HTTP/1.1 406"),
                "bad_accept={bad_accept}; raw={raw}"
            );
            assert!(raw.to_ascii_lowercase().contains("cache-control: no-store"));
            assert!(raw.ends_with("not acceptable"));
        }

        // 合法带引号参数且包含分号/逗号的 Content-Type 与 Accept 仍正常放行。
        let resp = env
            .client
            .post(env.url("/mcp"))
            .header(
                header::CONTENT_TYPE.as_str(),
                r#"application/json; charset="utf-8"; note="a;b""#,
            )
            .header(
                header::ACCEPT.as_str(),
                r#"text/plain; note="x,y"; q=0.2, application/json;q=1.000"#,
            )
            .header(
                header::AUTHORIZATION.as_str(),
                format!("Bearer {}", env.token),
            )
            .body(ping)
            .send()
            .await
            .expect("合法带引号参数请求");
        assert_eq!(resp.status(), ClientStatus::OK);

        assert!(env.shutdown().await);
    }

    #[tokio::test]
    async fn body_limit_accepts_three_mib_ass_and_rejects_over_twelve_mib() {
        let env = start_read_write_server(TEST_TOKEN).await;

        // ~3 MiB 的 ASS（超过旧 OCR 2 MiB 限制，但低于 12 MiB 上限）应成功创建任务。
        let large_ass = large_ass(3 * 1024 * 1024);
        let payload = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "subtitle_pgs_create_job",
                "arguments": {
                    "assContent": large_ass,
                    "resolution": "1920x1080",
                    "fps": "23.976",
                    "engine": "mkvtool"
                }
            }
        }))
        .expect("序列化 3 MiB 请求失败");
        assert!(payload.len() > 2 * 1024 * 1024);
        assert!(payload.len() < MAX_MCP_BODY_BYTES);

        let resp = env.post_mcp(payload, &[]).await;
        assert_eq!(resp.status(), ClientStatus::OK);
        assert_header_value(resp.headers(), "cache-control", "no-store");
        let body = json_body(resp).await;
        assert!(
            body.get("error").is_none(),
            "3 MiB 请求不应返回协议错误：{body}"
        );
        assert_eq!(body["result"]["isError"], false);

        // 声明的 Content-Length 超过 12 MiB -> 快速 413。
        let oversized_len = MAX_MCP_BODY_BYTES + 1;
        let raw_oversized = format!(
            "POST /mcp HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {oversized_len}\r\nConnection: close\r\n\r\n",
            env.addr, env.token
        );
        let raw = raw_request(env.addr, &raw_oversized, Duration::from_secs(2)).await;
        assert!(
            raw.starts_with("HTTP/1.1 413 Payload Too Large"),
            "raw response: {raw}"
        );
        assert!(raw.to_ascii_lowercase().contains("cache-control: no-store"));
        assert!(raw.ends_with("payload too large"));

        // 无 Content-Length 的 chunked 请求在读取阶段触达 12 MiB 界限同样返回 413。
        let mut chunked_stream = TcpStream::connect(env.addr)
            .await
            .expect("建立 chunked 连接失败");
        let chunked_head = format!(
            "POST /mcp HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nAccept: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            env.addr, env.token
        );
        chunked_stream
            .write_all(chunked_head.as_bytes())
            .await
            .expect("写入 chunked 请求头失败");
        let (mut chunked_reader, mut chunked_writer) = chunked_stream.into_split();
        let writer_task = tokio::spawn(async move {
            let chunk_data = vec![b'a'; 8192];
            let mut written = 0usize;
            while written <= MAX_MCP_BODY_BYTES {
                if chunked_writer.write_all(b"2000\r\n").await.is_err()
                    || chunked_writer.write_all(&chunk_data).await.is_err()
                    || chunked_writer.write_all(b"\r\n").await.is_err()
                {
                    break;
                }
                written += chunk_data.len();
            }
            let _ = chunked_writer.shutdown().await;
        });
        let mut chunked_response = Vec::new();
        let _ = tokio::time::timeout(
            Duration::from_secs(5),
            chunked_reader.read_to_end(&mut chunked_response),
        )
        .await;
        writer_task.abort();
        let _ = writer_task.await;
        let chunked_text = String::from_utf8_lossy(&chunked_response);
        assert!(
            chunked_text.starts_with("HTTP/1.1 413 Payload Too Large"),
            "chunked response: {chunked_text}"
        );
        assert!(chunked_text
            .to_ascii_lowercase()
            .contains("cache-control: no-store"));
        assert!(chunked_text.ends_with("payload too large"));

        assert!(env.shutdown().await);
    }

    #[tokio::test]
    async fn versioned_batch_is_stateless_per_request() {
        let env = start_default_server(TEST_TOKEN).await;
        let batch = json!([
            {"jsonrpc": "2.0", "id": 21, "method": "ping"},
            {"jsonrpc": "2.0", "id": 22, "method": "tools/list"}
        ]);
        let batch_body = serde_json::to_vec(&batch).expect("序列化 batch 失败");

        // 2025-06-18 拒绝任何 JSON 数组 batch。
        let resp = env
            .post_mcp(
                batch_body.clone(),
                &[("mcp-protocol-version", "2025-06-18")],
            )
            .await;
        assert_eq!(resp.status(), ClientStatus::OK);
        let body = json_body(resp).await;
        assert_eq!(body["error"]["code"], -32600);
        assert!(body.get("result").is_none());

        // 2025-03-26 与缺省头均保留 batch 语义。
        for headers in [vec![("mcp-protocol-version", "2025-03-26")], vec![]] {
            let resp = env.post_mcp(batch_body.clone(), &headers).await;
            assert_eq!(resp.status(), ClientStatus::OK);
            let body = json_body(resp).await;
            let items = body.as_array().expect("batch 响应应为数组");
            assert_eq!(items.len(), 2);
            assert_eq!(items[0]["id"], 21);
            assert_eq!(items[0]["result"], json!({}));
            assert_eq!(items[1]["id"], 22);
            assert!(items[1]["result"]["tools"].is_array());
        }

        // 全通知 batch 在旧版与缺省头下返回 202 空体。
        let notifications = serde_json::to_vec(&json!([
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "method": "ping"}
        ]))
        .expect("序列化通知 batch 失败");
        for headers in [vec![("mcp-protocol-version", "2025-03-26")], vec![]] {
            let resp = env.post_mcp(notifications.clone(), &headers).await;
            assert_eq!(resp.status(), ClientStatus::ACCEPTED);
            assert_header_value(resp.headers(), "cache-control", "no-store");
            assert!(resp.bytes().await.expect("读取 202 响应体失败").is_empty());
        }

        assert!(env.shutdown().await);
    }

    #[tokio::test]
    async fn hot_token_rotation_and_permission_downgrade() {
        let old_token = "old-token-0123456789";
        let new_token = "new-token-0123456789";
        let env = start_read_write_server(old_token).await;

        let create_payload = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "subtitle_pgs_create_job",
                "arguments": {
                    "assContent": sample_ass(),
                    "resolution": "1920x1080",
                    "fps": "23.976",
                    "engine": "mkvtool"
                }
            }
        });
        let resp = env.post_json(create_payload.clone()).await;
        assert_eq!(resp.status(), ClientStatus::OK);
        let body = json_body(resp).await;
        assert_eq!(body["result"]["isError"], false);
        let jobs_after_first = env.ctx.mcp_ctx.pgs.job_count();
        assert_eq!(jobs_after_first, 1);

        // 热轮换 Token：旧 Token 立即 401，新 Token 立即 200，代次递增。
        let published = env
            .ctx
            .replace_auth(McpAuthSnapshot::new(
                new_token,
                McpAccessMode::ReadWrite,
                default_allowed_hosts(env.addr),
            ))
            .expect("轮换 Token");
        assert_eq!(published.generation, 2);
        assert_eq!(env.server.local_addr(), env.addr);

        let ping = json!({"jsonrpc": "2.0", "id": 2, "method": "ping"});
        let old_resp = env.post_json_with_token(old_token, ping.clone()).await;
        assert_eq!(old_resp.status(), ClientStatus::UNAUTHORIZED);
        assert_header_value(old_resp.headers(), "www-authenticate", "Bearer");
        assert_header_value(old_resp.headers(), "cache-control", "no-store");

        let new_resp = env.post_json_with_token(new_token, ping.clone()).await;
        assert_eq!(new_resp.status(), ClientStatus::OK);
        assert_eq!(
            json_body(new_resp).await,
            json!({"jsonrpc": "2.0", "id": 2, "result": {}})
        );

        // 同 Token 热降级为 ReadOnly：写入工具立即返回结构化 isError 且不入队新任务。
        let downgraded = env
            .ctx
            .replace_auth(McpAuthSnapshot::new(
                new_token,
                McpAccessMode::ReadOnly,
                default_allowed_hosts(env.addr),
            ))
            .expect("降级权限");
        assert_eq!(downgraded.generation, 3);

        let resp = env.post_json_with_token(new_token, create_payload).await;
        assert_eq!(resp.status(), ClientStatus::OK);
        let body = json_body(resp).await;
        assert_eq!(body["result"]["isError"], true);
        let text = body["result"]["content"][0]["text"].as_str().unwrap_or("");
        assert!(
            text.contains("只读") || text.contains("read-only"),
            "降级提示不应缺失：{body}"
        );
        assert_eq!(env.ctx.mcp_ctx.pgs.job_count(), jobs_after_first);

        assert!(env.shutdown().await);
    }

    #[tokio::test]
    async fn concurrency_cap_returns_503_with_retry_after() {
        let env = start_server_with(
            TEST_TOKEN,
            McpAccessMode::ReadOnly,
            Some(mock_renderer(b"SUP-DATA")),
            |ctx| {
                ctx.in_flight_permits = Arc::new(Semaphore::new(1));
                ctx.body_timeout = Duration::from_secs(3);
            },
        )
        .await;
        let first_body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let head = format!(
            "POST /mcp HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            env.addr,
            env.token,
            first_body.len()
        );
        let mut first = TcpStream::connect(env.addr)
            .await
            .expect("建立首个慢请求连接失败");
        first
            .write_all(head.as_bytes())
            .await
            .expect("写入首个请求头失败");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while env.ctx.in_flight_permits.available_permits() > 0 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "首个请求未占用在途并发额度"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        let resp = env
            .post_json(json!({"jsonrpc": "2.0", "id": 2, "method": "ping"}))
            .await;
        assert_eq!(resp.status(), ClientStatus::SERVICE_UNAVAILABLE);
        assert_header_value(resp.headers(), "retry-after", "1");
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(resp.text().await.unwrap(), "service unavailable");

        first
            .write_all(first_body.as_bytes())
            .await
            .expect("补全首个请求体失败");
        let mut response = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), first.read_to_end(&mut response))
            .await
            .expect("等待首个请求响应超时")
            .expect("读取首个请求响应失败");
        let text = String::from_utf8_lossy(&response);
        assert!(
            text.starts_with("HTTP/1.1 200 OK"),
            "first response: {text}"
        );
        assert!(text.contains("\"result\":{}"), "first response: {text}");

        assert!(env.shutdown().await);
    }

    #[tokio::test]
    async fn slowloris_body_timeout_returns_408() {
        let env = start_server_with(
            TEST_TOKEN,
            McpAccessMode::ReadOnly,
            Some(mock_renderer(b"SUP-DATA")),
            |ctx| {
                ctx.body_timeout = Duration::from_millis(120);
            },
        )
        .await;
        let partial = format!(
            "POST /mcp HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{{",
            env.addr, env.token
        );
        let raw = raw_request(env.addr, &partial, Duration::from_secs(2)).await;
        assert!(
            raw.starts_with("HTTP/1.1 408 Request Timeout"),
            "raw response: {raw}"
        );
        assert!(raw.to_ascii_lowercase().contains("cache-control: no-store"));
        assert!(raw.ends_with("request timeout"), "raw response: {raw}");

        assert!(env.shutdown().await);
    }

    #[tokio::test]
    async fn graceful_shutdown_drains_in_flight_request() {
        let env = start_read_write_server(TEST_TOKEN).await;
        let job = env
            .ctx
            .mcp_ctx
            .pgs
            .create_job(PgsJobInput {
                ass_content: sample_ass(),
                base_name: "DRAIN-TEST".to_string(),
                engine: PgsEngineId::Mkvtool,
                resolution: PgsResolution::P1920x1080,
                fps: PgsFps::F23_976,
                fallback_font: None,
            })
            .expect("创建测试任务失败");
        let job_id = job.id;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            if env
                .ctx
                .mcp_ctx
                .pgs
                .get_job(&job_id)
                .is_some_and(|snapshot| snapshot.status == PgsJobStatus::Done)
            {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "等待任务完成超时");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        let entered = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        {
            let entered = Arc::clone(&entered);
            let release = Arc::clone(&release);
            protocol::set_export_test_hooks(
                &job_id,
                protocol::ExportTestHooks {
                    after_commit_approved: Some(Arc::new(move |_| {
                        entered.store(true, Ordering::SeqCst);
                        let deadline = std::time::Instant::now() + Duration::from_secs(5);
                        while !release.load(Ordering::SeqCst)
                            && std::time::Instant::now() < deadline
                        {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                    })),
                    ..Default::default()
                },
            );
        }

        let TestServer {
            server,
            ctx,
            client,
            base_url,
            token,
            _dir,
            ..
        } = env;
        let request_client = client.clone();
        let request_url = format!("{base_url}/mcp");
        let request_body = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {
                "name": "subtitle_pgs_save_job_sup",
                "arguments": {"id": job_id, "fileName": "drain-test.sup"}
            }
        }))
        .expect("序列化导出请求失败");
        let request_task = tokio::spawn(async move {
            request_client
                .post(&request_url)
                .header(header::CONTENT_TYPE.as_str(), "application/json")
                .header(header::ACCEPT.as_str(), "application/json")
                .header(header::AUTHORIZATION.as_str(), format!("Bearer {token}"))
                .body(request_body)
                .send()
                .await
                .expect("发送导出请求失败")
        });

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while !entered.load(Ordering::SeqCst) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "导出请求未进入提交钩子"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        let shutdown_task =
            tokio::spawn(async move { server.shutdown_and_wait(Duration::from_secs(3)).await });
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while ctx.is_accepting() {
            assert!(tokio::time::Instant::now() < deadline, "停服信号未停止接纳");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(
            !shutdown_task.is_finished(),
            "停服应等待在途请求完成后才返回"
        );

        release.store(true, Ordering::SeqCst);
        let response = request_task.await.expect("导出请求任务 panic");
        assert_eq!(response.status(), ClientStatus::OK);
        let body = json_body(response).await;
        assert_eq!(
            body["result"]["isError"], false,
            "在途导出应正常完成：{body}"
        );
        let drained = shutdown_task.await.expect("停服任务 panic");
        assert!(drained, "在途请求完成后应优雅排空并返回 true");

        protocol::clear_export_test_hooks(&job_id);
        drop(_dir);
    }

    #[tokio::test]
    async fn drop_stops_accepting_and_cancels_in_flight_work() {
        let env = start_server_with(
            TEST_TOKEN,
            McpAccessMode::ReadOnly,
            Some(mock_renderer(b"SUP-DATA")),
            |ctx| {
                ctx.body_timeout = Duration::from_secs(5);
            },
        )
        .await;
        let ctx = Arc::clone(&env.ctx);
        let addr = env.addr;
        let TestServer {
            server,
            client,
            _dir,
            ..
        } = env;

        let partial = format!(
            "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: 100\r\n\r\n{{"
        );
        let mut stream = TcpStream::connect(addr).await.expect("建立慢请求连接失败");
        stream
            .write_all(partial.as_bytes())
            .await
            .expect("写入慢请求失败");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while ctx.in_flight_permits.available_permits() == DEFAULT_MAX_CONCURRENT_REQUESTS {
            assert!(
                tokio::time::Instant::now() < deadline,
                "慢请求未进入在途处理"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        drop(server);
        assert!(!ctx.is_accepting(), "Drop 后必须停止接纳");
        assert!(ctx.root_cancel.is_cancelled(), "Drop 后必须取消根取消源");
        drop(stream);
        drop(client);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            if TcpStream::connect(addr).await.is_err() {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "Drop 后监听端口仍未释放"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        drop(_dir);
    }

    #[tokio::test]
    async fn connection_cap_rejects_excess_connections_with_503() {
        let env = start_server_with(
            TEST_TOKEN,
            McpAccessMode::ReadOnly,
            Some(mock_renderer(b"SUP-DATA")),
            |ctx| {
                ctx.max_connections = 1;
            },
        )
        .await;
        let mut first = TcpStream::connect(env.addr)
            .await
            .expect("建立首个连接失败");
        let health_request = format!(
            "GET /health HTTP/1.1\r\nHost: {}\r\nConnection: keep-alive\r\n\r\n",
            env.addr
        );
        first
            .write_all(health_request.as_bytes())
            .await
            .expect("写入健康检查请求失败");
        let mut first_buf = vec![0u8; 4096];
        let read = tokio::time::timeout(Duration::from_secs(2), first.read(&mut first_buf))
            .await
            .expect("读取健康检查响应超时")
            .expect("读取健康检查响应失败");
        let first_text = String::from_utf8_lossy(&first_buf[..read]);
        assert!(
            first_text.starts_with("HTTP/1.1 200 OK"),
            "first response: {first_text}"
        );

        let mut second = TcpStream::connect(env.addr)
            .await
            .expect("建立超限连接失败");
        let mut second_buf = Vec::new();
        let _ =
            tokio::time::timeout(Duration::from_secs(2), second.read_to_end(&mut second_buf)).await;
        let second_text = String::from_utf8_lossy(&second_buf);
        assert!(
            second_text.starts_with("HTTP/1.1 503 Service Unavailable"),
            "second response: {second_text}"
        );
        assert!(
            second_text.to_ascii_lowercase().contains("retry-after: 1"),
            "second response: {second_text}"
        );
        assert!(
            second_text
                .to_ascii_lowercase()
                .contains("cache-control: no-store"),
            "second response: {second_text}"
        );
        assert!(second_text.ends_with("service unavailable"));

        drop(first);
        drop(second);
        assert!(env.shutdown().await);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_replace_auth_serializes_generation_order() {
        let env = start_default_server(TEST_TOKEN).await;
        let ctx = Arc::clone(&env.ctx);
        let hosts = default_allowed_hosts(env.addr);
        let mut tasks = Vec::new();
        for index in 0..8u8 {
            let ctx = Arc::clone(&ctx);
            let hosts = hosts.clone();
            tasks.push(tokio::spawn(async move {
                let token = format!("rotated-token-{index}-0123456789");
                let published = ctx
                    .replace_auth(McpAuthSnapshot::new(
                        token.clone(),
                        McpAccessMode::ReadOnly,
                        hosts,
                    ))
                    .expect("并发轮换 Token");
                (published.generation, token)
            }));
        }

        let mut results = Vec::new();
        for task in tasks {
            results.push(task.await.expect("轮换任务 panic"));
        }
        results.sort_by_key(|(generation, _)| *generation);
        let generations: Vec<u64> = results.iter().map(|(generation, _)| *generation).collect();
        assert_eq!(generations, (2..=9).collect::<Vec<_>>());
        let latest_token = results
            .last()
            .map(|(_, token)| token.clone())
            .expect("至少有一次轮换");
        let oldest_token = results
            .first()
            .map(|(_, token)| token.clone())
            .expect("至少有一次轮换");
        assert_eq!(ctx.current_auth().generation, 9);
        assert_eq!(ctx.current_auth().token, latest_token);

        let ping = json!({"jsonrpc": "2.0", "id": 1, "method": "ping"});
        let latest_resp = env.post_json_with_token(&latest_token, ping.clone()).await;
        assert_eq!(latest_resp.status(), ClientStatus::OK);
        let oldest_resp = env.post_json_with_token(&oldest_token, ping).await;
        assert_eq!(oldest_resp.status(), ClientStatus::UNAUTHORIZED);
        assert_header_value(oldest_resp.headers(), "www-authenticate", "Bearer");

        assert!(env.shutdown().await);
    }

    #[tokio::test]
    async fn connection_deadlines() {
        // 1) 单连接额度下：即使持续慢速滴流发送未完成请求头，绝对 header_read_timeout
        //    到期后也必须关闭连接并释放额度，随后正常 /health 返回 200。
        let env = start_server_with(
            TEST_TOKEN,
            McpAccessMode::ReadOnly,
            Some(mock_renderer(b"SUP-DATA")),
            |ctx| {
                ctx.max_connections = 1;
                ctx.header_read_timeout = Duration::from_millis(120);
                ctx.connection_idle_timeout = Duration::from_secs(5);
            },
        )
        .await;

        let mut slow_head = TcpStream::connect(env.addr)
            .await
            .expect("建立慢速请求头连接失败");
        slow_head
            .write_all(b"GET /health HTTP/1.1\r\n")
            .await
            .expect("写入首行失败");
        for _ in 0..8 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            if slow_head.write_all(b"X-Pad: a\r\n").await.is_err() {
                break;
            }
        }
        let mut sink = Vec::new();
        let read_res =
            tokio::time::timeout(Duration::from_secs(2), slow_head.read_to_end(&mut sink)).await;
        assert!(read_res.is_ok(), "慢速请求头连接应在绝对超时后被服务端关闭");

        let resp = env
            .client
            .get(env.url("/health"))
            .send()
            .await
            .expect("释放额度后的 /health 请求失败");
        assert_eq!(resp.status(), ClientStatus::OK);
        assert!(env.shutdown().await);

        // 2) 单连接额度下：keep-alive 连接完成一次 /health 后保持空闲，
        //    超过 connection_idle_timeout 后必须关闭连接并释放额度，随后正常 /health 返回 200。
        let env = start_server_with(
            TEST_TOKEN,
            McpAccessMode::ReadOnly,
            Some(mock_renderer(b"SUP-DATA")),
            |ctx| {
                ctx.max_connections = 1;
                ctx.header_read_timeout = Duration::from_secs(5);
                ctx.connection_idle_timeout = Duration::from_millis(120);
            },
        )
        .await;

        let mut idle_conn = TcpStream::connect(env.addr)
            .await
            .expect("建立 keep-alive 空闲连接失败");
        let health_req = format!(
            "GET /health HTTP/1.1\r\nHost: {}\r\nConnection: keep-alive\r\n\r\n",
            env.addr
        );
        idle_conn
            .write_all(health_req.as_bytes())
            .await
            .expect("写入 /health 请求失败");
        let mut buf = vec![0u8; 4096];
        let n = tokio::time::timeout(Duration::from_secs(2), idle_conn.read(&mut buf))
            .await
            .expect("读取首次 /health 响应超时")
            .expect("读取首次 /health 响应失败");
        let first_text = String::from_utf8_lossy(&buf[..n]);
        assert!(
            first_text.starts_with("HTTP/1.1 200 OK"),
            "unexpected /health response: {first_text}"
        );

        // 保持 idle_conn 不关闭，等待服务端按 connection_idle_timeout 主动关闭。
        let mut rest = Vec::new();
        let eof_res =
            tokio::time::timeout(Duration::from_secs(2), idle_conn.read_to_end(&mut rest)).await;
        assert!(
            eof_res.is_ok(),
            "keep-alive 空闲连接应在 connection_idle_timeout 后被关闭"
        );

        let resp = env
            .client
            .get(env.url("/health"))
            .send()
            .await
            .expect("空闲回收后的 /health 请求失败");
        assert_eq!(resp.status(), ClientStatus::OK);
        assert!(env.shutdown().await);

        // 3) 单连接额度下（header_read_timeout=120ms, connection_idle_timeout=5s）：
        //    a) 真正空闲的 keep-alive 连接在 220ms (> 120ms) 后仍可继续服务（使用 connection_idle_timeout）；
        //    b) 同一次 TCP write 中携带完整 /health + 未完成第 2 请求头时，第 1 个 200 返回后，
        //       必须在 header_read_timeout（远小于 5s）内关闭连接并归还额度。
        let env = start_server_with(
            TEST_TOKEN,
            McpAccessMode::ReadOnly,
            Some(mock_renderer(b"SUP-DATA")),
            |ctx| {
                ctx.max_connections = 1;
                ctx.header_read_timeout = Duration::from_millis(120);
                ctx.connection_idle_timeout = Duration::from_secs(5);
            },
        )
        .await;

        let mut idle_ok_conn = TcpStream::connect(env.addr)
            .await
            .expect("建立 keep-alive 空闲对比连接失败");
        let health_req = format!(
            "GET /health HTTP/1.1\r\nHost: {}\r\nConnection: keep-alive\r\n\r\n",
            env.addr
        );
        idle_ok_conn
            .write_all(health_req.as_bytes())
            .await
            .expect("写入第 1 次 /health 请求失败");
        let mut buf = vec![0u8; 4096];
        let n = tokio::time::timeout(Duration::from_secs(2), idle_ok_conn.read(&mut buf))
            .await
            .expect("读取第 1 次 /health 响应超时")
            .expect("读取第 1 次 /health 响应失败");
        assert!(String::from_utf8_lossy(&buf[..n]).starts_with("HTTP/1.1 200 OK"));
        // 空闲 220ms（大于 header_read_timeout=120ms，但远小于 connection_idle_timeout=5s），连接仍应可用。
        tokio::time::sleep(Duration::from_millis(220)).await;
        let close_req = format!(
            "GET /health HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            env.addr
        );
        idle_ok_conn
            .write_all(close_req.as_bytes())
            .await
            .expect("空闲 220ms 后写入第 2 次 /health 失败");
        let mut second_resp = Vec::new();
        tokio::time::timeout(
            Duration::from_secs(2),
            idle_ok_conn.read_to_end(&mut second_resp),
        )
        .await
        .expect("空闲 220ms 后读取第 2 次 /health 超时")
        .expect("空闲 220ms 后读取第 2 次 /health 失败");
        assert!(String::from_utf8_lossy(&second_resp).starts_with("HTTP/1.1 200 OK"));
        drop(idle_ok_conn);

        // 3b) 同一次 write 写入完整 GET /health + 未完成第 2 请求头（不滴流）。
        let mut pipelined_conn = TcpStream::connect(env.addr)
            .await
            .expect("建立 pipelined 测试连接失败");
        let pipelined_payload = format!(
            "GET /health HTTP/1.1\r\nHost: {}\r\nConnection: keep-alive\r\n\r\nGET /health HTTP/1.1\r\nHost: {}",
            env.addr, env.addr
        );
        let started_pipelined = tokio::time::Instant::now();
        pipelined_conn
            .write_all(pipelined_payload.as_bytes())
            .await
            .expect("写入 pipelined 请求失败");
        let mut resp_bytes = Vec::new();
        let closed_res = tokio::time::timeout(
            Duration::from_millis(1200),
            pipelined_conn.read_to_end(&mut resp_bytes),
        )
        .await;
        assert!(
            closed_res.is_ok(),
            "pipelined 未完成第 2 请求头必须在 header_read_timeout 内关闭连接（远小于 5s idle 超时），已收到字节={}，内容={:?}",
            resp_bytes.len(),
            String::from_utf8_lossy(&resp_bytes)
        );
        assert!(
            started_pipelined.elapsed() < Duration::from_secs(1),
            "关闭耗时过长：{:?}",
            started_pipelined.elapsed()
        );
        let first_resp_text = String::from_utf8_lossy(&resp_bytes);
        assert!(
            first_resp_text.starts_with("HTTP/1.1 200 OK"),
            "第 1 个 pipelined 请求应先返回 200：{first_resp_text}"
        );
        let close_health = format!(
            "GET /health HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            env.addr
        );
        let after_3b = raw_request(env.addr, &close_health, Duration::from_secs(2)).await;
        assert!(
            after_3b.starts_with("HTTP/1.1 200 OK"),
            "pipelined 关闭释放额度后的 /health 请求失败：{after_3b}"
        );

        // 3c) 同一次 write 写入完整 GET /health + 未完成第 2 请求头，并持续间歇滴流字节：
        //     绝不能推迟绝对 header_read_timeout（必须在 120ms 附近关闭，远小于 5s）。
        let mut trickle_pipelined = TcpStream::connect(env.addr)
            .await
            .expect("建立 pipelined 滴流连接失败");
        trickle_pipelined
            .write_all(pipelined_payload.as_bytes())
            .await
            .expect("写入 pipelined 滴流初始负载失败");
        let trickle_started = tokio::time::Instant::now();
        for _ in 0..8 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            if trickle_pipelined.write_all(b"\r\nX-Pad: a").await.is_err() {
                break;
            }
        }
        let mut trickle_bytes = Vec::new();
        let trickle_closed = tokio::time::timeout(
            Duration::from_millis(1200),
            trickle_pipelined.read_to_end(&mut trickle_bytes),
        )
        .await;
        assert!(
            trickle_closed.is_ok(),
            "pipelined 第 2 请求头即使持续滴流也必须在绝对 header_read_timeout 内关闭"
        );
        assert!(
            trickle_started.elapsed() < Duration::from_secs(1),
            "滴流关闭耗时过长：{:?}",
            trickle_started.elapsed()
        );
        assert!(
            String::from_utf8_lossy(&trickle_bytes).starts_with("HTTP/1.1 200 OK"),
            "滴流测试中第 1 个请求应返回 200"
        );
        let after_3c = raw_request(env.addr, &close_health, Duration::from_secs(2)).await;
        assert!(
            after_3c.starts_with("HTTP/1.1 200 OK"),
            "pipelined 滴流释放额度后的 /health 请求失败：{after_3c}"
        );

        // 3d) POST /mcp 带 Content-Length 请求体读取阶段，最后一段请求体与未完成第 2 请求头
        //     在同一次 TCP write 中送达：第 1 个 POST 必须正常返回 200，连接必须在 header_read_timeout
        //     内关闭（远小于 5s idle 超时），后续 /health 获准返回 200；且对第 2 请求头持续滴流也不得推迟截止时间。
        let ping_body = r#"{"jsonrpc":"2.0","id":77,"method":"ping"}"#;
        let split_at = ping_body.len() / 2;
        let (body_part1, body_part2) = ping_body.split_at(split_at);
        let post_head_and_part1 = format!(
            "POST /mcp HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{}",
            env.addr,
            env.token,
            ping_body.len(),
            body_part1
        );

        let mut post_pipe = TcpStream::connect(env.addr)
            .await
            .expect("建立 POST body+pipelined 测试连接失败");
        post_pipe
            .write_all(post_head_and_part1.as_bytes())
            .await
            .expect("写入 POST 头与前半请求体失败");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while env.ctx.in_flight_permits.available_permits() == DEFAULT_MAX_CONCURRENT_REQUESTS {
            assert!(
                tokio::time::Instant::now() < deadline,
                "POST /mcp 请求未进入 body 读取阶段"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        let part2_and_pipe_head =
            format!("{}GET /health HTTP/1.1\r\nHost: {}", body_part2, env.addr);
        let post_pipe_started = tokio::time::Instant::now();
        post_pipe
            .write_all(part2_and_pipe_head.as_bytes())
            .await
            .expect("写入 POST 尾段体与 pipelined 第 2 请求头失败");
        let mut post_pipe_bytes = Vec::new();
        let post_pipe_closed = tokio::time::timeout(
            Duration::from_millis(1200),
            post_pipe.read_to_end(&mut post_pipe_bytes),
        )
        .await;
        assert!(
            post_pipe_closed.is_ok(),
            "POST 请求体末尾携带 pipelined 未完成第 2 请求头时必须在 header_read_timeout 内关闭（远小于 5s idle 超时）"
        );
        assert!(
            post_pipe_started.elapsed() < Duration::from_secs(1),
            "POST pipelined 关闭耗时过长：{:?}",
            post_pipe_started.elapsed()
        );
        let post_pipe_text = String::from_utf8_lossy(&post_pipe_bytes);
        assert!(
            post_pipe_text.starts_with("HTTP/1.1 200 OK") && post_pipe_text.contains("\"id\":77"),
            "第 1 个 POST /mcp 响应应正常返回 200：{post_pipe_text}"
        );
        let after_3d = raw_request(env.addr, &close_health, Duration::from_secs(2)).await;
        assert!(
            after_3d.starts_with("HTTP/1.1 200 OK"),
            "POST pipelined 释放额度后的 /health 请求失败：{after_3d}"
        );

        // 3e) 同一 POST body-reading + pipelined 场景下持续滴流第 2 请求头，不得推迟绝对截止时间。
        let mut post_trickle = TcpStream::connect(env.addr)
            .await
            .expect("建立 POST body+pipelined 滴流连接失败");
        post_trickle
            .write_all(post_head_and_part1.as_bytes())
            .await
            .expect("写入 POST 头与前半请求体失败");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while env.ctx.in_flight_permits.available_permits() == DEFAULT_MAX_CONCURRENT_REQUESTS {
            assert!(
                tokio::time::Instant::now() < deadline,
                "POST /mcp 滴流场景未进入 body 读取阶段"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let post_trickle_started = tokio::time::Instant::now();
        post_trickle
            .write_all(part2_and_pipe_head.as_bytes())
            .await
            .expect("写入 POST 尾段体与 pipelined 第 2 请求头失败");
        for _ in 0..8 {
            tokio::time::sleep(Duration::from_millis(25)).await;
            if post_trickle.write_all(b"\r\nX-Pad: a").await.is_err() {
                break;
            }
        }
        let mut post_trickle_bytes = Vec::new();
        let post_trickle_closed = tokio::time::timeout(
            Duration::from_millis(1200),
            post_trickle.read_to_end(&mut post_trickle_bytes),
        )
        .await;
        assert!(
            post_trickle_closed.is_ok(),
            "POST 尾段携带 pipelined 第 2 请求头即使持续滴流也必须在绝对 header_read_timeout 内关闭"
        );
        assert!(
            post_trickle_started.elapsed() < Duration::from_secs(1),
            "POST pipelined 滴流关闭耗时过长：{:?}",
            post_trickle_started.elapsed()
        );
        let post_trickle_text = String::from_utf8_lossy(&post_trickle_bytes);
        assert!(
            post_trickle_text.starts_with("HTTP/1.1 200 OK")
                && post_trickle_text.contains("\"id\":77"),
            "POST 滴流测试中第 1 个 POST /mcp 响应应正常返回 200：{post_trickle_text}"
        );
        let after_3e = raw_request(env.addr, &close_health, Duration::from_secs(2)).await;
        assert!(
            after_3e.starts_with("HTTP/1.1 200 OK"),
            "POST pipelined 滴流释放额度后的 /health 请求失败：{after_3e}"
        );

        // 3f) 裸 LF（\n\n）结束的 POST /mcp 请求头 + 前半请求体同包送达，随后送达后半请求体 +
        //     未完成第 2 请求头：同样必须准确截断并触发 header_read_timeout（远小于 5s idle 超时）。
        let lf_head_and_part1 = format!(
            "POST /mcp HTTP/1.1\nHost: {}\nAuthorization: Bearer {}\nContent-Type: application/json\nAccept: application/json\nContent-Length: {}\nConnection: keep-alive\n\n{}",
            env.addr,
            env.token,
            ping_body.len(),
            body_part1
        );
        let mut lf_post_pipe = TcpStream::connect(env.addr)
            .await
            .expect("建立 LF POST body+pipelined 测试连接失败");
        lf_post_pipe
            .write_all(lf_head_and_part1.as_bytes())
            .await
            .expect("写入 LF POST 头与前半请求体失败");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while env.ctx.in_flight_permits.available_permits() == DEFAULT_MAX_CONCURRENT_REQUESTS {
            assert!(
                tokio::time::Instant::now() < deadline,
                "LF POST /mcp 请求未进入 body 读取阶段"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let lf_part2_and_pipe = format!("{}GET /health HTTP/1.1\nHost: {}", body_part2, env.addr);
        let lf_started = tokio::time::Instant::now();
        lf_post_pipe
            .write_all(lf_part2_and_pipe.as_bytes())
            .await
            .expect("写入 LF POST 尾段体与 pipelined 第 2 请求头失败");
        let mut lf_bytes = Vec::new();
        let lf_closed = tokio::time::timeout(
            Duration::from_millis(1200),
            lf_post_pipe.read_to_end(&mut lf_bytes),
        )
        .await;
        assert!(
            lf_closed.is_ok(),
            "LF POST 请求体末尾携带 pipelined 未完成第 2 请求头时必须在 header_read_timeout 内关闭（远小于 5s idle 超时）"
        );
        assert!(
            lf_started.elapsed() < Duration::from_secs(1),
            "LF POST pipelined 关闭耗时过长：{:?}",
            lf_started.elapsed()
        );
        let lf_text = String::from_utf8_lossy(&lf_bytes);
        assert!(
            lf_text.starts_with("HTTP/1.1 200 OK") && lf_text.contains("\"id\":77"),
            "LF POST /mcp 响应应正常返回 200：{lf_text}"
        );
        let after_3f = raw_request(env.addr, &close_health, Duration::from_secs(2)).await;
        assert!(
            after_3f.starts_with("HTTP/1.1 200 OK"),
            "LF POST pipelined 释放额度后的 /health 请求失败：{after_3f}"
        );

        assert!(env.shutdown().await);
    }

    #[tokio::test]
    async fn shutdown_lifecycle() {
        // 1) 通过同步延后点让 server_task 在超时后的 50ms 宽限窗内自然退出：
        //    shutdown_and_wait 必须返回 false 且绝不能二次 poll JoinHandle panic。
        let env = start_server_with(
            TEST_TOKEN,
            McpAccessMode::ReadOnly,
            Some(mock_renderer(b"SUP-DATA")),
            |ctx| {
                ctx.body_timeout = Duration::from_secs(5);
                ctx.post_cancel_shutdown_delay = Some(Duration::from_millis(15));
            },
        )
        .await;
        let TestServer {
            server,
            ctx,
            addr,
            client,
            _dir,
            ..
        } = env;
        let partial = format!(
            "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: 100\r\n\r\n{{"
        );
        let mut held_stream = TcpStream::connect(addr).await.expect("建立慢体连接失败");
        held_stream
            .write_all(partial.as_bytes())
            .await
            .expect("写入慢体请求头失败");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while ctx.in_flight_permits.available_permits() == DEFAULT_MAX_CONCURRENT_REQUESTS {
            assert!(tokio::time::Instant::now() < deadline, "请求未进入在途处理");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let drained = server.shutdown_and_wait(Duration::from_millis(40)).await;
        assert!(!drained, "超时停服应返回 false 且不 panic");
        assert_eq!(
            ctx.in_flight_permits.available_permits(),
            DEFAULT_MAX_CONCURRENT_REQUESTS
        );
        drop(held_stream);
        drop(client);
        drop(_dir);

        // 2a) 客户端不先关闭连接，服务端卡在读取 body 时触发超时停服：
        //     必须主动断开客户端连接、归还在途额度且拒绝新连接。
        let env = start_server_with(
            TEST_TOKEN,
            McpAccessMode::ReadOnly,
            Some(mock_renderer(b"SUP-DATA")),
            |ctx| {
                ctx.body_timeout = Duration::from_secs(5);
            },
        )
        .await;
        let TestServer {
            server,
            ctx,
            addr,
            client,
            _dir,
            ..
        } = env;
        let partial = format!(
            "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: 100\r\n\r\n{{"
        );
        let mut client_hold = TcpStream::connect(addr).await.expect("建立连接失败");
        client_hold
            .write_all(partial.as_bytes())
            .await
            .expect("写入请求头失败");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while ctx.in_flight_permits.available_permits() == DEFAULT_MAX_CONCURRENT_REQUESTS {
            assert!(tokio::time::Instant::now() < deadline);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        let drained = server.shutdown_and_wait(Duration::from_millis(40)).await;
        assert!(!drained);
        assert_eq!(
            ctx.in_flight_permits.available_permits(),
            DEFAULT_MAX_CONCURRENT_REQUESTS,
            "超时停服后必须归还在途额度"
        );
        let mut buf = Vec::new();
        let closed_by_server =
            tokio::time::timeout(Duration::from_secs(2), client_hold.read_to_end(&mut buf)).await;
        assert!(
            closed_by_server.is_ok(),
            "服务端超时停服后应主动关闭客户端连接"
        );
        assert!(
            TcpStream::connect(addr).await.is_err(),
            "停服后监听端口必须拒绝新连接"
        );
        drop(client_hold);
        drop(client);
        drop(_dir);

        // 2b) 客户端不先关闭连接，服务端卡在读取 body 时直接 Drop：
        //     必须主动关闭客户端连接、归还在途额度且监听端口拒绝新连接。
        let env = start_server_with(
            TEST_TOKEN,
            McpAccessMode::ReadOnly,
            Some(mock_renderer(b"SUP-DATA")),
            |ctx| {
                ctx.body_timeout = Duration::from_secs(5);
            },
        )
        .await;
        let TestServer {
            server,
            ctx,
            addr,
            client,
            _dir,
            ..
        } = env;
        let partial = format!(
            "POST /mcp HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: 100\r\n\r\n{{"
        );
        let mut client_hold = TcpStream::connect(addr).await.expect("建立连接失败");
        client_hold
            .write_all(partial.as_bytes())
            .await
            .expect("写入请求头失败");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while ctx.in_flight_permits.available_permits() == DEFAULT_MAX_CONCURRENT_REQUESTS {
            assert!(tokio::time::Instant::now() < deadline);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        drop(server);
        assert!(!ctx.is_accepting());
        assert!(ctx.root_cancel.is_cancelled());

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while ctx.in_flight_permits.available_permits() < DEFAULT_MAX_CONCURRENT_REQUESTS {
            assert!(
                tokio::time::Instant::now() < deadline,
                "Drop 后必须归还在途额度"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let mut buf = Vec::new();
        let closed_by_server =
            tokio::time::timeout(Duration::from_secs(2), client_hold.read_to_end(&mut buf)).await;
        assert!(
            closed_by_server.is_ok(),
            "Drop 后服务端应主动关闭客户端连接"
        );
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            if TcpStream::connect(addr).await.is_err() {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "Drop 后监听端口必须拒绝新连接"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        drop(client_hold);
        drop(client);
        drop(_dir);

        // 3) 多线程竞态与清理验证：
        //    a) 强制被 spawn 任务在登记 insert 完成前就执行结束并触发 TaskMapGuard::drop，
        //       验证持锁串行化后 handles 在收割后为空且无泄漏；
        //    b) 任务在首次 poll 前即被 abort 时，reap_finished_tracked_tasks 也能清理干净；
        //    c) 运行期反复短连接请求后空闲时，worker_handle_count() 归零。
        let mt_result = std::thread::spawn(|| {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(4)
                .enable_all()
                .build()
                .expect("创建多线程测试运行时失败");
            rt.block_on(async {
                let handles: Arc<Mutex<HashMap<u64, AbortHandle>>> =
                    Arc::new(Mutex::new(HashMap::new()));
                let mut tasks: JoinSet<u64> = JoinSet::new();
                let next_id = AtomicU64::new(1);

                for _ in 0..8 {
                    let done_signal = Arc::new(AtomicBool::new(false));
                    let done_signal_task = Arc::clone(&done_signal);
                    spawn_tracked_task_with_hook(
                        &mut tasks,
                        &next_id,
                        &handles,
                        async move {
                            done_signal_task.store(true, Ordering::SeqCst);
                        },
                        Some(|| {
                            // 在 insert 之前持锁短暂等待，让工作线程先行完成 fut 并阻塞在 TaskMapGuard::drop。
                            let deadline = std::time::Instant::now() + Duration::from_millis(200);
                            while !done_signal.load(Ordering::SeqCst)
                                && std::time::Instant::now() < deadline
                            {
                                std::thread::sleep(Duration::from_millis(1));
                            }
                            std::thread::sleep(Duration::from_millis(5));
                        }),
                    );
                }
                drain_tracked_tasks(&mut tasks, &handles).await;
                assert!(
                    handles.lock().unwrap().is_empty(),
                    "多线程早退竞态后 worker_handles 必须为空"
                );

                // 验证尚未 poll 即被 abort 的任务也能被收割清理。
                let aborted_before_poll = Arc::new(AtomicBool::new(false));
                let flag = Arc::clone(&aborted_before_poll);
                spawn_tracked_task(&mut tasks, &next_id, &handles, async move {
                    flag.store(true, Ordering::SeqCst);
                });
                for (_, h) in handles.lock().unwrap().iter() {
                    h.abort();
                }
                drain_tracked_tasks(&mut tasks, &handles).await;
                assert!(
                    handles.lock().unwrap().is_empty(),
                    "abort-before-first-poll 后 worker_handles 必须为空"
                );

                // 真实短连接负载下空闲归零。
                let env = start_default_server(TEST_TOKEN).await;
                for _ in 0..20 {
                    let mut conn = TcpStream::connect(env.addr).await.expect("短连接建立失败");
                    let req = format!(
                        "GET /health HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
                        env.addr
                    );
                    conn.write_all(req.as_bytes()).await.expect("写入请求失败");
                    let mut resp = Vec::new();
                    let _ =
                        tokio::time::timeout(Duration::from_secs(2), conn.read_to_end(&mut resp))
                            .await;
                }
                // 再触发一次空闲连接唤醒 accept 循环收割并等待归零。
                let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
                while env.server.worker_handle_count() > 0 {
                    assert!(
                        tokio::time::Instant::now() < deadline,
                        "短连接空闲后 worker_handles 未归零：{}",
                        env.server.worker_handle_count()
                    );
                    let _ = env.client.get(env.url("/health")).send().await;
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                assert_eq!(env.server.worker_handle_count(), 0);
                assert!(env.shutdown().await);
            });
        })
        .join();
        assert!(mt_result.is_ok(), "多线程测试线程 panic: {:?}", mt_result);
    }

    #[tokio::test]
    async fn dispatch_auth_consistency() {
        let old_token = "old-consistency-token-0123456789";
        let new_token = "new-consistency-token-0123456789";

        // 1) 在分发边界复核前仅轮换 Token：已通过初始鉴权的请求必须返回 401 + WWW-Authenticate: Bearer，
        //    且绝不进入协议分发。
        type OnceHookSlot = Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>;
        let hook_slot: OnceHookSlot = Arc::new(Mutex::new(None));
        let hook_slot_for_ctx = Arc::clone(&hook_slot);
        let env = start_server_with(
            old_token,
            McpAccessMode::ReadWrite,
            Some(mock_renderer(b"SUP-DATA")),
            move |ctx| {
                ctx.before_dispatch_admission_hook = Some(Arc::new(move || {
                    if let Some(action) = hook_slot_for_ctx
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .take()
                    {
                        action();
                    }
                }));
            },
        )
        .await;

        {
            let ctx = Arc::clone(&env.ctx);
            let addr = env.addr;
            *hook_slot.lock().unwrap() = Some(Box::new(move || {
                ctx.replace_auth(McpAuthSnapshot::new(
                    new_token,
                    McpAccessMode::ReadWrite,
                    default_allowed_hosts(addr),
                ))
                .expect("同步点轮换 Token");
            }));
        }

        let create_payload = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "subtitle_pgs_create_job",
                "arguments": {
                    "assContent": sample_ass(),
                    "resolution": "1920x1080",
                    "fps": "23.976",
                    "engine": "mkvtool"
                }
            }
        });
        let resp = env
            .post_json_with_token(old_token, create_payload.clone())
            .await;
        assert_eq!(resp.status(), ClientStatus::UNAUTHORIZED);
        assert_header_value(resp.headers(), "www-authenticate", "Bearer");
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(
            env.ctx.mcp_ctx.pgs.job_count(),
            0,
            "Token 轮换拒绝后绝不应进入协议分发"
        );

        // 2) 保持新 Token，仅降级 ReadWrite -> ReadOnly：必须返回 403 且无 WWW-Authenticate，
        //    且绝不进入协议分发。
        {
            let ctx = Arc::clone(&env.ctx);
            let addr = env.addr;
            *hook_slot.lock().unwrap() = Some(Box::new(move || {
                ctx.replace_auth(McpAuthSnapshot::new(
                    new_token,
                    McpAccessMode::ReadOnly,
                    default_allowed_hosts(addr),
                ))
                .expect("同步点降级权限");
            }));
        }
        let resp = env.post_json_with_token(new_token, create_payload).await;
        assert_eq!(resp.status(), ClientStatus::FORBIDDEN);
        assert!(
            resp.headers().get(header::WWW_AUTHENTICATE).is_none(),
            "同 Token 降级 403 不应附带 WWW-Authenticate"
        );
        assert_header_value(resp.headers(), "cache-control", "no-store");
        assert_eq!(
            env.ctx.mcp_ctx.pgs.job_count(),
            0,
            "权限降级拒绝后绝不应进入协议分发"
        );

        assert!(env.shutdown().await);
    }

    #[tokio::test]
    async fn no_store_on_wire_errors() {
        let env = start_default_server(TEST_TOKEN).await;

        // 1) 超大请求头触发 HTTP 解析层 431：必须包含 Cache-Control: no-store 且不回显请求头内容。
        let secret_marker = "secret-header-marker-must-not-echo";
        let padding = "x".repeat(MAX_HTTP_HEADER_BYTES + 1024);
        let oversized_headers = format!(
            "GET /health HTTP/1.1\r\nHost: {}\r\nX-Secret: {secret_marker}\r\nX-Pad: {padding}\r\nConnection: close\r\n\r\n",
            env.addr
        );
        let raw = raw_request(env.addr, &oversized_headers, Duration::from_secs(2)).await;
        assert!(
            raw.starts_with("HTTP/1.1 431"),
            "超大请求头应返回 431，实际：{raw}"
        );
        assert!(
            raw.to_ascii_lowercase().contains("cache-control: no-store"),
            "431 协议层错误必须包含 Cache-Control: no-store，实际：{raw}"
        );
        assert!(
            !raw.contains(secret_marker) && !raw.contains(&padding[..32]),
            "431 响应不得回显输入内容：{raw}"
        );

        // 2) 正常路由 404 同样包含 Cache-Control: no-store。
        let resp = env
            .client
            .get(env.url("/non-existent-route"))
            .send()
            .await
            .expect("GET 404 请求失败");
        assert_eq!(resp.status(), ClientStatus::NOT_FOUND);
        assert_header_value(resp.headers(), "cache-control", "no-store");

        // 3) 单连接 pipelined 场景：同一次 write 写入合法 GET /health + 畸形第 2 请求，
        //    按 HTTP 帧边界切分两段响应，必须同时在 200 与自动 400 中包含 Cache-Control: no-store。
        let mut pipelined = TcpStream::connect(env.addr)
            .await
            .expect("建立 pipelined 错误响应测试连接失败");
        let malformed_secret = "malformed-line-must-not-reflect";
        let payload = format!(
            "GET /health HTTP/1.1\r\nHost: {}\r\nConnection: keep-alive\r\n\r\nBAD {malformed_secret}\r\n\r\n",
            env.addr
        );
        pipelined
            .write_all(payload.as_bytes())
            .await
            .expect("写入 pipelined 混合负载失败");
        let mut raw_bytes = Vec::new();
        tokio::time::timeout(
            Duration::from_secs(2),
            pipelined.read_to_end(&mut raw_bytes),
        )
        .await
        .expect("读取 pipelined 双响应超时")
        .expect("读取 pipelined 双响应失败");

        let (head1, rest_after_head1) = {
            let end1 = find_header_end(&raw_bytes).expect("缺少第 1 个响应头结束符");
            (&raw_bytes[..end1], &raw_bytes[end1 + 4..])
        };
        let head1_text = String::from_utf8_lossy(head1);
        assert!(
            head1_text.starts_with("HTTP/1.1 200 OK"),
            "第 1 个响应应为 200：{head1_text}"
        );
        assert!(
            header_block_has_cache_control(head1)
                && head1_text
                    .to_ascii_lowercase()
                    .contains("cache-control: no-store"),
            "第 1 个响应必须包含 Cache-Control: no-store：{head1_text}"
        );
        let content_len1: usize = head1_text
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                if name.trim().eq_ignore_ascii_case("content-length") {
                    value.trim().parse().ok()
                } else {
                    None
                }
            })
            .expect("第 1 个响应应包含 Content-Length");
        assert!(
            rest_after_head1.len() > content_len1,
            "缺少第 2 个 pipelined 响应"
        );

        let resp2_bytes = &rest_after_head1[content_len1..];
        let end2 = find_header_end(resp2_bytes).expect("缺少第 2 个响应头结束符");
        let head2 = &resp2_bytes[..end2];
        let head2_text = String::from_utf8_lossy(head2);
        assert!(
            head2_text.starts_with("HTTP/1.1 400"),
            "第 2 个 pipelined 响应应为 400：{head2_text}"
        );
        assert!(
            header_block_has_cache_control(head2)
                && head2_text
                    .to_ascii_lowercase()
                    .contains("cache-control: no-store"),
            "第 2 个 pipelined 400 响应必须包含 Cache-Control: no-store：{head2_text}"
        );
        assert!(
            !String::from_utf8_lossy(resp2_bytes).contains(malformed_secret),
            "400 响应不得回显输入内容"
        );

        assert!(env.shutdown().await);
    }
}

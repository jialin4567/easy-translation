//! 本机回环媒体流服务（零新增依赖）。
//!
//! - 仅监听 `127.0.0.1` 随机端口，`GET`/`HEAD` + 随机 token 鉴权；
//! - `Direct` 模式提供带 `Range` 的本地文件精确分段响应；
//! - `Remux`/`Transcode` 模式实时启动 FFmpeg 输出 fragmented MP4；
//! - 所有流式连接均受取消信号、超时与 `in_flight` 计数保护。

use std::collections::HashMap;
use std::io::{self, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;
use tokio::sync::{watch, Notify};

use super::ffmpeg::{configure_tokio_command, MediaError, VideoMeta};

pub const MAX_REGISTERED_MEDIA: usize = 64;
pub const MAX_HEADER_BYTES: usize = 8192;
pub const HEADER_TIMEOUT: Duration = Duration::from_secs(5);
pub const STREAM_BUFFER_BYTES: usize = 65536;
pub const MAX_START_MS: u64 = 86_400_000_000;
pub const FIRST_BYTE_TIMEOUT: Duration = Duration::from_secs(10);
pub const IDLE_READ_TIMEOUT: Duration = Duration::from_secs(30);
pub const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

/// 三级播放策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PlaybackMode {
    Direct,
    Remux,
    Transcode,
}

impl PlaybackMode {
    pub fn as_str(self) -> &'static str {
        match self {
            PlaybackMode::Direct => "direct",
            PlaybackMode::Remux => "remux",
            PlaybackMode::Transcode => "transcode",
        }
    }

    pub fn seekable(self) -> bool {
        matches!(self, PlaybackMode::Direct)
    }

    pub fn content_type(self, path: &Path) -> &'static str {
        match self {
            PlaybackMode::Direct => {
                let ext = path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .map(|ext| ext.trim().to_ascii_lowercase())
                    .unwrap_or_default();
                match ext.as_str() {
                    "webm" => "video/webm",
                    "mov" => "video/quicktime",
                    _ => "video/mp4",
                }
            }
            PlaybackMode::Remux | PlaybackMode::Transcode => "video/mp4",
        }
    }
}

/// 根据扩展名与探测元数据选择最合适的播放策略。
pub fn choose_playback_mode(
    path: &Path,
    meta: &VideoMeta,
    force_transcode: bool,
) -> PlaybackMode {
    if force_transcode {
        return PlaybackMode::Transcode;
    }

    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.trim().to_ascii_lowercase())
        .unwrap_or_default();

    let tokens: Vec<String> = meta
        .container
        .split(',')
        .map(|token| token.trim().to_ascii_lowercase())
        .filter(|token| !token.is_empty())
        .collect();

    let container_only_webm = !tokens.is_empty() && tokens.iter().all(|t| t == "webm");
    let is_webm = ext == "webm" || (ext != "mkv" && container_only_webm);
    let is_mp4 = !is_webm
        && (matches!(ext.as_str(), "mp4" | "m4v" | "mov")
            || tokens
                .iter()
                .any(|t| matches!(t.as_str(), "mp4" | "m4v" | "mov" | "quicktime")));

    let video = meta.codec.trim().to_ascii_lowercase();
    let audio = meta
        .audio_codec
        .as_deref()
        .map(|codec| codec.trim().to_ascii_lowercase());

    let webm_video = matches!(video.as_str(), "vp8" | "vp9" | "av1");
    let webm_audio = matches!(audio.as_deref(), None | Some("opus") | Some("vorbis"));
    let mp4_video = matches!(video.as_str(), "h264" | "avc1");
    let mp4_audio = matches!(
        audio.as_deref(),
        None | Some("aac") | Some("mp3") | Some("flac")
    );

    if is_webm && webm_video && webm_audio {
        PlaybackMode::Direct
    } else if is_mp4 && mp4_video && mp4_audio {
        PlaybackMode::Direct
    } else if mp4_video {
        PlaybackMode::Remux
    } else {
        PlaybackMode::Transcode
    }
}

struct ActiveStream {
    stream_id: u64,
    cancel: watch::Sender<bool>,
}

struct MediaEntry {
    canonical_path: PathBuf,
    mode: PlaybackMode,
    ffmpeg_bin: Option<PathBuf>,
    audio_stream_index: Option<usize>,
    protected: bool,
    last_used: u64,
    active: Option<ActiveStream>,
}

struct ServerState {
    entries: HashMap<String, MediaEntry>,
    next_seq: u64,
}

struct InFlight {
    count: AtomicUsize,
    notify: Notify,
}

impl InFlight {
    fn new() -> Self {
        Self {
            count: AtomicUsize::new(0),
            notify: Notify::new(),
        }
    }

    async fn wait_zero(&self, deadline: tokio::time::Instant) -> bool {
        loop {
            if self.count.load(Ordering::SeqCst) == 0 {
                return true;
            }
            if tokio::time::Instant::now() >= deadline {
                return self.count.load(Ordering::SeqCst) == 0;
            }
            if tokio::time::timeout_at(deadline, self.notify.notified())
                .await
                .is_err()
            {
                return self.count.load(Ordering::SeqCst) == 0;
            }
        }
    }
}

struct InFlightGuard {
    in_flight: Arc<InFlight>,
}

impl InFlightGuard {
    fn new(in_flight: Arc<InFlight>) -> Self {
        in_flight.count.fetch_add(1, Ordering::SeqCst);
        Self { in_flight }
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if self.in_flight.count.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.in_flight.notify.notify_one();
        }
    }
}

struct Shared {
    token: String,
    state: Mutex<ServerState>,
    in_flight: Arc<InFlight>,
    next_stream_id: AtomicU64,
}

fn lock_state(shared: &Shared) -> std::sync::MutexGuard<'_, ServerState> {
    shared
        .state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Clone)]
struct MediaTarget {
    path: PathBuf,
    mode: PlaybackMode,
    ffmpeg_bin: Option<PathBuf>,
    audio_stream_index: Option<usize>,
}

/// 本机回环 HTTP/1.1 媒体服务。
pub struct MediaServer {
    token: String,
    port: u16,
    shared: Arc<Shared>,
    shutdown_tx: watch::Sender<bool>,
    accept_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl MediaServer {
    /// 绑定 `127.0.0.1:0` 并启动 accept 循环。
    pub async fn start() -> Result<Self, MediaError> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let shared = Arc::new(Shared {
            token: token.clone(),
            state: Mutex::new(ServerState {
                entries: HashMap::new(),
                next_seq: 1,
            }),
            in_flight: Arc::new(InFlight::new()),
            next_stream_id: AtomicU64::new(1),
        });
        let accept_task = tokio::spawn(accept_loop(listener, Arc::clone(&shared), shutdown_rx));
        Ok(Self {
            token,
            port,
            shared,
            shutdown_tx,
            accept_task: Mutex::new(Some(accept_task)),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    /// 注册媒体文件并返回随机 `media_id`。
    pub fn register(
        &self,
        path: impl AsRef<Path>,
        mode: PlaybackMode,
        ffmpeg_bin: Option<PathBuf>,
        audio_stream_index: Option<usize>,
    ) -> String {
        let path = path.as_ref();
        let canonical_path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let media_id = uuid::Uuid::new_v4().simple().to_string();
        let mut state = lock_state(&self.shared);

        // 同规范路径重复注册：失效旧 ID 并取消其活跃流。
        let stale_ids: Vec<String> = state
            .entries
            .iter()
            .filter(|(_, entry)| entry.canonical_path == canonical_path)
            .map(|(id, _)| id.clone())
            .collect();
        for stale_id in stale_ids {
            if let Some(old) = state.entries.remove(&stale_id) {
                if let Some(active) = old.active {
                    let _ = active.cancel.send(true);
                }
            }
        }

        // 容量上限：仅淘汰未受保护且无活跃流的最旧记录。
        while state.entries.len() >= MAX_REGISTERED_MEDIA {
            let victim = state
                .entries
                .iter()
                .filter(|(_, entry)| !entry.protected && entry.active.is_none())
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(id, _)| id.clone());
            match victim {
                Some(id) => {
                    state.entries.remove(&id);
                }
                None => break,
            }
        }

        let seq = state.next_seq;
        state.next_seq = seq.wrapping_add(1);
        state.entries.insert(
            media_id.clone(),
            MediaEntry {
                canonical_path,
                mode,
                ffmpeg_bin,
                audio_stream_index,
                protected: false,
                last_used: seq,
                active: None,
            },
        );
        media_id
    }

    pub fn build_url(&self, media_id: &str, mode: PlaybackMode, start_ms: u64) -> String {
        format!(
            "http://127.0.0.1:{}/media/{}?token={}&mode={}&start_ms={}",
            self.port,
            media_id,
            self.token,
            mode.as_str(),
            start_ms
        )
    }

    pub fn mark_active(&self, media_id: &str) -> bool {
        let mut state = lock_state(&self.shared);
        let seq = state.next_seq;
        state.next_seq = seq.wrapping_add(1);
        match state.entries.get_mut(media_id) {
            Some(entry) => {
                entry.protected = true;
                entry.last_used = seq;
                true
            }
            None => false,
        }
    }

    pub fn unmark_active(&self, media_id: &str) -> bool {
        let mut state = lock_state(&self.shared);
        match state.entries.get_mut(media_id) {
            Some(entry) => {
                entry.protected = false;
                true
            }
            None => false,
        }
    }

    pub fn stop_media(&self, media_id: &str) -> bool {
        let mut state = lock_state(&self.shared);
        if let Some(entry) = state.entries.get_mut(media_id) {
            if let Some(active) = entry.active.take() {
                let _ = active.cancel.send(true);
                return true;
            }
        }
        false
    }

    pub fn stop_all_active(&self) {
        let mut senders = Vec::new();
        {
            let mut state = lock_state(&self.shared);
            for entry in state.entries.values_mut() {
                if let Some(active) = entry.active.take() {
                    senders.push(active.cancel);
                }
            }
        }
        for sender in senders {
            let _ = sender.send(true);
        }
    }

    /// 通知停服并在给定时间内等待 accept 循环与在途连接退出。
    pub async fn shutdown_and_wait(&self, timeout: Duration) -> bool {
        let _ = self.shutdown_tx.send(true);
        self.stop_all_active();
        let deadline = tokio::time::Instant::now() + timeout;

        let accept_done = {
            let handle = self
                .accept_task
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            match handle {
                Some(mut handle) => match tokio::time::timeout_at(deadline, &mut handle).await {
                    Ok(_) => true,
                    Err(_) => {
                        handle.abort();
                        false
                    }
                },
                None => true,
            }
        };
        let drained = self.shared.in_flight.wait_zero(deadline).await;
        accept_done && drained
    }
}

async fn accept_loop(
    listener: TcpListener,
    shared: Arc<Shared>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    loop {
        if *shutdown_rx.borrow() {
            break;
        }
        tokio::select! {
            biased;
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _addr)) => {
                        let shared_conn = Arc::clone(&shared);
                        let guard = InFlightGuard::new(Arc::clone(&shared.in_flight));
                        tokio::spawn(async move {
                            let _guard = guard;
                            handle_connection(shared_conn, stream).await;
                        });
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
            }
        }
    }
    drop(listener);
}

struct RequestHead {
    method: String,
    target: String,
    headers: HashMap<String, Vec<String>>,
}

async fn handle_connection(shared: Arc<Shared>, mut stream: TcpStream) {
    let request = match read_request_head(&mut stream).await {
        Ok(head) => head,
        Err(status) => {
            let _ = write_simple(&mut stream, status, &[], b"").await;
            return;
        }
    };

    if request.method != "GET" && request.method != "HEAD" {
        let _ = write_simple(&mut stream, 405, &[("Allow", "GET, HEAD")], b"").await;
        return;
    }

    let (path, query) = match request.target.split_once('?') {
        Some((path, query)) => (path, query),
        None => (request.target.as_str(), ""),
    };
    let media_id = match parse_media_path(path) {
        Some(id) => id.to_string(),
        None => {
            let _ = write_simple(&mut stream, 404, &[], b"").await;
            return;
        }
    };

    let token_ok = query_param(query, "token")
        .map(|candidate| constant_time_eq(candidate.as_bytes(), shared.token.as_bytes()))
        .unwrap_or(false);
    if !token_ok {
        let _ = write_simple(&mut stream, 403, &[], b"").await;
        return;
    }

    let target = {
        let mut state = lock_state(&shared);
        let seq = state.next_seq;
        state.next_seq = seq.wrapping_add(1);
        match state.entries.get_mut(&media_id) {
            Some(entry) => {
                entry.last_used = seq;
                Some(MediaTarget {
                    path: entry.canonical_path.clone(),
                    mode: entry.mode,
                    ffmpeg_bin: entry.ffmpeg_bin.clone(),
                    audio_stream_index: entry.audio_stream_index,
                })
            }
            None => None,
        }
    };
    let Some(target) = target else {
        let _ = write_simple(&mut stream, 404, &[], b"").await;
        return;
    };

    match target.mode {
        PlaybackMode::Direct => serve_direct(&mut stream, &request, &target).await,
        PlaybackMode::Remux | PlaybackMode::Transcode => {
            let start_ms = query_param(query, "start_ms")
                .and_then(parse_saturating_u64)
                .unwrap_or(0)
                .min(MAX_START_MS);
            serve_ffmpeg(
                &shared,
                &mut stream,
                &media_id,
                &request,
                &target,
                start_ms,
            )
            .await;
        }
    }
}

async fn read_request_head(stream: &mut TcpStream) -> Result<RequestHead, u16> {
    let mut buffer = Vec::with_capacity(1024);
    let result = tokio::time::timeout(HEADER_TIMEOUT, async {
        loop {
            if buffer.windows(4).any(|window| window == b"\r\n\r\n") {
                return Ok(());
            }
            if buffer.len() > MAX_HEADER_BYTES {
                return Err(431u16);
            }
            let mut chunk = [0u8; 1024];
            let read = stream.read(&mut chunk).await.map_err(|_| 400u16)?;
            if read == 0 {
                return Err(400u16);
            }
            buffer.extend_from_slice(&chunk[..read]);
            if buffer.len() > MAX_HEADER_BYTES {
                return Err(431u16);
            }
        }
    })
    .await;

    match result {
        Err(_) => Err(408),
        Ok(Err(status)) => Err(status),
        Ok(Ok(())) => parse_request_head(&buffer),
    }
}

fn parse_request_head(buffer: &[u8]) -> Result<RequestHead, u16> {
    let end = buffer
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or(400u16)?;
    let text = std::str::from_utf8(&buffer[..end]).map_err(|_| 400u16)?;
    let mut lines = text.split("\r\n");
    let request_line = lines.next().ok_or(400u16)?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or(400u16)?.to_string();
    let target = parts.next().ok_or(400u16)?.to_string();
    if parts.next().is_none() {
        return Err(400);
    }

    let mut headers: HashMap<String, Vec<String>> = HashMap::new();
    for line in lines {
        let (name, value) = line.split_once(':').ok_or(400u16)?;
        let name = name.trim().to_ascii_lowercase();
        if name.is_empty() {
            return Err(400);
        }
        headers
            .entry(name)
            .or_default()
            .push(value.trim().to_string());
    }

    Ok(RequestHead {
        method,
        target,
        headers,
    })
}

fn parse_media_path(path: &str) -> Option<&str> {
    let id = path.strip_prefix("/media/")?;
    if id.is_empty() {
        return None;
    }
    if !id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    Some(id)
}

fn query_param<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        let (name, value) = match pair.split_once('=') {
            Some((name, value)) => (name, value),
            None => (pair, ""),
        };
        if name == key {
            return Some(value);
        }
    }
    None
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right) {
        diff |= a ^ b;
    }
    diff == 0
}

fn parse_saturating_u64(text: &str) -> Option<u64> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let mut value = 0u64;
    for byte in text.bytes() {
        value = value
            .saturating_mul(10)
            .saturating_add(u64::from(byte - b'0'));
    }
    Some(value)
}

/// 解析单个 `Range` 头（仅支持单区间 `bytes=`），`None` 表示应返回 416。
fn parse_range_value(raw: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let value = raw.trim();
    if value.as_bytes().get(..6).map(|prefix| prefix.eq_ignore_ascii_case(b"bytes=")) != Some(true)
    {
        return None;
    }
    let spec = value[6..].trim();
    if spec.is_empty() || spec.contains(',') {
        return None;
    }
    let (start_text, end_text) = spec.split_once('-')?;
    let start_text = start_text.trim();
    let end_text = end_text.trim();

    if start_text.is_empty() {
        let suffix = parse_saturating_u64(end_text)?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }

    let start = parse_saturating_u64(start_text)?;
    if start >= total {
        return None;
    }
    if end_text.is_empty() {
        return Some((start, total - 1));
    }
    let end = parse_saturating_u64(end_text)?;
    if start > end {
        return None;
    }
    Some((start, end.min(total - 1)))
}

async fn write_all_timeout(stream: &mut TcpStream, data: &[u8]) -> io::Result<()> {
    match tokio::time::timeout(WRITE_TIMEOUT, stream.write_all(data)).await {
        Ok(result) => result,
        Err(_) => Err(io::Error::new(io::ErrorKind::TimedOut, "写响应超时")),
    }
}

/// 可被流取消信号打断的写操作：同时监听取消与写超时。
async fn write_all_cancelable(
    stream: &mut TcpStream,
    data: &[u8],
    cancel_rx: &mut watch::Receiver<bool>,
) -> io::Result<()> {
    let write = tokio::time::timeout(WRITE_TIMEOUT, stream.write_all(data));
    tokio::pin!(write);
    tokio::select! {
        biased;
        _ = wait_cancel(cancel_rx) => {
            Err(io::Error::new(io::ErrorKind::Interrupted, "流已取消"))
        }
        result = &mut write => match result {
            Ok(inner) => inner,
            Err(_) => Err(io::Error::new(io::ErrorKind::TimedOut, "写响应超时")),
        }
    }
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        206 => "Partial Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        416 => "Range Not Satisfiable",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Error",
    }
}

async fn write_simple(
    stream: &mut TcpStream,
    status: u16,
    headers: &[(&str, &str)],
    body: &[u8],
) -> io::Result<()> {
    let mut response = format!("HTTP/1.1 {} {}\r\n", status, reason_phrase(status));
    for (name, value) in headers {
        response.push_str(&format!("{name}: {value}\r\n"));
    }
    response.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    ));
    write_all_timeout(stream, response.as_bytes()).await?;
    if !body.is_empty() {
        write_all_timeout(stream, body).await?;
    }
    Ok(())
}

async fn respond_range_not_satisfiable(stream: &mut TcpStream, total: u64) {
    let content_range = format!("bytes */{total}");
    let _ = write_simple(
        stream,
        416,
        &[
            ("Content-Range", content_range.as_str()),
            ("Accept-Ranges", "bytes"),
        ],
        b"",
    )
    .await;
}

async fn serve_direct(stream: &mut TcpStream, request: &RequestHead, target: &MediaTarget) {
    let metadata = match tokio::fs::metadata(&target.path).await {
        Ok(metadata) => metadata,
        Err(_) => {
            let _ = write_simple(stream, 404, &[], b"").await;
            return;
        }
    };
    let total = metadata.len();
    let content_type = target.mode.content_type(&target.path);

    if request.method == "HEAD" {
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nAccept-Ranges: bytes\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
        );
        let _ = write_all_timeout(stream, head.as_bytes()).await;
        return;
    }

    let range = match request.headers.get("range") {
        None => None,
        Some(values) if values.is_empty() => None,
        Some(values) => {
            if values.len() != 1 {
                respond_range_not_satisfiable(stream, total).await;
                return;
            }
            match parse_range_value(&values[0], total) {
                Some(range) => Some(range),
                None => {
                    respond_range_not_satisfiable(stream, total).await;
                    return;
                }
            }
        }
    };

    match range {
        Some((start, end)) => {
            let length = end - start + 1;
            let head = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Type: {content_type}\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n"
            );
            if write_all_timeout(stream, head.as_bytes()).await.is_err() {
                return;
            }
            let _ = stream_file(stream, &target.path, start, length).await;
        }
        None => {
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nAccept-Ranges: bytes\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
            );
            if write_all_timeout(stream, head.as_bytes()).await.is_err() {
                return;
            }
            let _ = stream_file(stream, &target.path, 0, total).await;
        }
    }
}

async fn stream_file(
    stream: &mut TcpStream,
    path: &Path,
    start: u64,
    length: u64,
) -> io::Result<()> {
    if length == 0 {
        return Ok(());
    }
    let mut file = tokio::fs::File::open(path).await?;
    if start > 0 {
        file.seek(SeekFrom::Start(start)).await?;
    }
    let mut remaining = length;
    let mut buffer = vec![0u8; STREAM_BUFFER_BYTES];
    while remaining > 0 {
        let to_read = remaining.min(buffer.len() as u64) as usize;
        let read = file.read(&mut buffer[..to_read]).await?;
        if read == 0 {
            break;
        }
        write_all_timeout(stream, &buffer[..read]).await?;
        remaining -= read as u64;
    }
    Ok(())
}

struct ActiveStreamSlot {
    shared: Arc<Shared>,
    media_id: String,
    stream_id: u64,
}

impl Drop for ActiveStreamSlot {
    fn drop(&mut self) {
        let mut state = lock_state(&self.shared);
        if let Some(entry) = state.entries.get_mut(&self.media_id) {
            let matches = entry
                .active
                .as_ref()
                .map(|active| active.stream_id == self.stream_id)
                .unwrap_or(false);
            if matches {
                entry.active = None;
            }
        }
    }
}

fn install_active_stream(shared: &Shared, media_id: &str) -> Option<(u64, watch::Receiver<bool>)> {
    let stream_id = shared.next_stream_id.fetch_add(1, Ordering::SeqCst);
    let mut state = lock_state(shared);
    let entry = state.entries.get_mut(media_id)?;
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let old = entry.active.replace(ActiveStream {
        stream_id,
        cancel: cancel_tx,
    });
    if let Some(old) = old {
        let _ = old.cancel.send(true);
    }
    Some((stream_id, cancel_rx))
}

async fn wait_cancel(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

async fn cleanup_child(child: &mut tokio::process::Child) {
    let _ = child.start_kill();
    let _ = child.wait().await;
}

async fn serve_ffmpeg(
    shared: &Arc<Shared>,
    stream: &mut TcpStream,
    media_id: &str,
    request: &RequestHead,
    target: &MediaTarget,
    start_ms: u64,
) {
    if request.method == "HEAD" {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nAccept-Ranges: none\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
        let _ = write_all_timeout(stream, head.as_bytes()).await;
        return;
    }

    let Some(ffmpeg_bin) = target.ffmpeg_bin.as_ref() else {
        let _ = write_simple(stream, 503, &[], b"").await;
        return;
    };

    let Some((stream_id, mut cancel_rx)) = install_active_stream(shared, media_id) else {
        let _ = write_simple(stream, 404, &[], b"").await;
        return;
    };
    let _active_slot = ActiveStreamSlot {
        shared: Arc::clone(shared),
        media_id: media_id.to_string(),
        stream_id,
    };

    let mut command = Command::new(ffmpeg_bin);
    let seconds = format!("{:.3}", start_ms as f64 / 1000.0);
    let audio_index = target.audio_stream_index.unwrap_or(0);
    command
        .arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-ss")
        .arg(&seconds)
        .arg("-i")
        .arg(&target.path)
        .arg("-map")
        .arg("0:v:0")
        .arg("-map")
        .arg(format!("0:a:{audio_index}?"));
    match target.mode {
        PlaybackMode::Remux => {
            command.args([
                "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-ac", "2",
            ]);
        }
        PlaybackMode::Transcode => {
            command.args([
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-tune",
                "zerolatency",
                "-crf",
                "24",
                "-pix_fmt",
                "yuv420p",
                "-vf",
                "scale='min(1280,iw)':-2",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-ac",
                "2",
            ]);
        }
        PlaybackMode::Direct => {}
    }
    command.args([
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        "pipe:1",
    ]);
    configure_tokio_command(&mut command);
    command
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(_) => {
            let _ = write_simple(stream, 502, &[], b"").await;
            return;
        }
    };
    let Some(mut stdout) = child.stdout.take() else {
        cleanup_child(&mut child).await;
        let _ = write_simple(stream, 502, &[], b"").await;
        return;
    };

    let mut buffer = vec![0u8; STREAM_BUFFER_BYTES];
    let first = tokio::select! {
        biased;
        _ = wait_cancel(&mut cancel_rx) => {
            cleanup_child(&mut child).await;
            return;
        }
        result = tokio::time::timeout(FIRST_BYTE_TIMEOUT, stdout.read(&mut buffer)) => result,
    };
    let first_len = match first {
        Ok(Ok(len)) if len > 0 => len,
        Ok(Ok(_)) | Ok(Err(_)) => {
            cleanup_child(&mut child).await;
            let _ = write_simple(stream, 502, &[], b"").await;
            return;
        }
        Err(_) => {
            cleanup_child(&mut child).await;
            let _ = write_simple(stream, 504, &[], b"").await;
            return;
        }
    };

    let head = "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nAccept-Ranges: none\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
    if write_all_cancelable(stream, head.as_bytes(), &mut cancel_rx)
        .await
        .is_err()
    {
        cleanup_child(&mut child).await;
        return;
    }
    if write_all_cancelable(stream, &buffer[..first_len], &mut cancel_rx)
        .await
        .is_err()
    {
        cleanup_child(&mut child).await;
        return;
    }

    loop {
        let next = tokio::select! {
            biased;
            _ = wait_cancel(&mut cancel_rx) => break,
            result = tokio::time::timeout(IDLE_READ_TIMEOUT, stdout.read(&mut buffer)) => result,
        };
        match next {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => break,
            Ok(Ok(len)) => {
                if write_all_cancelable(stream, &buffer[..len], &mut cancel_rx)
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }
    }
    cleanup_child(&mut child).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    fn meta(codec: &str, container: &str, audio: Option<&str>) -> VideoMeta {
        VideoMeta {
            width: 1280,
            height: 720,
            duration_ms: 1000,
            codec: codec.to_string(),
            container: container.to_string(),
            audio_codec: audio.map(str::to_string),
            audio_stream_index: audio.map(|_| 0),
            probed_by_ffprobe: true,
        }
    }

    #[test]
    fn playback_mode_matrix() {
        // WebM 直出矩阵
        assert_eq!(
            choose_playback_mode(
                Path::new("a.webm"),
                &meta("vp9", "matroska,webm", Some("opus")),
                false
            ),
            PlaybackMode::Direct
        );
        assert_eq!(
            choose_playback_mode(
                Path::new("a.webm"),
                &meta("vp8", "webm", None),
                false
            ),
            PlaybackMode::Direct
        );
        assert_eq!(
            choose_playback_mode(
                Path::new("a.webm"),
                &meta("av1", "webm", Some("vorbis")),
                false
            ),
            PlaybackMode::Direct
        );
        // MP4 直出矩阵
        assert_eq!(
            choose_playback_mode(
                Path::new("a.mp4"),
                &meta("h264", "mov,mp4,m4a,3gp,3g2,mj2", Some("aac")),
                false
            ),
            PlaybackMode::Direct
        );
        assert_eq!(
            choose_playback_mode(
                Path::new("a.mov"),
                &meta("avc1", "quicktime", Some("mp3")),
                false
            ),
            PlaybackMode::Direct
        );
        assert_eq!(
            choose_playback_mode(
                Path::new("a.m4v"),
                &meta("h264", "mp4", Some("flac")),
                false
            ),
            PlaybackMode::Direct
        );
        assert_eq!(
            choose_playback_mode(Path::new("a.mp4"), &meta("h264", "mp4", None), false),
            PlaybackMode::Direct
        );
        // MKV 容器不能误判为 WebM
        assert_eq!(
            choose_playback_mode(
                Path::new("a.mkv"),
                &meta("h264", "matroska,webm", Some("aac")),
                false
            ),
            PlaybackMode::Remux
        );
        assert_eq!(
            choose_playback_mode(
                Path::new("a.mkv"),
                &meta("vp9", "matroska,webm", Some("opus")),
                false
            ),
            PlaybackMode::Transcode
        );
        // MP4 容器 + 不受支持音频 -> Remux
        assert_eq!(
            choose_playback_mode(
                Path::new("a.mp4"),
                &meta("h264", "mp4", Some("ac3")),
                false
            ),
            PlaybackMode::Remux
        );
        // WebM 容器 + h264 -> Remux（视频编码可复制）
        assert_eq!(
            choose_playback_mode(
                Path::new("a.webm"),
                &meta("h264", "webm", Some("opus")),
                false
            ),
            PlaybackMode::Remux
        );
        // HEVC/AC3 等需要转码
        assert_eq!(
            choose_playback_mode(
                Path::new("a.mp4"),
                &meta("hevc", "mp4", Some("aac")),
                false
            ),
            PlaybackMode::Transcode
        );
        assert_eq!(
            choose_playback_mode(
                Path::new("a.mkv"),
                &meta("hevc", "matroska", Some("ac3")),
                false
            ),
            PlaybackMode::Transcode
        );
        // 强制转码优先
        assert_eq!(
            choose_playback_mode(
                Path::new("a.mp4"),
                &meta("h264", "mp4", Some("aac")),
                true
            ),
            PlaybackMode::Transcode
        );
        // 仅容器字段为 webm 且扩展名非 mkv 时按 WebM 处理
        assert_eq!(
            choose_playback_mode(
                Path::new("a.bin"),
                &meta("vp9", "webm", Some("opus")),
                false
            ),
            PlaybackMode::Direct
        );
    }

    #[test]
    fn playback_mode_properties() {
        assert_eq!(PlaybackMode::Direct.as_str(), "direct");
        assert_eq!(PlaybackMode::Remux.as_str(), "remux");
        assert_eq!(PlaybackMode::Transcode.as_str(), "transcode");
        assert!(PlaybackMode::Direct.seekable());
        assert!(!PlaybackMode::Remux.seekable());
        assert!(!PlaybackMode::Transcode.seekable());
        assert_eq!(
            PlaybackMode::Direct.content_type(Path::new("a.webm")),
            "video/webm"
        );
        assert_eq!(
            PlaybackMode::Direct.content_type(Path::new("a.MOV")),
            "video/quicktime"
        );
        assert_eq!(
            PlaybackMode::Direct.content_type(Path::new("a.mp4")),
            "video/mp4"
        );
        assert_eq!(
            PlaybackMode::Remux.content_type(Path::new("a.webm")),
            "video/mp4"
        );
        assert_eq!(
            PlaybackMode::Transcode.content_type(Path::new("a.mov")),
            "video/mp4"
        );
    }

    #[test]
    fn range_parsing_edges() {
        // 有效区间
        assert_eq!(parse_range_value("bytes=0-3", 10), Some((0, 3)));
        assert_eq!(parse_range_value("BYTES=2-", 10), Some((2, 9)));
        // end 超界截断
        assert_eq!(parse_range_value("bytes=2-999", 10), Some((2, 9)));
        // 饱和解析超大数字
        assert_eq!(
            parse_range_value("bytes=0-999999999999999999999999999999", 10),
            Some((0, 9))
        );
        // suffix
        assert_eq!(parse_range_value("bytes=-3", 10), Some((7, 9)));
        assert_eq!(parse_range_value("bytes=-99", 10), Some((0, 9)));
        // 各类非法情形
        assert_eq!(parse_range_value("bytes=10-", 10), None);
        assert_eq!(parse_range_value("bytes=5-3", 10), None);
        assert_eq!(parse_range_value("bytes=-0", 10), None);
        assert_eq!(parse_range_value("bytes=0-1,3-4", 10), None);
        assert_eq!(parse_range_value("items=0-1", 10), None);
        assert_eq!(parse_range_value("bytes=", 10), None);
        assert_eq!(parse_range_value("bytes=abc-def", 10), None);
        assert_eq!(parse_range_value("bytes=-", 10), None);
        assert_eq!(parse_range_value("bytes=0-3", 0), None);
        assert_eq!(parse_range_value("bytes=99-", 10), None);
    }

    async fn send_raw(addr: &str, request: &str) -> Vec<u8> {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(5), stream.read_to_end(&mut response))
            .await;
        response
    }

    fn split_response(raw: &[u8]) -> (String, Vec<u8>) {
        let index = raw
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("response must contain header terminator");
        let head = String::from_utf8_lossy(&raw[..index]).to_string();
        (head, raw[index + 4..].to_vec())
    }

    fn status_code(head: &str) -> u16 {
        head.lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap()
    }

    fn header_value<'a>(head: &'a str, name: &str) -> Option<&'a str> {
        head.lines().skip(1).find_map(|line| {
            let (key, value) = line.split_once(':')?;
            if key.trim().eq_ignore_ascii_case(name) {
                Some(value.trim())
            } else {
                None
            }
        })
    }

    fn request_line(method: &str, target: &str) -> String {
        format!("{method} {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
    }

    async fn loopback_server() -> (tempfile::TempDir, PathBuf, MediaServer) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.mp4");
        std::fs::write(&path, b"0123456789ABCDEF").unwrap();
        let server = MediaServer::start().await.unwrap();
        (dir, path, server)
    }

    #[tokio::test]
    async fn loopback_auth_methods_and_unknown_id() {
        let (_dir, path, server) = loopback_server().await;
        let id = server.register(&path, PlaybackMode::Direct, None, None);
        let addr = format!("127.0.0.1:{}", server.port());

        let raw = send_raw(&addr, &request_line("GET", &format!("/media/{id}"))).await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 403);

        let raw = send_raw(
            &addr,
            &request_line("GET", &format!("/media/{id}?token=deadbeef")),
        )
        .await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 403);

        let raw = send_raw(
            &addr,
            &request_line(
                "GET",
                &format!("/media/unknownid?token={}", server.token()),
            ),
        )
        .await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 404);

        let raw = send_raw(
            &addr,
            &request_line(
                "POST",
                &format!("/media/{id}?token={}", server.token()),
            ),
        )
        .await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 405);
        assert_eq!(header_value(&head, "allow"), Some("GET, HEAD"));
    }

    #[tokio::test]
    async fn loopback_direct_head_get_range_and_416() {
        let (_dir, path, server) = loopback_server().await;
        let id = server.register(&path, PlaybackMode::Direct, None, None);
        let addr = format!("127.0.0.1:{}", server.port());
        let target = format!("/media/{id}?token={}", server.token());

        // HEAD 忽略非法 Range，始终 200
        let raw = send_raw(
            &addr,
            &format!(
                "HEAD {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=999-\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        let (head, body) = split_response(&raw);
        assert_eq!(status_code(&head), 200);
        assert_eq!(header_value(&head, "accept-ranges"), Some("bytes"));
        assert_eq!(header_value(&head, "content-length"), Some("16"));
        assert!(body.is_empty());

        // 全量 GET
        let raw = send_raw(&addr, &request_line("GET", &target)).await;
        let (head, body) = split_response(&raw);
        assert_eq!(status_code(&head), 200);
        assert_eq!(header_value(&head, "accept-ranges"), Some("bytes"));
        assert_eq!(header_value(&head, "content-length"), Some("16"));
        assert_eq!(body, b"0123456789ABCDEF");

        // Range 206 精确字节
        let raw = send_raw(
            &addr,
            &format!(
                "GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=2-5\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        let (head, body) = split_response(&raw);
        assert_eq!(status_code(&head), 206);
        assert_eq!(header_value(&head, "content-range"), Some("bytes 2-5/16"));
        assert_eq!(header_value(&head, "content-length"), Some("4"));
        assert_eq!(body, b"2345");

        // suffix Range
        let raw = send_raw(
            &addr,
            &format!(
                "GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=-3\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        let (head, body) = split_response(&raw);
        assert_eq!(status_code(&head), 206);
        assert_eq!(header_value(&head, "content-range"), Some("bytes 13-15/16"));
        assert_eq!(body, b"DEF");

        // 非法 Range 416
        let raw = send_raw(
            &addr,
            &format!(
                "GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=99-\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 416);
        assert_eq!(header_value(&head, "content-range"), Some("bytes */16"));

        // 多 Range 头 416
        let raw = send_raw(
            &addr,
            &format!(
                "GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-1\r\nRange: bytes=2-3\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 416);

        assert!(server.shutdown_and_wait(Duration::from_secs(2)).await);
    }

    #[tokio::test]
    async fn loopback_remux_head_does_not_spawn_ffmpeg() {
        let (_dir, path, server) = loopback_server().await;
        let id = server.register(&path, PlaybackMode::Remux, None, None);
        let addr = format!("127.0.0.1:{}", server.port());
        let raw = send_raw(
            &addr,
            &request_line("HEAD", &format!("/media/{id}?token={}", server.token())),
        )
        .await;
        let (head, body) = split_response(&raw);
        assert_eq!(status_code(&head), 200);
        assert_eq!(header_value(&head, "content-type"), Some("video/mp4"));
        assert_eq!(header_value(&head, "accept-ranges"), Some("none"));
        assert_eq!(header_value(&head, "cache-control"), Some("no-store"));
        assert_eq!(header_value(&head, "connection"), Some("close"));
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn reregister_same_path_invalidates_old_id() {
        let (_dir, path, server) = loopback_server().await;
        let old_id = server.register(&path, PlaybackMode::Direct, None, None);
        let new_id = server.register(&path, PlaybackMode::Direct, None, None);
        assert_ne!(old_id, new_id);
        let addr = format!("127.0.0.1:{}", server.port());

        let raw = send_raw(
            &addr,
            &request_line("HEAD", &format!("/media/{old_id}?token={}", server.token())),
        )
        .await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 404);

        let raw = send_raw(
            &addr,
            &request_line("HEAD", &format!("/media/{new_id}?token={}", server.token())),
        )
        .await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 200);
    }

    #[tokio::test]
    async fn lru_evicts_oldest_unprotected_and_respects_mark_active() {
        let dir = tempfile::tempdir().unwrap();
        let mut paths = Vec::new();
        for index in 0..(MAX_REGISTERED_MEDIA + 1) {
            let path = dir.path().join(format!("video-{index}.mp4"));
            std::fs::write(&path, b"x").unwrap();
            paths.push(path);
        }
        let server = MediaServer::start().await.unwrap();
        let mut ids = Vec::new();
        for path in paths.iter().take(MAX_REGISTERED_MEDIA) {
            ids.push(server.register(path, PlaybackMode::Direct, None, None));
        }
        // 保护最早注册的记录：之后应淘汰次老的 id。
        assert!(server.mark_active(&ids[0]));
        let newest_id = server.register(
            &paths[MAX_REGISTERED_MEDIA],
            PlaybackMode::Direct,
            None,
            None,
        );
        let _ = server.unmark_active(&ids[0]);

        let addr = format!("127.0.0.1:{}", server.port());
        let token = server.token();

        let raw = send_raw(
            &addr,
            &request_line("HEAD", &format!("/media/{}?token={token}", ids[0])),
        )
        .await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 200);

        let raw = send_raw(
            &addr,
            &request_line("HEAD", &format!("/media/{}?token={token}", ids[1])),
        )
        .await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 404);

        let raw = send_raw(
            &addr,
            &request_line("HEAD", &format!("/media/{newest_id}?token={token}")),
        )
        .await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 200);
    }

    #[cfg(unix)]
    fn write_executable_script(dir: &Path, name: &str, contents: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, contents).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    async fn wait_for_pid_lines(path: &Path, expected: usize) -> Vec<i32> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            if let Ok(text) = std::fs::read_to_string(path) {
                let pids: Vec<i32> = text
                    .lines()
                    .filter_map(|line| line.trim().parse::<i32>().ok())
                    .collect();
                if pids.len() >= expected {
                    return pids;
                }
            }
            if tokio::time::Instant::now() >= deadline {
                panic!("等待 FFmpeg stub PID 超时");
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[cfg(unix)]
    fn process_alive(pid: i32) -> bool {
        let result = unsafe { libc::kill(pid, 0) };
        result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }

    #[cfg(unix)]
    async fn wait_until_process_dead(pid: i32, timeout: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        while tokio::time::Instant::now() < deadline {
            if !process_alive(pid) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        !process_alive(pid)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancel_unblocks_blocked_ffmpeg_write_and_new_stream_starts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.mp4");
        std::fs::write(&path, b"fake").unwrap();
        let pidfile = dir.path().join("pids.txt");
        let script = write_executable_script(
            dir.path(),
            "stream-zero.sh",
            &format!(
                "#!/bin/sh\necho $$ >> '{}'\nexec cat /dev/zero\n",
                pidfile.display()
            ),
        );

        let server = MediaServer::start().await.unwrap();
        let id = server.register(&path, PlaybackMode::Remux, Some(script), None);
        let addr = format!("127.0.0.1:{}", server.port());
        let target = format!("/media/{id}?token={}", server.token());

        // 客户端 A 发起 GET 后不再读取，制造服务端 socket 写阻塞。
        let mut client_a = TcpStream::connect(&addr).await.unwrap();
        client_a
            .write_all(request_line("GET", &target).as_bytes())
            .await
            .unwrap();
        let pids = wait_for_pid_lines(&pidfile, 1).await;
        let old_pid = pids[0];
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(process_alive(old_pid));

        // 客户端 B 对同一媒体 ID 发起新 GET，应能迅速开始输出。
        let mut client_b = TcpStream::connect(&addr).await.unwrap();
        client_b
            .write_all(request_line("GET", &target).as_bytes())
            .await
            .unwrap();
        let mut header_buf = vec![0u8; 512];
        let read_b = tokio::time::timeout(
            Duration::from_secs(2),
            client_b.read(&mut header_buf),
        )
        .await
        .expect("新流未在超时前开始输出")
        .unwrap();
        let header_text = String::from_utf8_lossy(&header_buf[..read_b]);
        assert!(
            header_text.starts_with("HTTP/1.1 200 OK"),
            "新流响应头异常: {header_text:?}"
        );

        // 旧流应在取消后迅速退出并回收子进程。
        let old_dead = wait_until_process_dead(old_pid, Duration::from_millis(1500)).await;

        drop(client_a);
        drop(client_b);
        server.stop_all_active();
        let _ = server.shutdown_and_wait(Duration::from_secs(2)).await;
        assert!(old_dead, "旧 FFmpeg 流在被新请求取消后未迅速结束");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_then_new_get_reuses_media_id_without_old_stream_clearing_slot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.mp4");
        std::fs::write(&path, b"fake").unwrap();
        let pidfile = dir.path().join("pids.txt");
        let script = write_executable_script(
            dir.path(),
            "stream-zero.sh",
            &format!(
                "#!/bin/sh\necho $$ >> '{}'\nexec cat /dev/zero\n",
                pidfile.display()
            ),
        );

        let server = MediaServer::start().await.unwrap();
        let id = server.register(&path, PlaybackMode::Remux, Some(script), None);
        let addr = format!("127.0.0.1:{}", server.port());
        let target = format!("/media/{id}?token={}", server.token());

        let mut client_a = TcpStream::connect(&addr).await.unwrap();
        client_a
            .write_all(request_line("GET", &target).as_bytes())
            .await
            .unwrap();
        let pids = wait_for_pid_lines(&pidfile, 1).await;
        let old_pid = pids[0];
        tokio::time::sleep(Duration::from_millis(500)).await;

        // 局部 stop 后立即用同一 media_id 发起新 GET。
        assert!(server.stop_media(&id));
        let mut client_b = TcpStream::connect(&addr).await.unwrap();
        client_b
            .write_all(request_line("GET", &target).as_bytes())
            .await
            .unwrap();
        let mut header_buf = vec![0u8; 512];
        let read_b = tokio::time::timeout(
            Duration::from_secs(2),
            client_b.read(&mut header_buf),
        )
        .await
        .expect("局部 stop 后新流未开始输出")
        .unwrap();
        let header_text = String::from_utf8_lossy(&header_buf[..read_b]);
        assert!(
            header_text.starts_with("HTTP/1.1 200 OK"),
            "新流响应头异常: {header_text:?}"
        );
        let pids = wait_for_pid_lines(&pidfile, 2).await;
        let new_pid = pids[1];
        assert_ne!(old_pid, new_pid);

        let old_dead = wait_until_process_dead(old_pid, Duration::from_millis(1500)).await;
        // 旧流退出不得清除新流的 active slot。
        let stopped_new = server.stop_media(&id);
        let new_dead = wait_until_process_dead(new_pid, Duration::from_millis(1500)).await;

        drop(client_a);
        drop(client_b);
        server.stop_all_active();
        let _ = server.shutdown_and_wait(Duration::from_secs(2)).await;

        assert!(old_dead, "旧 FFmpeg 流在局部 stop 后未迅速结束");
        assert!(stopped_new, "旧流退出误清了新流的 active slot");
        assert!(new_dead, "新 FFmpeg 流在 stop 后未迅速结束");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn loopback_remux_get_streams_fake_ffmpeg_and_reports_failure() {
        use std::os::unix::fs::PermissionsExt;

        let (_dir, path, server) = loopback_server().await;
        let ok_script = _dir.path().join("fake-ffmpeg-ok.sh");
        std::fs::write(&ok_script, "#!/bin/sh\nprintf 'fmp4data'\n").unwrap();
        std::fs::set_permissions(&ok_script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let id = server.register(
            &path,
            PlaybackMode::Remux,
            Some(ok_script),
            None,
        );
        let addr = format!("127.0.0.1:{}", server.port());
        let target = format!("/media/{id}?token={}", server.token());

        let raw = send_raw(&addr, &request_line("GET", &target)).await;
        let (head, body) = split_response(&raw);
        assert_eq!(status_code(&head), 200);
        assert_eq!(header_value(&head, "content-type"), Some("video/mp4"));
        assert_eq!(body, b"fmp4data");

        let fail_script = _dir.path().join("fake-ffmpeg-fail.sh");
        std::fs::write(&fail_script, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&fail_script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let fail_id = server.register(
            &path,
            PlaybackMode::Transcode,
            Some(fail_script),
            Some(0),
        );
        let raw = send_raw(
            &addr,
            &request_line(
                "GET",
                &format!("/media/{fail_id}?token={}&start_ms=1000", server.token()),
            ),
        )
        .await;
        let (head, _) = split_response(&raw);
        assert_eq!(status_code(&head), 502);
    }

    #[tokio::test]
    async fn shutdown_and_wait_stops_listener() {
        let (_dir, _path, server) = loopback_server().await;
        let port = server.port();
        assert!(server.shutdown_and_wait(Duration::from_secs(2)).await);
        let connect = TcpStream::connect(("127.0.0.1", port)).await;
        assert!(connect.is_err());
    }
}

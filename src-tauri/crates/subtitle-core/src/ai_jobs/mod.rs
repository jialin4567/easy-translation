//! Rust 侧 AI 审阅 / AI 翻译任务。
//!
//! 本模块包含任务类型与协议提示词、LLM 载荷构建、响应解析校验、结果格式化，
//! 以及异步任务队列管理、取消、幂等与产物预算控制。

pub mod manager;
pub mod protocol;
pub mod types;

pub use manager::*;
pub use protocol::*;
pub use types::*;

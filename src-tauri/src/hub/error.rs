use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fmt, io};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    ProtocolIncompatible,
    AuthFailed,
    GuiAlreadyConnected,
    TooManyClients,
    InvalidParams,
    PortNotOpen,
    PortAlreadyOpenConflict,
    PortDisconnected,
    PortSuspended,
    PortBusy,
    HwidMismatch,
    EpochMismatch,
    WriteLocked,
    PermissionDenied,
    ApprovalDenied,
    ApprovalTimeout,
    WriteQueueFull,
    PartialWrite,
    DeviceIoError,
    InvalidCursor,
    HistoryChanged,
    CaptureNotFound,
    CaptureQuotaExceeded,
    OperationCancelled,
    ServiceStopping,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorPayload {
    pub code: ErrorCode,
    pub message: String,
    pub retryable: bool,
    pub details: Value,
}

pub type Result<T> = std::result::Result<T, ErrorPayload>;

impl ErrorCode {
    pub fn error(self, message: impl Into<String>, details: Value) -> ErrorPayload {
        use ErrorCode::*;
        ErrorPayload {
            code: self,
            message: message.into(),
            details,
            retryable: matches!(
                self,
                TooManyClients
                    | PortSuspended
                    | PortBusy
                    | WriteLocked
                    | ApprovalTimeout
                    | WriteQueueFull
                    | HistoryChanged
            ),
        }
    }
}

impl ErrorPayload {
    pub fn invalid(field: &str, reason: impl fmt::Display) -> Self {
        ErrorCode::InvalidParams.error(
            format!("Invalid {field}: {reason}"),
            json!({"field":field,"reason":reason.to_string()}),
        )
    }
    pub fn io(port: &str, e: impl fmt::Display) -> Self {
        ErrorCode::DeviceIoError.error(
            format!("I/O error: {e}"),
            json!({"port":port,"os_error":e.to_string()}),
        )
    }
    pub fn cancelled(id: u64) -> Self {
        ErrorCode::OperationCancelled.error("Operation cancelled", json!({"req_id":id}))
    }
}

impl fmt::Display for ErrorPayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "[{}] {}",
            json!(self.code).as_str().unwrap(),
            self.message
        )
    }
}

impl From<io::Error> for ErrorPayload {
    fn from(e: io::Error) -> Self {
        Self::io("", e)
    }
}
impl From<serde_json::Error> for ErrorPayload {
    fn from(e: serde_json::Error) -> Self {
        Self::invalid("json", e)
    }
}
impl From<String> for ErrorPayload {
    fn from(s: String) -> Self {
        Self::invalid("args", s)
    }
}
impl From<&str> for ErrorPayload {
    fn from(s: &str) -> Self {
        Self::invalid("args", s)
    }
}

pub async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| ErrorPayload::io("", e))?
}

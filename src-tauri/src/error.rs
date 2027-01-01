//! The single error type every command returns, serialized as a stable
//! `{ kind, message }` envelope for the frontend.

use serde::Serialize;
use specta::Type;

/// Message exposed over IPC with its original failure retained only in Rust.
#[derive(Debug)]
pub struct ErrorMessage {
    message: String,
    source: Option<Box<dyn std::error::Error + Send + Sync>>,
}

impl ErrorMessage {
    /// Attaches an owned source without exposing it to the frontend.
    pub fn with_source(
        message: String,
        source: impl std::error::Error + Send + Sync + 'static,
    ) -> Self {
        Self {
            message,
            source: Some(Box::new(source)),
        }
    }
}

impl From<String> for ErrorMessage {
    fn from(message: String) -> Self {
        Self {
            message,
            source: None,
        }
    }
}

impl From<&str> for ErrorMessage {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

impl std::ops::Deref for ErrorMessage {
    type Target = str;

    fn deref(&self) -> &str {
        &self.message
    }
}

impl std::fmt::Display for ErrorMessage {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.message.fmt(formatter)
    }
}

impl std::error::Error for ErrorMessage {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.source
            .as_deref()
            .map(|source| source as &dyn std::error::Error)
    }
}

impl Serialize for ErrorMessage {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.message.serialize(serializer)
    }
}

/// Stable, serializable error envelope returned by Tauri commands.
///
/// Serializes as `{ kind, message }`, so the frontend matches on `kind` and
/// shows `message` without parsing raw Rust error text.
#[derive(Debug, thiserror::Error, Serialize, Type)]
#[serde(tag = "kind", content = "message", rename_all = "camelCase")]
pub enum AppError {
    /// Text-to-speech engine failure.
    #[error("tts error: {0}")]
    Tts(String),
    /// SQLite or library persistence failure.
    #[error("database error: {0}")]
    Database(
        #[source]
        #[specta(type = String)]
        ErrorMessage,
    ),
    /// EPUB/PDF parsing or rendering failure.
    #[error("document error: {0}")]
    Document(String),
    /// Invalid user input or an unsupported selection.
    #[error("validation error: {0}")]
    Validation(String),
    /// Filesystem or I/O failure.
    #[error("io error: {0}")]
    Io(
        #[source]
        #[specta(type = String)]
        ErrorMessage,
    ),
    /// A requested record, such as a book id, does not exist.
    #[error("not found: {0}")]
    NotFound(String),
    /// An unexpected failure inside the app, such as a panicked background task.
    #[error("internal error: {0}")]
    Internal(String),
}

impl From<std::io::Error> for AppError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(ErrorMessage::with_source(error.to_string(), error))
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(ErrorMessage::with_source(error.to_string(), error))
    }
}

#[cfg(test)]
mod tests {
    use super::AppError;
    use std::error::Error;

    #[test]
    fn preserves_io_sources_and_the_wire_message() {
        let original = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "access denied");
        let error = AppError::from(original);
        let source = error.source().expect("preserved source");
        let io = source
            .downcast_ref::<std::io::Error>()
            .or_else(|| {
                source
                    .source()
                    .and_then(|source| source.downcast_ref::<std::io::Error>())
            })
            .expect("original io error");
        assert_eq!(io.kind(), std::io::ErrorKind::PermissionDenied);
        assert_eq!(error.to_string(), "io error: access denied");
        assert_eq!(
            serde_json::to_value(&error).unwrap(),
            serde_json::json!({
                "kind": "io", "message": "access denied"
            })
        );
    }

    #[test]
    fn preserves_database_sources_and_the_wire_message() {
        let error = AppError::from(rusqlite::Error::InvalidQuery);
        let source = error.source().expect("preserved source");
        assert!(
            source.downcast_ref::<rusqlite::Error>().is_some()
                || source
                    .source()
                    .is_some_and(|source| source.downcast_ref::<rusqlite::Error>().is_some())
        );
        assert_eq!(
            serde_json::to_value(&error).unwrap(),
            serde_json::json!({
                "kind": "database", "message": rusqlite::Error::InvalidQuery.to_string()
            })
        );
    }

    #[test]
    fn serializes_as_a_kind_and_message_envelope() {
        let cases = [
            (AppError::NotFound("book 9".into()), "notFound", "book 9"),
            (
                AppError::Validation("bad input".into()),
                "validation",
                "bad input",
            ),
            (
                AppError::Internal("task panicked".into()),
                "internal",
                "task panicked",
            ),
        ];
        for (error, kind, message) in cases {
            assert_eq!(
                serde_json::to_value(&error).expect("serialize"),
                serde_json::json!({ "kind": kind, "message": message })
            );
        }
    }
}

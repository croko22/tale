//! How the interface looks: theme, scale, and reading preferences.
//!
//! These are preferences, not library data. A missing or unreadable value falls
//! back to the defaults instead of keeping the library from opening.

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::error::AppError;
use crate::infra::db::{self, Database};

const SETTING: &str = "appearance";

/// Smallest and largest interface scale a person can choose, in percent.
pub const SCALE_RANGE: std::ops::RangeInclusive<u16> = 75..=250;
/// Smallest and largest EPUB text size, in CSS pixels.
pub const READER_FONT_RANGE: std::ops::RangeInclusive<u16> = 12..=32;

/// Colour theme of the whole application.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    /// Charcoal surfaces with paper-coloured text.
    #[default]
    Dark,
    /// Off-white paper.
    Light,
    /// Warm, yellowed paper.
    Sepia,
}

/// Saved appearance preferences.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", default)]
pub struct Appearance {
    /// Colour theme.
    pub theme: Theme,
    /// Interface scale in percent, or `None` to follow the monitor.
    pub scale: Option<u16>,
    /// EPUB text size in CSS pixels.
    pub reader_font: u16,
    /// Shows PDF pages in their own colours instead of matching the theme.
    pub original_pages: bool,
}

impl Default for Appearance {
    fn default() -> Self {
        Self {
            theme: Theme::default(),
            scale: None,
            reader_font: 18,
            original_pages: false,
        }
    }
}

impl Appearance {
    /// Rejects values the interface cannot show.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Validation`] for a scale or text size out of range.
    pub fn validate(&self) -> Result<(), AppError> {
        if self
            .scale
            .is_some_and(|scale| !SCALE_RANGE.contains(&scale))
        {
            return Err(AppError::Validation(
                "Choose an interface size between 75% and 250%.".into(),
            ));
        }
        if !READER_FONT_RANGE.contains(&self.reader_font) {
            return Err(AppError::Validation(
                "Choose a text size between 12 and 32 pixels.".into(),
            ));
        }
        Ok(())
    }

    /// Reads the saved preferences, or the defaults when none can be used.
    #[must_use]
    pub fn load(database: &Database) -> Self {
        let stored = match database.with(|connection| db::setting(connection, SETTING)) {
            Ok(stored) => stored,
            Err(error) => {
                tracing::warn!(%error, "could not read the saved appearance");
                None
            }
        };
        let Some(stored) = stored else {
            return Self::default();
        };
        match serde_json::from_str::<Self>(&stored) {
            Ok(appearance) if appearance.validate().is_ok() => appearance,
            _ => {
                tracing::warn!("ignoring an unusable saved appearance");
                Self::default()
            }
        }
    }

    /// Validates and saves the preferences.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Validation`] for unusable values and
    /// [`AppError::Database`] when the write fails.
    pub fn save(&self, database: &Database) -> Result<(), AppError> {
        self.validate()?;
        let value = serde_json::to_string(self)
            .map_err(|error| AppError::Internal(format!("appearance: {error}")))?;
        database.with(|connection| db::set_setting(connection, SETTING, &value))
    }
}

#[cfg(test)]
mod tests {
    use super::{Appearance, SETTING, Theme};
    use crate::error::AppError;
    use crate::infra::db::{Database, set_setting};

    fn database() -> (tempfile::TempDir, Database) {
        let dir = tempfile::tempdir().unwrap();
        let database = Database::open(&dir.path().join("tale.db")).unwrap();
        (dir, database)
    }

    #[test]
    fn starts_dark_and_follows_the_monitor() {
        let (_dir, database) = database();
        let appearance = Appearance::load(&database);
        assert_eq!(appearance.theme, Theme::Dark);
        assert_eq!(appearance.scale, None);
    }

    #[test]
    fn survives_reopening_the_library() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tale.db");
        let chosen = Appearance {
            theme: Theme::Sepia,
            scale: Some(140),
            reader_font: 22,
            original_pages: true,
        };
        chosen.save(&Database::open(&path).unwrap()).unwrap();
        assert_eq!(Appearance::load(&Database::open(&path).unwrap()), chosen);
    }

    #[test]
    fn refuses_values_the_interface_cannot_show() {
        let (_dir, database) = database();
        for broken in [
            Appearance {
                scale: Some(10),
                ..Appearance::default()
            },
            Appearance {
                scale: Some(900),
                ..Appearance::default()
            },
            Appearance {
                reader_font: 4,
                ..Appearance::default()
            },
        ] {
            assert!(matches!(
                broken.save(&database),
                Err(AppError::Validation(_))
            ));
        }
        assert_eq!(Appearance::load(&database), Appearance::default());
    }

    #[test]
    fn unusable_saved_values_fall_back_to_the_defaults() {
        let (_dir, database) = database();
        for stored in ["not json", r#"{"theme":"neon"}"#, r#"{"scale":9000}"#] {
            database
                .with(|connection| set_setting(connection, SETTING, stored))
                .unwrap();
            assert_eq!(
                Appearance::load(&database),
                Appearance::default(),
                "{stored}"
            );
        }
    }
}

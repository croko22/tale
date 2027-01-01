//! Fits the window and the interface to the monitor.
//!
//! Desktops often run large monitors without any scaling, which leaves an
//! interface drawn for 1080 lines tiny on 1440 or 2160 of them. Tale therefore
//! picks its own zoom from the monitor the window is on, unless the person
//! chose one.

use std::sync::{Mutex, PoisonError};

use tauri::{Emitter, LogicalSize, Manager, WebviewWindow};

use crate::appearance::SCALE_RANGE;

/// Sent with the new percentage whenever the interface scale changes.
pub const SCALE_EVENT: &str = "interface-scale";

/// Short side, in logical pixels, of the monitor the interface is drawn for.
const REFERENCE_SHORT_SIDE: f64 = 1080.0;
const MIN_WINDOW: (f64, f64) = (800.0, 600.0);

/// Interface scale in percent for a monitor of this logical size.
///
/// The short side decides, so a portrait monitor is not mistaken for a tall
/// one. Steps of five keep the figure readable, and it never goes below 100.
#[must_use]
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub fn automatic_scale(width: f64, height: f64) -> u16 {
    let steps = (width.min(height) / REFERENCE_SHORT_SIDE * 20.0).round();
    if !steps.is_finite() {
        return 100;
    }
    (steps * 5.0).clamp(100.0, f64::from(*SCALE_RANGE.end())) as u16
}

/// Logical size of a new window on a monitor of this logical size.
#[must_use]
pub fn window_size(width: f64, height: f64) -> (f64, f64) {
    let tall = (height * 0.85).max(MIN_WINDOW.1).min(height);
    // An ultrawide monitor should not get an ultrawide reader.
    let wide = (width * 0.8).min(tall * 1.8).max(MIN_WINDOW.0).min(width);
    (wide.round(), tall.round())
}

/// The scale in use: the chosen one, or the monitor's.
#[derive(Default)]
pub struct InterfaceScale(Mutex<Current>);

#[derive(Default)]
struct Current {
    chosen: Option<u16>,
    applied: u16,
}

impl InterfaceScale {
    /// Replaces the chosen scale; `None` follows the monitor.
    pub fn choose(&self, scale: Option<u16>) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).chosen = scale;
    }

    /// The percentage currently applied to the window.
    #[must_use]
    pub fn applied(&self) -> u16 {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .applied
            .max(1)
    }

    /// The scale to apply on a monitor, when it differs from the current one.
    fn next(&self, automatic: u16) -> Option<u16> {
        let mut current = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let wanted = current.chosen.unwrap_or(automatic);
        (current.applied != wanted).then(|| {
            current.applied = wanted;
            wanted
        })
    }
}

/// Logical size of the monitor the window is on.
fn monitor_size(window: &WebviewWindow) -> Option<LogicalSize<f64>> {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())?;
    Some(monitor.size().to_logical(monitor.scale_factor()))
}

/// Gives a new window its first size, before it is shown.
pub fn size_window(window: &WebviewWindow) {
    let Some(monitor) = monitor_size(window) else {
        return;
    };
    let (width, height) = window_size(monitor.width, monitor.height);
    let sized = window
        .set_size(LogicalSize::new(width, height))
        .and_then(|()| window.center());
    if let Err(error) = sized {
        tracing::warn!(%error, "could not size the window for this monitor");
    }
}

/// Applies the chosen or automatic scale if the current one no longer fits.
pub fn refresh_scale(window: &WebviewWindow) {
    let Some(state) = window.try_state::<InterfaceScale>() else {
        return;
    };
    let automatic =
        monitor_size(window).map_or(100, |size| automatic_scale(size.width, size.height));
    let Some(scale) = state.next(automatic) else {
        return;
    };
    if let Err(error) = window.set_zoom(f64::from(scale) / 100.0) {
        tracing::warn!(%error, scale, "could not scale the interface");
        return;
    }
    tracing::info!(scale, "interface scale applied");
    let _ = window.emit(SCALE_EVENT, scale);
}

#[cfg(test)]
mod tests {
    use super::{InterfaceScale, automatic_scale, window_size};

    #[test]
    fn scale_grows_with_the_short_side_of_the_monitor() {
        for (width, height, scale) in [
            (1366.0, 768.0, 100),
            (1920.0, 1080.0, 100),
            (1920.0, 1200.0, 110),
            (2560.0, 1440.0, 135),
            (3440.0, 1440.0, 135),
            (3840.0, 2160.0, 200),
            // Portrait: as narrow as a 1080p monitor, not taller.
            (1080.0, 1920.0, 100),
            (7680.0, 4320.0, 250),
            (0.0, 0.0, 100),
            (f64::NAN, f64::NAN, 100),
        ] {
            assert_eq!(automatic_scale(width, height), scale, "{width}x{height}");
        }
    }

    #[test]
    fn a_new_window_fills_most_of_the_monitor_and_never_more() {
        assert_eq!(window_size(2560.0, 1440.0), (2048.0, 1224.0));
        assert_eq!(window_size(1920.0, 1080.0), (1536.0, 918.0));
        assert_eq!(window_size(3440.0, 1440.0), (2203.0, 1224.0));
        for (width, height) in [(1080.0, 1920.0), (1024.0, 600.0), (640.0, 480.0)] {
            let (wide, tall) = window_size(width, height);
            assert!(
                wide <= width && tall <= height,
                "{width}x{height} got {wide}x{tall}"
            );
        }
    }

    #[test]
    fn a_chosen_scale_wins_until_it_is_cleared() {
        let scale = InterfaceScale::default();
        assert_eq!(scale.next(135), Some(135));
        assert_eq!(scale.next(135), None);
        scale.choose(Some(90));
        assert_eq!(scale.next(135), Some(90));
        // Moving to another monitor leaves a chosen scale alone.
        assert_eq!(scale.next(110), None);
        scale.choose(None);
        assert_eq!(scale.next(110), Some(110));
        assert_eq!(scale.applied(), 110);
    }
}

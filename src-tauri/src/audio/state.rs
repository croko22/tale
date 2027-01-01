//! Dormant application-owned queue lifecycle; no engine or device starts at boot.

use std::sync::{Condvar, Mutex};

use super::AudioQueue;
use crate::error::AppError;

#[derive(Default)]
struct Lifecycle {
    queue: Option<AudioQueue>,
    closed: bool,
    joining: bool,
}

/// Managed audio lifecycle, initially empty until a real engine and sink exist.
///
/// Shutdown permanently closes admission and joins the queue before the app
/// flushes progress and logs. Joins happen outside the state lock.
#[derive(Default)]
pub struct AudioState {
    lifecycle: Mutex<Lifecycle>,
    joined: Condvar,
}

impl AudioState {
    /// Installs an initialized queue when the application has none.
    ///
    /// The caller retains the queue's event receiver. This does not create an
    /// engine, select a voice, or start playback on its own.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Internal`] after shutdown, for an occupied state, or
    /// if the state is poisoned. A rejected queue is shut down on return.
    pub fn install(&self, queue: AudioQueue) -> Result<(), AppError> {
        {
            let mut lifecycle = self
                .lifecycle
                .lock()
                .map_err(|_| AppError::Internal("audio state lock poisoned".into()))?;
            if lifecycle.closed {
                return Err(AppError::Internal("audio state is shut down".into()));
            }
            if lifecycle.queue.is_some() {
                return Err(AppError::Internal("audio state already has a queue".into()));
            }
            lifecycle.queue = Some(queue);
        }
        Ok(())
    }

    /// Replaces an idle or running queue, returning the previous one for joining
    /// outside the lifecycle lock. Shutdown still permanently closes admission.
    ///
    /// # Errors
    /// Returns an internal error after shutdown or on a poisoned lock.
    pub fn replace(&self, queue: AudioQueue) -> Result<Option<AudioQueue>, AppError> {
        let mut lifecycle = self
            .lifecycle
            .lock()
            .map_err(|_| AppError::Internal("audio state lock poisoned".into()))?;
        if lifecycle.closed {
            return Err(AppError::Internal("audio state is shut down".into()));
        }
        Ok(lifecycle.queue.replace(queue))
    }

    /// True when a queue is installed and the state is open.
    #[must_use]
    pub fn has_queue(&self) -> bool {
        self.lifecycle
            .lock()
            .is_ok_and(|lifecycle| !lifecycle.closed && lifecycle.queue.is_some())
    }

    /// Runs `action` with the installed queue.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Internal`] when the state is closed, has no queue,
    /// or its lock is poisoned, plus whatever `action` returns.
    pub fn with_queue<T>(
        &self,
        action: impl FnOnce(&AudioQueue) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        let lifecycle = self
            .lifecycle
            .lock()
            .map_err(|_| AppError::Internal("audio state lock poisoned".into()))?;
        if lifecycle.closed {
            return Err(AppError::Internal("audio state is shut down".into()));
        }
        let queue = lifecycle
            .queue
            .as_ref()
            .ok_or_else(|| AppError::Internal("narration has not started yet".into()))?;
        action(queue)
    }

    /// Stops and joins the queue, even when the lock was poisoned.
    ///
    /// Repeated calls are harmless; no queue can be installed afterward.
    pub fn shutdown(&self) {
        let queue = {
            let mut lifecycle = self
                .lifecycle
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            while lifecycle.joining {
                lifecycle = self
                    .joined
                    .wait(lifecycle)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            lifecycle.closed = true;
            lifecycle.joining = true;
            lifecycle.queue.take()
        };
        drop(queue);
        let mut lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        lifecycle.joining = false;
        self.joined.notify_all();
    }
}

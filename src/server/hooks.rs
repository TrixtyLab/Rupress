use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use serde_json::Value;
use tokio::sync::oneshot;

use crate::types::{HookTsfn, JsHookOutcome, JsHookPayload};

/**
 * Maximum number of hook calls waiting for a JavaScript answer.
 *
 * The limit mirrors the queue of the dispatcher: an unresponsive event loop
 * cannot grow the map without bounds.
 */
const MAX_PENDING_HOOKS: usize = 4096;

/**
 * Why a JavaScript hook could not produce a value.
 */
#[derive(Debug)]
pub enum HookError {
    /// The hook did not answer within the configured timeout.
    Timeout,
    /// The dispatcher is missing or the call could not be queued.
    Unavailable(String),
    /// The hook threw an unexpected error or returned an invalid value.
    Failed(String),
    /// The hook threw an `HttpError` with a status that must be preserved.
    Status(u16, String),
}

/**
 * The bridge between the HTTP engine and the asynchronous hooks of JavaScript.
 */
pub struct HookRuntime {
    dispatcher: Option<Arc<HookTsfn>>,
    pending: Arc<Mutex<HashMap<u32, oneshot::Sender<JsHookOutcome>>>>,
    next_id: Arc<AtomicU32>,
}

impl HookRuntime {
    pub fn new(
        dispatcher: Option<Arc<HookTsfn>>,
        pending: Arc<Mutex<HashMap<u32, oneshot::Sender<JsHookOutcome>>>>,
        next_id: Arc<AtomicU32>,
    ) -> Self {
        Self {
            dispatcher,
            pending,
            next_id,
        }
    }

    /**
     * Invokes a JavaScript hook and waits for its answer.
     */
    pub async fn invoke(
        &self,
        kind: &str,
        payload: Value,
        timeout: Duration,
    ) -> Result<Value, HookError> {
        let Some(dispatcher) = &self.dispatcher else {
            return Err(HookError::Unavailable(
                "the JavaScript hook dispatcher is not registered".to_string(),
            ));
        };

        let payload = serde_json::to_string(&payload)
            .map_err(|err| HookError::Failed(format!("cannot serialize the hook payload: {}", err)))?;

        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel::<JsHookOutcome>();

        {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());

            if pending.len() >= MAX_PENDING_HOOKS {
                return Err(HookError::Unavailable(
                    "too many pending JavaScript hooks".to_string(),
                ));
            }

            pending.insert(id, tx);
        }

        let status = dispatcher.call(
            JsHookPayload {
                id,
                kind: kind.to_string(),
                payload,
            },
            ThreadsafeFunctionCallMode::NonBlocking,
        );

        if status != napi::Status::Ok {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.remove(&id);

            return Err(HookError::Unavailable(format!(
                "the JavaScript hook dispatcher rejected the call ({:?})",
                status
            )));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(outcome)) => {
                if outcome.ok == Some(true) {
                    match outcome.value {
                        Some(value) => serde_json::from_str(&value)
                            .map_err(|err| HookError::Failed(format!("invalid hook result: {}", err))),
                        None => Ok(Value::Null),
                    }
                } else {
                    let message = outcome
                        .error
                        .unwrap_or_else(|| "the hook failed without a message".to_string());

                    match outcome.status.filter(|status| (400..=599).contains(status)) {
                        Some(status) => Err(HookError::Status(status, message)),
                        None => Err(HookError::Failed(message)),
                    }
                }
            }
            Ok(Err(_)) => Err(HookError::Unavailable(
                "the JavaScript hook was dropped".to_string(),
            )),
            Err(_) => {
                let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
                pending.remove(&id);
                Err(HookError::Timeout)
            }
        }
    }
}

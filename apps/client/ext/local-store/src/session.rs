use std::{
    sync::{Condvar, Mutex},
    time::Duration,
};

use rusqlite::Connection;

use crate::connection::{OpenError, Session};

pub(crate) struct Store {
    state: Mutex<State>,
    opened: Condvar,
}

enum State {
    Closed,
    Opening,
    Ready(Session),
}

impl Store {
    pub(crate) const fn new() -> Self {
        Self {
            state: Mutex::new(State::Closed),
            opened: Condvar::new(),
        }
    }

    pub(crate) fn access<T>(
        &self,
        reset: bool,
        open: impl FnOnce(bool) -> Result<Session, OpenError>,
        operation: impl FnOnce(&mut Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let state = self
            .state
            .lock()
            .map_err(|_| "Store worker is unavailable")?;
        let (mut state, _) = self
            .opened
            .wait_timeout_while(state, Duration::from_secs(2), |state| {
                matches!(state, State::Opening)
            })
            .map_err(|_| "Store worker is unavailable")?;

        match &mut *state {
            State::Ready(_) if reset => return Err("STORE_RESET_NOT_ALLOWED".into()),
            State::Ready(session) => return operation(&mut session.db),
            State::Opening => return Err("STORE_OPENING".into()),
            State::Closed => *state = State::Opening,
        }
        // Reserve initialization without holding the mutex. Keychain access,
        // migrations, and recovery all run with only the interprocess file lock.
        drop(state);
        let session = open(reset);
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Store worker is unavailable")?;
        self.opened.notify_all();
        let session = match session {
            Ok(session) => session,
            Err(error) => {
                *state = State::Closed;
                return Err(error.code());
            }
        };
        *state = State::Ready(session);
        let State::Ready(session) = &mut *state else {
            unreachable!()
        };
        operation(&mut session.db)
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn recover(
        &self,
        recovery: impl FnOnce(Option<Session>) -> Result<(), OpenError>,
    ) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Store worker is unavailable")?;
        if matches!(*state, State::Opening) {
            return Err("STORE_OPENING".into());
        }
        let session = match std::mem::replace(&mut *state, State::Opening) {
            State::Ready(session) => Some(session),
            State::Closed => None,
            State::Opening => unreachable!(),
        };
        // Block new bridge work until the filesystem and Keychain phases finish.
        drop(state);
        let result = recovery(session);
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Store worker is unavailable")?;
        *state = State::Closed;
        self.opened.notify_all();
        result.map_err(OpenError::code)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initialization_releases_the_mutex_and_failure_allows_retry() {
        let store = Store::new();
        let locked_code = if cfg!(target_os = "linux") {
            "LINUX_CREDENTIAL_LOCKED"
        } else {
            "STORE_CREDENTIAL_LOCKED"
        };
        for reset in [false, true] {
            let result = store.access(
                reset,
                |requested_reset| {
                    assert_eq!(requested_reset, reset);
                    assert!(matches!(*store.state.try_lock().unwrap(), State::Opening));
                    Err(OpenError::CredentialLocked)
                },
                |_| panic!("an unopened store cannot execute a query"),
            );
            assert_eq!(result, Err::<(), _>(locked_code.into()));
            assert!(matches!(*store.state.lock().unwrap(), State::Closed));
        }
    }
}

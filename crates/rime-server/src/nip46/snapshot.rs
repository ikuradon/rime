use std::{
  collections::HashMap,
  sync::{PoisonError, RwLock},
};

use nostr::prelude::PublicKey;
use rime_api::{ClientSession, ClientState};

use crate::{ports::KnownClients, store::Id};

#[derive(Default)]
pub(crate) struct SessionSnapshot(RwLock<HashMap<(Id, Id), (u64, ClientState)>>);

impl SessionSnapshot {
  pub(crate) fn apply(&self, session: &ClientSession) {
    // The answer about a client without a row: there was no session to end.
    if session.generation == 0 {
      return;
    }
    let mut rows = self.0.write().unwrap_or_else(PoisonError::into_inner);
    let key = (session.signer_key.to_bytes(), session.client_key.to_bytes());
    let current = rows.entry(key).or_insert((0, ClientState::LoggedOut));
    if session.generation > current.0 {
      *current = (session.generation, session.state);
    }
  }

  // Called only by the SQLite writer, in commit order with apply().
  pub(crate) fn remove(&self, keys: &[(Id, Id)]) {
    let mut rows = self.0.write().unwrap_or_else(PoisonError::into_inner);
    for key in keys {
      rows.remove(key);
    }
  }
}

impl KnownClients for SessionSnapshot {
  fn state(&self, signer: &PublicKey, client: &PublicKey) -> Option<ClientState> {
    self
      .0
      .read()
      .unwrap_or_else(PoisonError::into_inner)
      .get(&(*signer.as_bytes(), *client.as_bytes()))
      .map(|(_, state)| *state)
  }
}

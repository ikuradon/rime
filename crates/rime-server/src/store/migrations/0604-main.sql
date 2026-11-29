CREATE INDEX active_reshares_by_donor ON enrollments (initiator, account_id, id, recipient, pair_id)
  WHERE kind = 'reshare' AND phase = 'active';

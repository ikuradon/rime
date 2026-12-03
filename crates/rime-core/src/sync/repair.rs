//! Public evidence and the signed extension of a log repair grant.
//!
//! The range check authenticates ordering, authors, and commitments. The kit
//! must separately diagnose X with the current plaintext reader and supply
//! the authenticated registration and member snapshots for its repair round.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use super::*;

/// A checkpoint's complete public evidence.
#[derive(Clone, Copy, Debug)]
pub struct RepairCheckpoint<'a> {
  /// Signed header.
  pub header: &'a SyncRecordHeader,
  /// Publication metadata.
  pub info: &'a CheckpointInfo,
  /// The committed parts in order.
  pub parts: &'a [EpochPart],
  /// All committed sealed wraps.
  pub wraps: &'a [SyncKeyWrap],
}

/// An entry read back from the published range.
#[derive(Clone, Copy, Debug)]
pub enum RepairEntry<'a> {
  /// An ordinary record with its committed ciphertext.
  Record(&'a SyncRecord),
  /// A checkpoint with its committed parts and wraps.
  Checkpoint(RepairCheckpoint<'a>),
}

pub use rime_api::RepairEnrollment;

/// Inputs pinned by the recovery round.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RepairBoundary {
  /// First failed position (X).
  pub failed: SyncHead,
  /// The head pinned at begin (H).
  pub head: SyncHead,
  /// The member version pinned by begin, independently of H.
  pub registration_version: u64,
}

#[derive(Clone, Debug)]
struct PublicRepairRange {
  end: TrustAnchor,
  max_rule_position: usize,
  authors: BTreeSet<[u8; 32]>,
}

/// Authenticated public range, constructed only by [`check_repair_range`].
#[derive(Clone, Debug)]
pub struct VerifiedRepairRange {
  previous: TrustAnchor,
  public: PublicRepairRange,
  boundary: RepairBoundary,
  descendants: BTreeSet<[u8; 32]>,
  registrations: [u8; 32],
}

impl VerifiedRepairRange {
  /// The last good head (P).
  pub const fn previous(&self) -> &SyncHead {
    self.previous.head()
  }

  /// The first failed entry and pinned endpoint.
  pub const fn boundary(&self) -> &RepairBoundary {
    &self.boundary
  }

  /// The release rules used to verify the range.
  pub fn rules(&self) -> &'static SyncRules {
    current_sync_rules()
  }

  /// The authenticated authors and delegators (S), sorted and unique.
  pub fn authors(&self) -> impl Iterator<Item = Hex32> + '_ {
    self.public.authors.iter().map(Hex32::from_bytes)
  }

  /// The enrollment descendants (D), sorted and unique.
  pub fn descendants(&self) -> impl Iterator<Item = Hex32> + '_ {
    self.descendants.iter().map(Hex32::from_bytes)
  }

  /// Whether the key can authorize repair at both pinned endpoints.
  pub fn is_repair_kit(&self, kit: PublicKey) -> bool {
    let bytes = kit.to_bytes();
    self.previous.recoverers().contains(&kit)
      && self.public.end.recoverers().contains(&kit)
      && !self.public.authors.contains(&bytes)
      && !self.descendants.contains(&bytes)
  }

  /// Commitments to the independently derived authors and descendants.
  ///
  /// # Errors
  /// The number of keys cannot be represented by the wire format.
  pub fn target_commitments(
    &self,
  ) -> Result<(rime_api::LogRepairTargets, rime_api::LogRepairTargets)> {
    fn commitment(set: &BTreeSet<[u8; 32]>) -> Result<rime_api::LogRepairTargets> {
      let set = set_commitment(set)?;
      Ok(rime_api::LogRepairTargets {
        count: set.count,
        digest: Hex32::from_bytes(&set.digest),
      })
    }
    Ok((
      commitment(&self.public.authors)?,
      commitment(&self.descendants)?,
    ))
  }

  /// Reads the grant only after verifying the candidate against the round and
  /// public log. The caller must still apply the live registry publish checks.
  ///
  /// # Errors
  /// The candidate is malformed or does not cover this repair round.
  pub fn candidate_grant(
    &self,
    checkpoint: RepairCheckpoint<'_>,
    round: &RepairRound,
  ) -> Result<RecoveryGrant> {
    let (public, _, _) = self.check_checkpoint(checkpoint, round, true)?;
    match public.authorization {
      Authorization::Granted(grant) => Ok(*grant),
      Authorization::Publisher => Err(Error::Sync("missing repair grant")),
    }
  }

  /// Verify that a grant covers this exact evidence and that its kit was a
  /// recoverer at P and H.
  ///
  /// # Errors
  ///
  /// Returns an error for a mismatched range, authority, or signature.
  pub fn check_grant(&self, grant: &RecoveryGrant) -> Result<()> {
    self.check_grant_rules(grant, true)
  }

  fn check_grant_rules(&self, grant: &RecoveryGrant, current_only: bool) -> Result<()> {
    let repair = repair_extension(grant)?;
    self
      .public
      .check_grant(&self.previous, &self.boundary, grant, current_only)?;
    let kit = grant.grantor.to_bytes();
    let grantee = grant.grantee().to_bytes();
    if repair.registration_version != self.boundary.registration_version
      || repair.descendants != set_commitment(&self.descendants)?
      || repair.registrations != self.registrations
      || self.descendants.contains(&kit)
      || self.descendants.contains(&grantee)
    {
      return Err(Error::Sync(
        "repair grant does not cover the verified range",
      ));
    }
    Ok(())
  }

  fn check_checkpoint(
    &self,
    cp: RepairCheckpoint<'_>,
    round: &RepairRound,
    current_only: bool,
  ) -> Result<(PublicCheckpoint, Vec<PublicKey>, [u8; 32])> {
    let (public, recipients, root) = self.public.end.check_range_checkpoint(cp)?;
    let grant = checkpoint_grant(&public)?;
    // A published checkpoint can carry a diagnosis made under an older
    // rule in this series. The live publish gate requires the current rule.
    self.check_grant_rules(grant, current_only)?;
    let repair = repair_extension(grant)?;
    if repair.store != round.store.to_bytes()
      || repair.repair_id != round.repair_id.to_bytes()
      || repair.generation != round.generation
      || recipients.iter().any(|key| {
        self.public.authors.contains(&key.to_bytes()) || self.descendants.contains(&key.to_bytes())
      })
    {
      return Err(Error::Sync("repair round or members differ"));
    }
    Ok((public, recipients, root))
  }

  /// Checks the new checkpoint's public grant against a pinned round and
  /// the independently verified range, without applying its state.
  ///
  /// # Errors
  ///
  /// Returns an error for mismatched public evidence, targets or round.
  pub fn follow(&self, cp: RepairCheckpoint<'_>, round: &RepairRound) -> Result<TrustAnchor> {
    let (public, _, _) = self.check_checkpoint(cp, round, false)?;
    Ok(TrustAnchor {
      account: self.public.end.account,
      head: head_of(cp.header),
      epoch: cp.info.epoch,
      authority: public.authority,
    })
  }

  /// Opens the granted checkpoint, after the caller independently
  /// diagnosed X (or authenticated the kit's handoff as the new device).
  ///
  /// # Errors
  ///
  /// Returns an error for mismatched public evidence, round or state.
  pub fn open(
    &self,
    own: &DeviceKey,
    cp: RepairCheckpoint<'_>,
    round: &RepairRound,
  ) -> Result<OpenedCheckpoint> {
    let (public, recipients, root) = self.check_checkpoint(cp, round, false)?;
    open_body(
      own,
      &self.public.end.account,
      cp.header,
      cp.info,
      cp.parts,
      cp.wraps,
      public,
      &recipients,
      &root,
    )
  }

  /// Checks a repair checkpoint for the repair publish gate. The caller
  /// supplies the pinned round, authoritative deadline tombstones and the
  /// current registry inside its publish transaction.
  ///
  /// # Errors
  ///
  /// Returns an error for mismatched public evidence, round or registry facts.
  pub fn check_publish(
    &self,
    cp: RepairCheckpoint<'_>,
    round: &RepairRound,
    expired: &[PublicKey],
    registry: &impl PublishRegistry,
  ) -> Result<TrustAnchor> {
    let (public, recipients, _) = self.check_checkpoint(cp, round, true)?;
    let Authorization::Granted(grant) = &public.authorization else {
      return Err(Error::Sync("missing repair grant"));
    };
    let repair = grant
      .repair
      .as_ref()
      .ok_or(Error::Sync("missing repair grant"))?;
    if repair.expired != normalized_keys(expired, 0, MAX_RECOVERERS)? {
      return Err(Error::Sync("repair deadline tombstones differ"));
    }
    check_registry(grant, registry)?;
    check_roles(
      &self.public.end.account,
      cp.info.member_version,
      &recipients,
      &public.authority,
      registry,
    )?;
    Ok(TrustAnchor {
      account: self.public.end.account,
      head: head_of(cp.header),
      epoch: cp.info.epoch,
      authority: public.authority,
    })
  }
}

fn checkpoint_grant(public: &PublicCheckpoint) -> Result<&RecoveryGrant> {
  match &public.authorization {
    Authorization::Granted(grant) => Ok(grant),
    Authorization::Publisher => Err(Error::Sync("missing repair grant")),
  }
}

fn repair_extension(grant: &RecoveryGrant) -> Result<&RepairGrant> {
  grant
    .repair
    .as_deref()
    .ok_or(Error::Sync("missing repair grant"))
}

/// The signed boundary of a published repair: P, X and H (the grant's
/// `previous`, `failed` and `base`). Only [`TrustAnchor::repair_boundary`]
/// returns it, after verifying the checkpoint at the reader's own anchor. It
/// is read-only: it is not evidence for [`TrustAnchor::follow_repaired`] and
/// cannot be used to accept, open or publish anything.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PublishedRepairBoundary {
  /// The last verified head before the repaired range (P).
  pub previous: SyncHead,
  /// The first failed position (X).
  pub failed: SyncHead,
  /// The repaired head (H), which the repair checkpoint follows.
  pub head: SyncHead,
}

impl PublicRepairRange {
  fn check_grant(
    &self,
    previous: &TrustAnchor,
    boundary: &RepairBoundary,
    grant: &RecoveryGrant,
    current_only: bool,
  ) -> Result<()> {
    let r = repair_extension(grant)?;
    let kit = grant.grantor.to_bytes();
    let grantee = grant.grantee();
    let rules = current_sync_rules();
    let diagnosis_position = rules::series_position(&r.rules_id, rules);
    if grant.account != previous.account
      || grant.base != self.end.head
      || Some(grant.epoch) != self.end.epoch.checked_add(1)
      || (current_only && r.rules_id != rules.rules_id)
      || diagnosis_position.is_none_or(|position| position < self.max_rule_position)
      || r.api_protocol != u64::from(rules.api_protocol)
      || r.series != u64::from(rules.series)
      || r.previous != previous.head
      || r.failed != boundary.failed
      || r.authors != set_commitment(&self.authors)?
      || self.authors.contains(&kit)
      || self.authors.contains(&grantee.to_bytes())
      || r.expired.contains(&grant.grantor)
      || !previous.recoverers().contains(&grant.grantor)
      || !self.end.recoverers().contains(&grant.grantor)
      || previous.publishers().contains(&grantee)
      || previous.recoverers().contains(&grantee)
      || self.end.publishers().contains(&grantee)
      || self.end.recoverers().contains(&grantee)
    {
      return Err(Error::Sync(
        "repair grant does not cover the verified range",
      ));
    }
    grant.check_signature()
  }
}

impl TrustAnchor {
  /// Follows a published repair checkpoint from the last good anchor P.
  ///
  /// The caller must have independently observed a plaintext failure at
  /// `failed` (X, immediately after P) using the current rules. It must first
  /// authenticate X's public evidence and rule out transport failures and
  /// incomplete or changed evidence. For ordinary records it must also
  /// corroborate the epoch key. This method checks the public chain and the
  /// signed repair commitments without applying X–H.
  /// Registry facts, including descendants and the repair round, are checked
  /// at publication, which requires its own [`VerifiedRepairRange`].
  ///
  /// # Errors
  ///
  /// The public chain, observed head or repair checkpoint fails verification.
  pub fn follow_repaired(
    &self,
    failed: &SyncHead,
    entries: &[RepairEntry<'_>],
    cp: RepairCheckpoint<'_>,
  ) -> Result<Self> {
    let (public, _, _) = self.check_repaired(failed, entries, cp)?;
    Ok(Self {
      account: self.account,
      head: head_of(cp.header),
      epoch: cp.info.epoch,
      authority: public.authority,
    })
  }

  /// Opens a published repair checkpoint with this device's committed wrap.
  ///
  /// Requires the same independent observation as [`Self::follow_repaired`].
  /// Verifies the decrypted body against the signed state commitment.
  ///
  /// # Errors
  ///
  /// The public verification fails, or the wrap or body fails to open or match.
  pub fn open_repaired(
    &self,
    own: &DeviceKey,
    failed: &SyncHead,
    entries: &[RepairEntry<'_>],
    cp: RepairCheckpoint<'_>,
  ) -> Result<OpenedCheckpoint> {
    let (public, recipients, root) = self.check_repaired(failed, entries, cp)?;
    open_body(
      own,
      &self.account,
      cp.header,
      cp.info,
      cp.parts,
      cp.wraps,
      public,
      &recipients,
      &root,
    )
  }

  /// Reads the signed boundary of a repair checkpoint that directly follows
  /// this anchor, for a reader that met it on the ordinary path (for example
  /// a device whose verified head is inside the repaired range).
  ///
  /// The checkpoint is verified exactly as [`TrustAnchor::follow`] verifies
  /// it (the next epoch at this anchor's head, the wraps, the parts and the
  /// author rule, including the repair grant's signature by a recoverer of
  /// this anchor). Acceptance does not change: ordinary readers still reject
  /// the checkpoint, and nothing here follows or opens it.
  ///
  /// # Errors
  ///
  /// The public verification fails, or the checkpoint carries no repair grant.
  pub fn repair_boundary(&self, cp: RepairCheckpoint<'_>) -> Result<PublishedRepairBoundary> {
    let (public, _, _) = self.check_range_checkpoint(cp)?;
    let grant = checkpoint_grant(&public)?;
    let repair = repair_extension(grant)?;
    Ok(PublishedRepairBoundary {
      previous: repair.previous.clone(),
      failed: repair.failed.clone(),
      head: grant.base.clone(),
    })
  }

  /// Reads whether the checkpoint at this anchor's own head is a published
  /// repair (an H+1 whose grant carries the repair extension), for a reader
  /// that starts from that anchor and so never crosses the repair itself
  /// (for example the recipient of a 4.7 offer sealed at H+1).
  ///
  /// The checkpoint must be the one this anchor was taken at: its header
  /// hashes to this anchor's head, it is of this anchor's epoch, and its
  /// public lists are this anchor's publishers and recoverers. Its parts,
  /// wraps, signatures and any grant are verified as [`TrustAnchor::follow`]
  /// verifies them, except the author rule against the previous anchor,
  /// which this anchor does not hold (the head hash binds the checkpoint
  /// this anchor already accepted). Returns this anchor's head for a repair
  /// checkpoint and `None` for any other checkpoint. Acceptance does not
  /// change, and nothing here follows or opens it.
  ///
  /// # Errors
  ///
  /// The checkpoint is not the one at this anchor's head, or its public
  /// verification fails.
  pub fn repair_at_head(&self, cp: RepairCheckpoint<'_>) -> Result<Option<SyncHead>> {
    if head_of(cp.header) != self.head || cp.info.epoch != self.epoch {
      return Err(Error::Sync("checkpoint is not at this anchor's head"));
    }
    let (recipients, root) = check_wraps(cp.header, cp.info, cp.wraps)?;
    let public = check_public(
      &self.account,
      cp.header,
      cp.info,
      cp.parts,
      None,
      BaseRule::Any,
      (&recipients, &root),
    )?;
    if public.authority != self.authority {
      return Err(Error::Sync("checkpoint lists differ from this anchor"));
    }
    Ok(match public.authorization {
      Authorization::Granted(grant) if grant.repair.is_some() => Some(self.head.clone()),
      Authorization::Granted(_) | Authorization::Publisher => None,
    })
  }

  fn check_repaired(
    &self,
    failed: &SyncHead,
    entries: &[RepairEntry<'_>],
    cp: RepairCheckpoint<'_>,
  ) -> Result<(PublicCheckpoint, Vec<PublicKey>, [u8; 32])> {
    let range = scan_repair_range(self, entries, rules::history(), current_sync_rules())?;
    let (public, recipients, root) = range.public.end.check_range_checkpoint(cp)?;
    let grant = checkpoint_grant(&public)?;
    let repair = repair_extension(grant)?;
    let boundary = RepairBoundary {
      failed: failed.clone(),
      head: grant.base.clone(),
      registration_version: repair.registration_version,
    };
    range.check_boundary(self, &boundary)?;
    range.public.check_grant(self, &boundary, grant, false)?;
    if recipients
      .iter()
      .any(|key| range.public.authors.contains(&key.to_bytes()))
    {
      return Err(Error::Sync("repair recipients include a range author"));
    }
    Ok((public, recipients, root))
  }

  fn check_range_checkpoint(
    &self,
    cp: RepairCheckpoint<'_>,
  ) -> Result<(PublicCheckpoint, Vec<PublicKey>, [u8; 32])> {
    self.check_next(cp.info)?;
    let (recipients, root) = check_wraps(cp.header, cp.info, cp.wraps)?;
    let public = check_public(
      &self.account,
      cp.header,
      cp.info,
      cp.parts,
      Some(&self.authority),
      BaseRule::Exactly(&self.head),
      (&recipients, &root),
    )?;
    Ok((public, recipients, root))
  }
}

/// Verifies the full public chain from P through H, including X, against
/// the current rule series, and derives S and D. The caller supplies an
/// independently verified P and the complete authenticated registrations
/// from the server's pinned boundary. A successful result does not attest
/// to a plaintext failure or to completeness of the registry response.
///
/// # Errors
///
/// Returns an error on missing entries, unmarked or incompatible rules,
/// invalid public evidence, or inconsistent registrations.
pub fn check_repair_range(
  previous: &TrustAnchor,
  boundary: &RepairBoundary,
  entries: &[RepairEntry<'_>],
  registrations: &[RepairEnrollment],
) -> Result<VerifiedRepairRange> {
  check_repair_range_in(
    previous,
    boundary,
    entries,
    registrations,
    rules::history(),
    current_sync_rules(),
  )
}

fn check_repair_range_in(
  previous: &TrustAnchor,
  boundary: &RepairBoundary,
  entries: &[RepairEntry<'_>],
  registrations: &[RepairEnrollment],
  history: &[SyncRules],
  current: &SyncRules,
) -> Result<VerifiedRepairRange> {
  let range = scan_repair_range(previous, entries, history, current)?;
  range.check_boundary(previous, boundary)?;
  let (descendants, registrations) = check_registrations(
    previous,
    boundary,
    &range.heads,
    &range.public.authors,
    registrations,
  )?;
  Ok(VerifiedRepairRange {
    previous: previous.clone(),
    public: range.public,
    boundary: boundary.clone(),
    descendants,
    registrations,
  })
}

struct ScannedRepairRange {
  public: PublicRepairRange,
  heads: BTreeMap<u64, (Hex32, u64)>,
  member_version: u64,
}

impl ScannedRepairRange {
  fn check_boundary(&self, previous: &TrustAnchor, boundary: &RepairBoundary) -> Result<()> {
    if self.public.end.head != boundary.head
      || previous.head.seq.checked_add(1) != Some(boundary.failed.seq)
      || self
        .heads
        .get(&boundary.failed.seq)
        .is_none_or(|(hash, _)| *hash != boundary.failed.hash)
      || self.member_version > boundary.registration_version
    {
      return Err(Error::Sync("repair range endpoints differ"));
    }
    Ok(())
  }
}

fn scan_repair_range(
  previous: &TrustAnchor,
  entries: &[RepairEntry<'_>],
  history: &[SyncRules],
  current: &SyncRules,
) -> Result<ScannedRepairRange> {
  let mut anchor = previous.clone();
  let mut authors = BTreeSet::new();
  let mut heads = BTreeMap::new();
  let mut max_rule_position = 0;
  let mut member_version = 0;
  for entry in entries {
    let header = match entry {
      RepairEntry::Record(record) => &record.header,
      RepairEntry::Checkpoint(checkpoint) => checkpoint.header,
    };
    let position = header
      .rules_id
      .as_ref()
      .and_then(|id| rules::position_in(history, id, current))
      .ok_or(Error::Sync("unmarked or incompatible repair rules"))?;
    // During a rollout, older writers can append after newer ones. The
    // diagnosis still has to cover the newest rule used anywhere in the range.
    max_rule_position = max_rule_position.max(position);
    match entry {
      RepairEntry::Record(record) => {
        let members: Vec<_> = anchor
          .publishers()
          .iter()
          .chain(anchor.recoverers())
          .copied()
          .collect();
        anchor = anchor.extend(std::slice::from_ref(header), Some(&members))?;
        if ciphertext_hash(&record.ciphertext)? != header.ciphertext_hash.to_bytes() {
          return Err(Error::Sync(
            "repair ciphertext differs from the signed header",
          ));
        }
      }
      RepairEntry::Checkpoint(cp) => {
        let (public, _, _) = anchor.check_range_checkpoint(*cp)?;
        if let Authorization::Granted(grant) = public.authorization {
          authors.insert(grant.grantor.to_bytes());
        }
        if cp.info.member_version < member_version {
          return Err(Error::Sync("repair member version went backwards"));
        }
        member_version = cp.info.member_version;
        anchor = TrustAnchor {
          account: anchor.account,
          head: head_of(header),
          epoch: header.epoch,
          authority: public.authority,
        };
      }
    }
    authors.insert(header.author_key.to_bytes());
    heads.insert(anchor.head.seq, (anchor.head.hash.clone(), member_version));
  }
  Ok(ScannedRepairRange {
    public: PublicRepairRange {
      end: anchor,
      max_rule_position,
      authors,
    },
    heads,
    member_version,
  })
}

fn check_registrations(
  previous: &TrustAnchor,
  boundary: &RepairBoundary,
  heads: &BTreeMap<u64, (Hex32, u64)>,
  authors: &BTreeSet<[u8; 32]>,
  registrations: &[RepairEnrollment],
) -> Result<(BTreeSet<[u8; 32]>, [u8; 32])> {
  let mut sorted: Vec<_> = registrations.iter().collect();
  sorted.sort_unstable_by_key(|reg| (reg.head.seq, reg.member_version, reg.enrollment_id.as_str()));
  let mut edges = BTreeMap::<_, Vec<_>>::new();
  let mut ids = BTreeSet::new();
  let mut last_version = 0;
  let mut digest = Sha256::new();
  digest.update(b"rime/sync/v1/repair-enrollments");
  for reg in sorted {
    if reg.account_id.to_bytes() != previous.account
      || !ids.insert(reg.enrollment_id.as_str())
      || heads
        .get(&reg.head.seq)
        .is_none_or(|(hash, version)| *hash != reg.head.hash || reg.member_version < *version)
      || reg.member_version == 0
      || reg.member_version < last_version
      || reg.member_version > boundary.registration_version
    {
      return Err(Error::Sync(
        "repair enrollment is outside its authenticated boundary",
      ));
    }
    last_version = reg.member_version;
    let initiator = public_key(&reg.initiator)?.to_bytes();
    let recipient = public_key(&reg.recipient)?.to_bytes();
    if initiator == recipient {
      return Err(Error::Sync(
        "repair enrollment has the same initiator and recipient",
      ));
    }
    edges.entry(initiator).or_default().push(recipient);
    digest.update(reg.enrollment_id.to_bytes());
    digest.update([match reg.purpose {
      rime_api::KeyPurpose::User => 1,
      rime_api::KeyPurpose::Signer => 2,
    }]);
    digest.update(initiator);
    digest.update(recipient);
    digest.update(reg.head.seq.to_be_bytes());
    digest.update(reg.head.hash.to_bytes());
    digest.update(reg.member_version.to_be_bytes());
  }
  let mut result = BTreeSet::new();
  let mut pending: Vec<_> = authors.iter().copied().collect();
  while let Some(key) = pending.pop() {
    if let Some(children) = edges.remove(&key) {
      pending.extend(children.into_iter().filter(|child| result.insert(*child)));
    }
  }
  Ok((result, digest.finalize().into()))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SetCommitment {
  count: u64,
  digest: [u8; 32],
}

fn set_commitment(set: &BTreeSet<[u8; 32]>) -> Result<SetCommitment> {
  let count = u64::try_from(set.len()).map_err(|_| Error::Sync("target count"))?;
  let mut digest = Sha256::new();
  digest.update(b"rime/sync/v1/repair-targets");
  digest.update(count.to_be_bytes());
  for key in set {
    digest.update(key);
  }
  Ok(SetCommitment {
    count,
    digest: digest.finalize().into(),
  })
}

impl SetCommitment {
  fn write(&self, w: &mut Writer) {
    w.u64(self.count);
    w.bytes(&self.digest);
  }

  fn read(r: &mut Reader<'_>) -> Result<Self> {
    Ok(Self {
      count: r.u64()?,
      digest: r.array()?,
    })
  }
}

/// The store and one pinned recovery attempt.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RepairRound {
  /// Stable identifier of the authenticated store.
  pub store: Hex32,
  /// The recovery attempt.
  pub repair_id: Hex32,
  /// Generation of this attempt.
  pub generation: u64,
}

/// Registry facts and reconstructed state checked by the kit before signing.
#[derive(Clone, Copy)]
pub struct RepairGrantDraft<'a> {
  /// The pinned round.
  pub round: &'a RepairRound,
  /// The exact member version after target, deadline, and kit revocation.
  pub member_version: u64,
  /// The exact roles at that version; the union receives wraps.
  pub roles: &'a MemberRoles,
  /// Independently authenticated member keys eligible before these removals.
  pub eligible: &'a [PublicKey],
  /// Keys whose existing kit revocation deadlines have taken effect.
  pub expired: &'a [PublicKey],
  /// Secret random salt shared with N in the encrypted recovery capsule.
  pub salt: &'a [u8; 32],
  /// The independently reconstructed checkpoint state from the capsule.
  pub state: &'a [u8],
}

impl std::fmt::Debug for RepairGrantDraft<'_> {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("RepairGrantDraft")
      .field("member_version", &self.member_version)
      .finish_non_exhaustive()
  }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RepairGrant {
  store: [u8; 32],
  repair_id: [u8; 32],
  generation: u64,
  api_protocol: u64,
  pub(super) rules_id: Hex32,
  series: u64,
  previous: SyncHead,
  failed: SyncHead,
  registration_version: u64,
  authors: SetCommitment,
  descendants: SetCommitment,
  registrations: [u8; 32],
  member_version: u64,
  members: [u8; 32],
  expired: Vec<PublicKey>,
  state: [u8; 32],
}

// Fixed fields and one canonical list of deadline tombstones.
pub(super) const REPAIR_GRANT_MAX_LEN: usize =
  32 + 32 + 8 + 8 + 32 + 8 + 40 + 40 + 8 + 40 + 40 + 32 + 8 + 32 + RECOVERERS_MAX_LEN + 32;

impl RepairGrant {
  pub(super) fn write(&self, w: &mut Writer) -> Result<()> {
    w.bytes(&self.store);
    w.bytes(&self.repair_id);
    w.u64(self.generation);
    w.u64(self.api_protocol);
    w.bytes(&self.rules_id.to_bytes());
    w.u64(self.series);
    for head in [&self.previous, &self.failed] {
      w.u64(head.seq);
      w.bytes(&head.hash.to_bytes());
    }
    w.u64(self.registration_version);
    self.authors.write(w);
    self.descendants.write(w);
    w.bytes(&self.registrations);
    w.u64(self.member_version);
    w.bytes(&self.members);
    write_keys(w, &self.expired)?;
    w.bytes(&self.state);
    Ok(())
  }

  pub(super) fn read(r: &mut Reader<'_>) -> Result<Self> {
    let head = |r: &mut Reader<'_>| -> Result<SyncHead> {
      Ok(SyncHead {
        seq: r.u64()?,
        hash: Hex32::from_bytes(&r.array()?),
      })
    };
    Ok(Self {
      store: r.array()?,
      repair_id: r.array()?,
      generation: r.u64()?,
      api_protocol: r.u64()?,
      rules_id: Hex32::from_bytes(&r.array()?),
      series: r.u64()?,
      previous: head(r)?,
      failed: head(r)?,
      registration_version: r.u64()?,
      authors: SetCommitment::read(r)?,
      descendants: SetCommitment::read(r)?,
      registrations: r.array()?,
      member_version: r.u64()?,
      members: r.array()?,
      expired: read_keys(r, 0, MAX_RECOVERERS)?,
      state: r.array()?,
    })
  }

  pub(super) fn check_public(
    &self,
    base: &SyncHead,
    rules_id: Option<&Hex32>,
    member_version: u64,
    next: &Authority,
    members: &[PublicKey],
  ) -> Result<()> {
    if rules_id != Some(&self.rules_id)
      || known_sync_rules(&self.rules_id).is_none_or(|rule| {
        u64::from(rule.series) != self.series || u64::from(rule.api_protocol) != self.api_protocol
      })
      || self.previous.seq.checked_add(1) != Some(self.failed.seq)
      || self.failed.seq > base.seq
      || self.generation == 0
      || self.member_version <= self.registration_version
      || member_version != self.member_version
      || self.members != member_commitment(next, members)?
      || self.expired.iter().any(|key| members.contains(key))
    {
      return Err(Error::Sync("repair grant does not match the checkpoint"));
    }
    Ok(())
  }

  pub(super) fn check_state(&self, salt: &[u8; 32], state: &[u8]) -> Result<()> {
    if !bool::from(self.state.ct_eq(&state_commitment(salt, state))) {
      return Err(Error::Sync("repair state commitment differs"));
    }
    Ok(())
  }
}

fn member_commitment(next: &Authority, members: &[PublicKey]) -> Result<[u8; 32]> {
  let mut w = Writer::new(Kind::RecoveryGrant, HEADER_LEN + 6 + MAX_MEMBERS * 64);
  for keys in [&next.publishers, &next.recoverers, members] {
    write_keys(&mut w, keys)?;
  }
  Ok(point::tagged_hash(
    "rime/sync/v1/repair-members",
    &[&w.finish()],
  ))
}

fn state_commitment(salt: &[u8; 32], state: &[u8]) -> [u8; 32] {
  point::tagged_hash("rime/sync/v1/repair-state", &[salt, state])
}

/// Signs a one-round log repair grant after the kit has diagnosed X with
/// the current plaintext verifier and checked the authoritative member
/// snapshot. Passing the range here never performs an operation on the registry.
///
/// # Errors
///
/// Returns an error for mismatched recovery evidence, roles, or range.
pub fn grant_log_repair<R: RngCore + CryptoRng>(
  kit: &DeviceKey,
  range: &VerifiedRepairRange,
  own_pairs: (PairId, PairId),
  evidence: &RecoveryEvidence,
  draft: &RepairGrantDraft<'_>,
  rng: &mut R,
) -> Result<RecoveryGrant> {
  let grantor = kit.public_key();
  let author = evidence.new_device();
  let next = Authority {
    publishers: normalized_keys(&draft.roles.browsers, 1, MAX_PUBLISHERS)?,
    recoverers: normalized_keys(&draft.roles.kits, 0, MAX_RECOVERERS)?,
  };
  let expired = normalized_keys(draft.expired, 0, MAX_RECOVERERS)?;
  if draft.state.len() > MAX_CHECKPOINT_PLAINTEXT - 32 {
    return Err(Error::Sync("repair state is too large"));
  }
  let mut members: Vec<_> = next
    .publishers
    .iter()
    .chain(&next.recoverers)
    .copied()
    .collect();
  members.sort_unstable_by_key(|k| k.to_bytes());
  if members.windows(2).any(|keys| keys[0] == keys[1])
    || members.iter().any(|key| {
      let bytes = key.to_bytes();
      range.public.authors.contains(&bytes)
        || range.descendants.contains(&bytes)
        || expired.contains(key)
        || (*key != author && !draft.eligible.contains(key))
    })
  {
    return Err(Error::Sync("ineligible repair member"));
  }
  let rules = range.rules();
  let repair = RepairGrant {
    store: draft.round.store.to_bytes(),
    repair_id: draft.round.repair_id.to_bytes(),
    generation: draft.round.generation,
    api_protocol: u64::from(rules.api_protocol),
    rules_id: rules.rules_id.clone(),
    series: u64::from(rules.series),
    previous: range.previous.head.clone(),
    failed: range.boundary.failed.clone(),
    registration_version: range.boundary.registration_version,
    authors: set_commitment(&range.public.authors)?,
    descendants: set_commitment(&range.descendants)?,
    registrations: range.registrations,
    member_version: draft.member_version,
    members: member_commitment(&next, &members)?,
    expired,
    state: state_commitment(draft.salt, draft.state),
  };
  repair.check_public(
    &range.public.end.head,
    Some(&rules.rules_id),
    draft.member_version,
    &next,
    &members,
  )?;
  let mut grant = prepare_grant(grantor, &range.public.end, own_pairs, evidence)?;
  grant.repair = Some(Box::new(repair));
  grant.sig = kit.sign_digest(&DeviceKeyMessage::recovery_grant(grant.digest()?), rng)?;
  range.check_grant(&grant)?;
  authorize_author(
    &grant.account,
    grant.epoch,
    &grant.base,
    author,
    Some(&range.public.end.authority),
    &next,
    &members,
    Some(&grant),
  )?;
  Ok(grant)
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[path = "../tests/sync_repair_checks.rs"]
mod checks;

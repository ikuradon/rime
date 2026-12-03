use js_sys::{Array, Uint8Array};
use rand_core::OsRng;
use rime_api::{
  CheckpointInfo, EpochPart, Hex32, SyncHead, SyncKeyWrap, SyncRecord, SyncRecordHeader,
};
use rime_core::{PairId, PublicKey, sync as core};
use serde::Deserialize;
use wasm_bindgen::{JsCast, JsError, prelude::wasm_bindgen};
use zeroize::Zeroizing;

use super::enrollment::DeviceShare;
use super::pairing::DeviceKey;
use super::{JsResult, bytes, decode, encode, error, json_in, json_out, key, parse_hex};

// Bound the total tag input to one request body and cap the number of parts
// independently, including empty parts.
const MAX_TAG_INPUT_BYTES: usize = rime_api::MAX_BODY_BYTES;
const MAX_UNIQUE_TAG_PARTS: u32 = 128;

#[wasm_bindgen(typescript_custom_section)]
const SYNC_TS: &str = r#"
export type SyncHead = import("../../../packages/api-types/src/index.js").SyncHead;
export type SyncRecord = import("../../../packages/api-types/src/index.js").SyncRecord;
export type SyncRecordHeader = import("../../../packages/api-types/src/index.js").SyncRecordHeader;
export type SyncKeyWrap = import("../../../packages/api-types/src/index.js").SyncKeyWrap;
export type CheckpointInfo = import("../../../packages/api-types/src/index.js").CheckpointInfo;
export type EpochPart = import("../../../packages/api-types/src/index.js").EpochPart;
export type PublishEpoch = import("../../../packages/api-types/src/index.js").PublishEpoch;

export interface RecordDraft {
  after: SyncHead;
  created_at: number;
  unique_tags: string[];
  rules_id?: string;
}
export interface CheckpointDraft {
  member_version: number;
  members: string[];
  publishers: string[];
  recoverers: string[];
  base: SyncHead;
  candidate: string;
  created_at: number;
  carried_tags: string[];
  rules_id?: string;
}
/** Trust obtained independently of the checkpoint being read. */
export interface CheckpointTrust {
  authors: string[];
  recoverers: string[];
  known_head?: SyncHead;
}
export interface Checkpoint {
  header: SyncRecordHeader;
  info: CheckpointInfo;
  parts: EpochPart[];
  wraps: SyncKeyWrap[];
}
export type SyncRules = import("../../../packages/api-types/src/index.js").SyncRules;
export interface RepairBoundary {
  failed: SyncHead;
  head: SyncHead;
  registration_version: number;
}
export interface RepairEnrollment {
  account_id: string;
  enrollment_id: string;
  purpose: "user" | "signer";
  initiator: string;
  recipient: string;
  head: SyncHead;
  member_version: number;
}
export type RepairEntry =
  | { kind: "record"; record: SyncRecord }
  | ({ kind: "checkpoint" } & Checkpoint);
declare const repairObservation: unique symbol;
/**
 * Local diagnosis of the first failure X immediately after the verified P.
 * Diagnose on a copy with the current reader. Require identical signed
 * evidence on refetch and verify the public chain, marks and commitments
 * before classifying the failure. Only a failure of the plaintext reader
 * qualifies. For a record decryption failure, corroborate the epoch key
 * from the committed own wrap by opening other evidence in the same epoch.
 * A missing own wrap, invalid public evidence, a page-head mismatch,
 * transport errors or a successful read of X cannot produce an observation.
 * The TypeScript brand identifies the result of the caller's diagnostic function.
 */
export interface RepairObservation {
  readonly failed: Readonly<SyncHead>;
  readonly [repairObservation]: true;
}
/**
 * The signed boundary (P, X, H) of a repair checkpoint verified at the
 * reader's own anchor. Read-only: it is not repair evidence.
 */
export interface PublishedRepairBoundary {
  readonly previous: SyncHead;
  readonly failed: SyncHead;
  readonly head: SyncHead;
}
export interface RepairRangeInput {
  boundary: RepairBoundary;
  entries: RepairEntry[];
  registrations: RepairEnrollment[];
}
export interface RepairRound {
  store: string;
  repair_id: string;
  generation: number;
}
export interface RepairGrantInput {
  round: RepairRound;
  user_pair: string;
  signer_pair: string;
  member_version: number;
  browsers: string[];
  kits: string[];
  eligible: string[];
  expired: string[];
}
"#;

#[wasm_bindgen]
extern "C" {
  #[wasm_bindgen(typescript_type = "SyncHead")]
  pub type JsHead;
  #[wasm_bindgen(typescript_type = "SyncRecord")]
  pub type JsRecord;
  #[wasm_bindgen(typescript_type = "SyncRecordHeader[]")]
  pub type JsHeaders;
  #[wasm_bindgen(typescript_type = "SyncKeyWrap")]
  pub type JsWrap;
  #[wasm_bindgen(typescript_type = "SyncKeyWrap[]")]
  pub type JsWraps;
  #[wasm_bindgen(typescript_type = "EpochPart[]")]
  pub type JsParts;
  #[wasm_bindgen(typescript_type = "CheckpointInfo")]
  pub type JsInfo;
  #[wasm_bindgen(typescript_type = "PublishEpoch")]
  pub type JsPublish;
  #[wasm_bindgen(typescript_type = "RecordDraft")]
  pub type JsRecordDraft;
  #[wasm_bindgen(typescript_type = "CheckpointDraft")]
  pub type JsCheckpointDraft;
  #[wasm_bindgen(typescript_type = "Checkpoint")]
  pub type JsCheckpoint;
  #[wasm_bindgen(typescript_type = "CheckpointTrust")]
  pub type JsCheckpointTrust;
  #[wasm_bindgen(typescript_type = "SyncRules")]
  pub type JsSyncRules;
  #[wasm_bindgen(typescript_type = "RepairRangeInput")]
  pub type JsRepairRangeInput;
  #[wasm_bindgen(typescript_type = "RepairObservation")]
  pub type JsRepairObservation;
  #[wasm_bindgen(typescript_type = "RepairEntry[]")]
  pub type JsRepairEntries;
  #[wasm_bindgen(typescript_type = "PublishedRepairBoundary")]
  pub type JsPublishedRepairBoundary;
  #[wasm_bindgen(typescript_type = "RepairRound")]
  pub type JsRepairRound;
  #[wasm_bindgen(typescript_type = "RepairGrantInput")]
  pub type JsRepairGrantInput;
}

fn keys(hex: &[String]) -> JsResult<Vec<PublicKey>> {
  hex.iter().map(|s| key(s)).collect()
}

fn hex(value: &[u8; 32]) -> String {
  Hex32::from_bytes(value).into()
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct EpochKeys(core::EpochKeys);

#[wasm_bindgen]
impl EpochKeys {
  pub fn generate(account_hex: &str, epoch: u64) -> JsResult<Self> {
    Ok(Self(core::EpochKeys::generate(
      parse_hex(account_hex)?,
      epoch,
      &mut OsRng,
    )))
  }

  #[wasm_bindgen(getter)]
  pub fn epoch(&self) -> u64 {
    self.0.epoch()
  }

  #[wasm_bindgen(getter, js_name = accountId)]
  pub fn account_id(&self) -> String {
    hex(&self.0.account())
  }

  #[wasm_bindgen(js_name = requestTag)]
  pub fn request_tag(&self, client_hex: &str, request_id: String) -> JsResult<String> {
    let request_id = Zeroizing::new(request_id);
    Ok(hex(&self.0.request_tag(key(client_hex)?, &request_id)))
  }

  #[wasm_bindgen(js_name = secretTag)]
  pub fn secret_tag(&self, input: &Uint8Array) -> JsResult<String> {
    let secret = bytes(input, MAX_TAG_INPUT_BYTES)?;
    Ok(hex(&self.0.secret_tag(&secret)))
  }

  #[wasm_bindgen(js_name = retryTag)]
  pub fn retry_tag(&self, job_id: &str) -> JsResult<String> {
    Ok(hex(&self.0.retry_tag(&parse_hex(job_id)?)))
  }

  #[wasm_bindgen(js_name = uniqueTag)]
  pub fn unique_tag(
    &self,
    label: &str,
    #[wasm_bindgen(unchecked_param_type = "Uint8Array[]")] parts: &Array<Uint8Array>,
  ) -> JsResult<String> {
    let count = parts.length();
    if count > MAX_UNIQUE_TAG_PARTS {
      return Err(JsError::new("too many tag parts"));
    }
    let mut remaining = MAX_TAG_INPUT_BYTES
      .checked_sub(label.len())
      .ok_or_else(|| JsError::new("tag label exceeds the length limit"))?;
    let mut owned = Vec::new();
    for index in 0..count {
      let part = parts
        .get(index)
        .dyn_into::<Uint8Array>()
        .map_err(|_| JsError::new("expected a tag byte array"))?;
      let part = bytes(&part, remaining)?;
      remaining -= part.len();
      owned.push(part);
    }
    let slices: Vec<_> = owned.iter().map(|part| part.as_slice()).collect();
    Ok(hex(&self.0.unique_tag(label, &slices)))
  }
}

#[wasm_bindgen(js_name = wrapKeys)]
pub fn wrap_keys(sender: &DeviceKey, recipient: &str, keys: &EpochKeys) -> JsResult<JsWrap> {
  let wrap = core::wrap_keys(&sender.0, key(recipient)?, &keys.0, &mut OsRng).map_err(error)?;
  json_out(&wrap)
}

#[wasm_bindgen(js_name = openWrap)]
pub fn open_wrap(recipient: &DeviceKey, account_id: &str, wrap: &JsWrap) -> JsResult<EpochKeys> {
  core::open_wrap(
    &recipient.0,
    &parse_hex(account_id)?,
    &json_in(wrap.as_ref())?,
  )
  .map(EpochKeys)
  .map_err(error)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RecordDraft {
  after: SyncHead,
  created_at: u64,
  unique_tags: Vec<Hex32>,
  #[serde(default, deserialize_with = "rime_api::no_null")]
  rules_id: Option<Hex32>,
}

fn marked(id: Option<&Hex32>) -> JsResult<bool> {
  match id {
    None => Ok(false),
    Some(id) if *id == core::current_sync_rules().rules_id => Ok(true),
    Some(_) => Err(JsError::new("writing requires current sync rules")),
  }
}

#[wasm_bindgen(js_name = sealRecord)]
pub fn seal_record(
  author: &DeviceKey,
  keys: &EpochKeys,
  draft: &JsRecordDraft,
  plaintext: &Uint8Array,
) -> JsResult<JsRecord> {
  let draft: RecordDraft = json_in(draft.as_ref())?;
  let plaintext = bytes(plaintext, core::MAX_RECORD_PLAINTEXT)?;
  let seal = if marked(draft.rules_id.as_ref())? {
    core::seal_marked_record
  } else {
    core::seal_record
  };
  let record = seal(
    &author.0,
    &keys.0,
    &core::RecordDraft {
      after: &draft.after,
      created_at: draft.created_at,
      unique_tags: draft.unique_tags.iter().map(Hex32::to_bytes).collect(),
      plaintext: &plaintext,
    },
    &mut OsRng,
  )
  .map_err(error)?;
  json_out(&record)
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct OpenedRecord(core::OpenedRecord);

#[wasm_bindgen]
impl OpenedRecord {
  #[wasm_bindgen(getter)]
  pub fn plaintext(&self) -> Uint8Array {
    Uint8Array::from(self.0.plaintext.as_slice())
  }

  #[wasm_bindgen(getter)]
  pub fn head(&self) -> JsResult<JsHead> {
    json_out(&self.0.head)
  }
}

#[wasm_bindgen(js_name = openRecord)]
pub fn open_record(
  epoch: &EpochKeys,
  after: &JsHead,
  members: Vec<String>,
  record: &JsRecord,
) -> JsResult<OpenedRecord> {
  core::open_record(
    &epoch.0,
    &json_in(after.as_ref())?,
    &keys(&members)?,
    &json_in(record.as_ref())?,
  )
  .map(OpenedRecord)
  .map_err(error)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckpointDraft {
  member_version: u64,
  members: Vec<String>,
  publishers: Vec<String>,
  recoverers: Vec<String>,
  base: SyncHead,
  candidate: Hex32,
  created_at: u64,
  carried_tags: Vec<Hex32>,
  #[serde(default, deserialize_with = "rime_api::no_null")]
  rules_id: Option<Hex32>,
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct Provisional(core::Provisional);

#[wasm_bindgen]
impl Provisional {
  pub fn create(origin_seq: u64, job_id: &str, content: &Uint8Array) -> JsResult<Self> {
    Ok(Self(core::Provisional {
      origin_seq,
      job_id: parse_hex(job_id)?,
      content: bytes(content, core::MAX_PROVISIONAL_BYTES)?,
    }))
  }

  #[wasm_bindgen(getter, js_name = originSeq)]
  pub fn origin_seq(&self) -> u64 {
    self.0.origin_seq
  }

  #[wasm_bindgen(getter, js_name = jobId)]
  pub fn job_id(&self) -> String {
    hex(&self.0.job_id)
  }

  #[wasm_bindgen(getter)]
  pub fn content(&self) -> Uint8Array {
    Uint8Array::from(self.0.content.as_slice())
  }
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct SealedCheckpoint(core::SealedCheckpoint);

#[wasm_bindgen]
impl SealedCheckpoint {
  pub fn anchor(&self) -> TrustAnchor {
    TrustAnchor(self.0.anchor())
  }

  pub fn publish(&self, op_id: &str) -> JsResult<JsPublish> {
    json_out(&self.0.publish(parse_hex(op_id)?))
  }

  #[wasm_bindgen(getter)]
  pub fn parts(&self) -> JsResult<JsParts> {
    json_out(&self.0.parts)
  }

  #[wasm_bindgen(getter)]
  pub fn wraps(&self) -> JsResult<JsWraps> {
    json_out(&self.0.wraps)
  }

  #[wasm_bindgen(js_name = takeKeys)]
  pub fn take_keys(self) -> EpochKeys {
    EpochKeys(self.0.keys)
  }
}

#[wasm_bindgen(js_name = sealCheckpoint)]
pub fn seal_checkpoint(
  author: &DeviceKey,
  epoch: EpochKeys,
  draft: &JsCheckpointDraft,
  state: &Uint8Array,
  provisional: Vec<Provisional>,
  grant: Option<RecoveryGrant>,
) -> JsResult<SealedCheckpoint> {
  seal_checkpoint_inner(author, epoch, draft, state, provisional, grant, None)
}

#[wasm_bindgen(js_name = sealRepairCheckpoint)]
pub fn seal_repair_checkpoint(
  author: &DeviceKey,
  epoch: EpochKeys,
  draft: &JsCheckpointDraft,
  state: &Uint8Array,
  grant: RecoveryGrant,
  salt: &Uint8Array,
) -> JsResult<SealedCheckpoint> {
  let salt = bytes(salt, 32)?;
  let salt = salt.as_slice().try_into().map_err(error)?;
  seal_checkpoint_inner(
    author,
    epoch,
    draft,
    state,
    Vec::new(),
    Some(grant),
    Some(salt),
  )
}

fn seal_checkpoint_inner(
  author: &DeviceKey,
  epoch: EpochKeys,
  draft: &JsCheckpointDraft,
  state: &Uint8Array,
  provisional: Vec<Provisional>,
  grant: Option<RecoveryGrant>,
  salt: Option<&[u8; 32]>,
) -> JsResult<SealedCheckpoint> {
  let draft: CheckpointDraft = json_in(draft.as_ref())?;
  let marked = marked(draft.rules_id.as_ref())?;
  let state = bytes(state, core::MAX_CHECKPOINT_PLAINTEXT)?;
  let provisional: Vec<_> = provisional.into_iter().map(|p| p.0).collect();
  let draft = core::CheckpointDraft {
    member_version: draft.member_version,
    members: &keys(&draft.members)?,
    publishers: &keys(&draft.publishers)?,
    recoverers: &keys(&draft.recoverers)?,
    base: &draft.base,
    candidate: draft.candidate.to_bytes(),
    created_at: draft.created_at,
    carried_tags: &draft
      .carried_tags
      .iter()
      .map(Hex32::to_bytes)
      .collect::<Vec<_>>(),
    provisional: &provisional,
    state: &state,
    grant: grant.as_ref().map(|g| &g.0),
  };
  match salt {
    Some(salt) => core::seal_repair_checkpoint(&author.0, epoch.0, &draft, salt, &mut OsRng),
    None if marked => core::seal_marked_checkpoint(&author.0, epoch.0, &draft, &mut OsRng),
    None => core::seal_checkpoint(&author.0, epoch.0, &draft, &mut OsRng),
  }
  .map(SealedCheckpoint)
  .map_err(error)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Checkpoint {
  header: SyncRecordHeader,
  info: CheckpointInfo,
  parts: Vec<EpochPart>,
  wraps: Vec<SyncKeyWrap>,
}

impl Checkpoint {
  fn public(&self) -> core::RepairCheckpoint<'_> {
    core::RepairCheckpoint {
      header: &self.header,
      info: &self.info,
      parts: &self.parts,
      wraps: &self.wraps,
    }
  }
}

#[wasm_bindgen(js_name = checkCheckpointInfo)]
pub fn check_checkpoint_info(info: &JsInfo) -> JsResult<()> {
  core::check_checkpoint_info(&json_in(info.as_ref())?).map_err(error)
}

#[wasm_bindgen(js_name = newCandidate)]
pub fn new_candidate() -> String {
  hex(&core::new_candidate(&mut OsRng))
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct OpenedCheckpoint(core::OpenedCheckpoint);

#[wasm_bindgen]
impl OpenedCheckpoint {
  #[wasm_bindgen(getter)]
  pub fn state(&self) -> Uint8Array {
    Uint8Array::from(self.0.body.state.as_slice())
  }

  #[wasm_bindgen(getter)]
  pub fn members(&self) -> Vec<String> {
    self.0.body.members.iter().map(|key| key.to_hex()).collect()
  }

  #[wasm_bindgen(getter, js_name = carriedTags)]
  pub fn carried_tags(&self) -> Vec<String> {
    self.0.carried_tags.iter().map(hex).collect()
  }

  pub fn anchor(&self) -> TrustAnchor {
    TrustAnchor(self.0.anchor.clone())
  }

  #[wasm_bindgen(js_name = provisionalAt)]
  pub fn provisional_at(&self, index: usize) -> Option<Provisional> {
    self.0.body.provisional.get(index).cloned().map(Provisional)
  }

  #[wasm_bindgen(getter, js_name = provisionalCount)]
  pub fn provisional_count(&self) -> usize {
    self.0.body.provisional.len()
  }

  #[wasm_bindgen(js_name = takeKeys)]
  pub fn take_keys(self) -> EpochKeys {
    EpochKeys(self.0.keys)
  }
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct TrustAnchor(core::TrustAnchor);

#[wasm_bindgen]
impl TrustAnchor {
  pub fn first(account_hex: &str, device_hex: &str) -> JsResult<Self> {
    Ok(Self(core::TrustAnchor::first(
      parse_hex(account_hex)?,
      key(device_hex)?,
    )))
  }

  #[wasm_bindgen(js_name = fromBytes)]
  pub fn from_bytes(value: &Uint8Array) -> JsResult<Self> {
    decode(value).map(Self)
  }

  #[wasm_bindgen(js_name = toBytes)]
  pub fn to_bytes(&self) -> JsResult<Uint8Array> {
    encode(&self.0)
  }

  #[wasm_bindgen(getter)]
  pub fn head(&self) -> JsResult<JsHead> {
    json_out(self.0.head())
  }

  pub fn extend(&self, headers: &JsHeaders, members: Option<Vec<String>>) -> JsResult<Self> {
    let headers: Vec<SyncRecordHeader> = json_in(headers.as_ref())?;
    let members = members.as_deref().map(keys).transpose()?;
    self
      .0
      .extend(&headers, members.as_deref())
      .map(Self)
      .map_err(error)
  }

  pub fn follow(&self, checkpoint: &JsCheckpoint) -> JsResult<Self> {
    let data: Checkpoint = json_in(checkpoint.as_ref())?;
    self
      .0
      .follow(&data.header, &data.info, &data.parts, &data.wraps)
      .map(Self)
      .map_err(error)
  }

  pub fn open(&self, own: &DeviceKey, checkpoint: &JsCheckpoint) -> JsResult<OpenedCheckpoint> {
    let data: Checkpoint = json_in(checkpoint.as_ref())?;
    self
      .0
      .open(&own.0, &data.header, &data.info, &data.parts, &data.wraps)
      .map(OpenedCheckpoint)
      .map_err(error)
  }

  /// Reads the signed boundary of a repair checkpoint that follows this
  /// anchor, verified as `follow` verifies it. Acceptance does not change.
  #[wasm_bindgen(js_name = repairBoundary)]
  pub fn repair_boundary(&self, checkpoint: &JsCheckpoint) -> JsResult<JsPublishedRepairBoundary> {
    let cp: Checkpoint = json_in(checkpoint.as_ref())?;
    let boundary = self.0.repair_boundary(cp.public()).map_err(error)?;
    json_out(&boundary)
  }

  /// Reads whether the checkpoint at this anchor's own head is a published
  /// repair: the head (H+1) when it is, `undefined` for any other
  /// checkpoint. The checkpoint must hash to this anchor's head and pass the
  /// public verification. Acceptance does not change.
  #[wasm_bindgen(js_name = repairAtHead)]
  pub fn repair_at_head(&self, checkpoint: &JsCheckpoint) -> JsResult<Option<JsHead>> {
    let cp: Checkpoint = json_in(checkpoint.as_ref())?;
    let head = self.0.repair_at_head(cp.public()).map_err(error)?;
    head.as_ref().map(json_out).transpose()
  }

  /// Verifies a published repair from this last good anchor using a local X observation.
  #[wasm_bindgen(js_name = followRepaired)]
  pub fn follow_repaired(
    &self,
    observation: &JsRepairObservation,
    entries: &JsRepairEntries,
    checkpoint: &JsCheckpoint,
  ) -> JsResult<Self> {
    let observation: RepairObservation = json_in(observation.as_ref())?;
    let entries: Vec<RepairEntry> = json_in(entries.as_ref())?;
    let cp: Checkpoint = json_in(checkpoint.as_ref())?;
    self
      .0
      .follow_repaired(&observation.failed, &public_entries(&entries), cp.public())
      .map(Self)
      .map_err(error)
  }

  /// Verifies a published repair and opens its committed body for this device.
  #[wasm_bindgen(js_name = openRepaired)]
  pub fn open_repaired(
    &self,
    own: &DeviceKey,
    observation: &JsRepairObservation,
    entries: &JsRepairEntries,
    checkpoint: &JsCheckpoint,
  ) -> JsResult<OpenedCheckpoint> {
    let observation: RepairObservation = json_in(observation.as_ref())?;
    let entries: Vec<RepairEntry> = json_in(entries.as_ref())?;
    let cp: Checkpoint = json_in(checkpoint.as_ref())?;
    self
      .0
      .open_repaired(
        &own.0,
        &observation.failed,
        &public_entries(&entries),
        cp.public(),
      )
      .map(OpenedCheckpoint)
      .map_err(error)
  }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckpointTrust {
  authors: Vec<String>,
  recoverers: Vec<String>,
  known_head: Option<SyncHead>,
}

#[wasm_bindgen(js_name = openCheckpoint)]
pub fn open_checkpoint(
  own: &DeviceKey,
  account_id: &str,
  checkpoint: &JsCheckpoint,
  trusted: &JsCheckpointTrust,
) -> JsResult<OpenedCheckpoint> {
  let data: Checkpoint = json_in(checkpoint.as_ref())?;
  let trusted: CheckpointTrust = json_in(trusted.as_ref())?;
  core::open_checkpoint(
    &own.0,
    &parse_hex(account_id)?,
    &data.header,
    &data.info,
    &data.parts,
    &data.wraps,
    &core::CheckpointTrust {
      authors: &keys(&trusted.authors)?,
      recoverers: &keys(&trusted.recoverers)?,
      known_head: trusted.known_head.as_ref(),
    },
  )
  .map(OpenedCheckpoint)
  .map_err(error)
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct RecoveryGrant(core::RecoveryGrant);

#[wasm_bindgen]
impl RecoveryGrant {
  #[wasm_bindgen(js_name = fromBytes)]
  pub fn from_bytes(value: &Uint8Array) -> JsResult<Self> {
    decode(value).map(Self)
  }

  #[wasm_bindgen(js_name = toBytes)]
  pub fn to_bytes(&self) -> JsResult<Uint8Array> {
    encode(&self.0)
  }
}

#[wasm_bindgen(js_name = grantRecovery)]
#[allow(
  clippy::too_many_arguments,
  reason = "two independently activated enrollment proofs"
)]
pub fn grant_recovery(
  kit: &DeviceKey,
  anchor: &TrustAnchor,
  own_user: &DeviceShare,
  own_signer: &DeviceShare,
  user_ctx: &Uint8Array,
  signer_ctx: &Uint8Array,
  user_pair: &str,
  signer_pair: &str,
) -> JsResult<RecoveryGrant> {
  if own_user.0.purpose() != rime_core::KeyPurpose::User
    || own_signer.0.purpose() != rime_core::KeyPurpose::Signer
  {
    return Err(JsError::new("expected the kit's A and B shares"));
  }
  let evidence = core::RecoveryEvidence {
    user: decode(user_ctx)?,
    signer: decode(signer_ctx)?,
    user_pair: PairId::from_bytes(parse_hex(user_pair)?),
    signer_pair: PairId::from_bytes(parse_hex(signer_pair)?),
  };
  core::grant_recovery(
    &kit.0,
    &anchor.0,
    (own_user.0.pair_id(), own_signer.0.pair_id()),
    &evidence,
    &mut OsRng,
  )
  .map(RecoveryGrant)
  .map_err(error)
}

#[wasm_bindgen(js_name = currentSyncRules)]
pub fn current_sync_rules() -> JsResult<JsSyncRules> {
  json_out(core::current_sync_rules())
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum RepairEntry {
  Record { record: SyncRecord },
  Checkpoint(Checkpoint),
}

fn public_entries(entries: &[RepairEntry]) -> Vec<core::RepairEntry<'_>> {
  entries
    .iter()
    .map(|entry| match entry {
      RepairEntry::Record { record } => core::RepairEntry::Record(record),
      RepairEntry::Checkpoint(cp) => core::RepairEntry::Checkpoint(cp.public()),
    })
    .collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RepairObservation {
  failed: SyncHead,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RepairRangeInput {
  boundary: core::RepairBoundary,
  entries: Vec<RepairEntry>,
  registrations: Vec<core::RepairEnrollment>,
}

#[wasm_bindgen]
#[derive(Debug)]
pub struct VerifiedRepairRange(core::VerifiedRepairRange);

#[wasm_bindgen]
impl VerifiedRepairRange {
  #[wasm_bindgen(getter)]
  pub fn rules(&self) -> JsResult<JsSyncRules> {
    json_out(self.0.rules())
  }

  #[wasm_bindgen(getter)]
  pub fn previous(&self) -> JsResult<JsHead> {
    json_out(self.0.previous())
  }

  #[wasm_bindgen(getter)]
  pub fn failed(&self) -> JsResult<JsHead> {
    json_out(&self.0.boundary().failed)
  }

  #[wasm_bindgen(getter)]
  pub fn head(&self) -> JsResult<JsHead> {
    json_out(&self.0.boundary().head)
  }

  #[wasm_bindgen(getter)]
  pub fn authors(&self) -> Vec<String> {
    self.0.authors().map(Into::into).collect()
  }

  #[wasm_bindgen(getter)]
  pub fn descendants(&self) -> Vec<String> {
    self.0.descendants().map(Into::into).collect()
  }

  #[wasm_bindgen(js_name = checkGrant)]
  pub fn check_grant(&self, grant: &RecoveryGrant) -> JsResult<()> {
    self.0.check_grant(&grant.0).map_err(error)
  }

  pub fn follow(&self, checkpoint: &JsCheckpoint, round: &JsRepairRound) -> JsResult<TrustAnchor> {
    let cp: Checkpoint = json_in(checkpoint.as_ref())?;
    self
      .0
      .follow(cp.public(), &json_in(round.as_ref())?)
      .map(TrustAnchor)
      .map_err(error)
  }

  pub fn open(
    &self,
    own: &DeviceKey,
    checkpoint: &JsCheckpoint,
    round: &JsRepairRound,
  ) -> JsResult<OpenedCheckpoint> {
    let cp: Checkpoint = json_in(checkpoint.as_ref())?;
    self
      .0
      .open(&own.0, cp.public(), &json_in(round.as_ref())?)
      .map(OpenedCheckpoint)
      .map_err(error)
  }
}

#[wasm_bindgen(js_name = checkRepairRange)]
pub fn check_repair_range(
  previous: &TrustAnchor,
  input: &JsRepairRangeInput,
) -> JsResult<VerifiedRepairRange> {
  let input: RepairRangeInput = json_in(input.as_ref())?;
  core::check_repair_range(
    &previous.0,
    &input.boundary,
    &public_entries(&input.entries),
    &input.registrations,
  )
  .map(VerifiedRepairRange)
  .map_err(error)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RepairGrantInput {
  round: core::RepairRound,
  user_pair: Hex32,
  signer_pair: Hex32,
  member_version: u64,
  browsers: Vec<String>,
  kits: Vec<String>,
  eligible: Vec<String>,
  expired: Vec<String>,
}

#[wasm_bindgen(js_name = grantLogRepair)]
#[allow(
  clippy::too_many_arguments,
  reason = "two independent enrollments and encrypted capsule state"
)]
pub fn grant_log_repair(
  kit: &DeviceKey,
  range: &VerifiedRepairRange,
  own_user: &DeviceShare,
  own_signer: &DeviceShare,
  user_ctx: &Uint8Array,
  signer_ctx: &Uint8Array,
  input: &JsRepairGrantInput,
  salt: &Uint8Array,
  state: &Uint8Array,
) -> JsResult<RecoveryGrant> {
  let input: RepairGrantInput = json_in(input.as_ref())?;
  let evidence = core::RecoveryEvidence {
    user: decode(user_ctx)?,
    signer: decode(signer_ctx)?,
    user_pair: PairId::from_bytes(input.user_pair.to_bytes()),
    signer_pair: PairId::from_bytes(input.signer_pair.to_bytes()),
  };
  if own_user.0.purpose() != rime_core::KeyPurpose::User
    || own_signer.0.purpose() != rime_core::KeyPurpose::Signer
    || evidence.user.group_key != own_user.0.public_key()
    || evidence.signer.group_key != own_signer.0.public_key()
  {
    return Err(JsError::new("expected the kit's A and B shares"));
  }
  let salt = bytes(salt, 32)?;
  let draft = core::RepairGrantDraft {
    round: &input.round,
    member_version: input.member_version,
    roles: &core::MemberRoles {
      browsers: keys(&input.browsers)?,
      kits: keys(&input.kits)?,
    },
    eligible: &keys(&input.eligible)?,
    expired: &keys(&input.expired)?,
    salt: salt.as_slice().try_into().map_err(error)?,
    state: &bytes(state, core::MAX_CHECKPOINT_PLAINTEXT - 32)?,
  };
  core::grant_log_repair(
    &kit.0,
    &range.0,
    (own_user.0.pair_id(), own_signer.0.pair_id()),
    &evidence,
    &draft,
    &mut OsRng,
  )
  .map(RecoveryGrant)
  .map_err(error)
}

//! Verification of a whole range of a thread's records, matching `openThreadHistory` of `@bosun/identity`.

use serde_json::Value;

use bosun_crypto::b64u;

use crate::envelopes::{open_record, parse_record_envelope};
use crate::identity::{DeviceList, DeviceRole, IdentityError, Keyring};
use crate::types::{RecordBody, RecordEnvelope};

#[derive(Debug, Clone)]
pub struct OpenedRecord {
    pub envelope: RecordEnvelope,
    pub body: RecordBody,
    pub hash: [u8; 32],
}

/// Opens consecutive records of one thread, each chained to the one before it. If the writer is revoked, the range must
/// end at the cutoff that the revoking client signed, so every record in it is anchored to what that client verified.
pub fn open_thread_history(
    raws: &[Value],
    thread: &str,
    list: &DeviceList,
    keyring: &Keyring,
) -> Result<Vec<OpenedRecord>, IdentityError> {
    list.require_open()?;
    let writer = keyring
        .thread_writer(thread)
        .ok_or_else(|| IdentityError::new("missing_key", "no key for this thread"))?;
    let author = list.require_known(writer, Some(DeviceRole::Machine))?;
    let mut opened: Vec<OpenedRecord> = Vec::with_capacity(raws.len());
    for raw in raws {
        let envelope = parse_record_envelope(raw)?;
        if envelope.thread != thread || envelope.author != writer {
            return Err(IdentityError::new(
                "wrong_writer",
                "record is not from this thread's writer",
            ));
        }
        if let Some(last) = opened.last() {
            let (epoch, seq) = (last.envelope.epoch, last.envelope.seq);
            let next = (envelope.epoch == epoch && envelope.seq == seq + 1)
                || (envelope.epoch == epoch + 1 && envelope.seq == 1);
            if !next || envelope.prev != b64u(&last.hash) {
                return Err(IdentityError::new(
                    "chain_break",
                    "record does not follow the one before it",
                ));
            }
        }
        let key = keyring
            .thread_key(thread, &envelope.key, envelope.epoch)
            .ok_or_else(|| IdentityError::new("missing_key", "no key for this record"))?;
        let (body, hash) = open_record::<RecordBody>(&envelope, &author.sign, key)
            .map_err(|err| IdentityError::new("bad_signature", err.to_string()))?;
        opened.push(OpenedRecord {
            envelope,
            body,
            hash,
        });
    }
    if author.revoked_seq.is_some()
        && let Some(last) = opened.last()
    {
        let cutoff = list.cutoff(writer, thread).ok_or_else(|| {
            IdentityError::new("revoked_device", "writer was revoked without this thread")
        })?;
        if (last.envelope.epoch, last.envelope.seq) != (cutoff.epoch, cutoff.seq) {
            return Err(IdentityError::new(
                "unanchored",
                "a revoked writer's history must end at the cutoff",
            ));
        }
        if b64u(&last.hash) != cutoff.hash {
            return Err(IdentityError::new(
                "fork",
                "the record at the cutoff is not the one the revoking client saw",
            ));
        }
    }
    Ok(opened)
}

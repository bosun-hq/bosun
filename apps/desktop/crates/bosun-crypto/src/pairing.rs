//! Wire-compatible CPace-Ristretto255-SHA512, `PairChannel`, and 6-digit SAS derivation
//! matching `packages/crypto/src/{cpace.ts, pair-channel.ts}` (protocol §11.8).

use curve25519_dalek::ristretto::{CompressedRistretto, RistrettoPoint};
use curve25519_dalek::scalar::Scalar;
use curve25519_dalek::traits::IsIdentity;
use sha2::{Digest, Sha512};
use zeroize::{Zeroize, Zeroizing};

use crate::CryptoError;
use crate::primitives::{
    hkdf_sha256, random_bytes, sha256_parts, xchacha20poly1305_open, xchacha20poly1305_seal,
};

const DSI: &[u8] = b"CPaceRistretto255";
const DSI_ISK: &[u8] = b"CPaceRistretto255_ISK";
const SHA512_BLOCK_LEN: usize = 128;

const PAIR_SALT: &[u8] = b"bosun/pair/v0";
const PAIR_AAD: &[u8] = b"bosun/pair-msg/v0";
const PAIR_COMMIT_DOMAIN: &[u8] = b"bosun/pair-commit/v0";
const PAIR_SAS_SALT: &[u8] = b"bosun/pair-sas/v0";
const PAIR_SID_DOMAIN: &[u8] = b"bosun/pair-sid/v0";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CPaceRole {
    Initiator,
    Responder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairChannelRole {
    Joiner,
    Sponsor,
}

fn leb128(mut length: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(4);
    while length >= 128 {
        out.push(((length % 128) + 128) as u8);
        length /= 128;
    }
    out.push(length as u8);
    out
}

fn lv(fields: &[&[u8]]) -> Zeroizing<Vec<u8>> {
    let total: usize = fields.iter().map(|f| f.len() + 4).sum();
    let mut out = Zeroizing::new(Vec::with_capacity(total));
    for field in fields {
        let prefix = leb128(field.len());
        out.extend_from_slice(&prefix);
        out.extend_from_slice(field);
    }
    out
}

/// Derives the CPace Ristretto255 generator matching `cpaceGenerator` in `packages/crypto/src/cpace.ts`.
pub fn cpace_generator(prs: &[u8], ci: &[u8], sid: &[u8]) -> RistrettoPoint {
    let prefix_size = 1 + DSI.len() + leb128(prs.len()).len() + prs.len();
    let padding_len = SHA512_BLOCK_LEN.saturating_sub(1 + prefix_size);
    let padding = vec![0u8; padding_len];
    let input = lv(&[DSI, prs, &padding, ci, sid]);
    let mut uniform = [0u8; 64];
    let digest = Sha512::digest(input.as_slice());
    uniform.copy_from_slice(&digest);
    let point = RistrettoPoint::from_uniform_bytes(&uniform);
    uniform.zeroize();
    point
}

pub struct CPaceExchange {
    role: CPaceRole,
    scalar: Option<Scalar>,
    own_share: [u8; 32],
    own_ad: Vec<u8>,
    session_id: Vec<u8>,
}

impl Drop for CPaceExchange {
    fn drop(&mut self) {
        if let Some(mut s) = self.scalar.take() {
            s.zeroize();
        }
        self.own_share.zeroize();
        self.own_ad.zeroize();
        self.session_id.zeroize();
    }
}

impl CPaceExchange {
    pub fn share(&self) -> &[u8; 32] {
        &self.own_share
    }

    pub fn finish(&mut self, peer_share: &[u8], peer_ad: &[u8]) -> Result<Zeroizing<[u8; 64]>, CryptoError> {
        let Some(mut scalar) = self.scalar.take() else {
            return Err(CryptoError::InvalidKey("CPace exchange already consumed".into()));
        };
        let result = (|| {
            if peer_share.len() != 32 {
                return Err(CryptoError::InvalidLength {
                    expected: 32,
                    actual: peer_share.len(),
                });
            }
            let compressed = CompressedRistretto::from_slice(peer_share)
                .map_err(|_| CryptoError::InvalidKey("invalid CPace share length".into()))?;
            let Some(peer) = compressed.decompress() else {
                return Err(CryptoError::InvalidKey("invalid CPace Ristretto point".into()));
            };
            if peer.is_identity() {
                return Err(CryptoError::InvalidKey("CPace share is the identity".into()));
            }
            let mut shared = (peer * scalar).compress().to_bytes();
            let input = match self.role {
                CPaceRole::Initiator => lv(&[
                    DSI_ISK,
                    &self.session_id,
                    &shared,
                    &self.own_share,
                    &self.own_ad,
                    peer_share,
                    peer_ad,
                ]),
                CPaceRole::Responder => lv(&[
                    DSI_ISK,
                    &self.session_id,
                    &shared,
                    peer_share,
                    peer_ad,
                    &self.own_share,
                    &self.own_ad,
                ]),
            };
            shared.zeroize();
            let digest = Sha512::digest(input.as_slice());
            let mut isk = Zeroizing::new([0u8; 64]);
            isk.copy_from_slice(&digest);
            Ok(isk)
        })();
        scalar.zeroize();
        result
    }
}

fn random_scalar_252() -> Scalar {
    loop {
        let mut bytes = random_bytes::<32>();
        bytes[31] &= 0x0f;
        let scalar = Scalar::from_bytes_mod_order(bytes);
        bytes.zeroize();
        if scalar != Scalar::ZERO {
            return scalar;
        }
    }
}

/// Starts a CPace-Ristretto255-SHA512 key exchange matching `startCPace` in `@bosun/crypto`.
pub fn start_cpace(
    role: CPaceRole,
    prs: &[u8],
    ci: &[u8],
    sid: &[u8],
) -> Result<CPaceExchange, CryptoError> {
    start_cpace_with_scalar(role, prs, ci, sid, None, &[])
}

pub fn start_cpace_with_scalar(
    role: CPaceRole,
    prs: &[u8],
    ci: &[u8],
    sid: &[u8],
    scalar_override: Option<[u8; 32]>,
    additional_data: &[u8],
) -> Result<CPaceExchange, CryptoError> {
    let scalar = match scalar_override {
        Some(mut raw) => {
            raw[31] &= 0x0f;
            let s = Scalar::from_bytes_mod_order(raw);
            raw.zeroize();
            if s == Scalar::ZERO {
                return Err(CryptoError::InvalidKey("CPace scalar cannot be zero".into()));
            }
            s
        }
        None => random_scalar_252(),
    };
    let generator = cpace_generator(prs, ci, sid);
    if generator.is_identity() {
        return Err(CryptoError::InvalidKey("CPace generator is the identity".into()));
    }
    let own_share = (generator * scalar).compress().to_bytes();
    Ok(CPaceExchange {
        role,
        scalar: Some(scalar),
        own_share,
        own_ad: additional_data.to_vec(),
        session_id: sid.to_vec(),
    })
}

pub fn pairing_session_id(rv: &[u8]) -> [u8; 16] {
    let mut hasher = Sha512::new();
    hasher.update(PAIR_SID_DOMAIN);
    hasher.update(rv);
    let digest = hasher.finalize();
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    out
}

pub fn pair_share_commitment(share: &[u8]) -> [u8; 32] {
    sha256_parts(&[PAIR_COMMIT_DOMAIN, share])
}

pub fn pair_sas(isk: &[u8]) -> String {
    let mut bytes = [0u8; 4];
    let derived = hkdf_sha256(isk, PAIR_SAS_SALT, b"sas", 4).expect("hkdf 4 bytes");
    bytes.copy_from_slice(&derived);
    let digits = u32::from_be_bytes(bytes) % 1_000_000;
    bytes.zeroize();
    format!("{digits:06}")
}

/// Ordered bidirectional authenticated-encrypted channel for §11.8 pairing.
pub struct PairChannel {
    send_key: Zeroizing<[u8; 32]>,
    receive_key: Zeroizing<[u8; 32]>,
    sent: u64,
    received: u64,
    closed: bool,
}

impl PairChannel {
    pub fn new(isk: &[u8], role: PairChannelRole) -> Result<Self, CryptoError> {
        let js_vec = hkdf_sha256(isk, PAIR_SALT, b"joiner-to-sponsor", 32)?;
        let sj_vec = hkdf_sha256(isk, PAIR_SALT, b"sponsor-to-joiner", 32)?;
        let mut js = Zeroizing::new([0u8; 32]);
        let mut sj = Zeroizing::new([0u8; 32]);
        js.copy_from_slice(&js_vec);
        sj.copy_from_slice(&sj_vec);
        let (send_key, receive_key) = match role {
            PairChannelRole::Joiner => (js, sj),
            PairChannelRole::Sponsor => (sj, js),
        };
        Ok(Self {
            send_key,
            receive_key,
            sent: 0,
            received: 0,
            closed: false,
        })
    }

    fn nonce(counter: u64) -> [u8; 24] {
        let mut n = [0u8; 24];
        n[16..24].copy_from_slice(&counter.to_be_bytes());
        n
    }

    pub fn seal(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        if self.closed {
            return Err(CryptoError::InvalidEnvelope("pair channel closed".into()));
        }
        let n = Self::nonce(self.sent);
        self.sent = self
            .sent
            .checked_add(1)
            .ok_or_else(|| CryptoError::InvalidEnvelope("pair channel counter exhausted".into()))?;
        xchacha20poly1305_seal(&self.send_key, &n, plaintext, PAIR_AAD)
    }

    pub fn open(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        if self.closed {
            return Err(CryptoError::InvalidEnvelope("pair channel closed".into()));
        }
        let n = Self::nonce(self.received);
        self.received = self
            .received
            .checked_add(1)
            .ok_or_else(|| CryptoError::InvalidEnvelope("pair channel counter exhausted".into()))?;
        match xchacha20poly1305_open(&self.receive_key, &n, ciphertext, PAIR_AAD) {
            Ok(plain) => Ok(plain),
            Err(err) => {
                self.close();
                Err(err)
            }
        }
    }

    pub fn close(&mut self) {
        self.closed = true;
        self.send_key.zeroize();
        self.receive_key.zeroize();
    }
}

impl Drop for PairChannel {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpace_handshake_sas_and_pair_channel_round_trip() {
        let rv = [0x42u8; 16];
        let sid = pairing_session_id(&rv);
        let ci = b"{\"v\":0,\"t\":\"pair_ci\",\"mode\":\"sas\"}";

        let mut init = start_cpace(CPaceRole::Initiator, &[], ci, &sid).unwrap();
        let mut resp = start_cpace(CPaceRole::Responder, &[], ci, &sid).unwrap();
        let init_share = *init.share();
        let resp_share = *resp.share();
        let commit = pair_share_commitment(&init_share);
        assert_eq!(commit, pair_share_commitment(&init_share));

        let isk_i = init.finish(&resp_share, &[]).unwrap();
        let isk_r = resp.finish(&init_share, &[]).unwrap();
        assert_eq!(isk_i.as_slice(), isk_r.as_slice());
        assert_eq!(pair_sas(isk_i.as_slice()), pair_sas(isk_r.as_slice()));

        let mut joiner_ch = PairChannel::new(isk_i.as_slice(), PairChannelRole::Joiner).unwrap();
        let mut sponsor_ch = PairChannel::new(isk_r.as_slice(), PairChannelRole::Sponsor).unwrap();

        let ct1 = joiner_ch.seal(b"hello sponsor").unwrap();
        assert_eq!(sponsor_ch.open(&ct1).unwrap(), b"hello sponsor");

        let ct2 = sponsor_ch.seal(b"hello joiner").unwrap();
        assert_eq!(joiner_ch.open(&ct2).unwrap(), b"hello joiner");
    }

    #[test]
    fn cpace_matches_typescript_wire_vectors_byte_for_byte() {
        use crate::{b64u, from_b64u};

        let rv = [0x42u8; 16];
        let sid = pairing_session_id(&rv);
        assert_eq!(b64u(&sid), "YfJ2L2V7dsmhirwyeclvXw");

        let ci = b"test-ci";
        let mut s_i = [0u8; 32];
        s_i[0] = 7;
        let mut s_r = [0u8; 32];
        s_r[0] = 11;

        let mut init = start_cpace_with_scalar(CPaceRole::Initiator, &[], ci, &sid, Some(s_i), &[]).unwrap();
        let mut resp = start_cpace_with_scalar(CPaceRole::Responder, &[], ci, &sid, Some(s_r), &[]).unwrap();
        assert_eq!(b64u(init.share()), "xKl2Jkwdq75LD_0RJUnkWyG2USKnsdDHGZd0ikdxfVI");
        assert_eq!(b64u(resp.share()), "lJZFVo0YLyznoo1_uG-4DesvE4zgzFTnuinViyBgThY");
        assert_eq!(
            b64u(&pair_share_commitment(init.share())),
            "DtJLjU9vnsDe3mG1XPm6j1kpcFdM9hGv4kbTCgafxM0"
        );

        let init_share = *init.share();
        let resp_share = *resp.share();
        let isk_i = init.finish(&resp_share, &[]).unwrap();
        let isk_r = resp.finish(&init_share, &[]).unwrap();
        assert_eq!(
            b64u(isk_i.as_slice()),
            "62y-5Y2pePUUc5I3GEUY5qfG_gTkqKEvR5ty93FCmwigbI75nrElfrbNt0cKiyhWSXxyHK5QXM9Y8FdDHWSkIw"
        );
        assert_eq!(isk_i.as_slice(), isk_r.as_slice());
        assert_eq!(pair_sas(isk_i.as_slice()), "250576");

        let mut sponsor_ch = PairChannel::new(isk_r.as_slice(), PairChannelRole::Sponsor).unwrap();
        let ts_ct = from_b64u("3xk-eiq3UEKtRZAbO1eVooV2A7R8").unwrap();
        assert_eq!(sponsor_ch.open(&ts_ct).unwrap(), b"hello");
    }
}

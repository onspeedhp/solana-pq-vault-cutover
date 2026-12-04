use std::{
    env,
    error::Error,
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

use pqcrypto_falcon::falcon512;
use pqcrypto_traits::sign::{DetachedSignature, PublicKey, SecretKey};
use solana_falcon512::{Falcon512Pubkey, Falcon512Signature, FALCON_512_SIGNATURE_LEN};
use solana_xmss::SigningKey as XmssSigner;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn main() -> Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.as_slice() {
        [command, dir] if command == "init" => initialize(Path::new(dir)),
        [command, dir, digest] if command == "falcon" => {
            print_signature(sign_falcon(Path::new(dir), &decode_digest(digest)?)?)
        }
        [command, dir, digest] if command == "vector-falcon" => {
            let mut message = [0u8; 39];
            message[..7].copy_from_slice(b"vector:");
            message[7..].copy_from_slice(&decode_digest(digest)?);
            print_signature(sign_falcon(Path::new(dir), &message)?)
        }
        [command, dir, digest] if command == "xmss" => {
            print_signature(sign_xmss(Path::new(dir), &decode_digest(digest)?)?)
        }
        _ => Err(
            "usage: pq-vault-demo-signer init DIR | (falcon|vector-falcon|xmss) DIR DIGEST_HEX"
                .into(),
        ),
    }
}

fn initialize(dir: &Path) -> Result<()> {
    let (public, secret) = falcon512::keypair();
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(dir.join("falcon-secret.key"))?
        .write_all(secret.as_bytes())?;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join("falcon.pub"))?
        .write_all(public.as_bytes())?;
    let xmss = XmssSigner::create(dir.join("xmss.key"))
        .map_err(|error| format!("XMSS create: {error:?}"))?;
    println!(
        r#"{{"falcon":"{}","xmss":"{}"}}"#,
        hex::encode(public.as_bytes()),
        hex::encode(xmss.verifying_key().as_bytes()),
    );
    Ok(())
}

fn sign_falcon(dir: &Path, message: &[u8]) -> Result<Vec<u8>> {
    let secret_bytes = fs::read(dir.join("falcon-secret.key"))?;
    let secret = falcon512::SecretKey::from_bytes(&secret_bytes)?;
    let public_bytes = fs::read(dir.join("falcon.pub"))?;
    let public = Falcon512Pubkey::<false>::try_from_slice(&public_bytes)
        .map_err(|error| format!("Falcon public key: {error:?}"))?;
    // The on-chain verifier takes the compressed encoding zero-padded to 666 bytes.
    for _ in 0..128 {
        let signature = falcon512::detached_sign(message, &secret);
        if signature.as_bytes().len() > FALCON_512_SIGNATURE_LEN {
            continue;
        }
        let mut padded = [0u8; FALCON_512_SIGNATURE_LEN];
        padded[..signature.as_bytes().len()].copy_from_slice(signature.as_bytes());
        if Falcon512Signature::from_ref(&padded).verify(message, public) {
            return Ok(padded.to_vec());
        }
    }
    Err("failed to produce a Falcon signature in the on-chain encoding".into())
}

fn sign_xmss(dir: &Path, digest: &[u8; 32]) -> Result<Vec<u8>> {
    let mut signer =
        XmssSigner::open(dir.join("xmss.key")).map_err(|error| format!("XMSS open: {error:?}"))?;
    // The library durably reserves each leaf before producing its signature.
    let signature = signer
        .sign(digest)
        .map_err(|error| format!("XMSS sign: {error:?}"))?;
    signer
        .verifying_key()
        .verify(digest, &signature)
        .map_err(|error| format!("XMSS self-check: {error:?}"))?;
    Ok(signature.as_bytes().to_vec())
}

fn decode_digest(hex_digest: &str) -> Result<[u8; 32]> {
    hex::decode(hex_digest)?
        .try_into()
        .map_err(|_| "digest must be 32 bytes".into())
}

fn print_signature(signature: Vec<u8>) -> Result<()> {
    writeln!(std::io::stdout().lock(), "{}", hex::encode(signature))?;
    Ok(())
}

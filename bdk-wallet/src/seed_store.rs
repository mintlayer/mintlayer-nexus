use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use std::{fs, io::Write, path::Path};

const FORMAT: &str = "nexus-btc-seed-v1";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SeedFile {
    pub mnemonic: String,
    pub network: String,
    pub created_at: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct EncryptedSeed {
    format: String,
    nonce: String,
    ciphertext: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum StoredSeed {
    Encrypted(EncryptedSeed),
    Legacy(SeedFile),
}

pub struct SeedKey(aead::LessSafeKey);

impl SeedKey {
    pub fn parse(hex: &str) -> Result<Self> {
        if hex.len() != 64 || !hex.bytes().all(|ch| ch.is_ascii_hexdigit()) {
            bail!("BITCOIN_WALLET_SEED_KEY must contain exactly 64 hexadecimal characters");
        }
        let mut key = [0; 32];
        for (i, byte) in key.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16)?;
        }
        Ok(Self(aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, &key)
                .map_err(|_| anyhow::anyhow!("invalid Bitcoin wallet storage key"))?,
        )))
    }

    fn encrypt(&self, seed: &SeedFile) -> Result<Vec<u8>> {
        let mut nonce = [0; 12];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| anyhow::anyhow!("could not generate seed nonce"))?;
        let mut ciphertext = serde_json::to_vec(seed)?;
        self.0
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(FORMAT),
                &mut ciphertext,
            )
            .map_err(|_| anyhow::anyhow!("could not encrypt Bitcoin wallet seed"))?;
        Ok(serde_json::to_vec(&EncryptedSeed {
            format: FORMAT.into(),
            nonce: STANDARD.encode(nonce),
            ciphertext: STANDARD.encode(ciphertext),
        })?)
    }

    fn decrypt(&self, seed: EncryptedSeed) -> Result<SeedFile> {
        if seed.format != FORMAT {
            bail!("unsupported Bitcoin wallet seed format");
        }
        let nonce = aead::Nonce::try_assume_unique_for_key(&STANDARD.decode(seed.nonce)?)
            .map_err(|_| anyhow::anyhow!("invalid seed nonce"))?;
        let mut bytes = STANDARD.decode(seed.ciphertext)?;
        let plaintext = self
            .0
            .open_in_place(nonce, aead::Aad::from(FORMAT), &mut bytes)
            .map_err(|_| {
                anyhow::anyhow!("could not decrypt Bitcoin wallet seed; confirm the storage key")
            })?;
        serde_json::from_slice(plaintext).context("invalid encrypted Bitcoin wallet seed payload")
    }
}

pub fn load(path: &Path, key: Option<&SeedKey>) -> Result<Option<(SeedFile, bool)>> {
    let raw = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).context("reading Bitcoin wallet seed"),
    };
    match serde_json::from_slice::<StoredSeed>(&raw).context("invalid Bitcoin wallet seed file")? {
        StoredSeed::Encrypted(encrypted) => {
            let key = key.context("restore BITCOIN_WALLET_SEED_KEY to open this wallet")?;
            Ok(Some((key.decrypt(encrypted)?, false)))
        }
        StoredSeed::Legacy(seed) => Ok(Some((seed, true))),
    }
}

pub fn save(path: &Path, key: &SeedKey, seed: &SeedFile, replace_legacy: bool) -> Result<()> {
    let encrypted = key.encrypt(seed)?;
    save_atomically(path, &encrypted, replace_legacy)
}

fn save_atomically(path: &Path, payload: &[u8], replace_legacy: bool) -> Result<()> {
    let dir = path
        .parent()
        .context("missing Bitcoin wallet data directory")?;
    #[cfg(unix)]
    let dir_handle = {
        let dir_handle = fs::File::open(dir)?;
        dir_handle.sync_all()?;
        dir_handle
    };
    let tmp = dir.join(format!(".seed-{:032x}.tmp", rand::random::<u128>()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    let result = (|| -> Result<()> {
        file.write_all(payload)?;
        file.sync_all()?;
        drop(file);
        if replace_legacy {
            fs::rename(&tmp, path)?;
        } else {
            // Publish without replacing another owner's existing file.
            fs::hard_link(&tmp, path)?;
        }
        #[cfg(unix)]
        if let Err(e) = dir_handle.sync_all() {
            // A replacement must stay intact even if its durability could not
            // be confirmed. A new record has not yet been returned to the user.
            if !replace_legacy {
                let _ = fs::remove_file(path);
            }
            return Err(e).context("syncing Bitcoin wallet seed directory");
        }
        Ok(())
    })();
    let _ = fs::remove_file(tmp);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            let dir = std::env::temp_dir()
                .join(format!("nexus-seed-test-{:032x}", rand::random::<u128>()));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn migrates_legacy_and_reopens_only_with_the_storage_key() {
        let dir = Scratch::new();
        let path = dir.0.join("seed.json");
        let seed = SeedFile {
            mnemonic: "synthetic test seed".into(),
            network: "regtest".into(),
            created_at: 42,
        };
        fs::write(&path, serde_json::to_vec(&seed).unwrap()).unwrap();
        assert!(load(&path, None).unwrap().unwrap().1);
        let key = SeedKey::parse(&"31".repeat(32)).unwrap();
        let (legacy, migrate) = load(&path, Some(&key)).unwrap().unwrap();
        assert!(migrate);
        save(&path, &key, &legacy, true).unwrap();
        assert!(!fs::read_to_string(&path).unwrap().contains(&seed.mnemonic));
        let (restored, migrate) = load(&path, Some(&key)).unwrap().unwrap();
        assert!(!migrate);
        assert_eq!(restored.mnemonic, seed.mnemonic);
        assert_eq!(restored.network, seed.network);
        assert_eq!(restored.created_at, seed.created_at);
        assert!(load(&path, None).is_err());
        assert!(load(&path, Some(&SeedKey::parse(&"32".repeat(32)).unwrap())).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let mut stored: EncryptedSeed = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let mut data = STANDARD.decode(stored.ciphertext).unwrap();
        data[0] ^= 1;
        stored.ciphertext = STANDARD.encode(data);
        assert!(key.decrypt(stored).is_err());
    }

    #[test]
    fn creation_does_not_replace_an_existing_record() {
        let dir = Scratch::new();
        let path = dir.0.join("seed.json");
        let key = SeedKey::parse(&"31".repeat(32)).unwrap();
        let first = SeedFile {
            mnemonic: "first fixture".into(),
            network: "regtest".into(),
            created_at: 42,
        };
        save(&path, &key, &first, false).unwrap();
        let bytes = fs::read(&path).unwrap();
        let second = SeedFile {
            mnemonic: "second fixture".into(),
            ..first
        };
        assert!(save(&path, &key, &second, false).is_err());
        assert_eq!(fs::read(path).unwrap(), bytes);
    }
}

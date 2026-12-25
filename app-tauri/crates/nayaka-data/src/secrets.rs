//! Secrets in the format of Electron's `safeStorage`, so both versions can open the same files.
//!
//! Linux and macOS follow Electron 45.6.1 and Chromium's os_crypt: AES-128-CBC with an IV of 16 spaces and a key made
//! from a password in the system keyring. On Linux such a value starts with `v11`; `v10` there has a fixed password,
//! which protects nothing, so it is only read and never written. On macOS `v10` is the one with the keyring password.

use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::util::{Result, lock};

/// Encrypts the values the user must not find as plain text on disk.
pub trait SecretBox: Send + Sync {
    /// Never waits long: a keyring that does not answer counts as not available.
    fn available(&self) -> bool;
    fn encrypt(&self, plain: &str) -> Result<String>;
    fn decrypt(&self, cipher: &str) -> Result<String>;
    /// What the system said when its keyring did not open.
    fn problem(&self) -> Option<String> {
        None
    }
}

/// `text`, followed by what the system said about its keyring.
pub fn with_problem(text: &str, secrets: &dyn SecretBox) -> String {
    match secrets.problem() {
        Some(why) => format!("{text} The system says: {why}"),
        None => text.into(),
    }
}

pub const LOCKED: &str = "The system keyring did not open. Unlock it and try again.";
#[cfg(target_os = "linux")]
pub const NOT_SAVED: &str = "Cannot encrypt MCP secrets. Unlock your system keyring and try again.";
#[cfg(windows)]
pub const NOT_SAVED: &str = "Windows did not encrypt the secret, so it was not saved.";
#[cfg(target_os = "macos")]
pub const NOT_SAVED: &str = "The macOS Keychain did not open, so the secret was not saved. Choose Always Allow when macOS asks, and try again.";
pub const UNREADABLE: &str = "The saved secret cannot be opened. Enter it again.";

type Ask = Arc<dyn Fn() -> Result<String> + Send + Sync>;

/// The keyring password. It is asked for once, in the background, because the system may show an unlock window.
pub struct Password {
    ask: Ask,
    state: Mutex<State>,
}

enum State {
    Idle,
    Asking(Receiver<Result<String>>),
    Ready(String),
    /// Not asked again right away, or every look at the settings would show the unlock window.
    Failed(Instant, String),
}

const ASK_AGAIN: Duration = Duration::from_secs(30);

impl Password {
    pub fn new(ask: impl Fn() -> Result<String> + Send + Sync + 'static) -> Self {
        Password { ask: Arc::new(ask), state: Mutex::new(State::Idle) }
    }

    /// The password, or None when it did not come within `wait`. A late answer is used by the next call.
    pub fn get(&self, wait: Duration) -> Option<String> {
        let mut state = lock(&self.state);
        if matches!(&*state, State::Idle) || matches!(&*state, State::Failed(at, _) if at.elapsed() > ASK_AGAIN) {
            let (tx, rx) = channel();
            let ask = self.ask.clone();
            thread::spawn(move || tx.send(ask()));
            *state = State::Asking(rx);
        }
        if let State::Asking(rx) = &*state {
            match rx.recv_timeout(wait) {
                Ok(Ok(p)) => *state = State::Ready(p),
                Err(RecvTimeoutError::Timeout) => {}
                Ok(Err(why)) => *state = State::Failed(Instant::now(), why),
                Err(RecvTimeoutError::Disconnected) => *state = State::Failed(Instant::now(), String::new()),
            }
        }
        if let State::Ready(p) = &*state { Some(p.clone()) } else { None }
    }

    /// Why the last question failed.
    pub fn problem(&self) -> Option<String> {
        match &*lock(&self.state) {
            State::Failed(_, why) if !why.is_empty() => Some(why.clone()),
            _ => None,
        }
    }
}

/// The secret box of this system.
#[cfg(target_os = "linux")]
pub fn system() -> Arc<dyn SecretBox> {
    Arc::new(OsCrypt::new(Password::new(|| linux::keyring_password(linux::is_kde(|k| std::env::var(k).ok())))))
}

/// The secret box of this system.
#[cfg(windows)]
pub fn system() -> Arc<dyn SecretBox> {
    Arc::new(windows::Dpapi)
}

/// The secret box of this system.
#[cfg(target_os = "macos")]
pub fn system() -> Arc<dyn SecretBox> {
    Arc::new(OsCrypt::new(Password::new(|| macos::keychain_password(None))))
}

#[cfg(unix)]
pub use os_crypt::OsCrypt;

#[cfg(unix)]
mod os_crypt {
    use aes::cipher::{BlockModeDecrypt, BlockModeEncrypt, KeyIvInit, block_padding::Pkcs7};
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use hmac::{Hmac, KeyInit, Mac};

    use super::*;

    const IV: [u8; 16] = [b' '; 16];
    const PREFIX: &[u8] = if cfg!(target_os = "macos") { b"v10" } else { b"v11" };
    const ROUNDS: u32 = if cfg!(target_os = "macos") { 1003 } else { 1 };

    pub struct OsCrypt {
        password: Password,
    }

    impl OsCrypt {
        pub fn new(password: Password) -> Self {
            OsCrypt { password }
        }

        fn password(&self) -> Result<String> {
            self.password.get(Duration::from_secs(60)).ok_or_else(|| with_problem(LOCKED, self))
        }
    }

    /// PBKDF2-HMAC-SHA1. 16 bytes fit in its first block.
    fn key(password: &str, rounds: u32) -> [u8; 16] {
        let mac = Hmac::<sha1::Sha1>::new_from_slice(password.as_bytes()).expect("HMAC takes a key of any length");
        let once = |data: &[u8]| {
            let mut mac = mac.clone();
            mac.update(data);
            mac.finalize().into_bytes()
        };
        let mut last = once(b"saltysalt\0\0\0\x01");
        let mut sum = last;
        for _ in 1..rounds {
            last = once(&last);
            sum.iter_mut().zip(&last).for_each(|(s, l)| *s ^= l);
        }
        let mut out = [0; 16];
        out.copy_from_slice(&sum[..16]);
        out
    }

    fn open(password: &str, data: &[u8]) -> Option<String> {
        let plain = cbc::Decryptor::<aes::Aes128>::new(&key(password, ROUNDS).into(), &IV.into()).decrypt_padded_vec::<Pkcs7>(data).ok()?;
        String::from_utf8(plain).ok()
    }

    impl SecretBox for OsCrypt {
        fn available(&self) -> bool {
            self.password.get(Duration::from_secs(2)).is_some()
        }

        fn encrypt(&self, plain: &str) -> Result<String> {
            let password = self.password()?;
            let mut out = PREFIX.to_vec();
            out.extend(cbc::Encryptor::<aes::Aes128>::new(&key(&password, ROUNDS).into(), &IV.into()).encrypt_padded_vec::<Pkcs7>(plain.as_bytes()));
            Ok(STANDARD.encode(out))
        }

        fn decrypt(&self, cipher: &str) -> Result<String> {
            let raw = STANDARD.decode(cipher).map_err(|_| UNREADABLE)?;
            let (password, data) = match raw.split_at_checked(3) {
                Some((b"v10", d)) if cfg!(target_os = "linux") => ("peanuts".to_owned(), d),
                Some((PREFIX, d)) => (self.password()?, d),
                _ => return Err(UNREADABLE.into()),
            };
            // Some old Chromium versions used an empty password by mistake.
            open(&password, data).or_else(|| open("", data)).ok_or_else(|| UNREADABLE.into())
        }

        fn problem(&self) -> Option<String> {
            self.password.problem()
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn says_why_the_keyring_did_not_open() {
            let shut = OsCrypt::new(Password::new(|| Err("Wrong password.".into())));
            assert_eq!(shut.encrypt("x").unwrap_err(), format!("{LOCKED} The system says: Wrong password."));
            assert_eq!(with("one").problem(), None);
        }

        fn with(password: &'static str) -> OsCrypt {
            OsCrypt::new(Password::new(move || Ok(password.into())))
        }

        #[test]
        fn keys_match_chromium() {
            // The first two are constants from os_crypt_linux.cc.
            assert_eq!(key("peanuts", 1), 0xfd62_1fe5_a2b4_0253_9dfa_147c_a927_2778u128.to_be_bytes());
            assert_eq!(key("", 1), 0xd0d0_ec9c_7d77_d43a_c541_87fa_4818_d17fu128.to_be_bytes());
            assert_eq!(key("peanuts", 1003), 0xd9a0_9d49_9b4e_1b74_61f2_8e67_972c_6dbdu128.to_be_bytes());
        }

        #[test]
        fn round_trip_and_wrong_password() {
            let c = with("one").encrypt("rahasia é").unwrap();
            assert!(!c.contains("rahasia"));
            assert_eq!(with("one").decrypt(&c).unwrap(), "rahasia é");
            assert_ne!(with("two").decrypt(&c).ok().as_deref(), Some("rahasia é"));
            for bad in ["", "%%", "dGVzdA==", &STANDARD.encode([PREFIX, b"short"].concat())] {
                assert_eq!(with("one").decrypt(bad).unwrap_err(), UNREADABLE);
            }
        }
    }
}

/// The Keychain asks the user before another program gets the password. The packages are not signed by a known
/// developer, so to macOS every new version is another program.
#[cfg(target_os = "macos")]
mod macos {
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use security_framework::os::macos::keychain::SecKeychain;

    use super::*;

    /// Both names are those of the Electron version.
    const SERVICE: &str = "Nayaka Safe Storage";
    const ACCOUNT: &str = "Nayaka";
    const NOT_FOUND: i32 = -25300;

    /// The saved password, or a new one when there is none. None: the keychain of the user.
    pub fn keychain_password(keychain: Option<SecKeychain>) -> Result<String> {
        let text = |e: security_framework::base::Error| e.to_string();
        let keychain = keychain.map_or_else(SecKeychain::default, Ok).map_err(text)?;
        match keychain.find_generic_password(SERVICE, ACCOUNT) {
            Ok((found, _)) => Ok(String::from_utf8_lossy(&found).into_owned()),
            // Any other error is a refusal: a new password would make the saved secrets unreadable.
            Err(e) if e.code() != NOT_FOUND => Err(text(e)),
            Err(_) => {
                let made = STANDARD.encode(uuid::Uuid::new_v4().into_bytes());
                keychain.add_generic_password(SERVICE, ACCOUNT, made.as_bytes()).map_err(text)?;
                Ok(made)
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use security_framework::os::macos::keychain::CreateOptions;

        use super::*;

        #[test]
        fn the_password_is_made_once_and_opens_what_it_closed() {
            let dir = tempfile::tempdir().unwrap();
            let keychain = CreateOptions::new().password("test").create(dir.path().join("test.keychain")).unwrap();
            let first = keychain_password(Some(keychain.clone())).unwrap();
            assert_eq!(first.len(), 24);
            assert_eq!(keychain_password(Some(keychain.clone())).unwrap(), first);
            let open = |k: SecKeychain| OsCrypt::new(Password::new(move || keychain_password(Some(k.clone()))));
            let cipher = open(keychain.clone()).encrypt("Bearer x").unwrap();
            assert_eq!(open(keychain).decrypt(&cipher).unwrap(), "Bearer x");
        }
    }
}

#[cfg(target_os = "linux")]
pub mod linux {
    use std::collections::HashMap;

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use secret_service::EncryptionType;
    use secret_service::blocking::SecretService;
    use zbus::{Connection, Proxy};

    use super::*;

    /// Chromium looks the password up by the name of the app that made it.
    const APP: &str = "Nayaka";
    const LABEL: &str = "Chromium Safe Storage";
    const SCHEMA: &str = "chrome_libsecret_os_crypt_password_v2";
    const WALLET_FOLDER: &str = "Chromium Keys";

    /// Whether Chromium picks KWallet here: the first desktop in the list that it knows decides.
    pub fn is_kde(env: impl Fn(&str) -> Option<String>) -> Option<String> {
        const KNOWN: [&str; 12] = ["Unity", "Deepin", "GNOME", "X-Cinnamon", "Cinnamon", "KDE", "Pantheon", "XFCE", "UKUI", "LXQt", "COSMIC", "MATE"];
        let list = env("XDG_CURRENT_DESKTOP").unwrap_or_default();
        let desktop = list.split(':').map(str::trim).find(|d| KNOWN.contains(d));
        let kde = desktop == Some("KDE") || desktop.is_none() && matches!(env("DESKTOP_SESSION").as_deref(), Some("kde" | "kde4" | "kde-plasma"));
        kde.then(|| env("KDE_SESSION_VERSION").unwrap_or_default())
    }

    /// The password of the Electron version, or a new one in the same place when there is none.
    pub fn keyring_password(kde: Option<String>) -> Result<String> {
        match kde {
            Some(version) => zruntime::block_on(kwallet(&version)).map_err(|e| e.to_string()),
            None => secret_service().map_err(|e| e.to_string()),
        }
    }

    fn new_password() -> String {
        STANDARD.encode(uuid::Uuid::new_v4().into_bytes())
    }

    async fn kwallet(version: &str) -> zbus::Result<String> {
        let n = if matches!(version, "5" | "6") { version } else { "" };
        let bus = Connection::session().await?;
        let wallet = Proxy::new(&bus, format!("org.kde.kwalletd{n}"), format!("/modules/kwalletd{n}"), "org.kde.KWallet").await?;
        let fail = |t: &str| zbus::Error::Failure(t.into());
        if !wallet.call::<_, _, bool>("isEnabled", &()).await? {
            return Err(fail("KWallet is off."));
        }
        let name: String = wallet.call("networkWallet", &()).await?;
        let handle: i32 = wallet.call("open", &(name, 0i64, APP)).await?;
        if handle < 0 {
            return Err(fail("KWallet was not opened."));
        }
        if !wallet.call::<_, _, bool>("hasFolder", &(handle, WALLET_FOLDER, APP)).await? {
            wallet.call::<_, _, bool>("createFolder", &(handle, WALLET_FOLDER, APP)).await?;
        }
        let saved: String = wallet.call("readPassword", &(handle, WALLET_FOLDER, LABEL, APP)).await?;
        if !saved.is_empty() {
            return Ok(saved);
        }
        let made = new_password();
        match wallet.call::<_, _, i32>("writePassword", &(handle, WALLET_FOLDER, LABEL, &made, APP)).await? {
            0 => Ok(made),
            _ => Err(fail("KWallet did not save the password.")),
        }
    }

    fn secret_service() -> std::result::Result<String, secret_service::Error> {
        let service = SecretService::connect(EncryptionType::Dh)?;
        let attributes = HashMap::from([("application", APP), ("xdg:schema", SCHEMA)]);
        let found = service.search_items(attributes.clone())?;
        if let Some(item) = found.unlocked.first().or(found.locked.first()) {
            item.unlock()?;
            return Ok(String::from_utf8_lossy(&item.get_secret()?).into_owned());
        }
        let store = service.get_default_collection()?;
        store.unlock()?;
        let made = new_password();
        store.create_item(LABEL, attributes, made.as_bytes(), false, "text/plain")?;
        Ok(made)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn desktop_like_chromium() {
            let on = |all: &'static [(&str, &str)]| is_kde(move |k| all.iter().find(|x| x.0 == k).map(|x| x.1.to_owned()));
            assert_eq!(on(&[("XDG_CURRENT_DESKTOP", "KDE"), ("KDE_SESSION_VERSION", "6")]).as_deref(), Some("6"));
            assert_eq!(on(&[("XDG_CURRENT_DESKTOP", "ubuntu:GNOME"), ("DESKTOP_SESSION", "kde")]), None);
            assert_eq!(on(&[("DESKTOP_SESSION", "kde-plasma"), ("KDE_SESSION_VERSION", "5")]).as_deref(), Some("5"));
            assert_eq!(on(&[]), None);
        }
    }
}

/// Windows encrypts for the signed-in user itself (DPAPI), so there is no password to keep.
#[cfg(windows)]
pub mod windows {
    use std::path::{Path, PathBuf};
    use std::ptr::{null, null_mut};

    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData};

    use super::*;

    /// Marks a value of this version. The Electron version wrote `v10`.
    const OWN: &[u8] = b"dp1";

    pub struct Dpapi;

    fn dpapi(protect: bool, data: &[u8]) -> Option<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len().try_into().ok()?, pbData: data.as_ptr().cast_mut() };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        // SAFETY: `input` points to `data` for the whole call and is only read. Windows fills `out`, which is copied and then freed once.
        unsafe {
            let ok = if protect {
                CryptProtectData(&input, null(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            } else {
                CryptUnprotectData(&input, null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            };
            if ok == 0 || out.pbData.is_null() {
                return None;
            }
            let copy = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            LocalFree(out.pbData.cast());
            Some(copy)
        }
    }

    /// The key of the Electron version. Chromium keeps it in "Local State", itself encrypted with DPAPI.
    fn electron_key(state: &Path) -> Option<Vec<u8>> {
        let state: serde_json::Value = serde_json::from_slice(&std::fs::read(state).ok()?).ok()?;
        let raw = STANDARD.decode(state["os_crypt"]["encrypted_key"].as_str()?).ok()?;
        dpapi(false, raw.strip_prefix(b"DPAPI")?)
    }

    fn open_electron(key: &[u8], data: &[u8]) -> Option<Vec<u8>> {
        let (nonce, sealed) = data.split_at_checked(12)?;
        Aes256Gcm::new_from_slice(key).ok()?.decrypt(&Nonce::try_from(nonce).ok()?, sealed).ok()
    }

    fn electron_state() -> Option<PathBuf> {
        Some(PathBuf::from(std::env::var_os("APPDATA")?).join("Nayaka").join("Local State"))
    }

    impl SecretBox for Dpapi {
        fn available(&self) -> bool {
            true
        }

        fn encrypt(&self, plain: &str) -> Result<String> {
            let sealed = dpapi(true, plain.as_bytes()).ok_or(NOT_SAVED)?;
            Ok(STANDARD.encode([OWN, &sealed].concat()))
        }

        fn decrypt(&self, cipher: &str) -> Result<String> {
            let raw = STANDARD.decode(cipher).map_err(|_| UNREADABLE)?;
            let plain = match raw.split_at_checked(3) {
                Some((OWN, d)) => dpapi(false, d),
                Some((b"v10", d)) => electron_state().and_then(|s| open_electron(&electron_key(&s)?, d)),
                _ => None,
            };
            plain.and_then(|p| String::from_utf8(p).ok()).ok_or_else(|| UNREADABLE.into())
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn round_trip_and_damaged_values() {
            let c = Dpapi.encrypt("rahasia é").unwrap();
            assert!(!String::from_utf8_lossy(&STANDARD.decode(&c).unwrap()).contains("rahasia"));
            assert_eq!(Dpapi.decrypt(&c).unwrap(), "rahasia é");
            let mut broken = STANDARD.decode(&c).unwrap();
            *broken.last_mut().unwrap() ^= 1;
            for bad in ["", "%%", "dGVzdA==", &STANDARD.encode("dp1short"), &STANDARD.encode("v10short"), &STANDARD.encode(broken)] {
                assert_eq!(Dpapi.decrypt(bad).unwrap_err(), UNREADABLE);
            }
        }

        #[test]
        fn opens_values_of_the_electron_version() {
            let (key, nonce) = ([7u8; 32], [9u8; 12]);
            let dir = tempfile::tempdir().unwrap();
            let state = dir.path().join("Local State");
            let sealed_key = STANDARD.encode([b"DPAPI".as_slice(), &dpapi(true, &key).unwrap()].concat());
            std::fs::write(&state, serde_json::json!({ "os_crypt": { "encrypted_key": sealed_key } }).to_string()).unwrap();
            let sealed = Aes256Gcm::new_from_slice(&key).unwrap().encrypt(&Nonce::from(nonce), b"Bearer x".as_slice()).unwrap();
            assert_eq!(electron_key(&state).unwrap(), key);
            assert_eq!(open_electron(&key, &[nonce.as_slice(), &sealed].concat()).unwrap(), b"Bearer x");
            assert_eq!(open_electron(&[8; 32], &[nonce.as_slice(), &sealed].concat()), None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHORT: Duration = Duration::from_millis(30);
    const LONG: Duration = Duration::from_secs(5);

    #[test]
    fn guard_uses_the_answer_of_the_keyring() {
        assert_eq!(Password::new(|| Ok("p".into())).get(LONG).as_deref(), Some("p"));
        assert_eq!(Password::new(|| Err("locked".into())).get(LONG), None);
    }

    #[test]
    fn guard_survives_a_keyring_that_fails_hard() {
        assert_eq!(Password::new(|| panic!("synthetic keyring failure")).get(LONG), None);
    }

    #[test]
    fn guard_does_not_wait_for_a_hanging_keyring_and_uses_a_late_answer() {
        let (tx, rx) = channel::<()>();
        let rx = Mutex::new(rx);
        let p = Password::new(move || {
            let _ = lock(&rx).recv();
            Ok("late".into())
        });
        let start = Instant::now();
        assert_eq!(p.get(SHORT), None);
        assert!(start.elapsed() < Duration::from_secs(1));
        tx.send(()).unwrap();
        assert_eq!(p.get(LONG).as_deref(), Some("late"));
    }

    #[test]
    fn a_refused_keyring_is_not_asked_again_right_away() {
        let count = Arc::new(Mutex::new(0));
        let c = count.clone();
        let p = Password::new(move || {
            *lock(&c) += 1;
            Err("dismissed".into())
        });
        assert_eq!((p.get(LONG), p.get(LONG)), (None, None));
        assert_eq!(*lock(&count), 1);
    }
}

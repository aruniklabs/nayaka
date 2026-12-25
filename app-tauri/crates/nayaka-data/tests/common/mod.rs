#![allow(dead_code)]
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};

use nayaka_data::registry::{Env, Registry};
use nayaka_data::secrets::SecretBox;
use nayaka_data::{Host, NayakaData};
use serde_json::Value;
use tempfile::TempDir;

/// Reverses the text, so a test sees that the real value is not saved.
#[derive(Default)]
pub struct FakeBox(pub AtomicU8);
pub const LOCKED: u8 = 1;
pub const FAILS: u8 = 2;
pub const EMPTY: u8 = 3;

impl SecretBox for FakeBox {
    fn available(&self) -> bool {
        self.0.load(Ordering::SeqCst) != LOCKED
    }
    fn encrypt(&self, plain: &str) -> Result<String, String> {
        match self.0.load(Ordering::SeqCst) {
            LOCKED | FAILS => Err(format!("keyring says no to {plain}")),
            EMPTY => Ok(String::new()),
            _ if plain == "synthetic-refused" => Err(plain.into()),
            _ => Ok(format!("X{}", plain.chars().rev().collect::<String>())),
        }
    }
    fn decrypt(&self, cipher: &str) -> Result<String, String> {
        let c = cipher.strip_prefix('X').ok_or(nayaka_data::secrets::UNREADABLE)?;
        Ok(c.chars().rev().collect())
    }
    fn problem(&self) -> Option<String> {
        (self.0.load(Ordering::SeqCst) == LOCKED).then(|| "Wrong password.".into())
    }
}

pub fn tree(root: &Path, files: &[(&str, &str)]) {
    for (rel, text) in files {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }
}

pub fn source(files: &[(&str, &str)]) -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    tree(dir.path(), files);
    dir
}

pub fn env(all: &[(&str, &str)]) -> Env {
    all.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

pub struct Setup {
    pub base: TempDir,
    pub home: PathBuf,
    pub data: PathBuf,
    pub secrets: Arc<FakeBox>,
}

pub fn setup() -> Setup {
    let base = tempfile::tempdir().unwrap();
    let (home, data) = (base.path().join("home"), base.path().join("data"));
    fs::create_dir(&home).unwrap();
    Setup { base, home, data, secrets: Arc::default() }
}

pub type Events = Arc<Mutex<Vec<(String, Value)>>>;

impl Setup {
    pub fn registry(&self, vars: &[(&str, &str)]) -> Registry {
        Registry::new(self.data.clone(), self.home.clone(), env(vars), self.secrets.clone()).unwrap()
    }
    pub fn app(&self, host: Arc<dyn Host>) -> (NayakaData, Events) {
        let events = Events::default();
        let e = events.clone();
        let emit = Arc::new(move |name: &str, v: Value| e.lock().unwrap().push((name.into(), v)));
        (NayakaData::with(self.data.clone(), emit, self.home.clone(), Env::new(), self.secrets.clone(), host), events)
    }
}

pub fn read(p: impl AsRef<Path>) -> String {
    fs::read_to_string(p).unwrap()
}

/// All values of one field.
pub fn all<'a>(list: &'a Value, key: &str) -> Vec<&'a str> {
    list.as_array().unwrap().iter().map(|v| v[key].as_str().unwrap()).collect()
}

//! Speech to text and back (`voice.json`), through Gemini or a server with the OpenAI API. The key is kept encrypted and
//! never goes back to the window. The settings of dictation are here too, also when the text is made on this computer
//! (`speech.rs`).

use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use nayaka_data::accounts::write_private;
use nayaka_data::secrets::{SecretBox, with_problem};
use nayaka_data::util::{Result, cut16, list, parse_json, read_json, text, trim, truthy};
use regex::Regex;
use serde_json::{Value, json};
use url::Url;

pub const GEMINI_URL: &str = "https://generativelanguage.googleapis.com/v1beta";
const MAX_WAV: usize = 8 * 1024 * 1024;
const MAX_ANSWER: u64 = 64 * 1024 * 1024;
const LISTEN: &str = "Write down exactly what is said, in the language spoken (often Indonesian or English). The speaker may call a coding agent named Claude, Codex, OpenCode or Antigravity, said as \"at\" plus the name; write that as @ plus the name. Reply with the transcript only, or nothing if there is no speech.";

#[derive(Debug, Clone, PartialEq)]
struct Settings {
    /// "gemini" or "openai".
    provider: String,
    /// Only for "openai".
    url: String,
    stt_model: String,
    tts_model: String,
    voice: String,
    sounds: bool,
    /// Encrypted.
    key: Option<String>,
    pub dictation: Dictation,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Dictation {
    pub on: bool,
    /// "auto", "hold" or "toggle": what the shortcut does.
    mode: String,
    /// The text is made on this computer.
    pub local: bool,
    /// The local speech model.
    pub model: String,
    /// The code of the language that is spoken; empty: found out.
    pub language: String,
}

const MODES: [&str; 3] = ["auto", "hold", "toggle"];

fn good_language(l: &str) -> bool {
    l.is_empty() || (2..=3).contains(&l.len()) && l.bytes().all(|b| b.is_ascii_lowercase())
}

impl Dictation {
    pub fn view(&self) -> Value {
        json!({ "on": self.on, "mode": self.mode, "source": if self.local { "local" } else { "cloud" }, "model": self.model, "language": self.language })
    }

    /// `v`: what differs from these.
    fn with(mut self, v: &Value) -> Self {
        self.on = v["on"].as_bool().unwrap_or(self.on);
        if let Some(m) = text(v, "mode").filter(|m| MODES.contains(m)) {
            self.mode = m.into();
        }
        if let Some(s) = text(v, "source").filter(|s| ["local", "cloud"].contains(s)) {
            self.local = s == "local";
        }
        if let Some(m) = text(v, "model") {
            self.model = m.into();
        }
        if let Some(l) = text(v, "language").filter(|l| good_language(l)) {
            self.language = l.into();
        }
        self
    }
}

impl Settings {
    fn preset(provider: &str) -> Self {
        let (url, stt, tts, voice) = match provider {
            "openai" => ("https://api.openai.com/v1", "gpt-4o-mini-transcribe", "tts-1", "alloy"),
            _ => ("", "gemini-3.5-flash-lite", "gemini-3.8-flash-lite-tts", "Kore"),
        };
        Settings { provider: provider.into(), url: url.into(), stt_model: stt.into(), tts_model: tts.into(), voice: voice.into(), sounds: true, key: None, dictation: Dictation { on: true, mode: "auto".into(), local: true, model: String::new(), language: String::new() } }
    }

    fn view(&self) -> Value {
        json!({ "provider": self.provider, "url": self.url, "sttModel": self.stt_model, "ttsModel": self.tts_model, "voice": self.voice, "sounds": self.sounds })
    }

    fn read(v: &Value) -> Self {
        let base = Settings::preset("gemini");
        let key = text(v, "key").filter(|k| !k.is_empty()).map(Into::into);
        let sounds = v["sounds"] != false;
        // Before models could run here, a key was the only way to dictate.
        let dictation = Dictation { local: key.is_none(), ..base.dictation.clone() }.with(&v["dictation"]);
        // A file from before the choice of a service has the address and models of a local router: only the key stays.
        let Some(provider) = text(v, "provider").filter(|p| ["gemini", "openai"].contains(p)) else { return Settings { key, sounds, dictation, ..base } };
        let own = |k: &str, other: String| text(v, k).map_or(other, Into::into);
        Settings {
            provider: provider.into(),
            url: own("url", base.url),
            stt_model: own("sttModel", base.stt_model),
            tts_model: own("ttsModel", base.tts_model),
            voice: own("voice", base.voice),
            sounds,
            key,
            dictation,
        }
    }

    /// The server that gets the key.
    fn server(&self) -> String {
        if self.provider == "openai" { Url::parse(&self.url).map(|u| u.origin().ascii_serialization()).unwrap_or_default() } else { self.provider.clone() }
    }
}

/// The key and recordings go over http only within this computer.
fn clean_url(v: &Value) -> Result<String> {
    let only = "Use an https address, or http on this computer.";
    let u = Url::parse(trim(v.as_str().unwrap_or_default())).map_err(|_| only)?;
    let local = ["localhost", "127.0.0.1", "[::1]"].contains(&u.host_str().unwrap_or_default());
    if u.scheme() != "https" && !(u.scheme() == "http" && local) {
        return Err(only.into());
    }
    if !u.username().is_empty() || u.password().is_some() || u.query().is_some() || u.fragment().is_some() {
        return Err("The address cannot contain a password or query.".into());
    }
    Ok(u.as_str().trim_end_matches('/').into())
}

pub struct VoiceStore {
    file: PathBuf,
    secrets: Arc<dyn SecretBox>,
    gemini: String,
    data: Settings,
}

impl VoiceStore {
    pub fn new(file: PathBuf, secrets: Arc<dyn SecretBox>, gemini: &str) -> Self {
        let data = Settings::read(&read_json(&file).unwrap_or_default());
        VoiceStore { file, secrets, gemini: gemini.into(), data }
    }

    pub fn view(&self) -> Value {
        let mut v = self.data.view();
        v["hasKey"] = self.data.key.is_some().into();
        v
    }

    /// An empty `key` leaves the saved one; `removeKey` deletes it.
    pub fn set(&mut self, v: &Value) -> Result<Value> {
        let mut next = self.data.clone();
        if let Some(p) = text(v, "provider").filter(|p| ["gemini", "openai"].contains(p) && *p != next.provider) {
            next = Settings { sounds: next.sounds, key: next.key, dictation: next.dictation, ..Settings::preset(p) };
        }
        if next.provider == "openai"
            && let Some(u) = v.get("url")
        {
            next.url = clean_url(u)?;
        }
        for (key, to) in [("sttModel", &mut next.stt_model), ("ttsModel", &mut next.tts_model), ("voice", &mut next.voice)] {
            // Some services choose the voice by the name of the model, so that one may be empty.
            if let Some(t) = text(v, key).map(trim).filter(|t| !t.is_empty() || key == "voice") {
                *to = cut16(t, 200).into();
            }
        }
        next.sounds = v["sounds"].as_bool().unwrap_or(next.sounds);
        // A key belongs to one service and is not sent to another.
        let remove = truthy(v.get("removeKey"));
        if remove || next.server() != self.data.server() {
            next.key = None;
        }
        if let Some(k) = text(v, "key").map(trim).filter(|k| !k.is_empty() && !remove) {
            if !self.secrets.available() {
                return Err(with_problem("This computer cannot encrypt the key, so it was not saved.", &*self.secrets));
            }
            next.key = Some(self.secrets.encrypt(k)?);
        }
        self.save(next)?;
        Ok(self.view())
    }

    pub fn dictation(&self) -> &Dictation {
        &self.data.dictation
    }

    pub fn has_key(&self) -> bool {
        self.data.key.is_some()
    }

    pub fn set_dictation(&mut self, v: &Value) -> Result<()> {
        let next = Settings { dictation: self.data.dictation.clone().with(v), ..self.data.clone() };
        self.save(next)
    }

    fn save(&mut self, next: Settings) -> Result<()> {
        let mut file = next.view();
        file["dictation"] = next.dictation.view();
        if let Some(k) = &next.key {
            file["key"] = k.clone().into();
        }
        write_private(&self.file, &file)?;
        self.data = next;
        Ok(())
    }

    /// For one request, without keeping the settings locked.
    pub fn client(&self) -> Voice {
        Voice { secrets: self.secrets.clone(), gemini: self.gemini.clone(), data: self.data.clone() }
    }
}

/// Talks to the service. Waits for the answer, so not for an async thread.
pub struct Voice {
    secrets: Arc<dyn SecretBox>,
    gemini: String,
    data: Settings,
}

impl Voice {
    fn key(&self) -> Result<String> {
        self.data.key.as_ref().map_or(Ok(String::new()), |k| self.secrets.decrypt(k))
    }

    /// The content type and the body of the answer.
    fn post(url: &str, headers: &[(&str, &str)], body: &[u8]) -> Result<(String, Vec<u8>)> {
        static BAD_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)api.?key.*(not valid|invalid)").expect("pattern"));
        // A redirect could carry the key to another server.
        let agent: ureq::Agent =
            ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(60))).http_status_as_error(false).max_redirects(0).build().into();
        let req = headers.iter().fold(agent.post(url), |r, (k, v)| r.header(*k, *v));
        let mut res = req.send(body).map_err(|e| format!("Voice service error: {e}"))?;
        let kind = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or_default().to_owned();
        let out = res.body_mut().with_config().limit(MAX_ANSWER).read_to_vec().map_err(|e| format!("Voice service error: {e}"))?;
        if res.status().is_success() {
            return Ok((kind, out));
        }
        let raw = String::from_utf8_lossy(&out).into_owned();
        let why = parse_json(&raw).ok().and_then(|v| text(&v["error"], "message").map(str::to_owned)).unwrap_or(raw);
        // Gemini answers 400 to a wrong key.
        if res.status() == 401 || BAD_KEY.is_match(&why) {
            return Err("The voice service rejected the API key. Check it in Settings › Voice.".into());
        }
        Err(format!("Voice service error {}: {}", res.status().as_u16(), cut16(&why, 200)))
    }

    fn openai(&self, path: &str, kind: &str, body: &[u8]) -> Result<(String, Vec<u8>)> {
        let key = format!("Bearer {}", self.key()?);
        let mut headers = vec![("content-type", kind)];
        if self.data.key.is_some() {
            headers.push(("authorization", &key));
        }
        Self::post(&format!("{}{path}", self.data.url), &headers, body)
    }

    /// The parts of this kind ("text" or "audio") in the answer of the model.
    fn ask_gemini(&self, kind: &str, request: Value) -> Result<Vec<String>> {
        let headers = [("content-type", "application/json"), ("x-goog-api-key", &self.key()?)];
        let (_, out) = Self::post(&format!("{}/interactions", self.gemini), &headers, request.to_string().as_bytes())?;
        let v = parse_json(&String::from_utf8_lossy(&out))?;
        let field = if kind == "text" { "text" } else { "data" };
        let parts = list(&v, "steps").iter().filter(|s| s["type"] == "model_output").flat_map(|s| list(s, "content"));
        Ok(parts.filter(|c| c["type"] == kind).map(|c| text(c, field).unwrap_or_default().to_owned()).collect())
    }

    pub fn transcribe(&self, wav: &[u8]) -> Result<String> {
        if wav.is_empty() || wav.len() > MAX_WAV {
            return Err("The recording is empty or too long.".into());
        }
        let language = &self.data.dictation.language;
        if self.data.provider == "gemini" {
            let known = if language.is_empty() { String::new() } else { format!(" The speaker uses the language with the ISO 639 code \"{language}\".") };
            let input = json!([{ "type": "text", "text": format!("{LISTEN}{known}") }, { "type": "audio", "data": BASE64_STANDARD.encode(wav), "mime_type": "audio/wav" }]);
            let parts = self.ask_gemini("text", json!({ "model": self.data.stt_model, "store": false, "input": input }))?;
            return Ok(trim(&parts.concat()).into());
        }
        let mark = format!("nayaka-{}", crate::http::token(16));
        // The name comes from the settings of the user; a line break in it must not add another field.
        let model = self.data.stt_model.replace(['\r', '\n'], " ");
        let known = if language.is_empty() { String::new() } else { format!("--{mark}\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\n{language}\r\n") };
        let head = format!(
            "{known}--{mark}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{model}\r\n--{mark}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
        );
        let body = [head.as_bytes(), wav, format!("\r\n--{mark}--\r\n").as_bytes()].concat();
        let (_, out) = self.openai("/audio/transcriptions", &format!("multipart/form-data; boundary={mark}"), &body)?;
        let v = parse_json(&String::from_utf8_lossy(&out)).unwrap_or_default();
        Ok(trim(text(&v, "text").ok_or("The voice service returned no text.")?).into())
    }

    /// Returns the sound.
    pub fn speak(&self, message: &str) -> Result<Vec<u8>> {
        let input = cut16(trim(message), 4000);
        if input.is_empty() {
            return Err("There is nothing to read.".into());
        }
        let audio = if self.data.provider == "gemini" {
            let voice = if self.data.voice.is_empty() { "Kore" } else { &self.data.voice };
            let mut parts = self.ask_gemini("audio", json!({
                "model": self.data.tts_model,
                "store": false,
                "input": [{ "type": "user_input", "content": [{ "type": "text", "text": input }] }],
                "response_format": { "type": "audio" },
                "generation_config": { "speech_config": [{ "voice": voice }] },
            }))?;
            parts.pop()
        } else {
            let mut request = json!({ "model": self.data.tts_model, "input": input });
            if !self.data.voice.is_empty() {
                request["voice"] = self.data.voice.clone().into();
            }
            let (kind, out) = self.openai("/audio/speech", "application/json", request.to_string().as_bytes())?;
            if !kind.contains("json") {
                return Ok(out);
            }
            parse_json(&String::from_utf8_lossy(&out)).ok().and_then(|v| text(&v, "audio").map(Into::into))
        };
        let audio = audio.filter(|a| !a.is_empty()).ok_or("The voice service returned no audio.")?;
        BASE64_STANDARD.decode(audio).map_err(|e| e.to_string())
    }
}

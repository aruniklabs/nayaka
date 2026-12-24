//! `nayaka --speech-worker <model file>`: turns recordings into text until its input ends. Each request is a line
//! `{"language", "bytes"}` followed by the sound (16 kHz, one channel, 16 bit); each answer a line `{"text"}` or `{"error"}`.

use std::io::{BufRead, Read, stdin};
use std::sync::mpsc::{Receiver, channel};

use serde_json::{Value, json};
use transcribe_cpp::{Model, RunOptions, Session, SessionOptions};

const RATE: usize = 16_000;

type Failed = Box<dyn std::error::Error>;

pub fn run(file: &str) {
    // Read on the side: a recording that is ready must not wait in the pipe until the model is loaded.
    let (put, requests) = channel();
    std::thread::spawn(move || {
        while let Some(r) = next() {
            if put.send(r).is_err() {
                break;
            }
        }
    });
    if let Err(e) = work(file, &requests) {
        println!("{}", json!({ "error": e.to_string() }));
    }
}

fn next() -> Option<(Option<String>, Vec<f32>)> {
    let mut from = stdin().lock();
    let mut line = String::new();
    from.read_line(&mut line).ok()?;
    let ask: Value = serde_json::from_str(&line).ok()?;
    let mut sound = vec![0; ask["bytes"].as_u64()? as usize];
    from.read_exact(&mut sound).ok()?;
    let sound = sound.as_chunks::<2>().0.iter().map(|b| f32::from(i16::from_le_bytes(*b)) / 32768.0).collect();
    Some((ask["language"].as_str().map(Into::into), sound))
}

fn work(file: &str, requests: &Receiver<(Option<String>, Vec<f32>)>) -> Result<(), Failed> {
    transcribe_cpp::disable_logging();
    let model = Model::load(file)?;
    let can = model.capabilities()?;
    // All of them are slower than half: they wait for each other, the more so while the computer does other work.
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get() / 2).max(2);
    let mut session = model.session_with(&SessionOptions { n_threads: threads as i32, ..Default::default() })?;
    for (language, sound) in requests {
        let options = RunOptions { language: language.and_then(|l| label(&l, &can.languages)), ..Default::default() };
        let answer = match text(&mut session, &options, &sound, can.max_audio_ms) {
            Ok(t) => json!({ "text": t }),
            Err(e) => json!({ "error": e.to_string() }),
        };
        println!("{answer}");
    }
    Ok(())
}

fn text(session: &mut Session, options: &RunOptions, sound: &[f32], max_ms: i64) -> Result<String, Failed> {
    let mut out = String::new();
    for piece in pieces(sound, max_ms as usize * RATE / 1000) {
        let t = session.run(piece, options)?.text;
        if !out.is_empty() && !t.trim().is_empty() {
            out.push(' ');
        }
        out.push_str(t.trim());
    }
    Ok(out)
}

/// Some models hear only so much at once: a longer recording is cut where it is quietest near that point. `max` 0: no limit.
fn pieces(mut sound: &[f32], max: usize) -> Vec<&[f32]> {
    const STEP: usize = RATE / 10;
    let mut all = vec![];
    while max > 0 && sound.len() > max {
        let from = max * 3 / 4;
        let loud = |at: usize| sound[at..at + STEP].iter().map(|x| x * x).sum::<f32>();
        let quiet = (from..=max - STEP).step_by(STEP).min_by(|a, b| loud(*a).total_cmp(&loud(*b))).unwrap_or(from);
        let (piece, rest) = sound.split_at(quiet + STEP / 2);
        all.push(piece);
        sound = rest;
    }
    all.push(sound);
    all
}

/// The name of a language in this model: `en` can be `en-US`. None: the model finds out itself, or knows only one.
fn label(language: &str, known: &[String]) -> Option<String> {
    let old = match language {
        "nb" => "no",
        "jv" => "jw",
        "fil" => "tl",
        l => l,
    };
    [language, old].iter().find_map(|l| known.iter().find(|k| k == l || k.strip_prefix(l).is_some_and(|r| r.starts_with('-')))).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn languages_get_the_name_the_model_knows() {
        let known = |all: &[&str]| all.iter().map(|l| l.to_string()).collect::<Vec<_>>();
        assert_eq!(label("en", &known(&["de-DE", "en-US", "en-GB"])).as_deref(), Some("en-US"));
        assert_eq!(label("nb", &known(&["nn", "no"])).as_deref(), Some("no"));
        assert_eq!(label("nb", &known(&["nb-NO"])).as_deref(), Some("nb-NO"));
        assert_eq!(label("fi", &known(&["fil", "en"])), None);
        assert_eq!(label("id", &[]), None);
    }

    #[test]
    fn a_long_recording_is_cut_where_it_is_quiet() {
        let mut sound = vec![0.5; 50 * RATE];
        sound[27 * RATE..28 * RATE].fill(0.0);
        let cut = pieces(&sound, 30 * RATE);
        assert_eq!(cut.iter().map(|p| p.len()).sum::<usize>(), sound.len());
        assert_eq!(cut.len(), 2);
        assert!((27 * RATE..=28 * RATE).contains(&cut[0].len()), "{}", cut[0].len());
        assert_eq!(pieces(&sound, 0).len(), 1);
        assert!(pieces(&vec![0.1; 100 * RATE], 30 * RATE).iter().all(|p| p.len() <= 30 * RATE));
    }
}

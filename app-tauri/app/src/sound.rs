//! The microphone and the speaker, without the web view: on Linux that needs plugins that are often not installed, and on
//! a Mac it asks for the microphone again and again.

use std::f32::consts::{PI, TAU};
use std::io::Cursor;
use std::num::NonZero;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Data, Error, ErrorKind, FromSample, SampleFormat, SizedSample, Stream};
use nayaka_data::util::{Result, lock};
use rodio::buffer::SamplesBuffer;
use rodio::{Decoder, DeviceSinkBuilder, Player, Source};
use serde_json::{Value, json};

/// What speech models hear.
const RATE: u32 = 16_000;
const MAX_SECONDS: u32 = 240;
/// Shorter is a slip of the finger.
const MIN_SECONDS: f32 = 0.3;
/// Without one tenth of a second louder than this, nobody spoke.
const SILENCE: f32 = 0.002;

#[derive(Default)]
struct Heard {
    /// One channel, at the speed of the device.
    samples: Vec<f32>,
    rate: u32,
    /// Of the last tenth of a second.
    level: f32,
    peak: f32,
    sum: f32,
    counted: u32,
    error: Option<String>,
}

impl Heard {
    fn add(&mut self, x: f32) {
        if self.samples.len() >= (MAX_SECONDS * self.rate) as usize {
            return;
        }
        self.samples.push(x);
        self.sum += x * x;
        self.counted += 1;
        if self.counted >= self.rate / 10 {
            self.level = (self.sum / self.counted as f32).sqrt();
            self.peak = self.peak.max(self.level);
            (self.sum, self.counted) = (0.0, 0);
        }
    }

    fn seconds(&self) -> f32 {
        self.samples.len() as f32 / self.rate.max(1) as f32
    }
}

fn why(e: &Error) -> String {
    match e.kind() {
        ErrorKind::PermissionDenied => "Nayaka may not use the microphone. Allow it in the settings of your system.".into(),
        ErrorKind::DeviceBusy => "The microphone is in use by another program.".into(),
        ErrorKind::DeviceNotAvailable | ErrorKind::HostUnavailable => NO_MICROPHONE.into(),
        _ => format!("The microphone does not work: {e}"),
    }
}
const NO_MICROPHONE: &str = "No microphone was found. Connect one, or choose it in the sound settings of your system.";

/// Records from `listen` until it is finished or dropped.
pub struct Microphone {
    heard: Arc<Mutex<Heard>>,
    _open: mpsc::Sender<()>,
}

impl Microphone {
    /// Waits until the microphone is on.
    pub fn listen() -> Result<Self> {
        let heard = Arc::new(Mutex::new(Heard::default()));
        let (open, closed) = mpsc::channel::<()>();
        let (tell, begun) = mpsc::channel();
        let into = heard.clone();
        // On some systems a stream cannot leave the thread that made it.
        std::thread::spawn(move || match start(into) {
            Ok(stream) => {
                let _ = tell.send(Ok(()));
                // Never on for longer, also when the window forgets it.
                let _ = closed.recv_timeout(Duration::from_secs(u64::from(MAX_SECONDS) + 10));
                drop(stream);
            }
            Err(e) => drop(tell.send(Err(e))),
        });
        begun.recv().unwrap_or(Err(NO_MICROPHONE.into()))?;
        Ok(Microphone { heard, _open: open })
    }

    pub fn state(&self) -> Result<Value> {
        let h = lock(&self.heard);
        match &h.error {
            Some(e) => Err(e.clone()),
            None => Ok(json!({ "seconds": h.seconds(), "level": h.level, "silent": h.peak < SILENCE, "full": h.seconds() >= MAX_SECONDS as f32 })),
        }
    }

    /// The recording as a sound file; empty when nobody spoke, None when it was too short to be meant.
    pub fn finish(self) -> Option<Vec<u8>> {
        let h = std::mem::take(&mut *lock(&self.heard));
        drop(self);
        match h.seconds() {
            s if s < MIN_SECONDS => None,
            _ if h.peak < SILENCE => Some(vec![]),
            _ => Some(wav(&resample(&h.samples, h.rate), RATE)),
        }
    }
}

fn start(heard: Arc<Mutex<Heard>>) -> Result<Stream> {
    let device = cpal::default_host().default_input_device().ok_or(NO_MICROPHONE)?;
    let config = device.default_input_config().map_err(|e| why(&e))?;
    let format = config.sample_format();
    let channels = usize::from(config.channels());
    lock(&heard).rate = config.sample_rate();
    let add: fn(&Data, usize, &mut Heard) = match format {
        SampleFormat::F32 => mix::<f32>,
        SampleFormat::F64 => mix::<f64>,
        SampleFormat::I16 => mix::<i16>,
        SampleFormat::I24 => mix::<cpal::I24>,
        SampleFormat::I32 => mix::<i32>,
        SampleFormat::U8 => mix::<u8>,
        SampleFormat::U16 => mix::<u16>,
        _ => return Err(format!("The microphone does not work: its format {format} is not known.")),
    };
    let failed = heard.clone();
    let stream = device
        .build_input_stream_raw(
            config.config(),
            format,
            move |data, _| add(data, channels, &mut lock(&heard)),
            move |e| {
                // After these it goes on by itself.
                if !matches!(e.kind(), ErrorKind::Xrun | ErrorKind::DeviceChanged | ErrorKind::RealtimeDenied) {
                    lock(&failed).error = Some(why(&e));
                }
            },
            None,
        )
        .map_err(|e| why(&e))?;
    stream.play().map_err(|e| why(&e))?;
    Ok(stream)
}

fn mix<T: SizedSample>(data: &Data, channels: usize, into: &mut Heard)
where
    f32: FromSample<T>,
{
    for frame in data.as_slice::<T>().unwrap_or_default().chunks_exact(channels) {
        into.add(frame.iter().map(|s| f32::from_sample_(*s)).sum::<f32>() / channels as f32);
    }
}

/// To 16 kHz. Tones too high for that are taken out first, or they would come back as noise.
fn resample(from: &[f32], rate: u32) -> Vec<f32> {
    let (mut a, mut b) = (rate, RATE);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    // A new sample is `at / parts` old ones from the start; the place between two old ones repeats after `parts`.
    let (step, parts) = (u64::from(rate / a), u64::from(RATE / a));
    if step == parts {
        return from.to_vec();
    }
    let wide = (step as f32 / parts as f32).max(1.0);
    let reach = (16.0 * wide).ceil() as i64;
    let weights: Vec<Vec<f32>> = (0..parts)
        .map(|part| {
            let all: Vec<f32> = (1 - reach..=reach)
                .map(|k| {
                    let x = (k as f32 - part as f32 / parts as f32) / wide;
                    let sinc = if x.abs() < 1e-4 { 1.0 } else { (PI * x).sin() / (PI * x) };
                    sinc * (0.5 + 0.5 * (PI * x / 16.0).cos())
                })
                .collect();
            let sum: f32 = all.iter().sum();
            all.iter().map(|w| w / sum).collect()
        })
        .collect();
    (0..from.len() as u64 * parts / step)
        .map(|i| {
            let (near, part) = (i * step / parts, i * step % parts);
            let first = near as i64 + 1 - reach;
            let cut = (-first).max(0) as usize;
            weights[part as usize][cut..].iter().zip(&from[first.max(0) as usize..]).map(|(w, x)| w * x).sum()
        })
        .collect()
}

/// A sound file with one channel.
fn wav(samples: &[f32], rate: u32) -> Vec<u8> {
    let size = samples.len() as u32 * 2;
    let mut out = Vec::with_capacity(44 + size as usize);
    out.extend(b"RIFF");
    out.extend((36 + size).to_le_bytes());
    out.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    out.extend(rate.to_le_bytes());
    out.extend((rate * 2).to_le_bytes());
    out.extend(b"\x02\0\x10\0data");
    out.extend(size.to_le_bytes());
    out.extend(samples.iter().flat_map(|s| ((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes()));
    out
}

/// Plays one thing at a time.
#[derive(Default)]
pub struct Speaker {
    next: Mutex<Option<Decoder<Cursor<Vec<u8>>>>>,
    now: Mutex<Arc<AtomicBool>>,
}

impl Speaker {
    pub fn load(&self, sound: Vec<u8>) -> Result<()> {
        *lock(&self.next) = Some(Decoder::try_from(Cursor::new(sound)).map_err(|e| format!("The voice service sent a sound that cannot be played ({e})."))?);
        Ok(())
    }

    /// Waits until the sound that was loaded is over. False: it was stopped.
    pub fn play(&self) -> Result<bool> {
        self.stop();
        let Some(sound) = lock(&self.next).take() else { return Ok(false) };
        let stop = Arc::new(AtomicBool::new(false));
        *lock(&self.now) = stop.clone();
        play(sound, &stop)
    }

    pub fn stop(&self) {
        lock(&self.now).store(true, SeqCst);
    }
}

fn play(sound: impl Source + Send + 'static, stop: &AtomicBool) -> Result<bool> {
    let mut out = DeviceSinkBuilder::open_default_sink().map_err(|e| format!("No speaker was found. Choose one in the sound settings of your system. ({e})"))?;
    out.log_on_drop(false);
    let player = Player::connect_new(out.mixer());
    player.append(sound);
    while !player.empty() {
        if stop.load(SeqCst) {
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    // What the device still holds.
    std::thread::sleep(Duration::from_millis(200));
    Ok(true)
}

/// Two short tones: an agent finished ("done"), asks something ("permission") or failed.
#[cfg(not(target_os = "macos"))]
pub fn beep(kind: &str) -> Result<()> {
    play(tones(kind), &AtomicBool::new(false)).map(drop)
}

/// By a service of macOS. When one device is both microphone and speaker, macOS asks for the microphone as soon as the app
/// itself opens it, although nobody dictates.
#[cfg(target_os = "macos")]
pub fn beep(kind: &str) -> Result<()> {
    use std::ptr::NonNull;

    use block2::RcBlock;
    use objc2_audio_toolbox::{AudioServicesCreateSystemSoundID, AudioServicesDisposeSystemSoundID, AudioServicesPlaySystemSoundWithCompletion};
    use objc2_core_foundation::CFURL;

    let sound = tones(kind);
    let rate = sound.sample_rate().get();
    let file = tempfile::Builder::new().suffix(".wav").tempfile().map_err(|e| e.to_string())?;
    std::fs::write(file.path(), wav(&sound.collect::<Vec<_>>(), rate)).map_err(|e| e.to_string())?;
    let url = CFURL::from_file_path(file.path()).ok_or("The sound has no address.")?;
    let mut id = 0;
    // SAFETY: `id` lives during the call.
    let code = unsafe { AudioServicesCreateSystemSoundID(&url, NonNull::from(&mut id)) };
    if code != 0 {
        return Err(format!("macOS did not take the sound ({code})."));
    }
    let (over, wait) = mpsc::channel();
    let done = RcBlock::new(move || {
        let _ = over.send(());
    });
    // SAFETY: `id` is a sound until it is disposed of, and the block may run on any thread.
    unsafe {
        AudioServicesPlaySystemSoundWithCompletion(id, Some(&done));
        let _ = wait.recv_timeout(Duration::from_secs(5));
        AudioServicesDisposeSystemSoundID(id);
    }
    Ok(())
}

fn tones(kind: &str) -> SamplesBuffer {
    const SPEED: u32 = 48_000;
    let notes = match kind {
        "done" => [660.0, 880.0],
        "permission" => [880.0, 880.0],
        _ => [330.0, 220.0],
    };
    let long = SPEED as usize * 16 / 100;
    let samples: Vec<f32> = notes.iter().flat_map(|hz| {
        (0..long).map(move |i| {
            let t = i as f32 / SPEED as f32;
            // Quick to start, slow to fade: no clicks.
            let loud = (t / 0.02).min(1.0) * (1.0 - t / 0.16).max(0.0).powi(2) * 0.15;
            (TAU * hz * t).sin() * loud
        })
    }).collect();
    SamplesBuffer::new(NonZero::<u16>::MIN, NonZero::new(SPEED).expect("not 0"), samples)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(hz: f32, rate: u32) -> Vec<f32> {
        (0..rate).map(|i| (TAU * hz * i as f32 / rate as f32).sin() * 0.5).collect()
    }
    fn loud(s: &[f32]) -> f32 {
        (s.iter().map(|x| x * x).sum::<f32>() / s.len() as f32).sqrt()
    }

    #[test]
    fn speech_keeps_its_tones_and_loses_those_too_high() {
        for rate in [8_000, 44_100, 48_000] {
            let out = resample(&tone(440.0, rate), rate);
            assert_eq!(out.len(), 16_000);
            let same = tone(440.0, RATE);
            let off = out[200..15_800].iter().zip(&same[200..]).map(|(a, b)| (a - b).abs()).fold(0.0, f32::max);
            assert!(off < 0.01, "{rate}: {off}");
        }
        assert!(loud(&resample(&tone(12_000.0, 48_000), 48_000)[200..15_800]) < 0.01);
    }

    #[test]
    fn a_recording_is_judged_before_it_is_sent() {
        let of = |samples: &[f32]| {
            let mut h = Heard { rate: 16_000, ..Default::default() };
            samples.iter().for_each(|s| h.add(*s));
            Microphone { heard: Arc::new(Mutex::new(h)), _open: mpsc::channel().0 }.finish()
        };
        assert_eq!(of(&tone(440.0, RATE)[..4000]), None);
        assert_eq!(of(&vec![0.0005; 16_000]), Some(vec![]));
        let file = of(&tone(440.0, RATE)).unwrap();
        assert_eq!((file.len(), &file[..4], &file[36..40]), (44 + 32_000, &b"RIFF"[..], &b"data"[..]));
        let back = Decoder::try_from(Cursor::new(file)).unwrap();
        assert_eq!((back.sample_rate().get(), back.channels().get(), back.count()), (16_000, 1, 16_000));
    }

    #[test]
    fn signals_are_short_and_not_loud() {
        for kind in ["done", "permission", "error"] {
            let all: Vec<f32> = tones(kind).collect();
            assert!(all.len() < 48_000 / 2 && all.iter().all(|s| s.abs() <= 0.15) && loud(&all) > 0.01);
        }
    }
}

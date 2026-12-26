use std::{
    cell::RefCell,
    sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError},
};

use cpal::{
    FromSample, Sample, SampleFormat, SizedSample, Stream, StreamConfig,
    traits::{DeviceTrait, HostTrait, StreamTrait},
};
use nsh_core::prelude::*;

const QUIET_DB: f64 = -50.0;
const LOUD_DB: f64 = -12.0;
const SPEECH_RATE: f64 = 16_000.0;
const KEPT_BYTES: usize = 16_000 * 2 * 30;

const BYTES_PER_MS: f64 = SPEECH_RATE * 2.0 / 1000.0;

type Follower = Box<dyn FnMut(&[u8]) + Send>;

static HEARD: LazyLock<Arc<Mutex<Heard>>> = LazyLock::new(Arc::default);

thread_local! {
    static RECORDING: RefCell<Option<Recording>> = const { RefCell::new(None) };
}

enum Source {
    Device(#[expect(dead_code, reason = "recording stops when it drops")] Stream),
    #[cfg(target_os = "macos")]
    EchoCancelled(crate::echo::EchoCancelled),
    #[cfg(target_os = "windows")]
    EchoCancelled(
        #[expect(dead_code, reason = "recording stops when it drops")]
        crate::echo_windows::EchoCancelled,
    ),
}

struct Recording {
    #[cfg_attr(not(target_os = "macos"), expect(dead_code, reason = "recording stops when it drops"))]
    source: Source,
    cancels_echo: bool,
}

#[derive(Default)]
pub struct Heard {
    pcm: Vec<u8>,
    decibels: Option<f64>,
    sum: f64,
    counted: f64,
    muted: bool,
    follower: Option<Follower>,
}

pub fn heard() -> MutexGuard<'static, Heard> {
    HEARD.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Heard {
    pub fn take_in(&mut self, frames: impl Iterator<Item = f32>, step: f64) {
        if self.muted {
            return;
        }
        let known = self.pcm.len();
        let (mut power, mut samples) = (0.0, 0u32);
        for sample in frames {
            let sample = f64::from(sample);
            power += sample * sample;
            samples += 1;
            let room = step - self.counted;
            if room > 1.0 {
                self.sum += sample;
                self.counted += 1.0;
                continue;
            }
            self.write((self.sum + sample * room) / step);
            self.sum = sample * (1.0 - room);
            self.counted = 1.0 - room;
        }
        if samples > 0 {
            self.decibels = Some(10.0 * (power / f64::from(samples)).max(1e-16).log10());
        }
        if let Some(follower) = &mut self.follower {
            follower(&self.pcm[known..]);
        }
        self.keep(KEPT_BYTES);
    }

    fn keep(&mut self, bytes: usize) {
        let extra = self.pcm.len().saturating_sub(bytes & !1);
        self.pcm.drain(..extra);
    }

    #[cfg(any(target_os = "macos", test))]
    pub fn follow(&mut self, mut follower: Follower) {
        follower(&std::mem::take(&mut self.pcm));
        self.follower = Some(follower);
    }

    #[cfg(any(target_os = "macos", test))]
    pub fn unfollow(&mut self) {
        self.follower = None;
        self.pcm.clear();
    }

    fn mute(&mut self, muted: bool) {
        self.muted = muted;
        self.decibels = None;
        (self.sum, self.counted) = (0.0, 0.0);
    }

    fn clear(&mut self) {
        self.pcm.clear();
        self.mute(false);
    }

    #[cfg(test)]
    pub fn take_pcm_len(&self) -> usize {
        self.pcm.len()
    }

    fn write(&mut self, sample: f64) {
        let value = (sample.clamp(-1.0, 1.0) * f64::from(i16::MAX)).round() as i16;
        self.pcm.extend_from_slice(&value.to_le_bytes());
    }
}

fn record<T>(device: &cpal::Device, config: StreamConfig) -> Option<Stream>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = usize::from(config.channels).max(1);
    let step = f64::from(config.sample_rate) / SPEECH_RATE;
    let hear = move |data: &[T], _: &cpal::InputCallbackInfo| {
        let mono = data.chunks_exact(channels).map(|frame| {
            frame.iter().map(|sample| f32::from_sample(*sample)).sum::<f32>() / channels as f32
        });
        heard().take_in(mono, step);
    };
    device.build_input_stream(config, hear, |_| {}, None).ok()
}

fn start_device() -> Option<Source> {
    let device = cpal::default_host().default_input_device()?;
    let supported = device.default_input_config().ok()?;
    let config = supported.config();
    let stream = match supported.sample_format() {
        SampleFormat::F32 => record::<f32>(&device, config),
        SampleFormat::I16 => record::<i16>(&device, config),
        SampleFormat::I32 => record::<i32>(&device, config),
        _ => None,
    }?;
    stream.play().ok()?;
    Some(Source::Device(stream))
}

#[cfg(target_os = "macos")]
fn start_echo_cancelled() -> Option<Source> {
    crate::echo::EchoCancelled::start().map(Source::EchoCancelled)
}

#[cfg(target_os = "windows")]
fn start_echo_cancelled() -> Option<Source> {
    crate::echo_windows::EchoCancelled::start().map(Source::EchoCancelled)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn start_echo_cancelled() -> Option<Source> {
    None
}

#[module]
pub struct Microphone;

#[module]
impl Microphone {
    pub fn present() -> bool {
        cpal::default_host().default_input_device().is_some()
    }

    pub fn allowed() -> bool {
        permission::allowed()
    }

    pub fn listen(cancel_echo: bool) -> bool {
        RECORDING.with(|recording| {
            let mut recording = recording.borrow_mut();
            if recording.as_ref().is_some_and(|now| now.cancels_echo == cancel_echo) {
                return true;
            }
            *recording = None;
            heard().clear();
            let source = if cancel_echo { start_echo_cancelled() } else { start_device() };
            *recording = source.map(|source| Recording { source, cancels_echo: cancel_echo });
            recording.is_some()
        })
    }

    pub fn level() -> f64 {
        #[cfg(target_os = "macos")]
        RECORDING.with(|recording| {
            if let Some(Recording { source: Source::EchoCancelled(engine), .. }) =
                recording.borrow_mut().as_mut()
            {
                engine.follow_device();
            }
        });
        loudness(heard().decibels)
    }

    pub fn take() -> Vec<u8> {
        std::mem::take(&mut heard().pcm)
    }

    pub fn keep(ms: f64) {
        heard().keep((ms.max(0.0) * BYTES_PER_MS) as usize);
    }

    pub fn mute(muted: bool) {
        heard().mute(muted);
    }

    pub fn rest() {
        RECORDING.with(|recording| recording.borrow_mut().take());
        heard().clear();
    }
}

fn loudness(decibels: Option<f64>) -> f64 {
    decibels.map_or(0.0, |db| ((db - QUIET_DB) / (LOUD_DB - QUIET_DB)).clamp(0.0, 1.0))
}

#[cfg(target_os = "macos")]
mod permission {
    use nsh_platform_macos::objc2::{msg_send, runtime::AnyClass};
    use objc2_foundation::ns_string;

    const RESTRICTED: isize = 1;
    const DENIED: isize = 2;

    pub fn allowed() -> bool {
        let Some(device) = AnyClass::get(c"AVCaptureDevice") else {
            return true;
        };
        let status: isize =
            unsafe { msg_send![device, authorizationStatusForMediaType: ns_string!("soun")] };
        !matches!(status, RESTRICTED | DENIED)
    }
}

#[cfg(not(target_os = "macos"))]
mod permission {
    pub fn allowed() -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::{Heard, loudness};

    #[test]
    fn a_recognizer_that_joins_late_gets_what_was_said_before_it_joined() {
        let mut heard = Heard::default();
        heard.take_in(std::iter::repeat_n(0.5f32, 1_600), 1.0);
        heard.keep(1_600);
        let got = Arc::new(Mutex::new(0));
        let count = got.clone();
        heard.follow(Box::new(move |pcm| *count.lock().unwrap() += pcm.len()));
        assert_eq!(*got.lock().unwrap(), 1_600);
        heard.take_in(std::iter::repeat_n(0.5f32, 160), 1.0);
        assert_eq!(*got.lock().unwrap(), 1_600 + 320);
        heard.unfollow();
        heard.take_in(std::iter::repeat_n(0.5f32, 160), 1.0);
        assert_eq!(*got.lock().unwrap(), 1_600 + 320);
    }

    #[test]
    fn a_muted_microphone_hands_on_nothing_and_shows_no_level() {
        let mut heard = Heard::default();
        heard.take_in(std::iter::repeat_n(0.5f32, 160), 1.0);
        heard.mute(true);
        let known = heard.pcm.len();
        heard.take_in(std::iter::repeat_n(0.5f32, 160), 1.0);
        assert_eq!((heard.pcm.len(), heard.decibels), (known, None));
        heard.mute(false);
        heard.take_in(std::iter::repeat_n(0.5f32, 160), 1.0);
        assert_eq!(heard.pcm.len(), known + 320);
    }

    #[test]
    fn speech_fills_the_bar_and_silence_leaves_a_dot() {
        assert_eq!(loudness(None), 0.0);
        assert_eq!(loudness(Some(-160.0)), 0.0);
        assert!(loudness(Some(-30.0)) > 0.4);
        assert_eq!(loudness(Some(0.0)), 1.0);
    }

    #[test]
    fn every_input_rate_becomes_sixteen_thousand_samples_a_second() {
        for rate in [16_000u32, 44_100, 48_000, 96_000] {
            let mut heard = Heard::default();
            for _ in 0..100 {
                let frames = std::iter::repeat_n(0.5f32, (rate / 100) as usize);
                heard.take_in(frames, f64::from(rate) / 16_000.0);
            }
            let samples = heard.pcm.len() / 2;
            assert!((15_999..=16_001).contains(&samples), "{rate} gave {samples}");
            let last = i16::from_le_bytes([heard.pcm[2_000], heard.pcm[2_001]]);
            assert!((16_380..=16_387).contains(&last), "{rate} gave {last}");
        }
    }

    #[test]
    fn a_tone_keeps_its_pitch() {
        let mut heard = Heard::default();
        let tone = (0..48_000).map(|n| (n as f32 / 48_000.0 * 440.0 * std::f32::consts::TAU).sin());
        heard.take_in(tone, 3.0);
        let samples: Vec<i16> =
            heard.pcm.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
        let rises = samples.windows(2).filter(|pair| pair[0] < 0 && pair[1] >= 0).count();
        assert!((438..=441).contains(&rises), "{rises} cycles");
    }
}

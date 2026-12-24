use std::{
    cell::RefCell,
    sync::{Arc, Mutex, PoisonError},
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

thread_local! {
    static RECORDING: RefCell<Option<Recording>> = const { RefCell::new(None) };
}

struct Recording {
    _stream: Stream,
    heard: Arc<Mutex<Heard>>,
}

#[derive(Default)]
struct Heard {
    pcm: Vec<u8>,
    decibels: Option<f64>,
    sum: f64,
    counted: f64,
}

impl Heard {
    fn take_in(&mut self, frames: impl Iterator<Item = f32>, step: f64) {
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
        let extra = self.pcm.len().saturating_sub(KEPT_BYTES);
        self.pcm.drain(..extra);
    }

    fn write(&mut self, sample: f64) {
        let value = (sample.clamp(-1.0, 1.0) * f64::from(i16::MAX)).round() as i16;
        self.pcm.extend_from_slice(&value.to_le_bytes());
    }
}

fn record<T>(device: &cpal::Device, config: StreamConfig, heard: Arc<Mutex<Heard>>) -> Option<Stream>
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
        heard.lock().unwrap_or_else(PoisonError::into_inner).take_in(mono, step);
    };
    device.build_input_stream(config, hear, |_| {}, None).ok()
}

fn start() -> Option<Recording> {
    let device = cpal::default_host().default_input_device()?;
    let supported = device.default_input_config().ok()?;
    let config = supported.config();
    let heard = Arc::new(Mutex::new(Heard::default()));
    let stream = match supported.sample_format() {
        SampleFormat::F32 => record::<f32>(&device, config, heard.clone()),
        SampleFormat::I16 => record::<i16>(&device, config, heard.clone()),
        SampleFormat::I32 => record::<i32>(&device, config, heard.clone()),
        _ => None,
    }?;
    stream.play().ok()?;
    Some(Recording { _stream: stream, heard })
}

fn with_heard<R>(read: impl FnOnce(&mut Heard) -> R) -> Option<R> {
    RECORDING.with(|recording| {
        let recording = recording.borrow();
        let mut heard = recording.as_ref()?.heard.lock().unwrap_or_else(PoisonError::into_inner);
        Some(read(&mut heard))
    })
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

    pub fn listen() -> bool {
        let started = start();
        let running = started.is_some();
        RECORDING.with(|recording| *recording.borrow_mut() = started);
        running
    }

    pub fn level() -> f64 {
        loudness(with_heard(|heard| heard.decibels).flatten())
    }

    pub fn take() -> Vec<u8> {
        with_heard(|heard| std::mem::take(&mut heard.pcm)).unwrap_or_default()
    }

    pub fn rest() {
        RECORDING.with(|recording| recording.borrow_mut().take());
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
    use super::{Heard, loudness};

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

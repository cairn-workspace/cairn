use nsh_core::prelude::*;

const QUIET_DB: f64 = -50.0;
const LOUD_DB: f64 = -12.0;

#[module]
pub struct Microphone;

#[module]
impl Microphone {
    pub fn present() -> bool {
        system::present()
    }

    pub fn listen() {
        system::listen();
    }

    pub fn level() -> f64 {
        loudness(system::decibels())
    }

    pub fn rest() {
        system::rest();
    }
}

fn loudness(decibels: Option<f64>) -> f64 {
    decibels.map_or(0.0, |db| ((db - QUIET_DB) / (LOUD_DB - QUIET_DB)).clamp(0.0, 1.0))
}

#[cfg(target_os = "macos")]
mod system {
    use std::cell::RefCell;

    use nsh_platform_macos::objc2::{
        msg_send,
        rc::{Allocated, Retained},
        runtime::{AnyClass, AnyObject, Bool},
    };
    use objc2_foundation::{NSDictionary, NSNumber, NSString, NSURL, ns_string};

    const APPLE_LOSSLESS: u32 = u32::from_be_bytes(*b"alac");

    thread_local! {
        static METER: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
    }

    pub fn present() -> bool {
        let Some(device) = AnyClass::get(c"AVCaptureDevice") else {
            return false;
        };
        let found: Option<Retained<AnyObject>> =
            unsafe { msg_send![device, defaultDeviceWithMediaType: ns_string!("soun")] };
        found.is_some()
    }

    fn start() -> Option<Retained<AnyObject>> {
        let class = AnyClass::get(c"AVAudioRecorder")?;
        let nowhere = NSURL::fileURLWithPath(ns_string!("/dev/null"));
        let settings: Retained<NSDictionary<NSString, NSNumber>> = NSDictionary::from_retained_objects(
            &[
                ns_string!("AVFormatIDKey"),
                ns_string!("AVSampleRateKey"),
                ns_string!("AVNumberOfChannelsKey"),
            ],
            &[
                NSNumber::new_u32(APPLE_LOSSLESS),
                NSNumber::new_f64(44100.0),
                NSNumber::new_i32(1),
            ],
        );
        let none: *mut *mut AnyObject = std::ptr::null_mut();
        unsafe {
            let fresh: Allocated<AnyObject> = msg_send![class, alloc];
            let meter: Option<Retained<AnyObject>> =
                msg_send![fresh, initWithURL: &*nowhere, settings: &*settings, error: none];
            let meter = meter?;
            let _: () = msg_send![&*meter, setMeteringEnabled: Bool::YES];
            let running: bool = msg_send![&*meter, record];
            running.then_some(meter)
        }
    }

    pub fn listen() {
        rest();
        METER.with(|meter| *meter.borrow_mut() = start());
    }

    pub fn decibels() -> Option<f64> {
        METER.with(|meter| {
            meter.borrow().as_ref().map(|meter| unsafe {
                let _: () = msg_send![&**meter, updateMeters];
                let power: f32 = msg_send![&**meter, averagePowerForChannel: 0usize];
                f64::from(power)
            })
        })
    }

    pub fn rest() {
        if let Some(meter) = METER.with(|meter| meter.borrow_mut().take()) {
            unsafe {
                let _: () = msg_send![&*meter, stop];
            }
        }
    }
}

#[cfg(windows)]
mod system {
    use std::cell::RefCell;

    use windows::Win32::{
        Media::Audio::{
            Endpoints::IAudioMeterInformation, IMMDeviceEnumerator, MMDeviceEnumerator, eCapture,
            eConsole,
        },
        System::Com::{CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx},
    };

    thread_local! {
        static METER: RefCell<Option<IAudioMeterInformation>> = const { RefCell::new(None) };
    }

    fn start() -> windows::core::Result<IAudioMeterInformation> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            devices.GetDefaultAudioEndpoint(eCapture, eConsole)?.Activate(CLSCTX_ALL, None)
        }
    }

    pub fn present() -> bool {
        start().is_ok()
    }

    pub fn listen() {
        METER.with(|meter| *meter.borrow_mut() = start().ok());
    }

    pub fn decibels() -> Option<f64> {
        METER.with(|meter| {
            let peak = unsafe { meter.borrow().as_ref()?.GetPeakValue().ok()? };
            (peak > 0.0).then(|| 20.0 * f64::from(peak).log10())
        })
    }

    pub fn rest() {
        METER.with(|meter| meter.borrow_mut().take());
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod system {
    pub fn present() -> bool {
        true
    }

    pub fn listen() {}

    pub fn decibels() -> Option<f64> {
        None
    }

    pub fn rest() {}
}

#[cfg(test)]
mod tests {
    use super::loudness;

    #[test]
    fn speech_fills_the_bar_and_silence_leaves_a_dot() {
        assert_eq!(loudness(None), 0.0);
        assert_eq!(loudness(Some(-160.0)), 0.0);
        assert!(loudness(Some(-30.0)) > 0.4);
        assert_eq!(loudness(Some(0.0)), 1.0);
    }
}

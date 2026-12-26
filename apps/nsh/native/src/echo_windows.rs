#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

const WAVE_FORMAT_PCM: u16 = 0x0001;
const WAVE_FORMAT_IEEE_FLOAT: u16 = 0x0003;
const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

const SUBFORMAT_PCM: [u8; 16] = [
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71,
];

const SUBFORMAT_IEEE_FLOAT: [u8; 16] = [
    0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71,
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SampleEncoding {
    Float32,
    Int16,
    Int32,
}

pub(crate) fn classify_wave_format(
    format_tag: u16,
    bits_per_sample: u16,
    subformat: Option<[u8; 16]>,
) -> Option<SampleEncoding> {
    match format_tag {
        WAVE_FORMAT_IEEE_FLOAT if bits_per_sample == 32 => Some(SampleEncoding::Float32),
        WAVE_FORMAT_PCM if bits_per_sample == 16 => Some(SampleEncoding::Int16),
        WAVE_FORMAT_PCM if bits_per_sample == 32 => Some(SampleEncoding::Int32),
        WAVE_FORMAT_EXTENSIBLE => match (subformat, bits_per_sample) {
            (Some(sub), 32) if sub == SUBFORMAT_IEEE_FLOAT => Some(SampleEncoding::Float32),
            (Some(sub), 16) if sub == SUBFORMAT_PCM => Some(SampleEncoding::Int16),
            (Some(sub), 32) if sub == SUBFORMAT_PCM => Some(SampleEncoding::Int32),
            _ => None,
        },
        _ => None,
    }
}

pub(crate) fn decode_wasapi_frames(
    bytes: &[u8],
    frames: usize,
    channels: usize,
    encoding: SampleEncoding,
    silent: bool,
) -> Vec<f32> {
    if frames == 0 || channels == 0 {
        return Vec::new();
    }
    if silent {
        return vec![0.0; frames];
    }
    let sample_bytes = match encoding {
        SampleEncoding::Float32 | SampleEncoding::Int32 => 4,
        SampleEncoding::Int16 => 2,
    };
    let frame_bytes = channels.saturating_mul(sample_bytes);
    if frame_bytes == 0 {
        return Vec::new();
    }
    let available_frames = (bytes.len() / frame_bytes).min(frames);
    let mut out = Vec::with_capacity(available_frames);
    let scale = channels as f32;
    for frame in bytes[..available_frames * frame_bytes].chunks_exact(frame_bytes) {
        let mut sum = 0.0f32;
        for chunk in frame.chunks_exact(sample_bytes) {
            sum += match encoding {
                SampleEncoding::Float32 => f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]),
                SampleEncoding::Int16 => {
                    f32::from(i16::from_le_bytes([chunk[0], chunk[1]])) / 32_768.0
                }
                SampleEncoding::Int32 => {
                    (f64::from(i32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
                        / 2_147_483_648.0) as f32
                }
            };
        }
        out.push(sum / scale);
    }
    out
}

#[cfg(target_os = "windows")]
mod platform {
    use std::{
        ffi::c_void,
        mem::size_of,
        ptr::null_mut,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
            mpsc,
        },
        thread::{self, JoinHandle},
    };

    use windows::Win32::{
        Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0},
        Media::Audio::{
            AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
            AUDCLNT_STREAMOPTIONS_NONE, AudioCategory_Communications, AudioClientProperties,
            IAudioCaptureClient, IAudioClient2, IMMDeviceEnumerator, MMDeviceEnumerator,
            WAVEFORMATEX, WAVEFORMATEXTENSIBLE, eCapture, eCommunications,
        },
        System::{
            Com::{
                CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
                CoUninitialize,
            },
            Threading::{CreateEventW, SetEvent, WaitForMultipleObjects},
        },
    };

    use crate::microphone::heard;

    use super::{SampleEncoding, WAVE_FORMAT_EXTENSIBLE, classify_wave_format, decode_wasapi_frames};

    const SPEECH_RATE: f64 = 16_000.0;
    const BUFFER_DURATION_100NS: i64 = 200_000;
    const WAIT_SLICE_MS: u32 = 200;

    #[derive(Clone, Copy)]
    struct SendHandle(usize);

    impl SendHandle {
        fn new(handle: HANDLE) -> Self {
            Self(handle.0 as usize)
        }

        fn raw(self) -> HANDLE {
            HANDLE(self.0 as *mut c_void)
        }
    }

    struct ComGuard(bool);

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct CoTaskMemGuard(*mut c_void);

    impl Drop for CoTaskMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(Some(self.0)) };
            }
        }
    }

    struct OwnedHandle(HANDLE);

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                let _ = unsafe { CloseHandle(self.0) };
            }
        }
    }

    pub struct EchoCancelled {
        stop: Arc<AtomicBool>,
        stop_event: SendHandle,
        thread: Option<JoinHandle<()>>,
    }

    impl EchoCancelled {
        pub fn start() -> Option<Self> {
            let stop_event = unsafe { CreateEventW(None, true, false, None) }.ok()?;
            let stop_handle = SendHandle::new(stop_event);
            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = Arc::clone(&stop);
            let (ready_tx, ready_rx) = mpsc::sync_channel::<bool>(1);
            let thread = thread::Builder::new()
                .name("cairn-wasapi-aec".into())
                .spawn(move || {
                    capture_thread(stop_flag, stop_handle, ready_tx);
                })
                .ok()?;
            if ready_rx.recv().ok() == Some(true) {
                Some(Self { stop, stop_event: stop_handle, thread: Some(thread) })
            } else {
                stop.store(true, Ordering::Release);
                let _ = unsafe { SetEvent(stop_handle.raw()) };
                let _ = thread.join();
                let _ = unsafe { CloseHandle(stop_handle.raw()) };
                None
            }
        }
    }

    impl Drop for EchoCancelled {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            let _ = unsafe { SetEvent(self.stop_event.raw()) };
            if let Some(handle) = self.thread.take() {
                let _ = handle.join();
            }
            let _ = unsafe { CloseHandle(self.stop_event.raw()) };
        }
    }

    fn guid_bytes(guid: &windows::core::GUID) -> [u8; 16] {
        let mut bytes = [0u8; 16];
        bytes[0..4].copy_from_slice(&guid.data1.to_le_bytes());
        bytes[4..6].copy_from_slice(&guid.data2.to_le_bytes());
        bytes[6..8].copy_from_slice(&guid.data3.to_le_bytes());
        bytes[8..16].copy_from_slice(&guid.data4);
        bytes
    }

    unsafe fn parse_mix_format(format: *const WAVEFORMATEX) -> Option<(u32, usize, SampleEncoding)> {
        let base = unsafe { std::ptr::read_unaligned(format) };
        let channels = usize::from(base.nChannels);
        if base.nSamplesPerSec == 0 || channels == 0 {
            return None;
        }
        let subformat = if base.wFormatTag == WAVE_FORMAT_EXTENSIBLE && base.cbSize >= 22 {
            let ext = unsafe { std::ptr::read_unaligned(format.cast::<WAVEFORMATEXTENSIBLE>()) };
            let sub = ext.SubFormat;
            Some(guid_bytes(&sub))
        } else {
            None
        };
        let encoding = classify_wave_format(base.wFormatTag, base.wBitsPerSample, subformat)?;
        Some((base.nSamplesPerSec, channels, encoding))
    }

    fn capture_thread(
        stop: Arc<AtomicBool>,
        stop_event: SendHandle,
        ready_tx: mpsc::SyncSender<bool>,
    ) {
        let ok = run_capture(&stop, stop_event, &ready_tx).is_ok();
        if !ok {
            let _ = ready_tx.send(false);
        }
    }

    fn run_capture(
        stop: &AtomicBool,
        stop_event: SendHandle,
        ready_tx: &mpsc::SyncSender<bool>,
    ) -> windows::core::Result<()> {
        let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
        let _com_guard = ComGuard(com_ok);

        let enumerator: IMMDeviceEnumerator =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }?;
        let device = unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eCommunications) }?;
        let client: IAudioClient2 = unsafe { device.Activate(CLSCTX_ALL, None) }?;

        let props = AudioClientProperties {
            cbSize: size_of::<AudioClientProperties>() as u32,
            bIsOffload: false.into(),
            eCategory: AudioCategory_Communications,
            Options: AUDCLNT_STREAMOPTIONS_NONE,
        };
        let _ = unsafe { client.SetClientProperties(&props) };

        let format_ptr = unsafe { client.GetMixFormat() }?;
        let _format_guard = CoTaskMemGuard(format_ptr.cast::<c_void>());
        let Some((sample_rate, channels, encoding)) = (unsafe { parse_mix_format(format_ptr) })
        else {
            return Err(windows::core::Error::from_hresult(windows::core::HRESULT(-2147024809)));
        };

        let data_event = OwnedHandle(unsafe { CreateEventW(None, false, false, None) }?);
        unsafe {
            client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                BUFFER_DURATION_100NS,
                0,
                format_ptr,
                None,
            )?;
            client.SetEventHandle(data_event.0)?;
        }
        let capture: IAudioCaptureClient = unsafe { client.GetService() }?;
        unsafe { client.Start() }?;
        let _ = ready_tx.send(true);

        let step = f64::from(sample_rate) / SPEECH_RATE;
        let sample_bytes = match encoding {
            SampleEncoding::Float32 | SampleEncoding::Int32 => 4usize,
            SampleEncoding::Int16 => 2usize,
        };
        let handles = [stop_event.raw(), data_event.0];

        while !stop.load(Ordering::Acquire) {
            let wait = unsafe { WaitForMultipleObjects(&handles, false, WAIT_SLICE_MS) };
            if wait == WAIT_OBJECT_0 || stop.load(Ordering::Acquire) {
                break;
            }
            loop {
                let packet = match unsafe { capture.GetNextPacketSize() } {
                    Ok(n) if n > 0 => n,
                    _ => break,
                };
                let mut data_ptr: *mut u8 = null_mut();
                let mut frames: u32 = 0;
                let mut flags: u32 = 0;
                if unsafe {
                    capture.GetBuffer(&mut data_ptr, &mut frames, &mut flags, None, None)
                }
                .is_err()
                {
                    break;
                }
                let frame_count = frames as usize;
                let silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0;
                let byte_len = frame_count.saturating_mul(channels).saturating_mul(sample_bytes);
                let mono = if silent || data_ptr.is_null() {
                    decode_wasapi_frames(&[], frame_count, channels, encoding, true)
                } else {
                    let slice = unsafe { std::slice::from_raw_parts(data_ptr, byte_len) };
                    decode_wasapi_frames(slice, frame_count, channels, encoding, false)
                };
                let _ = unsafe { capture.ReleaseBuffer(frames) };
                if !mono.is_empty() {
                    heard().take_in(mono.into_iter(), step);
                }
                if packet == 0 {
                    break;
                }
            }
        }

        let _ = unsafe { client.Stop() };
        Ok(())
    }
}

#[cfg(target_os = "windows")]
pub use platform::EchoCancelled;

#[cfg(test)]
mod tests {
    use crate::microphone::Heard;

    use super::{
        SUBFORMAT_IEEE_FLOAT, SUBFORMAT_PCM, SampleEncoding, WAVE_FORMAT_EXTENSIBLE,
        WAVE_FORMAT_IEEE_FLOAT, WAVE_FORMAT_PCM, classify_wave_format, decode_wasapi_frames,
    };

    #[test]
    fn classifies_standard_and_extensible_wasapi_mix_formats() {
        assert_eq!(
            classify_wave_format(WAVE_FORMAT_IEEE_FLOAT, 32, None),
            Some(SampleEncoding::Float32)
        );
        assert_eq!(
            classify_wave_format(WAVE_FORMAT_PCM, 16, None),
            Some(SampleEncoding::Int16)
        );
        assert_eq!(
            classify_wave_format(WAVE_FORMAT_PCM, 32, None),
            Some(SampleEncoding::Int32)
        );
        assert_eq!(
            classify_wave_format(WAVE_FORMAT_EXTENSIBLE, 32, Some(SUBFORMAT_IEEE_FLOAT)),
            Some(SampleEncoding::Float32)
        );
        assert_eq!(
            classify_wave_format(WAVE_FORMAT_EXTENSIBLE, 16, Some(SUBFORMAT_PCM)),
            Some(SampleEncoding::Int16)
        );
        assert_eq!(
            classify_wave_format(WAVE_FORMAT_EXTENSIBLE, 32, Some(SUBFORMAT_PCM)),
            Some(SampleEncoding::Int32)
        );
        assert_eq!(classify_wave_format(WAVE_FORMAT_EXTENSIBLE, 24, Some(SUBFORMAT_PCM)), None);
        assert_eq!(classify_wave_format(0x0002, 16, None), None);
    }

    #[test]
    fn decodes_multichannel_wasapi_frames_and_respects_silent_flag() {
        let mut float_bytes = Vec::new();
        for sample in [0.5f32, 0.25f32, -0.5f32, 0.5f32] {
            float_bytes.extend_from_slice(&sample.to_le_bytes());
        }
        let mono_f32 = decode_wasapi_frames(&float_bytes, 2, 2, SampleEncoding::Float32, false);
        assert_eq!(mono_f32, vec![0.375, 0.0]);

        let silent = decode_wasapi_frames(&float_bytes, 2, 2, SampleEncoding::Float32, true);
        assert_eq!(silent, vec![0.0, 0.0]);

        let mut i16_bytes = Vec::new();
        for sample in [16_384i16, 16_384i16] {
            i16_bytes.extend_from_slice(&sample.to_le_bytes());
        }
        let mono_i16 = decode_wasapi_frames(&i16_bytes, 1, 2, SampleEncoding::Int16, false);
        assert!((mono_i16[0] - 0.5).abs() < 1e-4);

        let mut i32_bytes = Vec::new();
        for sample in [1_073_741_824i32, 1_073_741_824i32] {
            i32_bytes.extend_from_slice(&sample.to_le_bytes());
        }
        let mono_i32 = decode_wasapi_frames(&i32_bytes, 1, 2, SampleEncoding::Int32, false);
        assert!((mono_i32[0] - 0.5).abs() < 1e-4);
    }

    #[test]
    fn decoded_48khz_wasapi_communications_frames_feed_heard_at_16khz() {
        let mut bytes = Vec::with_capacity(480 * 2 * 4);
        for _ in 0..480 {
            bytes.extend_from_slice(&0.5f32.to_le_bytes());
            bytes.extend_from_slice(&0.5f32.to_le_bytes());
        }
        let mono = decode_wasapi_frames(&bytes, 480, 2, SampleEncoding::Float32, false);
        let mut heard = Heard::default();
        heard.take_in(mono.into_iter(), 48_000.0 / 16_000.0);
        let samples = heard.take_pcm_len();
        assert_eq!(samples, 320);
    }
}

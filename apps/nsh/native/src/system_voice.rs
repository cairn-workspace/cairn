use nsh_core::prelude::*;

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct InstalledVoice {
    pub id: String,
    pub name: String,
    pub language: String,
    pub quality: f64,
}

#[module]
pub struct SystemVoice;

#[module]
impl SystemVoice {
    pub fn voices() -> Vec<InstalledVoice> {
        platform::voices()
    }

    pub async fn record(text: String, voice: String, path: String) -> bool {
        platform::record(text, voice, path).await
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::{
        cell::RefCell,
        ptr::NonNull,
        sync::{Arc, Mutex, PoisonError},
    };

    use block2::RcBlock;
    use dispatch2::DispatchQueue;
    use nsh_platform_macos::objc2::{AnyThread, rc::Retained};
    use objc2_avf_audio::{
        AVAudioBuffer, AVAudioFile, AVAudioPCMBuffer, AVSpeechSynthesisVoice,
        AVSpeechSynthesisVoiceTraits, AVSpeechSynthesizer, AVSpeechUtterance,
    };
    use objc2_foundation::{NSString, NSURL};
    use tokio::sync::oneshot;

    use super::InstalledVoice;

    thread_local! {
        static SPEAKING: RefCell<Vec<Retained<AVSpeechSynthesizer>>> = const { RefCell::new(Vec::new()) };
    }

    pub fn voices() -> Vec<InstalledVoice> {
        unsafe { AVSpeechSynthesisVoice::speechVoices() }
            .iter()
            .filter(|voice| {
                !unsafe { voice.voiceTraits() }.contains(AVSpeechSynthesisVoiceTraits::IsNoveltyVoice)
            })
            .map(|voice| unsafe {
                InstalledVoice {
                    id: voice.identifier().to_string(),
                    name: voice.name().to_string(),
                    language: voice.language().to_string(),
                    quality: voice.quality().0 as f64,
                }
            })
            .collect()
    }

    pub async fn record(text: String, voice: String, path: String) -> bool {
        let (done, finished) = oneshot::channel();
        DispatchQueue::main().exec_async(move || write(&text, &voice, path, done));
        finished.await.unwrap_or(false)
    }

    fn write(text: &str, voice: &str, path: String, done: oneshot::Sender<bool>) {
        let synthesizer = unsafe { AVSpeechSynthesizer::new() };
        let utterance = unsafe { AVSpeechUtterance::speechUtteranceWithString(&NSString::from_str(text)) };
        unsafe {
            utterance.setVoice(AVSpeechSynthesisVoice::voiceWithIdentifier(&NSString::from_str(voice)).as_deref());
        }
        let file: RefCell<Option<Retained<AVAudioFile>>> = RefCell::new(None);
        let done = Arc::new(Mutex::new(Some(done)));
        let me = Retained::as_ptr(&synthesizer) as usize;
        let take_in = RcBlock::new(move |buffer: NonNull<AVAudioBuffer>| {
            let buffer: &AVAudioBuffer = unsafe { buffer.as_ref() };
            let spoken = buffer.downcast_ref::<AVAudioPCMBuffer>().filter(|b| unsafe { b.frameLength() } > 0);
            let written = spoken.map(|spoken| {
                let mut file = file.borrow_mut();
                if file.is_none() {
                    *file = open(&path, spoken);
                }
                file.as_ref().is_some_and(|file| unsafe { file.writeFromBuffer_error(spoken) }.is_ok())
            });
            if written == Some(true) {
                return;
            }
            let whole = written.is_none() && file.borrow_mut().take().is_some();
            if let Some(done) = done.lock().unwrap_or_else(PoisonError::into_inner).take() {
                let _ = done.send(whole);
                DispatchQueue::main().exec_async(move || {
                    SPEAKING.with(|all| all.borrow_mut().retain(|one| Retained::as_ptr(one) as usize != me));
                });
            }
        });
        SPEAKING.with(|all| all.borrow_mut().push(synthesizer.clone()));
        unsafe { synthesizer.writeUtterance_toBufferCallback(&utterance, RcBlock::as_ptr(&take_in)) };
    }

    fn open(path: &str, spoken: &AVAudioPCMBuffer) -> Option<Retained<AVAudioFile>> {
        let url = NSURL::fileURLWithPath(&NSString::from_str(path));
        unsafe {
            let format = spoken.format();
            AVAudioFile::initForWriting_settings_commonFormat_interleaved_error(
                AVAudioFile::alloc(),
                &url,
                &format.settings(),
                format.commonFormat(),
                format.isInterleaved(),
            )
            .ok()
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use nsh_core::prelude::*;
    use windows::{
        Media::SpeechSynthesis::SpeechSynthesizer,
        Storage::Streams::DataReader,
        Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
        core::HSTRING,
    };

    use super::InstalledVoice;

    pub fn voices() -> Vec<InstalledVoice> {
        SpeechSynthesizer::AllVoices()
            .map(|all| {
                all.into_iter()
                    .filter_map(|voice| {
                        Some(InstalledVoice {
                            id: voice.Id().ok()?.to_string(),
                            name: voice.DisplayName().ok()?.to_string(),
                            language: voice.Language().ok()?.to_string(),
                            quality: 1.0,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    pub async fn record(text: String, voice: String, path: String) -> bool {
        blocking(move || {
            let initialized = unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_ok();
            let written = speak(&text, &voice).ok().is_some_and(|wav| std::fs::write(path, wav).is_ok());
            if initialized {
                unsafe { RoUninitialize() };
            }
            written
        })
        .await
        .unwrap_or(false)
    }

    fn speak(text: &str, voice: &str) -> windows::core::Result<Vec<u8>> {
        let synthesizer = SpeechSynthesizer::new()?;
        if let Some(chosen) =
            SpeechSynthesizer::AllVoices()?.into_iter().find(|one| one.Id().is_ok_and(|id| id == voice))
        {
            synthesizer.SetVoice(&chosen)?;
        }
        let stream = synthesizer.SynthesizeTextToStreamAsync(&HSTRING::from(text))?.join()?;
        let size = u32::try_from(stream.Size()?).unwrap_or(0);
        let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
        reader.LoadAsync(size)?.join()?;
        let mut wav = vec![0; size as usize];
        reader.ReadBytes(&mut wav)?;
        Ok(wav)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use super::InstalledVoice;

    pub fn voices() -> Vec<InstalledVoice> {
        Vec::new()
    }

    pub async fn record(_: String, _: String, _: String) -> bool {
        false
    }
}

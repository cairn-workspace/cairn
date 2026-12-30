use std::{
    cell::{Cell, RefCell},
    sync::{Arc, Mutex, PoisonError},
};

use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchTime};
use nsh_extra::speech::{
    SpeechBackend, SpeechControl, SpeechError, SpeechRequest, SpeechSink, set_backend,
};
use nsh_platform_macos::objc2::{
    AnyThread, msg_send,
    rc::Retained,
    runtime::{AnyClass, Bool},
};
use objc2_avf_audio::{AVAudioCommonFormat, AVAudioFormat, AVAudioPCMBuffer};
use objc2_foundation::{NSBundle, NSError, NSLocale, NSOperationQueue, NSString, ns_string};
use objc2_speech::{
    SFSpeechAudioBufferRecognitionRequest, SFSpeechRecognitionResult, SFSpeechRecognitionTask,
    SFSpeechRecognizer, SFSpeechRecognizerAuthorizationStatus,
};

use crate::microphone::heard;

const SPEECH_RATE: f64 = 16_000.0;
const LAST_WORDS_MS: i64 = 1_500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopAction {
    Ignore,
    FinishNow,
    EndAudioAndWait,
}

fn stop_action(already_stopping: bool, has_hearing: bool) -> StopAction {
    if already_stopping {
        StopAction::Ignore
    } else if has_hearing {
        StopAction::EndAudioAndWait
    } else {
        StopAction::FinishNow
    }
}

thread_local! {
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
    static NEXT: Cell<u64> = const { Cell::new(1) };
}

struct Session {
    id: u64,
    request: SpeechRequest,
    sink: SpeechSink,
    hearing: Option<Hearing>,
    stopping: bool,
    text: String,
}

struct Hearing {
    buffers: Retained<SFSpeechAudioBufferRecognitionRequest>,
    task: Retained<SFSpeechRecognitionTask>,
    _recognizer: Retained<SFSpeechRecognizer>,
}

struct SharedRequest(Retained<SFSpeechAudioBufferRecognitionRequest>);

unsafe impl Send for SharedRequest {}

impl SharedRequest {
    fn append(&self, pcm: &[u8]) {
        if let Some(buffer) = speech_buffer(pcm) {
            unsafe { self.0.appendAudioPCMBuffer(&buffer) };
        }
    }
}

struct MicrophoneDictation;

pub fn install() {
    set_backend(Some(Arc::new(MicrophoneDictation)));
}

impl SpeechBackend for MicrophoneDictation {
    fn start(&self, request: SpeechRequest, sink: SpeechSink) -> Box<dyn SpeechControl> {
        let control = Control::default();
        let id = control.0.clone();
        on_main(move || {
            let session = NEXT.with(|next| next.replace(next.get() + 1));
            *id.lock().unwrap_or_else(PoisonError::into_inner) = Some(session);
            begin(session, request, sink);
        });
        Box::new(control)
    }
}

#[derive(Default)]
struct Control(Arc<Mutex<Option<u64>>>);

impl Control {
    fn on_main(&self, run: impl FnOnce(u64) + Send + 'static) {
        let id = self.0.clone();
        on_main(move || {
            if let Some(id) = *id.lock().unwrap_or_else(PoisonError::into_inner) {
                run(id);
            }
        });
    }
}

impl SpeechControl for Control {
    fn stop(&mut self) {
        self.on_main(stop);
    }

    fn abort(&mut self) {
        self.on_main(|id| drop(take(id)));
    }
}

fn on_main(run: impl FnOnce() + Send + 'static) {
    DispatchQueue::main().exec_async(run);
}

fn take(id: u64) -> Option<Session> {
    SESSION.with(|session| session.borrow_mut().take_if(|session| session.id == id))
}

fn with<R>(id: u64, read: impl FnOnce(&mut Session) -> R) -> Option<R> {
    SESSION.with(|session| session.borrow_mut().as_mut().filter(|session| session.id == id).map(read))
}

fn finish(id: u64, error: Option<SpeechError>) {
    if let Some(session) = take(id) {
        let sink = session.sink.clone();
        drop(session);
        sink.end(error);
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Some(hearing) = &self.hearing {
            if !self.stopping {
                heard().unfollow();
                unsafe { hearing.buffers.endAudio() };
            }
            unsafe { hearing.task.cancel() };
        }
    }
}

fn begin(id: u64, request: SpeechRequest, sink: SpeechSink) {
    if sink.is_ended() {
        return;
    }
    if let Some(running) = SESSION.with(|session| session.borrow().as_ref().map(|session| session.id)) {
        finish(running, None);
    }
    if !explained() {
        sink.end(Some(SpeechError::NotAllowed));
        return;
    }
    let session = Session { id, request, sink, hearing: None, stopping: false, text: String::new() };
    SESSION.with(|running| *running.borrow_mut() = Some(session));
    let asked = RcBlock::new(move |status: SFSpeechRecognizerAuthorizationStatus| {
        on_main(move || {
            if status == SFSpeechRecognizerAuthorizationStatus::Authorized {
                ask_microphone(id);
            } else {
                finish(id, Some(SpeechError::NotAllowed));
            }
        });
    });
    unsafe { SFSpeechRecognizer::requestAuthorization(&asked) };
}

fn explained() -> bool {
    let bundle = NSBundle::mainBundle();
    !bundle.bundlePath().to_string().ends_with(".app")
        || ["NSSpeechRecognitionUsageDescription", "NSMicrophoneUsageDescription"]
            .iter()
            .all(|key| bundle.objectForInfoDictionaryKey(&NSString::from_str(key)).is_some())
}

fn ask_microphone(id: u64) {
    let Some(device) = AnyClass::get(c"AVCaptureDevice") else {
        return finish(id, Some(SpeechError::AudioCapture));
    };
    let asked = RcBlock::new(move |granted: Bool| {
        let granted = granted.as_bool();
        on_main(move || {
            if granted {
                listen(id);
            } else {
                finish(id, Some(SpeechError::NotAllowed));
            }
        });
    });
    unsafe {
        let _: () = msg_send![device, requestAccessForMediaType: ns_string!("soun"), completionHandler: &*asked];
    }
}

fn listen(id: u64) {
    let Some((request, stopping)) = with(id, |session| (session.request.clone(), session.stopping)) else {
        return;
    };
    if stopping {
        return finish(id, None);
    }
    match hear(id, &request) {
        Ok(hearing) => {
            let sink = with(id, |session| {
                session.hearing = Some(hearing);
                session.sink.clone()
            });
            if let Some(sink) = sink {
                sink.start();
            }
        }
        Err(error) => finish(id, Some(error)),
    }
}

fn hear(id: u64, request: &SpeechRequest) -> Result<Hearing, SpeechError> {
    unsafe {
        let recognizer = match &request.lang {
            Some(lang) => {
                let locale = NSLocale::localeWithLocaleIdentifier(&NSString::from_str(lang));
                SFSpeechRecognizer::initWithLocale(SFSpeechRecognizer::alloc(), &locale)
            }
            None => SFSpeechRecognizer::init(SFSpeechRecognizer::alloc()),
        }
        .ok_or(SpeechError::LanguageNotSupported)?;
        if !recognizer.isAvailable() {
            return Err(SpeechError::Unavailable);
        }
        recognizer.setQueue(&NSOperationQueue::mainQueue());
        let buffers = SFSpeechAudioBufferRecognitionRequest::new();
        buffers.setShouldReportPartialResults(request.interim);
        buffers.setAddsPunctuation(true);
        let report = RcBlock::new(move |result: *mut SFSpeechRecognitionResult, error: *mut NSError| {
            recognized(id, result.as_ref(), error.as_ref());
        });
        let task = recognizer.recognitionTaskWithRequest_resultHandler(&buffers, &report);
        let shared = SharedRequest(buffers.clone());
        heard().follow(Box::new(move |pcm| shared.append(pcm)));
        Ok(Hearing { buffers, task, _recognizer: recognizer })
    }
}

fn speech_buffer(pcm: &[u8]) -> Option<Retained<AVAudioPCMBuffer>> {
    let frames = u32::try_from(pcm.len() / 2).ok().filter(|frames| *frames > 0)?;
    unsafe {
        let format = AVAudioFormat::initWithCommonFormat_sampleRate_channels_interleaved(
            AVAudioFormat::alloc(),
            AVAudioCommonFormat::PCMFormatInt16,
            SPEECH_RATE,
            1,
            false,
        )?;
        let buffer =
            AVAudioPCMBuffer::initWithPCMFormat_frameCapacity(AVAudioPCMBuffer::alloc(), &format, frames)?;
        buffer.setFrameLength(frames);
        let channels = buffer.int16ChannelData();
        if channels.is_null() {
            return None;
        }
        let samples = std::slice::from_raw_parts_mut((*channels).as_ptr(), frames as usize);
        for (sample, bytes) in samples.iter_mut().zip(pcm.chunks_exact(2)) {
            *sample = i16::from_le_bytes([bytes[0], bytes[1]]);
        }
        Some(buffer)
    }
}

fn recognized(id: u64, result: Option<&SFSpeechRecognitionResult>, error: Option<&NSError>) {
    if let Some(result) = result {
        let (text, last) = unsafe { (result.bestTranscription().formattedString().to_string(), result.isFinal()) };
        let Some(sink) = with(id, |session| {
            session.text.clone_from(&text);
            session.sink.clone()
        }) else {
            return;
        };
        sink.result(text, last);
        if last {
            return finish(id, None);
        }
    }
    if let Some(error) = error {
        let Some((stopping, text, sink)) =
            with(id, |session| (session.stopping, session.text.clone(), session.sink.clone()))
        else {
            return;
        };
        let error = speech_error(&error.domain().to_string(), error.code(), stopping);
        if error.is_none() && !text.is_empty() {
            sink.result(text, true);
        }
        finish(id, error);
    }
}

fn speech_error(domain: &str, code: isize, stopping: bool) -> Option<SpeechError> {
    match (domain, code) {
        ("kAFAssistantErrorDomain", 1110 | 203) => Some(SpeechError::NoSpeech),
        ("kAFAssistantErrorDomain", 216 | 209 | 301) | ("kLSRErrorDomain", 301) => None,
        ("kAFAssistantErrorDomain", 1700) | ("kLSRErrorDomain", 201) => Some(SpeechError::NotAllowed),
        ("kLSRErrorDomain", 102) => Some(SpeechError::LanguageNotSupported),
        ("NSURLErrorDomain", _) | ("kAFAssistantErrorDomain", 1107) => Some(SpeechError::Network),
        _ if stopping => None,
        _ => Some(SpeechError::Failed),
    }
}

fn stop(id: u64) {
    let action = with(id, |session| {
        let action = stop_action(session.stopping, session.hearing.is_some());
        if action != StopAction::Ignore {
            session.stopping = true;
        }
        if action == StopAction::EndAudioAndWait
            && let Some(hearing) = &session.hearing
        {
            heard().unfollow();
            unsafe { hearing.buffers.endAudio() };
        }
        action
    });
    match action {
        Some(StopAction::FinishNow) => {
            finish(id, None);
        }
        Some(StopAction::EndAudioAndWait) => {
            let late = move || {
                if let Some((text, sink)) = with(id, |session| (session.text.clone(), session.sink.clone())) {
                    if !text.is_empty() {
                        sink.result(text, true);
                    }
                    finish(id, None);
                }
            };
            let _ = DispatchQueue::main().after(DispatchTime::NOW.time(LAST_WORDS_MS * 1_000_000), late);
        }
        Some(StopAction::Ignore) | None => {}
    }
}

#[cfg(test)]
mod tests {
    use nsh_extra::speech::SpeechError;

    use super::{StopAction, speech_buffer, speech_error, stop_action};

    #[test]
    fn stopping_before_hearing_starts_finishes_immediately() {
        assert_eq!(stop_action(false, false), StopAction::FinishNow);
        assert_eq!(stop_action(false, true), StopAction::EndAudioAndWait);
        assert_eq!(stop_action(true, false), StopAction::Ignore);
        assert_eq!(stop_action(true, true), StopAction::Ignore);
    }

    #[test]
    fn what_was_said_reaches_the_recognizer_sample_for_sample() {
        let pcm: Vec<u8> = [1i16, -2, 300].iter().flat_map(|sample| sample.to_le_bytes()).collect();
        let buffer = speech_buffer(&pcm).unwrap();
        let samples = unsafe { std::slice::from_raw_parts((*buffer.int16ChannelData()).as_ptr(), 3) };
        assert_eq!(samples, [1, -2, 300]);
        assert!(speech_buffer(&[]).is_none());
    }

    #[test]
    fn silence_is_told_from_a_broken_recognizer() {
        assert_eq!(speech_error("kAFAssistantErrorDomain", 1110, false), Some(SpeechError::NoSpeech));
        assert_eq!(speech_error("kLSRErrorDomain", 301, false), None);
        assert_eq!(speech_error("unknown", 1, false), Some(SpeechError::Failed));
        assert_eq!(speech_error("unknown", 1, true), None);
    }
}

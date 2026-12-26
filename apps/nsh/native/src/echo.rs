use std::ptr::NonNull;

use block2::RcBlock;
use nsh_platform_macos::objc2::{rc::Retained, runtime::Bool};
use objc2_avf_audio::{
    AVAudioEngine, AVAudioPCMBuffer, AVAudioTime,
    AVAudioVoiceProcessingOtherAudioDuckingConfiguration,
    AVAudioVoiceProcessingOtherAudioDuckingLevel,
};

use crate::microphone::heard;

const SPEECH_RATE: f64 = 16_000.0;
const TAP_FRAMES: u32 = 1024;

pub struct EchoCancelled {
    engine: Retained<AVAudioEngine>,
}

impl EchoCancelled {
    pub fn start() -> Option<Self> {
        let engine = unsafe { AVAudioEngine::new() };
        unsafe {
            let input = engine.inputNode();
            input.setVoiceProcessingEnabled_error(true).ok()?;
            input.setVoiceProcessingOtherAudioDuckingConfiguration(
                AVAudioVoiceProcessingOtherAudioDuckingConfiguration {
                    enableAdvancedDucking: Bool::NO,
                    duckingLevel: AVAudioVoiceProcessingOtherAudioDuckingLevel::Min,
                },
            );
        }
        let mut this = EchoCancelled { engine };
        this.run().then_some(this)
    }

    pub fn follow_device(&mut self) {
        if unsafe { self.engine.isRunning() } {
            return;
        }
        unsafe { self.engine.inputNode().removeTapOnBus(0) };
        self.run();
    }

    fn run(&mut self) -> bool {
        unsafe {
            let input = self.engine.inputNode();
            let format = input.outputFormatForBus(0);
            let rate = format.sampleRate();
            if rate <= 0.0 || format.channelCount() == 0 {
                return false;
            }
            let tap = RcBlock::new(move |buffer: NonNull<AVAudioPCMBuffer>, _: NonNull<AVAudioTime>| {
                let buffer = buffer.as_ref();
                let channels = buffer.floatChannelData();
                if channels.is_null() {
                    return;
                }
                let voice = std::slice::from_raw_parts((*channels).as_ptr(), buffer.frameLength() as usize);
                heard().take_in(voice.iter().copied(), rate / SPEECH_RATE);
            });
            input.installTapOnBus_bufferSize_format_block(0, TAP_FRAMES, Some(&format), RcBlock::as_ptr(&tap));
            self.engine.prepare();
            self.engine.startAndReturnError().is_ok()
        }
    }
}

impl Drop for EchoCancelled {
    fn drop(&mut self) {
        unsafe {
            self.engine.stop();
            self.engine.inputNode().removeTapOnBus(0);
        }
    }
}

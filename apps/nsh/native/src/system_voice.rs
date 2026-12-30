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
        crate::platform::system_voice::voices()
    }

    pub async fn record(text: String, voice: String, path: String) -> bool {
        crate::platform::system_voice::record(text, voice, path).await
    }
}

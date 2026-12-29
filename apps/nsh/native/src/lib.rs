use nsh_core::prelude::*;

mod echo_windows;
mod graphics;
mod local_host;
mod local_host_reattach;
#[cfg(any(windows, test))]
mod local_host_runtime;
mod microphone;
pub mod platform;
pub mod version_migration;
pub mod version_store;
mod version_updater;
mod system_voice;

#[cfg(target_os = "macos")]
mod dictation;
#[cfg(target_os = "macos")]
mod echo;
#[cfg(target_os = "macos")]
mod macos;

#[native_module("cairn/native")]
fn module(registry: &mut Registry) {
    registry.module::<graphics::Graphics>();
    registry.module::<local_host::LocalHost>();
    registry.module::<microphone::Microphone>();
    registry.module::<system_voice::SystemVoice>();
    registry.module::<version_updater::VersionUpdater>();
    #[cfg(target_os = "macos")]
    dictation::install();
}

#[cfg(target_os = "macos")]
#[native_components(macos)]
fn components(components: &nsh_platform_macos::Components) {
    macos::register(components);
}

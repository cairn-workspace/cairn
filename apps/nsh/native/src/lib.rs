use nsh_core::prelude::*;

mod graphics;
mod local_host;
mod local_host_reattach;
mod microphone;
pub mod platform;
pub mod version_migration;
pub mod version_store;
mod version_updater;
mod system_voice;
mod web_cookies;

#[native_module("cairn/native")]
fn module(registry: &mut Registry) {
    registry.module::<graphics::Graphics>();
    registry.module::<local_host::LocalHost>();
    registry.module::<microphone::Microphone>();
    registry.module::<system_voice::SystemVoice>();
    registry.module::<version_updater::VersionUpdater>();
    registry.module::<web_cookies::WebCookies>();
    platform::install_platform_services();
}

#[native_components(macos)]
fn components(components: &nsh_platform_macos::Components) {
    platform::register_macos_components(components);
}

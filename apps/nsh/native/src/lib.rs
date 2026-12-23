use nsh_core::prelude::*;

mod local_host;
mod microphone;

#[cfg(target_os = "macos")]
mod macos;

#[native_module("cairn/native")]
fn module(registry: &mut Registry) {
    registry.module::<local_host::LocalHost>();
    registry.module::<microphone::Microphone>();
}

#[cfg(target_os = "macos")]
#[native_components(macos)]
fn components(components: &nsh_platform_macos::Components) {
    macos::register(components);
}

use nsh_core::prelude::*;

#[cfg(target_os = "macos")]
mod macos;

#[native_module("cairn/native")]
fn module(_registry: &mut Registry) {}

#[cfg(target_os = "macos")]
#[native_components(macos)]
fn components(components: &nsh_platform_macos::Components) {
    macos::register(components);
}

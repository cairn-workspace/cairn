use nsh_core::prelude::*;

#[module]
pub struct Microphone;

#[module]
impl Microphone {
    pub fn present() -> bool {
        present()
    }
}

#[cfg(target_os = "macos")]
fn present() -> bool {
    use nsh_platform_macos::objc2::{
        msg_send,
        rc::Retained,
        runtime::{AnyClass, AnyObject},
    };
    use objc2_foundation::ns_string;

    let Some(device) = AnyClass::get(c"AVCaptureDevice") else {
        return false;
    };
    let found: Option<Retained<AnyObject>> =
        unsafe { msg_send![device, defaultDeviceWithMediaType: ns_string!("soun")] };
    found.is_some()
}

#[cfg(not(target_os = "macos"))]
fn present() -> bool {
    true
}

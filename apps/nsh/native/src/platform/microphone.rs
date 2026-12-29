#[cfg(target_os = "macos")]
pub(crate) struct EchoCancelled(super::echo_macos::EchoCancelled);

#[cfg(target_os = "windows")]
pub(crate) struct EchoCancelled(
    #[expect(dead_code, reason = "recording stops when it drops")]
    super::echo_windows::EchoCancelled,
);

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub(crate) struct EchoCancelled;

impl EchoCancelled {
    #[cfg(target_os = "macos")]
    pub(crate) fn start() -> Option<Self> {
        super::echo_macos::EchoCancelled::start().map(Self)
    }

    #[cfg(target_os = "windows")]
    pub(crate) fn start() -> Option<Self> {
        super::echo_windows::EchoCancelled::start().map(Self)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    pub(crate) fn start() -> Option<Self> {
        None
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn follow_device(&mut self) {
        self.0.follow_device();
    }

    #[cfg(not(target_os = "macos"))]
    pub(crate) fn follow_device(&mut self) {}
}

#[cfg(target_os = "macos")]
pub(crate) fn permission_allowed() -> bool {
    use nsh_platform_macos::objc2::{msg_send, runtime::AnyClass};
    use objc2_foundation::ns_string;

    const RESTRICTED: isize = 1;
    const DENIED: isize = 2;

    let Some(device) = AnyClass::get(c"AVCaptureDevice") else {
        return true;
    };
    let status: isize =
        unsafe { msg_send![device, authorizationStatusForMediaType: ns_string!("soun")] };
    !matches!(status, RESTRICTED | DENIED)
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn permission_allowed() -> bool {
    true
}

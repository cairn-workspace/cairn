use nsh_core::prelude::*;

#[module]
pub struct Graphics;

#[module]
impl Graphics {
    pub fn has_card() -> bool {
        platform::has_card()
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};

    const MICROSOFT_BASIC_RENDER_DRIVER: (u32, u32) = (0x1414, 0x8c);

    pub fn has_card() -> bool {
        let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
            return false;
        };
        (0..)
            .map_while(|index| unsafe { factory.EnumAdapters1(index) }.ok())
            .filter_map(|adapter| unsafe { adapter.GetDesc1() }.ok())
            .any(|card| (card.VendorId, card.DeviceId) != MICROSOFT_BASIC_RENDER_DRIVER)
    }
}

#[cfg(target_os = "linux")]
mod platform {
    pub fn has_card() -> bool {
        std::fs::read_dir("/dev/dri").is_ok_and(|devices| {
            devices
                .flatten()
                .any(|device| device.file_name().to_string_lossy().starts_with("renderD"))
        })
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
mod platform {
    pub fn has_card() -> bool {
        true
    }
}

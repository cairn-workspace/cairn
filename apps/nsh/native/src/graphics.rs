use nsh_core::prelude::*;

#[module]
pub struct Graphics;

#[module]
impl Graphics {
    pub fn has_card() -> bool {
        crate::platform::graphics::has_card()
    }
}

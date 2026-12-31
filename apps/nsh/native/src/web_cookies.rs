use nsh_core::prelude::*;

#[module]
pub struct WebCookies;

#[module]
impl WebCookies {
    pub async fn get_for_domains(domains: Vec<String>) -> String {
        crate::platform::web_cookies::get_for_domains(domains).await
    }

    pub async fn clear_for_domains(domains: Vec<String>) -> bool {
        crate::platform::web_cookies::clear_for_domains(domains).await
    }
}

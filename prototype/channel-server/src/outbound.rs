/// Apply the process/system proxy matcher to ordinary destinations.
pub fn client(target: &url::Url) -> reqwest::ClientBuilder {
    let builder = reqwest::Client::builder();
    if piik_channel_native::proxy::is_loopback(target) {
        builder.no_proxy()
    } else {
        builder
    }
}

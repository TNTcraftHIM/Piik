//! The launcher, native channel and embedded page use the same verified HTTPS leaf.
use rustls::{
    client::{
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
        WebPkiServerVerifier,
    },
    crypto::{ring, CryptoProvider},
    pki_types::{CertificateDer, ServerName, UnixTime},
    CertificateError, ClientConfig, DigitallySignedStruct, Error, RootCertStore, SignatureScheme,
};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};
use url::Url;

#[derive(Clone, Debug, Default)]
pub struct Trust(Arc<Mutex<BTreeMap<String, CertificateDer<'static>>>>);

pub(crate) fn tls_host(url: &Url) -> Option<&str> {
    match url.scheme() {
        "https" | "wss" => url.host_str().map(|host| host.trim_matches(['[', ']'])),
        _ => None,
    }
}

pub(crate) fn fingerprint(cert: &CertificateDer<'_>) -> String {
    ::ring::digest::digest(&::ring::digest::SHA256, cert.as_ref())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect()
}

impl Trust {
    pub(crate) fn remember(&self, origin: &str, cert: CertificateDer<'static>) {
        self.0.lock().unwrap().insert(origin.to_owned(), cert);
    }

    pub(crate) fn forget(&self, origin: &str) {
        self.0.lock().unwrap().remove(origin);
    }

    pub fn matches(&self, url: &str, leaf: &[u8]) -> bool {
        let Ok(mut url) = Url::parse(url) else { return false; };
        if url.scheme() == "wss" && url.set_scheme("https").is_err() {
            return false;
        }
        url.scheme() == "https" && self.contains(&url.origin().ascii_serialization(), leaf)
    }

    pub(crate) fn contains(&self, origin: &str, leaf: &[u8]) -> bool {
        self.0.lock().unwrap().get(origin).is_some_and(|saved| saved.as_ref() == leaf)
    }

    pub(crate) fn config(
        &self,
        target: &Url,
        attempt: Option<Attempt>,
    ) -> anyhow::Result<ClientConfig> {
        let host = tls_host(target).ok_or_else(|| anyhow::anyhow!("Missing TLS host"))?;
        let (provider, platform) = platform_verifier()?;
        Ok(ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Verifier {
                trust: self.clone(),
                origin: target.origin().ascii_serialization(),
                name: ServerName::try_from(host.to_owned())?,
                attempt,
                platform,
                provider,
            }))
            .with_no_client_auth())
    }
}

fn platform_verifier() -> anyhow::Result<(Arc<CryptoProvider>, Arc<dyn ServerCertVerifier>)> {
    static CACHED: Mutex<Option<(Arc<CryptoProvider>, Arc<dyn ServerCertVerifier>)>> =
        Mutex::new(None);
    if let Some(cached) = CACHED.lock().unwrap().as_ref() {
        return Ok(cached.clone());
    }
    let provider = Arc::new(ring::default_provider());
    #[cfg(target_os = "android")]
    let platform: Arc<dyn ServerCertVerifier> =
        piik_native::proxy::android_platform_verifier(provider.clone())?;
    #[cfg(not(target_os = "android"))]
    let platform: Arc<dyn ServerCertVerifier> =
        Arc::new(rustls_platform_verifier::Verifier::new(provider.clone())?);
    let pair = (provider, platform);
    *CACHED.lock().unwrap() = Some(pair.clone());
    Ok(pair)
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Attempt(Arc<Mutex<Option<CertificateDer<'static>>>>);

impl Attempt {
    pub(crate) fn take(&self) -> Option<CertificateDer<'static>> {
        self.0.lock().unwrap().take()
    }
}

#[derive(Debug)]
struct Verifier {
    trust: Trust,
    origin: String,
    name: ServerName<'static>,
    attempt: Option<Attempt>,
    platform: Arc<dyn ServerCertVerifier>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for Verifier {
    fn verify_server_cert(
        &self,
        cert: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let strict = self
            .platform
            .verify_server_cert(cert, intermediates, name, ocsp, now);
        if !matches!(
            &strict,
            Err(Error::InvalidCertificate(CertificateError::UnknownIssuer))
        ) || name != &self.name
            || !intermediates.is_empty()
        {
            return strict;
        }

        // As its own sole anchor, the leaf must verify its own issuer and signature.
        // WebPKI also checks the requested host, valid dates, and TLS server usage.
        let mut roots = RootCertStore::empty();
        roots.add(cert.clone().into_owned())?;
        let verifier =
            WebPkiServerVerifier::builder_with_provider(Arc::new(roots), self.provider.clone())
                .build()
                .map_err(|error| Error::General(error.to_string()))?;
        let checked = verifier.verify_server_cert(cert, &[], name, ocsp, now)?;
        if let Some(attempt) = &self.attempt {
            *attempt.0.lock().unwrap() = Some(cert.clone().into_owned());
            return Ok(checked);
        }
        if self.trust.contains(&self.origin, cert.as_ref()) {
            return Ok(checked);
        }
        strict
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.platform
            .verify_tls12_signature(message, cert, signature)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.platform
            .verify_tls13_signature(message, cert, signature)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.platform.supported_verify_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_platform_verifier_builds_repeatable_tls_configs() {
        let trust = Trust::default();
        assert!(trust.config(&Url::parse("https://example.com").unwrap(), None).is_ok());
        assert!(trust.config(&Url::parse("https://127.0.0.1").unwrap(), Some(Attempt::default())).is_ok());
        let (_, first) = platform_verifier().unwrap();
        let (_, second) = platform_verifier().unwrap();
        assert!(Arc::ptr_eq(&first, &second));
    }
}

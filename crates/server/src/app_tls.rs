//! An explicit exception for an HTTPS listener lasts only for this App run.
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
pub(crate) struct Trust(Arc<Mutex<BTreeMap<String, Vec<CertificateDer<'static>>>>>);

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
    pub(crate) fn remember(&self, host: &str, cert: CertificateDer<'static>) {
        let mut sites = self.0.lock().unwrap();
        let leaves = sites.entry(host.into()).or_default();
        if !leaves.contains(&cert) {
            leaves.push(cert);
        }
    }

    #[cfg(all(target_os = "windows", feature = "capture"))]
    pub(crate) fn knows_host(&self, host: &str) -> bool {
        self.0.lock().unwrap().contains_key(host)
    }

    pub(crate) fn contains(&self, host: &str, cert: &CertificateDer<'_>) -> bool {
        self.0
            .lock()
            .unwrap()
            .get(host)
            .is_some_and(|certs| certs.contains(cert))
    }

    pub(crate) fn config(
        &self,
        host: &str,
        attempt: Option<Attempt>,
    ) -> anyhow::Result<ClientConfig> {
        let (provider, platform) = platform_verifier()?;
        Ok(ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Verifier {
                trust: self.clone(),
                host: host.into(),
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
pub(crate) struct Attempt {
    pub(crate) confirmation: Option<String>,
    pub(crate) observed: Arc<Mutex<Option<CertificateDer<'static>>>>,
}

#[derive(Debug)]
struct Verifier {
    trust: Trust,
    host: String,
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
        if self.trust.contains(&self.host, cert) {
            return Ok(checked);
        }
        if let Some(attempt) = &self.attempt {
            *attempt.observed.lock().unwrap() = Some(cert.clone().into_owned());
            if attempt.confirmation.as_deref() == Some(fingerprint(cert).as_str()) {
                return Ok(checked);
            }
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
        assert!(trust.config("example.com", None).is_ok());
        assert!(trust.config("127.0.0.1", Some(Attempt::default())).is_ok());
        let (_, first) = platform_verifier().unwrap();
        let (_, second) = platform_verifier().unwrap();
        assert!(Arc::ptr_eq(&first, &second));
    }
}

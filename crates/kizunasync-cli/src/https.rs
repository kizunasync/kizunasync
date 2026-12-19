//! The TLS configuration of every HTTPS client: aws-lc-rs and the Mozilla roots compiled into the
//! binary. It leaves out the database CA that the direct Postgres connection adds.

use std::sync::Arc;

use crate::error::{Error, Result};

/// The configuration a `reqwest` builder takes as its preconfigured TLS backend.
///
/// # Errors
/// [`Error::Transport`] when rustls refuses the protocol versions.
pub(crate) fn https_config() -> Result<rustls::ClientConfig> {
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let mut config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|cause| Error::Transport(format!("could not configure TLS: {cause}")))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];

    Ok(config)
}

//! The TLS configuration of every client: ring and the Mozilla roots compiled into the binary.

use std::sync::Arc;

use crate::HttpError;

/// The configuration a `reqwest` builder takes as its preconfigured TLS backend.
///
/// # Errors
/// [`HttpError::Transport`] when rustls refuses the protocol versions.
pub(crate) fn tls_config() -> Result<rustls::ClientConfig, HttpError> {
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    #[expect(
        deprecated,
        reason = "the Mozilla-roots client uses ring, which phone builds link without aws-lc; it has no post-quantum key exchange"
    )]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|cause| HttpError::Transport(format!("could not configure TLS: {cause}")))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];

    Ok(config)
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::{HttpMethod, HttpRequest, HttpTransport, ReqwestTransport};
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer};
    use std::net::{TcpListener, TcpStream};

    const CERTIFICATE: &[u8] = include_bytes!("../tests/fixtures/self-signed-localhost.cert.pem");
    const PRIVATE_KEY: &[u8] = include_bytes!("../tests/fixtures/self-signed-localhost.key.pem");

    /// Answers one handshake with the self-signed certificate and reports how it ended.
    fn handshake(mut stream: TcpStream) -> std::io::Result<()> {
        #[expect(
            deprecated,
            reason = "the test server needs one provider, and ring is the crate's own"
        )]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from_pem_slice(CERTIFICATE).unwrap()],
                PrivateKeyDer::from_pem_slice(PRIVATE_KEY).unwrap(),
            )
            .unwrap();
        let mut connection = rustls::ServerConnection::new(Arc::new(config)).unwrap();

        while connection.is_handshaking() {
            connection.complete_io(&mut stream)?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn a_client_refuses_a_self_signed_server_and_installs_no_process_provider() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || handshake(listener.accept().unwrap().0));

        let result = ReqwestTransport::new()
            .unwrap()
            .execute(HttpRequest {
                method: HttpMethod::Get,
                url: format!("https://{address}/"),
                headers: Vec::new(),
                body: Vec::new(),
                timeout: None,
            })
            .await;

        assert!(matches!(result, Err(HttpError::Transport(_))), "{result:?}");
        let refusal = server
            .join()
            .unwrap()
            .expect_err("the client must end the handshake");
        assert!(refusal.to_string().contains("UnknownCA"), "{refusal}");
        assert!(rustls::crypto::CryptoProvider::get_default().is_none());
    }
}

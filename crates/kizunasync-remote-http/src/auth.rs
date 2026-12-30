//! Shared Supabase HTTP session and header rules for RPC and Storage/TUS.
//!
//! One decision: `apikey` is the publishable key, `Authorization` is the user
//! JWT, and a missing JWT is `AUTH_SESSION_MISSING`. Both adapters must not
//! invent a second copy of that rule.

use std::sync::Mutex;

/// Catalog code for a call that left without a user JWT.
pub(crate) const AUTH_SESSION_MISSING: &str = "AUTH_SESSION_MISSING";

/// The signed-in user's JWT, replaced in place when the host refreshes.
pub(crate) struct AccessToken(Mutex<Option<String>>);

impl AccessToken {
    pub(crate) fn new(token: Option<String>) -> Self {
        Self(Mutex::new(token.filter(|value| !value.is_empty())))
    }

    /// The current JWT, or `None` when the slot is empty.
    pub(crate) fn get(&self) -> Option<String> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
            .filter(|token| !token.is_empty())
    }

    pub(crate) fn set(&self, token: Option<String>) {
        *self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            token.filter(|value| !value.is_empty());
    }
}

/// `AUTH_SESSION_MISSING: …` with the adapter's "when" clause.
pub(crate) fn missing_session(when: &str) -> String {
    format!("{AUTH_SESSION_MISSING}: no authenticated session, {when}")
}

/// `Authorization: Bearer` plus `apikey` when a publishable key is present.
pub(crate) fn supabase_http_headers(
    bearer: &str,
    publishable_key: Option<&str>,
) -> Vec<(String, String)> {
    let mut headers = vec![("Authorization".into(), format!("Bearer {bearer}"))];
    if let Some(key) = publishable_key.filter(|key| !key.is_empty()) {
        headers.push(("apikey".into(), key.to_owned()));
    }
    headers
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use crate::rpc::{HttpProtocolRemote, RemoteConfig};
    use crate::transport::{FakeTransport, HttpMethod, HttpRequest, HttpResponse, json_response};
    use crate::tus::{TusConfig, TusTransfer};
    use kizunasync_engine::{EngineError, ProtocolRemote};
    use kizunasync_protocol::{PullRequest, PushBatch, PushRequest};
    use kizunasync_transfer::{ConfirmMeta, ObjectTarget, Transfer, TransferError, UploadTarget};
    use proptest::prelude::{Just, Strategy, any, prop_oneof};
    use std::path::Path;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    const PROJECT: &str = "https://abc.supabase.co";
    const SESSION: &str = "https://abc.storage.supabase.co/upload/resumable/upload-1";

    #[derive(Debug, Clone, Copy)]
    enum Operation {
        Pull,
        Push,
        SingleShot,
        NewSession,
        ResumedSession,
        Confirm,
        Metadata,
        Download { signed: bool },
        Remove,
    }

    #[derive(Debug, Clone)]
    enum Step {
        SetToken(Option<String>),
        Run(Operation),
    }

    #[derive(Debug)]
    enum Failure {
        Rpc(EngineError),
        Storage(TransferError),
    }

    fn secret() -> impl Strategy<Value = String> {
        "[A-Za-z0-9._-]{8,40}"
    }

    /// Every operation before a token, with one, after it is cleared, and with the
    /// next one.
    fn tour() -> Vec<Step> {
        let every = [
            Operation::Pull,
            Operation::Push,
            Operation::SingleShot,
            Operation::NewSession,
            Operation::ResumedSession,
            Operation::Confirm,
            Operation::Metadata,
            Operation::Download { signed: true },
            Operation::Download { signed: false },
            Operation::Remove,
        ]
        .map(Step::Run);
        let mut steps = every.to_vec();
        for token in [Some("first-token"), None, Some("second-token"), Some("")] {
            steps.push(Step::SetToken(token.map(str::to_owned)));
            steps.extend(every.clone());
        }
        steps
    }

    fn steps() -> impl Strategy<Value = Vec<Step>> {
        let operation = prop_oneof![
            Just(Operation::Pull),
            Just(Operation::Push),
            Just(Operation::SingleShot),
            Just(Operation::NewSession),
            Just(Operation::ResumedSession),
            Just(Operation::Confirm),
            Just(Operation::Metadata),
            any::<bool>().prop_map(|signed| Operation::Download { signed }),
            Just(Operation::Remove),
        ];
        let step = prop_oneof![
            1 => Just(Step::SetToken(None)),
            1 => Just(Step::SetToken(Some(String::new()))),
            3 => secret().prop_map(|token| Step::SetToken(Some(token))),
            10 => operation.prop_map(Step::Run),
        ];
        prop_oneof![
            1 => Just(tour()),
            3 => proptest::collection::vec(step, 1..=12),
        ]
    }

    /// The success shape of each route.
    fn accept(request: &HttpRequest, signed: bool) -> HttpResponse {
        let empty = |status, headers| HttpResponse {
            status,
            headers,
            body: Vec::new(),
        };
        let url = request.url.as_str();
        match request.method {
            HttpMethod::Head => empty(
                200,
                vec![
                    ("Upload-Offset".into(), "2".into()),
                    ("Upload-Length".into(), "4".into()),
                    (
                        "Upload-Metadata".into(),
                        "bucketName bWVkaWE=,objectName dTEvcDEuYmlu".into(),
                    ),
                ],
            ),
            HttpMethod::Patch => {
                let offset: usize = request.header("Upload-Offset").unwrap().parse().unwrap();
                let next = (offset + request.body.len()).to_string();
                empty(204, vec![("Upload-Offset".into(), next)])
            }
            HttpMethod::Post if url.ends_with("/upload/resumable") => {
                empty(201, vec![("Location".into(), SESSION.into())])
            }
            HttpMethod::Post if url.ends_with("/rpc/pull") => json_response(
                200,
                r#"{"cursor":"1","has_more":false,"rows":[],"tombstones":[]}"#,
            ),
            HttpMethod::Post if url.ends_with("/rpc/push") => {
                json_response(200, r#"{"verdicts":[]}"#)
            }
            HttpMethod::Post if url.ends_with("/rpc/attachment_metadata") => {
                json_response(200, "[]")
            }
            HttpMethod::Post if url.contains("/object/sign/") && signed => json_response(
                200,
                r#"{"signedURL":"/object/sign/media/u1/p1.bin?token=signed"}"#,
            ),
            HttpMethod::Post if url.contains("/object/sign/") => {
                json_response(200, r#"{"signedURL":""}"#)
            }
            HttpMethod::Get | HttpMethod::Post | HttpMethod::Delete => json_response(200, "null"),
        }
    }

    async fn run_rpc(remote: &HttpProtocolRemote, operation: Operation) -> Result<(), EngineError> {
        if matches!(operation, Operation::Pull) {
            let request = PullRequest {
                client_id: None,
                schema_version: 1,
                cursor: "0".into(),
                limit: None,
                buckets: Vec::new(),
            };
            return remote.pull(request).await.map(|_| ());
        }
        let request = PushRequest {
            client_id: None,
            schema_version: 1,
            batch: PushBatch {
                atomic: false,
                mutations: Vec::new(),
            },
            last_mutation_id: None,
        };
        remote.push(request).await.map(|_| ())
    }

    async fn run_storage(
        transfer: &TusTransfer,
        operation: Operation,
        directory: &Path,
    ) -> Result<(), TransferError> {
        let upload = UploadTarget {
            bucket: "media".into(),
            path: "u1/p1.bin".into(),
            content_type: "image/png".into(),
        };
        let object = ObjectTarget {
            bucket: upload.bucket.clone(),
            path: upload.path.clone(),
        };
        match operation {
            Operation::SingleShot => transfer.upload_single_shot(&upload, b"data").await,
            Operation::NewSession => {
                let url = transfer.create_session(&upload, 4).await?;
                transfer
                    .upload_resumable(&upload, b"data", &url, Some(0))
                    .await
            }
            Operation::ResumedSession => {
                transfer
                    .upload_resumable(&upload, b"data", SESSION, None)
                    .await
            }
            Operation::Confirm => {
                let meta = ConfirmMeta {
                    sha256: "abc".into(),
                    size: 4,
                    content_type: "image/png".into(),
                };
                transfer.confirm(&object, &meta, "items").await
            }
            Operation::Metadata => transfer.metadata(&object).await.map(|_| ()),
            Operation::Download { .. } => {
                let file = directory.join("object");
                transfer
                    .download(&object, file.to_str().unwrap(), None)
                    .await
            }
            Operation::Remove => transfer.remove(&object).await,
            Operation::Pull | Operation::Push => unreachable!("an RPC operation"),
        }
    }

    fn header_values<'a>(request: &'a HttpRequest, name: &str) -> Vec<&'a str> {
        request
            .headers
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
            .collect()
    }

    fn check_credentials(request: &HttpRequest, token: &str, key: &str) {
        let authorization = header_values(request, "Authorization");
        let apikey = header_values(request, "apikey");
        if request.method == HttpMethod::Get && request.url.contains("?token=") {
            assert!(authorization.is_empty(), "{request:?}");
            assert!(apikey.is_empty(), "{request:?}");
            return;
        }
        assert_eq!(authorization, [format!("Bearer {token}")], "{request:?}");
        assert_eq!(apikey, [key], "{request:?}");
        assert!(!authorization[0].contains(key), "{request:?}");
    }

    fn check_missing_session(settled: Result<(), Failure>) {
        match settled {
            Err(Failure::Rpc(error)) => {
                assert!(error.is_budget_exempt(), "{error}");
                assert!(
                    matches!(&error, EngineError::Remote { code: Some(code), .. }
                        if code == "AUTH_SESSION_MISSING"),
                    "{error}"
                );
            }
            Err(Failure::Storage(error)) => assert_eq!(error, TransferError::Unauthorized),
            Ok(()) => panic!("an operation without a session succeeded"),
        }
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(64))]

        #[test]
        fn requests_carry_the_current_user_token_and_the_apikey_or_never_leave(
            key in secret(),
            steps in steps(),
        ) {
            let signed = Arc::new(AtomicBool::new(false));
            let answering = Arc::clone(&signed);
            let transport = Arc::new(FakeTransport::new(move |request| {
                Ok(accept(request, answering.load(Ordering::SeqCst)))
            }));
            let remote = HttpProtocolRemote::with_transport(
                RemoteConfig::new(PROJECT, key.clone()),
                transport.clone(),
            );
            let transfer = TusTransfer::with_transport(
                TusConfig::new(PROJECT, "").with_publishable_key(key.clone()),
                transport.clone(),
            );
            let runtime = tokio::runtime::Builder::new_current_thread().build()?;
            let directory = tempfile::tempdir()?;
            let mut token: Option<String> = None;

            for step in steps {
                let operation = match step {
                    Step::SetToken(next) => {
                        proptest::prop_assume!(next.as_ref() != Some(&key));
                        remote.set_access_token(next.clone());
                        transfer.set_access_token(next.clone());
                        token = next.filter(|value| !value.is_empty());
                        continue;
                    }
                    Step::Run(operation) => operation,
                };
                signed.store(matches!(operation, Operation::Download { signed: true }), Ordering::SeqCst);
                let before = transport.requests().len();

                let settled = runtime.block_on(async {
                    match operation {
                        Operation::Pull | Operation::Push => {
                            run_rpc(&remote, operation).await.map_err(Failure::Rpc)
                        }
                        _ => run_storage(&transfer, operation, directory.path())
                            .await
                            .map_err(Failure::Storage),
                    }
                });

                let sent = transport.requests().split_off(before);
                let Some(token) = token.as_deref() else {
                    proptest::prop_assert!(sent.is_empty(), "{operation:?} {sent:?}");
                    check_missing_session(settled);
                    continue;
                };
                proptest::prop_assert!(settled.is_ok(), "{operation:?} {settled:?}");
                proptest::prop_assert!(!sent.is_empty(), "{operation:?}");
                for request in &sent {
                    check_credentials(request, token, &key);
                }
            }
        }
    }
}

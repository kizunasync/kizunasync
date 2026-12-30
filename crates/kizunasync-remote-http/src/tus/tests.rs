use super::*;
use crate::transport::{DEFAULT_BYTES_TIMEOUT, FakeTransport, HttpResponse, json_response};
use kizunasync_transfer::{sha256_file, upload_with_policy};
use proptest::prelude::{Just, Strategy, any, prop_oneof};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Mutex;

const UPLOAD_URL: &str = "https://abc.storage.supabase.co/upload/resumable/upload-1";
const TARGET_METADATA: &str = "bucketName bWVkaWE=,objectName dTEvcDEuYmlu";

fn target() -> UploadTarget {
    UploadTarget {
        bucket: "media".into(),
        path: "u1/p1.bin".into(),
        content_type: "application/octet-stream".into(),
    }
}

fn config() -> TusConfig {
    TusConfig::new("https://abc.supabase.co", "tok").with_single_shot_max_bytes(16)
}

fn empty(status: u16, headers: Vec<(String, String)>) -> HttpResponse {
    HttpResponse {
        status,
        headers,
        body: Vec::new(),
    }
}

/// A TUS server that accepts a session, tracks the offset, and optionally
/// dies once at a given offset (the mid-flight kill).
struct FakeTusServer {
    received: Mutex<Vec<u8>>,
    die_at: Mutex<Option<u64>>,
    /// The `Upload-Length` the session was created with, which every HEAD
    /// reports back.
    length: Mutex<Option<u64>>,
}

impl FakeTusServer {
    fn new(die_at: Option<u64>) -> Arc<Self> {
        Arc::new(Self {
            received: Mutex::new(Vec::new()),
            die_at: Mutex::new(die_at),
            length: Mutex::new(None),
        })
    }

    fn offset(&self) -> u64 {
        self.received
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .len() as u64
    }

    fn handle(&self, request: &HttpRequest) -> HttpResponse {
        match request.method {
            HttpMethod::Post => {
                *self.length.lock().unwrap() = request
                    .header("Upload-Length")
                    .and_then(|value| value.parse().ok());
                empty(201, vec![("Location".into(), UPLOAD_URL.into())])
            }
            HttpMethod::Head => {
                let mut headers = vec![("Upload-Offset".into(), self.offset().to_string())];
                if let Some(length) = *self.length.lock().unwrap() {
                    headers.push(("Upload-Length".into(), length.to_string()));
                    headers.push(("Upload-Metadata".into(), TARGET_METADATA.to_owned()));
                }
                empty(200, headers)
            }
            HttpMethod::Patch => {
                let start = request
                    .header("Upload-Offset")
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(0);
                if start != self.offset() {
                    return empty(409, Vec::new());
                }
                let mut die_at = self
                    .die_at
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Some(at) = *die_at
                    && start + request.body.len() as u64 > at
                    && at >= start
                {
                    let accepted = usize::try_from(at - start).unwrap_or(0);
                    self.received
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .extend_from_slice(&request.body[..accepted]);
                    *die_at = None;
                    return empty(500, Vec::new());
                }
                drop(die_at);
                self.received
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .extend_from_slice(&request.body);
                empty(
                    204,
                    vec![("Upload-Offset".into(), self.offset().to_string())],
                )
            }
            HttpMethod::Get | HttpMethod::Delete => empty(405, Vec::new()),
        }
    }
}

/// One upload as the engine drives it, keeping no session URL.
async fn send(
    transfer: &TusTransfer,
    target: &UploadTarget,
    bytes: &[u8],
    session: Option<&str>,
) -> Result<(), TransferError> {
    upload_with_policy(transfer, target, bytes, session.map(str::to_string), |_| {
        Ok(())
    })
    .await
}

/// The headers a HEAD on a live session answers with.
fn session_head(offset: u64, length: u64) -> Vec<(String, String)> {
    vec![
        ("Upload-Metadata".into(), TARGET_METADATA.into()),
        ("Upload-Offset".into(), offset.to_string()),
        ("Upload-Length".into(), length.to_string()),
    ]
}

fn transfer_against(server: &Arc<FakeTusServer>) -> (TusTransfer, Arc<FakeTransport>) {
    let handler_server = Arc::clone(server);
    let transport = Arc::new(FakeTransport::new(move |request| {
        Ok(handler_server.handle(request))
    }));
    (
        TusTransfer::with_transport(config(), transport.clone()),
        transport,
    )
}

#[test]
fn endpoint_derivation_matches_the_typescript_client() {
    assert_eq!(
        tus_endpoint_from_supabase_url("https://abc.supabase.co"),
        "https://abc.storage.supabase.co/storage/v1/upload/resumable"
    );
    assert_eq!(
        tus_endpoint_from_supabase_url("https://abc.supabase.co/"),
        "https://abc.storage.supabase.co/storage/v1/upload/resumable"
    );
    assert_eq!(
        tus_endpoint_from_supabase_url("https://db.example.com"),
        "https://db.example.com/storage/v1/upload/resumable"
    );
}

#[test]
fn tus_location_must_share_the_endpoint_origin() {
    let endpoint = "https://abc.storage.supabase.co/storage/v1/upload/resumable";
    assert_eq!(
        resolve_tus_location(endpoint, "/upload/resumable/relative-1").unwrap(),
        "https://abc.storage.supabase.co/upload/resumable/relative-1"
    );
    assert_eq!(
        resolve_tus_location(
            endpoint,
            "https://abc.storage.supabase.co/upload/resumable/upload-1"
        )
        .unwrap(),
        "https://abc.storage.supabase.co/upload/resumable/upload-1"
    );
    let err = resolve_tus_location(endpoint, "https://evil.example/steal").unwrap_err();
    assert_eq!(err, TransferError::OriginMismatch);
}

proptest::proptest! {
    #[test]
    fn location_stays_on_the_upload_origin(project in "[a-z]{1,10}", path in "[a-z0-9]{1,32}", port in 1024u16..=65535) {
        let origin = format!("https://{project}.example");
        let endpoint = format!("{origin}/upload/resumable");
        for location in [format!("/{path}"), path.clone(), format!("{origin}:443/{path}")] {
            proptest::prop_assert_eq!(resolve_tus_location(&endpoint, &location)?, format!("{origin}/{path}"));
        }
        for location in [
            format!("http://{project}.example/{path}"),
            format!("{origin}:{port}/{path}"),
            format!("//other.{project}.example/{path}"),
        ] {
            proptest::prop_assert_eq!(resolve_tus_location(&endpoint, &location), Err(TransferError::OriginMismatch));
        }
    }

    #[test]
    fn storage_keys_preserve_segment_boundaries(
        parts in proptest::collection::vec("[a-zA-Z0-9 ._~%#?+é日-]{1,12}", 1..6)
    ) {
        let key = parts.join("/");
        let encoded = encode_object_path(&key);
        proptest::prop_assert_eq!(encoded.split('/').count(), parts.len());
        for (segment, source) in encoded.split('/').zip(&parts) {
            let mut decoded = Vec::new();
            let mut bytes = segment.bytes();
            while let Some(b) = bytes.next() {
                if b == b'%' {
                    let pair: Vec<_> = bytes.by_ref().take(2).collect();
                    proptest::prop_assert_eq!(pair.len(), 2);
                    decoded.push(u8::from_str_radix(std::str::from_utf8(&pair)?, 16)?);
                } else {
                    proptest::prop_assert!(b.is_ascii_alphanumeric() || b"-._~".contains(&b));
                    decoded.push(b);
                }
            }
            proptest::prop_assert_eq!(decoded.as_slice(), source.as_bytes());
        }
    }

    #[test]
    fn head_never_guesses_the_resume_position(length in 1u64..u64::MAX, offset in proptest::num::u64::ANY) {
        let probe = |value: Option<String>| {
            let mut headers = vec![("Upload-Length".to_owned(), length.to_string())];
            if let Some(s) = value {
                headers.push(("Upload-Offset".to_owned(), s));
            }
            TusTransfer::head_outcome(&empty(200, headers), length)
        };
        let valid = offset.min(length);
        proptest::prop_assert_eq!(probe(Some(valid.to_string())), Ok(valid));
        for invalid in [None, Some(format!("x{offset}")), Some((length+1).to_string())] {
            let refused = matches!(probe(invalid), Err(TransferError::Protocol { .. }));
            proptest::prop_assert!(refused);
        }
    }
}

#[test]
fn slice_rejects_a_range_past_the_end_of_the_bytes() {
    let bytes = [0_u8; 10];
    let error = slice(&bytes, 5, 11).expect_err("11 is past the end of a 10-byte slice");
    assert!(
        matches!(&error, TransferError::Failed(message) if message.contains("5..11")),
        "{error}"
    );
}

#[tokio::test]
async fn a_small_payload_goes_single_shot() {
    let server = FakeTusServer::new(None);
    let (transfer, transport) = transfer_against(&server);

    send(&transfer, &target(), b"small", None)
        .await
        .expect("single shot");

    let requests = transport.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        requests[0].url,
        "https://abc.supabase.co/storage/v1/object/media/u1/p1.bin"
    );
    assert_eq!(requests[0].header("x-upsert"), Some("true"));
    assert_eq!(requests[0].body, b"small");
}

#[tokio::test]
async fn creation_sends_the_documented_tus_headers() {
    let server = FakeTusServer::new(None);
    let (transfer, transport) = transfer_against(&server);
    let bytes = vec![7_u8; 64];

    send(&transfer, &target(), &bytes, None)
        .await
        .expect("upload");

    let requests = transport.requests();

    let create = &requests[0];
    assert_eq!(create.method, HttpMethod::Post);
    assert_eq!(
        create.url,
        "https://abc.storage.supabase.co/storage/v1/upload/resumable"
    );
    assert_eq!(create.header("Tus-Resumable"), Some("1.0.0"));
    assert_eq!(create.header("Upload-Length"), Some("64"));
    assert_eq!(create.header("Content-Type"), Some(OFFSET_CONTENT_TYPE));
    assert_eq!(create.header("x-upsert"), Some("true"));
    assert_eq!(
        create.header("Upload-Metadata"),
        Some(
            "bucketName bWVkaWE=,objectName dTEvcDEuYmlu,\
             contentType YXBwbGljYXRpb24vb2N0ZXQtc3RyZWFt,cacheControl MzYwMA=="
        )
    );

    let patch = &requests[1];
    assert_eq!(patch.method, HttpMethod::Patch);
    assert_eq!(patch.url, UPLOAD_URL);
    assert_eq!(patch.header("Upload-Offset"), Some("0"));
    assert_eq!(patch.header("Content-Type"), Some(OFFSET_CONTENT_TYPE));
    assert_eq!(patch.header("Content-Length"), Some("64"));
    assert_eq!(patch.header("x-upsert"), Some("true"));
    assert_eq!(server.offset(), 64);
}

#[tokio::test]
async fn create_only_uploads_never_send_an_overwrite_header() {
    let server = FakeTusServer::new(None);
    let (_, transport) = transfer_against(&server);
    let mut cfg = config();
    cfg.upsert = false;
    let transfer = TusTransfer::with_transport(cfg, transport.clone());

    send(&transfer, &target(), &[1; 64], None)
        .await
        .expect("upload");
    let requests = transport.requests();
    assert_eq!(requests.len(), 2);
    assert!(requests.iter().all(|r| r.header("x-upsert").is_none()));
}

#[tokio::test]
async fn a_mid_chunk_kill_resumes_from_the_server_offset() {
    let server = FakeTusServer::new(Some(40));
    let (transfer, transport) = transfer_against(&server);
    let bytes: Vec<u8> = (0..100_u32)
        .map(|i| u8::try_from(i % 251).unwrap())
        .collect();

    let failure = send(&transfer, &target(), &bytes, None)
        .await
        .expect_err("the server dies mid-chunk");
    assert!(
        matches!(&failure, TransferError::Http { status: 500, .. }),
        "{failure}"
    );
    assert_eq!(server.offset(), 40);

    // A fresh attempt reuses the session URL and continues from 40.
    send(&transfer, &target(), &bytes, Some(UPLOAD_URL))
        .await
        .expect("resume");

    assert_eq!(
        server.received.lock().unwrap().as_slice(),
        bytes.as_slice(),
        "the resumed upload must not duplicate or skip bytes"
    );

    let resume = transport.requests();

    let head = resume.iter().find(|r| r.method == HttpMethod::Head);
    assert!(head.is_some(), "resume must HEAD the session URL first");
    // Exactly one session was ever created.
    assert_eq!(
        resume
            .iter()
            .filter(|r| r.method == HttpMethod::Post)
            .count(),
        1
    );
    let last_patch = resume
        .iter()
        .rfind(|r| r.method == HttpMethod::Patch)
        .expect("a resumed PATCH");
    assert_eq!(last_patch.header("Upload-Offset"), Some("40"));
    assert_eq!(last_patch.header("x-upsert"), Some("true"));
}

/// A status the server chose to answer with is a refusal the caller can read,
/// carried as the status itself rather than as prose to parse.
#[tokio::test]
async fn an_http_status_failure_mid_patch_carries_the_status() {
    let transport = Arc::new(FakeTransport::new(|request| {
        Ok(match request.method {
            HttpMethod::Head => empty(200, session_head(40, 100)),
            HttpMethod::Get | HttpMethod::Post | HttpMethod::Patch | HttpMethod::Delete => {
                empty(400, Vec::new())
            }
        })
    }));
    let transfer = TusTransfer::with_transport(config(), transport);

    let error = send(&transfer, &target(), &[1_u8; 100], Some(UPLOAD_URL))
        .await
        .expect_err("a 400 is the server refusing the chunk");

    assert!(
        matches!(&error, TransferError::Http { status: 400, .. }),
        "{error}"
    );
}

/// The re-HEAD a 409 triggers must not hand the PATCH loop an offset past the
/// object's own length: that would ask the next chunk to start beyond `total`.
#[tokio::test]
async fn patch_all_rejects_a_server_offset_beyond_the_total() {
    let heads = Arc::new(Mutex::new(0_u32));
    let handler_heads = Arc::clone(&heads);
    let transport = Arc::new(FakeTransport::new(move |request| {
        Ok(match request.method {
            HttpMethod::Head => {
                let mut count = handler_heads.lock().unwrap();
                *count += 1;
                if *count == 1 {
                    // The upload_resumable entry HEAD: a valid, in-range offset.
                    empty(200, session_head(0, 100))
                } else {
                    // The 409's re-HEAD: past the 100-byte object.
                    empty(200, session_head(150, 100))
                }
            }
            HttpMethod::Patch => empty(409, Vec::new()),
            HttpMethod::Get | HttpMethod::Post | HttpMethod::Delete => empty(405, Vec::new()),
        })
    }));
    let transfer = TusTransfer::with_transport(config(), transport);

    let error = send(&transfer, &target(), &[1_u8; 100], Some(UPLOAD_URL))
        .await
        .expect_err("a HEAD offset past the object's length breaks the protocol");

    assert!(
        matches!(&error, TransferError::Protocol { detail }
            if detail.contains("150") && detail.contains("100")),
        "{error}"
    );
}

#[tokio::test]
async fn an_expired_session_restarts_from_zero() {
    let created = Arc::new(Mutex::new(0_usize));
    let handler_created = Arc::clone(&created);
    let transport = Arc::new(FakeTransport::new(move |request| {
        Ok(match request.method {
            HttpMethod::Head => empty(410, Vec::new()),
            HttpMethod::Post => {
                *handler_created
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) += 1;
                empty(201, vec![("Location".into(), UPLOAD_URL.into())])
            }
            HttpMethod::Get | HttpMethod::Patch | HttpMethod::Delete => {
                empty(204, vec![("Upload-Offset".into(), "50".into())])
            }
        })
    }));
    let transfer = TusTransfer::with_transport(config(), transport.clone());

    send(
        &transfer,
        &target(),
        &[1_u8; 50],
        Some("https://abc.storage.supabase.co/upload/resumable/dead-session"),
    )
    .await
    .expect("upload");

    assert_eq!(*created.lock().unwrap(), 1);

    let patch = transport
        .requests()
        .into_iter()
        .find(|r| r.method == HttpMethod::Patch)
        .expect("patch");
    assert_eq!(patch.header("Upload-Offset"), Some("0"));
}

#[tokio::test]
async fn a_relative_location_resolves_against_the_endpoint() {
    let transport = Arc::new(FakeTransport::new(|_| {
        Ok(empty(
            201,
            vec![("Location".into(), "/upload/resumable/relative-1".into())],
        ))
    }));
    let transfer = TusTransfer::with_transport(config(), transport);

    let url = transfer
        .create_session(&target(), 20)
        .await
        .expect("create");

    assert_eq!(
        url,
        "https://abc.storage.supabase.co/upload/resumable/relative-1"
    );
}

#[tokio::test]
async fn a_path_relative_location_resolves_against_the_origin_like_the_ts_client() {
    // tus-client.ts: `new URL(location, base.origin)`. A Location with no
    // leading slash must NOT inherit the `/storage/v1/upload/` endpoint path.
    let transport = Arc::new(FakeTransport::new(|_| {
        Ok(empty(
            201,
            vec![("Location".into(), "sessions/relative-2".into())],
        ))
    }));
    let transfer = TusTransfer::with_transport(config(), transport);

    let url = transfer
        .create_session(&target(), 20)
        .await
        .expect("create");

    assert_eq!(url, "https://abc.storage.supabase.co/sessions/relative-2");
}

#[tokio::test]
async fn the_single_shot_path_sends_the_apikey_when_configured() {
    // storage-js sends `apikey` alongside the bearer; without it Kong
    // rejects a user-JWT upload, so parity requires the header.
    let server = FakeTusServer::new(None);
    let handler_server = Arc::clone(&server);
    let transport = Arc::new(FakeTransport::new(move |request| {
        Ok(handler_server.handle(request))
    }));
    let transfer = TusTransfer::with_transport(
        config().with_publishable_key("pub-key-1"),
        transport.clone(),
    );

    send(&transfer, &target(), b"small", None)
        .await
        .expect("single shot");

    let requests = transport.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].header("apikey"), Some("pub-key-1"));
    assert_eq!(requests[0].header("Authorization"), Some("Bearer tok"));
}

fn object_target() -> ObjectTarget {
    ObjectTarget {
        bucket: "media".into(),
        path: "u1/p1.bin".into(),
    }
}

#[tokio::test]
async fn the_creation_token_is_sent_until_a_new_one_replaces_it() {
    let server = FakeTusServer::new(None);
    let (transfer, transport) = transfer_against(&server);

    transfer
        .upload_single_shot(&target(), b"a")
        .await
        .expect("creation token");
    transfer.set_access_token(Some("jwt-2".into()));
    transfer
        .upload_single_shot(&target(), b"b")
        .await
        .expect("replacement token");

    let requests = transport.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].header("Authorization"), Some("Bearer tok"));
    assert_eq!(requests[1].header("Authorization"), Some("Bearer jwt-2"));
}

#[tokio::test]
async fn confirm_posts_the_attachment_confirm_rpc() {
    let transport = Arc::new(FakeTransport::new(|_| {
        Ok(HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: b"{}".to_vec(),
        })
    }));
    let transfer = TusTransfer::with_transport(
        config().with_publishable_key("pub-key-1"),
        transport.clone(),
    );
    transfer
        .confirm(
            &ObjectTarget {
                bucket: "media".into(),
                path: "u1/p1.bin".into(),
            },
            &ConfirmMeta {
                sha256: "abc".into(),
                size: 4,
                content_type: "image/png".into(),
            },
            "items",
        )
        .await
        .expect("confirm");
    let request = &transport.requests()[0];
    assert_eq!(
        request.url,
        "https://abc.supabase.co/rest/v1/rpc/attachment_confirm"
    );
    assert_eq!(request.header("Authorization"), Some("Bearer tok"));
    assert_eq!(request.header("apikey"), Some("pub-key-1"));
    assert_eq!(request.header("Content-Profile"), Some("kizunasync"));
    let body: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
    assert_eq!(
        body,
        serde_json::json!({
            "p_bucket": "media",
            "p_path": "u1/p1.bin",
            "p_sha256": "abc",
            "p_size": 4,
            "p_media_type": "image/png",
            "p_table": "items",
        })
    );
    assert_eq!(request.timeout, None);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetainedVersionCase {
    name: String,
    version_id: Option<String>,
    sha256: Option<String>,
    bytes: Option<String>,
    signed_url: Option<String>,
    sign_status: Option<u16>,
    fetch_status: Option<u16>,
    refusal: Option<serde_json::Value>,
    outcome: String,
    status: Option<u16>,
    requests: usize,
}

#[tokio::test]
async fn retained_version_vectors_never_fall_back_or_replace_bytes_on_failure() {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Vectors {
        bytes: String,
        version_id: String,
        sha256: String,
        cases: Vec<RetainedVersionCase>,
    }
    let vectors: Vectors = serde_json::from_str(include_str!(
        "../../../../packages/protocol/vectors/attachment-version-vectors.json"
    ))
    .expect("shared version vectors");
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("drawing.bin");
    let signed = "/object/sign/media/u1/p1.bin?token=test";
    assert!(!vectors.cases.is_empty());
    for case in vectors.cases {
        let version = case.version_id.as_ref().unwrap_or(&vectors.version_id);
        let digest = case.sha256.as_ref().unwrap_or(&vectors.sha256);
        let refusal = case.refusal.unwrap_or_default().to_string();
        let sign = serde_json::json!({"signedURL": case.signed_url.as_deref().unwrap_or(signed)});
        let bytes = case.bytes.unwrap_or_else(|| vectors.bytes.clone());
        let transport = Arc::new(FakeTransport::new(move |request| {
            Ok(if request.method == HttpMethod::Post {
                match case.sign_status {
                    Some(status) => json_response(status, &refusal),
                    None => json_response(200, &sign.to_string()),
                }
            } else {
                match case.fetch_status {
                    Some(status) => json_response(status, &refusal),
                    None => json_response(200, &bytes),
                }
            })
        }));
        let transfer = TusTransfer::with_transport(config(), transport.clone());
        std::fs::write(&dest, b"pending").unwrap();
        let result = transfer
            .download_version(&object_target(), &dest, version, digest)
            .await;
        let ok = match case.outcome.as_str() {
            "ok" => result.is_ok(),
            "mismatch" => matches!(result, Err(TransferError::HashMismatch { .. })),
            "invalid" => matches!(result, Err(TransferError::Protocol { .. })),
            "http" => {
                matches!(result, Err(TransferError::Http { status, .. }) if Some(status) == case.status)
            }
            _ => false,
        };
        assert!(ok, "{}: {result:?}", case.name);
        let expected = if result.is_ok() {
            &vectors.bytes
        } else {
            "pending"
        };
        assert_eq!(
            std::fs::read_to_string(&dest).unwrap(),
            expected,
            "{}",
            case.name
        );
        let requests = transport.requests();
        assert_eq!(requests.len(), case.requests, "{}", case.name);
        if let Some(sign) = requests.first() {
            assert_eq!(sign.method, HttpMethod::Post);
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&sign.body).unwrap(),
                serde_json::json!({"expiresIn": 60, "versionId": version})
            );
        }
        if let Some(get) = requests.get(1) {
            assert_eq!(get.method, HttpMethod::Get);
            assert_eq!(
                get.url,
                format!("https://abc.supabase.co/storage/v1{signed}")
            );
            assert!(
                get.headers.is_empty(),
                "the signed GET must not send credentials"
            );
        }
    }
}

#[tokio::test]
async fn download_writes_signed_bytes_and_verifies_sha256() {
    let bytes = b"png-bytes";
    let transport = Arc::new(FakeTransport::new(move |request| {
        if request.method == HttpMethod::Post {
            // Storage answers the signed path relative to its own base, which
            // supabase-js builds as `<project>/storage/v1`.
            return Ok(json_response(
                200,
                r#"{"signedURL":"/object/sign/media/u1/p1.bin?token=t0k"}"#,
            ));
        }
        Ok(HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: bytes.to_vec(),
        })
    }));
    let transfer = TusTransfer::with_transport(config(), transport.clone());
    let dir = tempfile::tempdir().expect("temp dir");
    let dest = dir.path().join("p1.bin");
    transfer
        .download(
            &ObjectTarget {
                bucket: "media".into(),
                path: "u1/p1.bin".into(),
            },
            dest.to_str().unwrap(),
            Some(&sha256_hex(bytes)),
        )
        .await
        .expect("download");
    assert_eq!(std::fs::read(&dest).unwrap(), bytes);

    let requests = transport.requests();
    assert_eq!(
        requests[0].url,
        "https://abc.supabase.co/storage/v1/object/sign/media/u1/p1.bin"
    );
    assert_eq!(requests[0].timeout, None);
    let fetch = &requests[1];
    assert_eq!(fetch.method, HttpMethod::Get);
    assert_eq!(
        fetch.url,
        "https://abc.supabase.co/storage/v1/object/sign/media/u1/p1.bin?token=t0k"
    );
    assert_eq!(fetch.timeout, Some(DEFAULT_BYTES_TIMEOUT));
    assert!(
        fetch.headers.is_empty(),
        "the signed URL is the credential; the fetch sends no other"
    );
}

#[tokio::test]
async fn download_refuses_bytes_that_miss_the_expected_sha256() {
    let (transfer, _) = signing_transfer("/object/sign/media/u1/p1.bin?token=t0k", b"tampered");
    let dir = tempfile::tempdir().expect("temp dir");
    let dest = dir.path().join("p1.bin");

    let error = transfer
        .download(
            &object_target(),
            dest.to_str().unwrap(),
            Some(&sha256_hex(b"png-bytes")),
        )
        .await
        .expect_err("the bytes miss the expected hash");

    assert_eq!(
        error,
        TransferError::HashMismatch {
            path: "u1/p1.bin".into()
        }
    );
    assert!(!dest.exists(), "refused bytes must never be written");
}

#[tokio::test]
async fn download_maps_a_404_to_not_yet_available() {
    let transport = Arc::new(FakeTransport::new(|_| Ok(empty(404, Vec::new()))));
    let transfer = TusTransfer::with_transport(config(), transport);
    let dir = tempfile::tempdir().expect("temp dir");
    let dest = dir.path().join("p1.bin");

    let error = transfer
        .download(&object_target(), dest.to_str().unwrap(), None)
        .await
        .expect_err("the object is not on Storage yet");

    assert_eq!(error, TransferError::NotYetAvailable);
    assert!(
        !dest.exists(),
        "a not-yet-available download must not write bytes"
    );
}

/// A transfer whose sign call answers `signed_url` and whose every GET answers
/// `bytes`.
fn signing_transfer(signed_url: &str, bytes: &[u8]) -> (TusTransfer, Arc<FakeTransport>) {
    let signed = serde_json::json!({ "signedURL": signed_url }).to_string();
    let bytes = bytes.to_vec();
    let transport = Arc::new(FakeTransport::new(move |request| {
        Ok(if request.method == HttpMethod::Post {
            json_response(200, &signed)
        } else {
            HttpResponse {
                status: 200,
                headers: Vec::new(),
                body: bytes.clone(),
            }
        })
    }));
    (
        TusTransfer::with_transport(config(), transport.clone()),
        transport,
    )
}

/// Storage returns the signed path as it stored the key, unescaped, so every
/// segment is escaped before the path goes on the wire.
#[tokio::test]
async fn a_signed_path_is_percent_encoded_segment_by_segment() {
    let (transfer, transport) =
        signing_transfer("/object/sign/media/user a/p(1)/img.png?token=t0k", b"x");

    transfer
        .fetch_object_bytes(
            &ObjectTarget {
                bucket: "media".into(),
                path: "user a/p(1)/img.png".into(),
            },
            None,
        )
        .await
        .expect("fetch");

    assert_eq!(
        transport.requests()[1].url,
        "https://abc.supabase.co/storage/v1/object/sign/media/user%20a/p%281%29/img.png?token=t0k"
    );
}

#[tokio::test]
async fn an_absolute_signed_url_on_the_project_origin_is_fetched_as_is() {
    let url = "https://abc.supabase.co/storage/v1/object/sign/media/u1/p1.bin?token=t0k";
    let (transfer, transport) = signing_transfer(url, b"x");

    transfer
        .fetch_object_bytes(&object_target(), None)
        .await
        .expect("fetch");

    assert_eq!(transport.requests()[1].url, url);
}

#[tokio::test]
async fn an_absolute_signed_url_off_the_project_origin_is_refused() {
    for url in [
        "https://evil.example/storage/v1/object/sign/media/u1/p1.bin?token=t0k",
        "http://abc.supabase.co/storage/v1/object/sign/media/u1/p1.bin?token=t0k",
    ] {
        let (transfer, transport) = signing_transfer(url, b"x");

        let error = transfer
            .fetch_object_bytes(&object_target(), None)
            .await
            .expect_err("a signed URL off the project origin");

        assert_eq!(error, TransferError::OriginMismatch, "{url}");
        assert_eq!(transport.requests().len(), 1, "{url} must never be fetched");
    }
}

#[tokio::test]
async fn metadata_reads_the_attachment_metadata_rpc() {
    let transport = Arc::new(FakeTransport::new(|_| {
        Ok(json_response(
            200,
            r#"[{"sha256":"abc","size":4,"media_type":"image/png","created_at":null,"updated_at":null}]"#,
        ))
    }));
    let transfer = TusTransfer::with_transport(
        config().with_publishable_key("pub-key-1"),
        transport.clone(),
    );

    let metadata = transfer.metadata(&object_target()).await.expect("metadata");

    assert_eq!(
        metadata,
        Some(ObjectMetadata {
            sha256: "abc".into(),
            media_type: Some("image/png".into()),
        })
    );
    let request = &transport.requests()[0];
    assert_eq!(request.method, HttpMethod::Post);
    assert_eq!(
        request.url,
        "https://abc.supabase.co/rest/v1/rpc/attachment_metadata"
    );
    assert_eq!(request.header("Authorization"), Some("Bearer tok"));
    assert_eq!(request.header("apikey"), Some("pub-key-1"));
    assert_eq!(request.header("Content-Profile"), Some("kizunasync"));
    let body: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
    assert_eq!(
        body,
        serde_json::json!({ "p_bucket_id": "media", "p_object_path": "u1/p1.bin" })
    );
}

#[tokio::test]
async fn metadata_answers_none_when_the_rpc_returns_no_row() {
    let transport = Arc::new(FakeTransport::new(|_| Ok(json_response(200, "[]"))));
    let transfer = TusTransfer::with_transport(config(), transport);

    assert_eq!(
        transfer.metadata(&object_target()).await.expect("metadata"),
        None
    );
}

#[tokio::test]
async fn removable_reads_the_answer_of_the_attachment_removable_rpc() {
    for (answer, expected) in [("true", Removal::Allowed), ("false", Removal::Kept)] {
        let transport = Arc::new(FakeTransport::new(move |_| Ok(json_response(200, answer))));
        let transfer = TusTransfer::with_transport(
            config().with_publishable_key("pub-key-1"),
            transport.clone(),
        );

        let removal = transfer
            .removable(&object_target())
            .await
            .expect("removable");

        assert_eq!(removal, expected, "{answer}");
        let request = &transport.requests()[0];
        assert_eq!(request.method, HttpMethod::Post);
        assert_eq!(
            request.url,
            "https://abc.supabase.co/rest/v1/rpc/attachment_removable"
        );
        assert_eq!(request.header("Authorization"), Some("Bearer tok"));
        assert_eq!(request.header("apikey"), Some("pub-key-1"));
        assert_eq!(request.header("Content-Profile"), Some("kizunasync"));
        let body: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "p_bucket": "media", "p_path": "u1/p1.bin" })
        );
    }
}

#[tokio::test]
async fn a_project_without_the_removable_function_answers_unknown() {
    for (status, code) in [(404, "PGRST202"), (404, "42883")] {
        let transport = Arc::new(FakeTransport::new(move |_| {
            Ok(json_response(status, &format!(r#"{{"code":"{code}"}}"#)))
        }));
        let transfer = TusTransfer::with_transport(config(), transport);

        assert_eq!(
            transfer.removable(&object_target()).await,
            Ok(Removal::Unknown),
            "{code}"
        );
    }
}

#[tokio::test]
async fn a_refused_or_unreadable_removable_answer_is_an_error() {
    for (status, body) in [
        (401, r#"{"code":"PGRST301"}"#),
        (403, r#"{"code":"42501"}"#),
        (404, "not json"),
        (503, ""),
    ] {
        let transport = Arc::new(FakeTransport::new(move |_| Ok(json_response(status, body))));
        let transfer = TusTransfer::with_transport(config(), transport);

        let error = transfer.removable(&object_target()).await.expect_err(body);

        assert_eq!(error.status(), Some(status), "{body}");
    }
    for body in ["null", "\"true\"", "[true]"] {
        let transport = Arc::new(FakeTransport::new(move |_| Ok(json_response(200, body))));
        let transfer = TusTransfer::with_transport(config(), transport);

        assert!(
            matches!(
                transfer.removable(&object_target()).await,
                Err(TransferError::Protocol { .. })
            ),
            "{body}"
        );
    }
}

#[tokio::test]
async fn object_bytes_travel_under_the_bytes_deadline_and_control_requests_do_not() {
    let server = FakeTusServer::new(None);
    let (transfer, transport) = transfer_against(&server);

    transfer
        .upload_single_shot(&target(), b"small")
        .await
        .expect("single shot");
    send(&transfer, &target(), &[5_u8; 64], None)
        .await
        .expect("resumable");

    let requests = transport.requests();
    let single_shot = &requests[0];
    assert_eq!(single_shot.timeout, Some(DEFAULT_BYTES_TIMEOUT));
    for request in &requests[1..] {
        let expected = (request.method == HttpMethod::Patch).then_some(DEFAULT_BYTES_TIMEOUT);
        assert_eq!(request.timeout, expected, "{:?}", request.method);
    }
    assert!(requests.iter().any(|r| r.method == HttpMethod::Patch));
}

#[tokio::test]
async fn a_refused_offset_probe_refuses_the_persisted_session() {
    let transport = Arc::new(FakeTransport::new(|request| {
        Ok(match request.method {
            HttpMethod::Head => json_response(403, r#"{"message":"forbidden"}"#),
            HttpMethod::Get | HttpMethod::Post | HttpMethod::Patch | HttpMethod::Delete => {
                empty(500, Vec::new())
            }
        })
    }));
    let transfer = TusTransfer::with_transport(config(), transport.clone());

    let error = send(&transfer, &target(), &[1_u8; 100], Some(UPLOAD_URL))
        .await
        .expect_err("the host refused the session");

    assert!(
        matches!(&error, TransferError::SessionRefused { status: 403, .. }),
        "{error}"
    );
    let methods: Vec<HttpMethod> = transport.requests().iter().map(|r| r.method).collect();
    assert_eq!(methods, vec![HttpMethod::Head]);
}

#[tokio::test]
async fn a_server_error_on_the_offset_probe_carries_its_status() {
    let transport = Arc::new(FakeTransport::new(|_| Ok(empty(503, Vec::new()))));
    let transfer = TusTransfer::with_transport(config(), transport);

    let error = send(&transfer, &target(), &[1_u8; 100], Some(UPLOAD_URL))
        .await
        .expect_err("the host is down");

    assert!(
        matches!(&error, TransferError::Http { status: 503, .. }),
        "{error}"
    );
}

#[tokio::test]
async fn a_refused_re_probe_after_a_conflict_drops_the_session() {
    let heads = Arc::new(Mutex::new(0_u32));
    let handler_heads = Arc::clone(&heads);
    let transport = Arc::new(FakeTransport::new(move |request| {
        Ok(match request.method {
            HttpMethod::Head => {
                let mut count = handler_heads.lock().unwrap();
                *count += 1;
                if *count == 1 {
                    empty(200, session_head(0, 100))
                } else {
                    empty(403, Vec::new())
                }
            }
            HttpMethod::Patch => empty(409, Vec::new()),
            HttpMethod::Get | HttpMethod::Post | HttpMethod::Delete => empty(405, Vec::new()),
        })
    }));
    let transfer = TusTransfer::with_transport(config(), transport);

    let error = send(&transfer, &target(), &[1_u8; 100], Some(UPLOAD_URL))
        .await
        .expect_err("the re-probe is refused");

    assert!(
        matches!(&error, TransferError::SessionRefused { status: 403, .. }),
        "{error}"
    );
}

#[tokio::test]
async fn a_persisted_session_on_another_origin_is_replaced_by_a_new_one() {
    let server = FakeTusServer::new(None);
    let (transfer, transport) = transfer_against(&server);

    send(
        &transfer,
        &target(),
        &[4_u8; 30],
        Some("https://evil.example/upload/resumable/stolen"),
    )
    .await
    .expect("a new session");

    assert_eq!(server.offset(), 30);
    assert!(
        transport
            .requests()
            .iter()
            .all(|r| !r.url.contains("evil.example")),
        "the foreign session must never be contacted"
    );
}

#[tokio::test]
async fn an_overwrite_cannot_resume_a_session_for_another_key_of_the_same_length() {
    for metadata in [
        None,
        Some("bucketName bWVkaWE=,objectName b3RoZXI="),
        Some("objectName dTEvcDEuYmlu,bucketName b3RoZXI="),
        Some("bucketName bWVkaWE=,objectName dTEvcDEuYmlu,objectName b3RoZXI="),
    ] {
        let transport = Arc::new(FakeTransport::new(move |request| {
            Ok(match request.method {
                HttpMethod::Head => {
                    let mut headers = session_head(8, 8);
                    headers.retain(|(key, _)| key != "Upload-Metadata");
                    if let Some(value) = metadata {
                        headers.push(("Upload-Metadata".into(), value.into()));
                    }
                    empty(200, headers)
                }
                HttpMethod::Post => empty(201, vec![("Location".into(), "/fresh".into())]),
                HttpMethod::Patch => empty(204, vec![("Upload-Offset".into(), "8".into())]),
                _ => empty(405, Vec::new()),
            })
        }));
        let transfer =
            TusTransfer::with_transport(config().with_single_shot_max_bytes(0), transport.clone());
        send(&transfer, &target(), &[1; 8], Some(UPLOAD_URL))
            .await
            .unwrap();
        let requests = transport.requests();
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[2].url, "https://abc.storage.supabase.co/fresh");
        assert_eq!(requests[2].body, [1; 8]);
    }
}

#[tokio::test]
async fn a_request_past_its_deadline_is_a_typed_timeout() {
    let transport = Arc::new(FakeTransport::new(|_| {
        Err(HttpError::Timeout("operation timed out".into()))
    }));
    let transfer = TusTransfer::with_transport(config(), transport);

    let error = transfer
        .confirm(
            &object_target(),
            &ConfirmMeta {
                sha256: "abc".into(),
                size: 4,
                content_type: "image/png".into(),
            },
            "items",
        )
        .await
        .expect_err("the confirm timed out");

    assert!(matches!(&error, TransferError::TimedOut { .. }), "{error}");
}

#[test]
fn a_tus_config_debug_hides_the_token_and_the_key() {
    let config = TusConfig::new("https://abc.supabase.co", "user-jwt-secret")
        .with_publishable_key("publishable-secret");

    let debug = format!("{config:?}");

    assert!(!debug.contains("user-jwt-secret"), "{debug}");
    assert!(!debug.contains("publishable-secret"), "{debug}");
    assert!(debug.contains("https://abc.supabase.co"), "{debug}");
}

#[test]
fn a_signed_url_response_debug_hides_the_signed_url() {
    let response: SignedUrlResponse = serde_json::from_str(
        r#"{"signedURL":"/object/sign/media/u1/p1.png?token=signed-url-secret"}"#,
    )
    .expect("sign response");

    let debug = format!("{response:?}");

    assert!(!debug.contains("signed-url-secret"), "{debug}");
    assert!(!debug.contains("/object/sign/media"), "{debug}");
    assert!(debug.contains("signed_url"), "{debug}");
}

#[test]
fn the_live_transfer_refuses_a_plain_http_url() {
    let plain_project = TusConfig::new("http://abc.supabase.co", "tok");
    let mut plain_endpoint = TusConfig::new("https://abc.supabase.co", "tok");
    plain_endpoint.tus_endpoint =
        "http://abc.storage.supabase.co/storage/v1/upload/resumable".into();

    for config in [plain_project, plain_endpoint] {
        assert!(
            matches!(TusTransfer::new(config), Err(HttpError::Config(_))),
            "a plain http URL must be refused"
        );
    }
    assert!(TusTransfer::new(TusConfig::new("http://127.0.0.1:54321", "tok")).is_ok());
    assert!(TusTransfer::new(TusConfig::new("http://192.168.3.235:54321", "tok")).is_ok());
    assert!(TusTransfer::new(TusConfig::new("https://abc.supabase.co", "tok")).is_ok());
}

// MARK: - The status Storage means

/// Storage answers most refusals with HTTP 400 and names the status it means
/// in the body, the way the local stack does.
fn storage_refusal(status_code: &str, code: &str) -> HttpResponse {
    json_response(
        400,
        &serde_json::json!({ "statusCode": status_code, "code": code, "error": code, "message": "refused" })
            .to_string(),
    )
}

/// A transfer whose every request Storage answers with `response`.
fn answering(response: HttpResponse) -> TusTransfer {
    let transport = Arc::new(FakeTransport::new(move |_| Ok(response.clone())));
    TusTransfer::with_transport(config(), transport)
}

#[tokio::test]
async fn a_download_refused_with_a_body_carried_404_is_not_yet_available() {
    let dir = tempfile::tempdir().expect("temp dir");
    let dest = dir.path().join("p1.bin");

    for refusal in [
        storage_refusal("404", "not_found"),
        storage_refusal("400", "NoSuchKey"),
    ] {
        let error = answering(refusal)
            .download(&object_target(), dest.to_str().unwrap(), None)
            .await
            .expect_err("the object is not on Storage yet");

        assert_eq!(error, TransferError::NotYetAvailable);
    }
    assert!(!dest.exists());
}

#[tokio::test]
async fn an_upload_refused_with_a_body_carried_401_is_a_session_refusal() {
    for refusal in [
        storage_refusal("401", "Unauthorized"),
        storage_refusal("400", "InvalidJWT"),
    ] {
        let error = answering(refusal)
            .upload_single_shot(&target(), b"small")
            .await
            .expect_err("the session is refused");

        assert_eq!(error.status(), Some(401), "{error}");
    }
}

#[tokio::test]
async fn a_body_carried_status_replaces_the_400_on_every_storage_refusal() {
    let upload = answering(storage_refusal("403", "AccessDenied"))
        .upload_single_shot(&target(), b"small")
        .await
        .expect_err("refused");
    let create = answering(storage_refusal("403", "AccessDenied"))
        .create_session(&target(), 32)
        .await
        .expect_err("refused");
    let remove = answering(storage_refusal("403", "AccessDenied"))
        .remove(&object_target())
        .await
        .expect_err("refused");

    for error in [upload, create, remove] {
        assert!(
            matches!(&error, TransferError::Http { status: 403, .. }),
            "{error}"
        );
    }
}

#[tokio::test]
async fn a_refusal_without_a_body_status_keeps_the_http_status() {
    let error = answering(json_response(400, "not json"))
        .upload_single_shot(&target(), b"small")
        .await
        .expect_err("refused");

    assert!(
        matches!(&error, TransferError::Http { status: 400, .. }),
        "{error}"
    );
}

// MARK: - Properties of a session

/// A transport over one shared server state.
fn transport_over<S: Send + 'static>(
    state: &Arc<Mutex<S>>,
    handle: impl Fn(&mut S, &HttpRequest) -> Result<HttpResponse, HttpError> + Send + Sync + 'static,
) -> Arc<FakeTransport> {
    let state = Arc::clone(state);
    Arc::new(FakeTransport::new(move |request| {
        handle(&mut state.lock().unwrap(), request)
    }))
}

fn block_on<F: std::future::Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
        .block_on(future)
}

fn offset_of(request: &HttpRequest) -> u64 {
    request
        .header("Upload-Offset")
        .and_then(|value| value.parse().ok())
        .unwrap()
}

/// The `Upload-Offset` of a 204.
#[derive(Debug, Clone, Copy)]
enum Acknowledged {
    Absent,
    Garbage,
    End,
    Partial(u64),
    Same,
    Lower(u64),
    PastEnd,
    Max,
}

#[derive(Debug, Clone, Copy)]
enum PatchAnswer {
    Stored(Acknowledged),
    Conflict,
    ServerError,
    Lost,
}

#[derive(Debug, Clone, Copy)]
enum HeadOffset {
    Zero,
    Lower(u64),
    Same,
    Higher(u64),
    Total,
    PastTotal,
    Max,
    Absent,
    Garbage,
}

#[derive(Debug, Clone, Copy)]
enum HeadLength {
    Total,
    PastTotal,
    Absent,
}

type ServerAnswer = (PatchAnswer, HeadOffset, HeadLength);

fn server_answer() -> impl Strategy<Value = ServerAnswer> {
    let acknowledged = prop_oneof![
        1 => Just(Acknowledged::Absent),
        1 => Just(Acknowledged::Garbage),
        4 => Just(Acknowledged::End),
        6 => any::<u64>().prop_map(Acknowledged::Partial),
        1 => Just(Acknowledged::Same),
        1 => any::<u64>().prop_map(Acknowledged::Lower),
        2 => Just(Acknowledged::PastEnd),
        1 => Just(Acknowledged::Max),
    ];
    let patch = prop_oneof![
        8 => acknowledged.prop_map(PatchAnswer::Stored),
        4 => Just(PatchAnswer::Conflict),
        1 => Just(PatchAnswer::ServerError),
        1 => Just(PatchAnswer::Lost),
    ];
    let offset = prop_oneof![
        2 => Just(HeadOffset::Zero),
        2 => any::<u64>().prop_map(HeadOffset::Lower),
        3 => Just(HeadOffset::Same),
        4 => any::<u64>().prop_map(HeadOffset::Higher),
        2 => Just(HeadOffset::Total),
        2 => Just(HeadOffset::PastTotal),
        1 => Just(HeadOffset::Max),
        1 => Just(HeadOffset::Absent),
        1 => Just(HeadOffset::Garbage),
    ];
    let length = prop_oneof![
        8 => Just(HeadLength::Total),
        1 => Just(HeadLength::PastTotal),
        1 => Just(HeadLength::Absent),
    ];
    (patch, offset, length)
}

/// A server that answers from a script and keeps the last offset a well-formed
/// answer of its own acknowledged.
struct ScriptedServer {
    object: Vec<u8>,
    script: std::collections::VecDeque<ServerAnswer>,
    acknowledged: u64,
    broke_the_protocol: bool,
    conflicted: bool,
    /// A PATCH, or the HEAD that follows a 409, lost its connection.
    lost: bool,
    violations: Vec<String>,
}

impl ScriptedServer {
    fn handle(&mut self, request: &HttpRequest) -> Result<HttpResponse, HttpError> {
        if request.method == HttpMethod::Post {
            return Ok(empty(201, vec![("Location".into(), UPLOAD_URL.into())]));
        }
        if request.method == HttpMethod::Patch {
            self.check_chunk(request);
        }
        let Some((patch, offset, length)) = self.script.pop_front() else {
            self.lost |= request.method == HttpMethod::Patch || self.conflicted;
            return Err(HttpError::Transport("the script ran out".into()));
        };
        match request.method {
            HttpMethod::Patch => self.answer_patch(request, patch),
            _ => Ok(self.answer_head(offset, length)),
        }
    }

    fn check_chunk(&mut self, request: &HttpRequest) {
        let offset = offset_of(request);
        let start = usize::try_from(offset).unwrap_or(usize::MAX);
        let expected = self
            .object
            .get(start..start.saturating_add(request.body.len()));
        if offset != self.acknowledged
            || request.body.is_empty()
            || request.body.len() as u64 > TUS_CHUNK_SIZE
            || expected != Some(request.body.as_slice())
        {
            self.violations.push(format!(
                "{} bytes at offset {offset}, acknowledged {}",
                request.body.len(),
                self.acknowledged
            ));
        }
    }

    fn answer_patch(
        &mut self,
        request: &HttpRequest,
        answer: PatchAnswer,
    ) -> Result<HttpResponse, HttpError> {
        let offset = offset_of(request);
        let sent = request.body.len() as u64;
        let end = offset + sent;
        let value = match answer {
            PatchAnswer::Conflict => {
                self.conflicted = true;
                return Ok(empty(409, Vec::new()));
            }
            PatchAnswer::ServerError => return Ok(empty(500, Vec::new())),
            PatchAnswer::Lost => {
                self.lost = true;
                return Err(HttpError::Transport("connection lost".into()));
            }
            PatchAnswer::Stored(Acknowledged::Absent) => None,
            PatchAnswer::Stored(Acknowledged::Garbage) => Some("x".to_string()),
            PatchAnswer::Stored(kind) => {
                let value = match kind {
                    Acknowledged::End => end,
                    Acknowledged::Partial(n) => offset + 1 + n % sent.max(1),
                    Acknowledged::Same => offset,
                    Acknowledged::Lower(n) => offset.saturating_sub(1 + n % (offset + 1)),
                    Acknowledged::PastEnd => end + 1,
                    Acknowledged::Max | Acknowledged::Absent | Acknowledged::Garbage => u64::MAX,
                };
                Some(value.to_string())
            }
        };
        match value.as_deref().and_then(|text| text.parse::<u64>().ok()) {
            Some(stored) if stored > offset && stored <= end => self.acknowledged = stored,
            _ => self.broke_the_protocol = true,
        }
        let headers = value
            .map(|value| vec![("Upload-Offset".into(), value)])
            .unwrap_or_default();
        Ok(empty(204, headers))
    }

    fn answer_head(&mut self, offset: HeadOffset, length: HeadLength) -> HttpResponse {
        let total = self.object.len() as u64;
        let held = self.acknowledged;
        let value = match offset {
            HeadOffset::Zero => Some(0),
            HeadOffset::Lower(n) => Some(held.saturating_sub(1 + n % (held + 1))),
            HeadOffset::Same => Some(held),
            HeadOffset::Higher(n) => Some((held + 1 + n % (total - held).max(1)).min(total)),
            HeadOffset::Total => Some(total),
            HeadOffset::PastTotal => Some(total + 1),
            HeadOffset::Max => Some(u64::MAX),
            HeadOffset::Absent | HeadOffset::Garbage => None,
        };
        let mut headers = vec![("Upload-Metadata".into(), TARGET_METADATA.into())];
        match (offset, value) {
            (_, Some(value)) => headers.push(("Upload-Offset".into(), value.to_string())),
            (HeadOffset::Garbage, None) => headers.push(("Upload-Offset".into(), "x".into())),
            _ => {}
        }
        match length {
            HeadLength::Total => headers.push(("Upload-Length".into(), total.to_string())),
            HeadLength::PastTotal => {
                headers.push(("Upload-Length".into(), (total + 1).to_string()));
            }
            HeadLength::Absent => {}
        }
        match (value, length) {
            (None, _) => self.broke_the_protocol = true,
            (Some(value), HeadLength::Total) if value > total => self.broke_the_protocol = true,
            (Some(value), HeadLength::Total) => self.acknowledged = value,
            (Some(_), _) => {}
        }
        empty(200, headers)
    }
}

/// Which session a chunked upload runs against, and how it ends.
fn run_scripted(
    object: &[u8],
    persisted: bool,
    script: &[ServerAnswer],
) -> (Result<(), TransferError>, Arc<Mutex<ScriptedServer>>) {
    let server = Arc::new(Mutex::new(ScriptedServer {
        object: object.to_vec(),
        script: script.iter().copied().collect(),
        acknowledged: 0,
        broke_the_protocol: false,
        conflicted: false,
        lost: false,
        violations: Vec::new(),
    }));
    let transfer =
        TusTransfer::with_transport(config(), transport_over(&server, ScriptedServer::handle));
    let settled = block_on(async {
        let (url, held) = if persisted {
            (UPLOAD_URL.to_string(), None)
        } else {
            let url = transfer
                .create_session(&target(), object.len() as u64)
                .await?;
            (url, Some(0))
        };
        transfer
            .upload_resumable(&target(), object, &url, held)
            .await
    });
    (settled, server)
}

// MARK: - Properties of an upload that does not converge

#[derive(Debug, Clone, Copy)]
enum Turn {
    Advance(u64),
    Conflict(u64),
}

/// Requests after which the looping server gives up, so a failing run ends.
const REQUEST_CAP: usize = 1000;

struct LoopingServer {
    total: u64,
    turns: Vec<Turn>,
    patches: usize,
    requests: usize,
    held: u64,
    capped: bool,
}

impl LoopingServer {
    fn handle(&mut self, request: &HttpRequest) -> Result<HttpResponse, HttpError> {
        self.requests += 1;
        if self.requests > REQUEST_CAP {
            self.capped = true;
            return Err(HttpError::Transport("request cap".into()));
        }
        if request.method == HttpMethod::Head {
            return Ok(empty(200, session_head(self.held, self.total)));
        }
        let offset = offset_of(request);
        let turn = self.turns[self.patches % self.turns.len()];
        self.patches += 1;
        Ok(match turn {
            Turn::Advance(n) => {
                let advanced = offset + 1 + n % (self.total - offset);
                empty(204, vec![("Upload-Offset".into(), advanced.to_string())])
            }
            Turn::Conflict(reported) => {
                self.held = reported % (self.total + 1);
                empty(409, Vec::new())
            }
        })
    }
}

fn turns() -> impl Strategy<Value = Vec<Turn>> {
    let turn = prop_oneof![
        any::<u64>().prop_map(Turn::Advance),
        any::<u64>().prop_map(Turn::Conflict),
    ];
    prop_oneof![
        1 => (0_u64..8).prop_map(|k| vec![Turn::Advance(k), Turn::Conflict(0)]),
        1 => (1_u64..8).prop_map(|k| vec![Turn::Conflict(k), Turn::Conflict(0)]),
        6 => proptest::collection::vec(turn, 1..=6),
    ]
}

// MARK: - Properties of a Storage request

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Operation {
    SingleShot,
    Resumable,
    Confirm,
    Download,
    Metadata,
    Remove,
    DownloadVersion,
}

impl Operation {
    /// Whether the call addresses the object by a URL built from the bucket and
    /// the key.
    fn addresses_the_object(self) -> bool {
        matches!(
            self,
            Self::SingleShot | Self::Download | Self::Remove | Self::DownloadVersion
        )
    }
}

#[derive(Debug, Clone)]
enum Step {
    SetToken(Option<String>),
    Run(Operation),
}

fn steps() -> impl Strategy<Value = Vec<Step>> {
    let token = prop_oneof![
        1 => Just(None),
        1 => Just(Some(String::new())),
        2 => "[a-zA-Z0-9._-]{1,40}".prop_map(Some),
    ];
    let operation = proptest::sample::select(vec![
        Operation::SingleShot,
        Operation::Resumable,
        Operation::Confirm,
        Operation::Download,
        Operation::Metadata,
        Operation::Remove,
        Operation::DownloadVersion,
    ]);
    proptest::collection::vec(
        prop_oneof![
            1 => token.prop_map(Step::SetToken),
            3 => operation.prop_map(Step::Run),
        ],
        1..=12,
    )
}

/// `base`, with `.` or `..` inserted among its segments when `dot` says where.
fn dotted(mut segments: Vec<String>, dot: Option<(usize, bool)>) -> String {
    if let Some((at, parent)) = dot {
        let segment = if parent { ".." } else { "." };
        segments.insert(at % (segments.len() + 1), segment.to_string());
    }
    segments.join("/")
}

fn key_segment() -> impl Strategy<Value = String> {
    prop_oneof![
        8 => "[a-zA-Z ?#%+&=:@;é日😀]{0,16}".prop_filter("a plain segment", |s| s != "." && s != ".."),
        1 => Just("%2F".to_string()),
        1 => Just("?x#y".to_string()),
        1 => Just(String::new()),
        1 => Just("%2e%2e".to_string()),
        1 => Just("..\\x".to_string()),
        1 => Just("...".to_string()),
    ]
}

fn storage_key() -> impl Strategy<Value = String> {
    (
        proptest::collection::vec(key_segment(), 1..=5),
        proptest::option::weighted(0.4, (any::<usize>(), any::<bool>())),
    )
        .prop_map(|(segments, dot)| dotted(segments, dot))
        .prop_filter("an object has a name", |key| !key.is_empty())
}

fn storage_bucket() -> impl Strategy<Value = String> {
    prop_oneof![
        9 => "[a-zA-Z ?#%+&=:@;é日😀/]{1,12}",
        1 => proptest::sample::select(vec![".", "..", "a/..", "./b"]).prop_map(str::to_string),
    ]
}

fn has_dot_segment(value: &str) -> bool {
    value
        .split('/')
        .any(|segment| matches!(segment, "." | ".."))
}

fn percent_decoded(segment: &str) -> String {
    let mut decoded = Vec::new();
    let mut bytes = segment.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let hex = [bytes.next().unwrap(), bytes.next().unwrap()];
            decoded.push(u8::from_str_radix(std::str::from_utf8(&hex).unwrap(), 16).unwrap());
        } else {
            decoded.push(byte);
        }
    }
    String::from_utf8(decoded).unwrap()
}

/// A project that accepts every request: an empty signed URL sends a download
/// on to the authenticated GET.
fn accepting(request: &HttpRequest) -> HttpResponse {
    match request.method {
        HttpMethod::Post if request.url.ends_with("/upload/resumable") => {
            empty(201, vec![("Location".into(), UPLOAD_URL.into())])
        }
        HttpMethod::Patch => empty(204, vec![("Upload-Offset".into(), "4".into())]),
        HttpMethod::Post if request.url.ends_with("/rpc/attachment_metadata") => {
            json_response(200, "[]")
        }
        _ => json_response(200, r#"{"signedURL":""}"#),
    }
}

async fn run_operation(
    transfer: &TusTransfer,
    operation: Operation,
    bucket: &str,
    key: &str,
    directory: &Path,
) -> Result<(), TransferError> {
    let upload = UploadTarget {
        bucket: bucket.to_string(),
        path: key.to_string(),
        content_type: "image/png".into(),
    };
    let object = ObjectTarget {
        bucket: bucket.to_string(),
        path: key.to_string(),
    };
    let file = directory.join("object");
    match operation {
        Operation::SingleShot => transfer.upload_single_shot(&upload, b"data").await,
        Operation::Resumable => {
            let url = transfer.create_session(&upload, 4).await?;
            transfer
                .upload_resumable(&upload, b"data", &url, Some(0))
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
        Operation::Download => {
            transfer
                .download(&object, file.to_str().unwrap(), None)
                .await
        }
        Operation::Metadata => transfer.metadata(&object).await.map(|_| ()),
        Operation::Remove => transfer.remove(&object).await,
        Operation::DownloadVersion => {
            transfer
                .download_version(&object, &file, "v1", &"0".repeat(64))
                .await
        }
    }
}

/// What one recorded request must say about who asks and which object it names.
fn check_request(request: &HttpRequest, token: &str, bucket: &str, key: &str) {
    assert_eq!(
        request.header("Authorization"),
        Some(format!("Bearer {token}").as_str())
    );
    let url = reqwest::Url::parse(&request.url).unwrap();
    assert_eq!((url.scheme(), url.port()), ("https", None), "{url}");
    assert_eq!((url.query(), url.fragment()), (None, None), "{url}");
    if request.url.contains("/upload/resumable") {
        assert_eq!(url.host_str(), Some("abc.storage.supabase.co"));
        if let Some(metadata) = request.header("Upload-Metadata") {
            assert!(
                matches_metadata(metadata, "bucketName", bucket),
                "{metadata}"
            );
            assert!(matches_metadata(metadata, "objectName", key), "{metadata}");
        }
        return;
    }
    assert_eq!(url.host_str(), Some("abc.supabase.co"));
    let segments: Vec<String> = url.path_segments().unwrap().map(percent_decoded).collect();
    if segments[0] != "storage" {
        return;
    }
    let names: Vec<&str> = key.split('/').collect();
    let route = segments.len() - names.len() - 1;
    assert!(
        segments[..route] == ["storage", "v1", "object"]
            || segments[..route] == ["storage", "v1", "object", "sign"],
        "{url}"
    );
    assert_eq!(segments[route], bucket, "{url}");
    assert_eq!(segments[route + 1..], names, "{url}");
}

proptest::proptest! {
    #![proptest_config(proptest::prelude::ProptestConfig::with_cases(512))]

    #[test]
    fn every_chunk_carries_the_bytes_at_the_acknowledged_offset(
        object in prop_oneof![
            1 => proptest::collection::vec(any::<u8>(), 1),
            9 => proptest::collection::vec(any::<u8>(), 1..=64),
        ],
        persisted in any::<bool>(),
        script in proptest::collection::vec(server_answer(), 0..=24),
    ) {
        let (settled, server) = run_scripted(&object, persisted, &script);
        let server = server.lock().unwrap();

        proptest::prop_assert!(server.violations.is_empty(), "{:?}", server.violations);
        if server.broke_the_protocol {
            proptest::prop_assert!(matches!(settled, Err(TransferError::Protocol { .. })), "{settled:?}");
        }
        if server.lost {
            proptest::prop_assert!(matches!(settled, Err(TransferError::Interrupted { .. })), "{settled:?}");
        }
        match settled {
            Ok(()) => proptest::prop_assert_eq!(server.acknowledged, object.len() as u64),
            Err(TransferError::Interrupted { offset }) => {
                proptest::prop_assert_eq!(offset, server.acknowledged);
            }
            Err(_) => {}
        }
    }

    #[test]
    fn a_session_whose_offset_moves_back_never_loops(total in 1_u64..=8, turns in turns()) {
        let server = Arc::new(Mutex::new(LoopingServer {
            total,
            turns,
            patches: 0,
            requests: 0,
            held: 0,
            capped: false,
        }));
        let transfer = TusTransfer::with_transport(
            config(),
            transport_over(&server, LoopingServer::handle),
        );
        let object = vec![1_u8; usize::try_from(total)?];

        let settled = block_on(transfer.upload_resumable(&target(), &object, UPLOAD_URL, Some(0)));

        let server = server.lock().unwrap();
        proptest::prop_assert!(!server.capped, "the upload never stopped");
        let bound = (total + 1) * u64::from(TUS_MAX_OFFSET_CONFLICTS + 1) * (total + 1);
        proptest::prop_assert!(server.patches as u64 <= bound, "{} PATCH requests", server.patches);
        proptest::prop_assert!(
            matches!(settled, Ok(()) | Err(TransferError::Interrupted { .. })),
            "{settled:?}"
        );
    }

    #[test]
    fn every_storage_request_carries_the_session_and_names_the_exact_object(
        bucket in storage_bucket(),
        key in storage_key(),
        steps in steps(),
    ) {
        let transport = Arc::new(FakeTransport::new(|request| Ok(accepting(request))));
        let transfer = TusTransfer::with_transport(config(), transport.clone());
        let directory = tempfile::tempdir()?;
        let mut token = Some("tok".to_string());
        for step in steps {
            let operation = match step {
                Step::SetToken(next) => {
                    transfer.set_access_token(next.clone());
                    token = next.filter(|value| !value.is_empty());
                    continue;
                }
                Step::Run(operation) => operation,
            };
            let before = transport.requests().len();

            let settled = block_on(run_operation(&transfer, operation, &bucket, &key, directory.path()));

            let sent = transport.requests().split_off(before);
            let refused_session = operation == Operation::Resumable
                && (has_dot_segment(&bucket) || has_dot_segment(&key));
            let refused_url = operation.addresses_the_object()
                && (has_dot_segment(&bucket) || has_dot_segment(&key));
            if refused_session || (refused_url && token.is_some()) {
                proptest::prop_assert!(matches!(settled, Err(TransferError::Failed(_))), "{operation:?} {settled:?}");
                proptest::prop_assert!(sent.is_empty(), "{sent:?}");
                continue;
            }
            let Some(token) = token.as_deref() else {
                proptest::prop_assert_eq!(&settled, &Err(TransferError::Unauthorized));
                proptest::prop_assert!(sent.is_empty(), "{sent:?}");
                continue;
            };
            proptest::prop_assert!(!sent.is_empty(), "{operation:?} {settled:?}");
            for request in &sent {
                check_request(request, token, &bucket, &key);
            }
        }
    }
}

// MARK: - Chunk boundaries

#[test]
fn chunk_boundaries_follow_the_six_mebibyte_rule_from_any_offset() {
    // The chunk size of docs/attachments/media-and-attachments.md.
    const CHUNK: u64 = 6_291_456;
    let sizes = [
        CHUNK - 1,
        CHUNK,
        CHUNK + 1,
        2 * CHUNK - 1,
        2 * CHUNK,
        2 * CHUNK + 1,
    ];
    let mut cases = 0;
    for size in sizes {
        let object = vec![0_u8; usize::try_from(size).unwrap()];
        let offsets: BTreeSet<u64> = [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, size - 1]
            .into_iter()
            .filter(|offset| *offset < size)
            .collect();
        for held in offsets {
            let sent = Arc::new(Mutex::new(Vec::new()));
            let transport = transport_over(&sent, move |sent: &mut Vec<(u64, u64)>, request| {
                Ok(if request.method == HttpMethod::Head {
                    empty(200, session_head(held, size))
                } else {
                    let (offset, length) = (offset_of(request), request.body.len() as u64);
                    sent.push((offset, length));
                    let next = (offset + length).to_string();
                    empty(204, vec![("Upload-Offset".into(), next)])
                })
            });
            let transfer = TusTransfer::with_transport(config(), transport);

            let settled = block_on(transfer.upload_resumable(&target(), &object, UPLOAD_URL, None));

            let remaining = size - held;
            let mut expected: Vec<(u64, u64)> = (0..remaining / CHUNK)
                .map(|chunk| (held + chunk * CHUNK, CHUNK))
                .collect();
            if remaining % CHUNK != 0 {
                expected.push((held + remaining / CHUNK * CHUNK, remaining % CHUNK));
            }
            let sent = sent.lock().unwrap();
            assert_eq!(*sent, expected, "{size} bytes from offset {held}");
            let total: u64 = sent.iter().map(|(_, length)| length).sum();
            assert_eq!(total, remaining);
            assert_eq!(settled, Ok(()));
            cases += 1;
        }
    }
    assert_eq!(cases, 28);
}

// MARK: - The status of any refusal

/// A refusal body, the status its error name means, and the status it carries.
struct RefusalBody {
    text: String,
    named: Option<u16>,
    carried: Option<i64>,
}

fn refusal_bodies() -> Vec<RefusalBody> {
    let body = |text: String, named, carried| RefusalBody {
        text,
        named,
        carried,
    };
    let mut bodies: Vec<RefusalBody> = ["", "not json", "[]", "null", "{}"]
        .into_iter()
        .map(|text| body(text.to_owned(), None, None))
        .collect();
    for code in [0, 200, 204, 299, 399, 400, 404, 599, 600, 65_940, -1] {
        let text = serde_json::json!({ "statusCode": code.to_string() });
        let number = serde_json::json!({ "statusCode": code });
        bodies.push(body(text.to_string(), None, Some(code)));
        bodies.push(body(number.to_string(), None, Some(code)));
    }
    for (name, means) in [("NoSuchKey", 404), ("InvalidJWT", 401)] {
        for key in ["code", "error"] {
            let alone = serde_json::json!({ key: name });
            let with_200 = serde_json::json!({ key: name, "statusCode": "200" });
            bodies.push(body(alone.to_string(), Some(means), None));
            bodies.push(body(with_200.to_string(), Some(means), Some(200)));
        }
    }
    bodies
}

#[test]
fn a_refusal_never_reads_as_a_success() {
    let bodies = refusal_bodies();
    assert_eq!(bodies.len(), 35);
    for status in 100_u16..=599 {
        for body in &bodies {
            let read = storage_status(&HttpResponse {
                status,
                headers: Vec::new(),
                body: body.text.clone().into_bytes(),
            });

            let success = (200..300).contains(&status);
            let expected = match (body.named, body.carried) {
                _ if success => status,
                (Some(named), _) => named,
                (None, Some(carried)) if status == 400 && (400..=599).contains(&carried) => {
                    u16::try_from(carried).unwrap()
                }
                (None, _) => status,
            };
            assert_eq!(read, expected, "HTTP {status} with {:?}", body.text);
            assert_eq!(
                (200..300).contains(&read),
                success,
                "HTTP {status} with {:?}",
                body.text
            );
        }
    }
}

// MARK: - Properties of a resumed session

#[derive(Debug, Clone, PartialEq, Eq)]
struct SessionObject {
    bucket: String,
    key: String,
    length: u64,
}

impl SessionObject {
    fn upload_target(&self) -> UploadTarget {
        UploadTarget {
            bucket: self.bucket.clone(),
            path: self.key.clone(),
            content_type: "image/png".into(),
        }
    }

    fn bytes(&self) -> Vec<u8> {
        (0..=u8::MAX)
            .cycle()
            .take(usize::try_from(self.length).unwrap())
            .collect()
    }
}

/// How the second name relates to the first one.
#[derive(Debug, Clone)]
enum Rename {
    Other(String),
    Extended(String),
    Shortened,
}

impl Rename {
    fn apply(&self, name: &str) -> String {
        match self {
            Self::Other(other) => other.clone(),
            Self::Extended(suffix) => format!("{name}{suffix}"),
            Self::Shortened => {
                let mut shorter = name.to_owned();
                shorter.pop();
                if shorter.is_empty() {
                    format!("{name}{name}")
                } else {
                    shorter
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
enum Difference {
    None,
    Bucket(Rename),
    Key(Rename),
    Length(u64),
}

/// Printable names with spaces, commas, `=` and non-ASCII text. No `.`, which
/// keeps the dot segments the adapter refuses out of the draw.
fn session_name() -> impl Strategy<Value = String> {
    "[a-zA-Z0-9 ,=_é日😀/-]{1,12}"
}

fn difference() -> impl Strategy<Value = Difference> {
    let rename = || {
        prop_oneof![
            session_name().prop_map(Rename::Other),
            session_name().prop_map(Rename::Extended),
            Just(Rename::Shortened),
        ]
    };
    prop_oneof![
        Just(Difference::None),
        rename().prop_map(Difference::Bucket),
        rename().prop_map(Difference::Key),
        prop_oneof![Just(0), any::<u64>()].prop_map(Difference::Length),
    ]
}

fn object_pair() -> impl Strategy<Value = (SessionObject, SessionObject)> {
    let drawn = (session_name(), session_name(), 17_u64..=64, difference()).prop_map(
        |(bucket, key, length, difference)| {
            let first = SessionObject {
                bucket,
                key,
                length,
            };
            let mut second = first.clone();
            match difference {
                Difference::None => {}
                Difference::Bucket(rename) => second.bucket = rename.apply(&first.bucket),
                Difference::Key(rename) => second.key = rename.apply(&first.key),
                Difference::Length(step) => {
                    second.length = 17 + (first.length - 17 + 1 + step % 47) % 48;
                }
            }
            (first, second)
        },
    );
    let held = |length| SessionObject {
        bucket: "media".into(),
        key: "u1/p1.bin".into(),
        length,
    };
    prop_oneof![
        1 => Just((held(99), held(100))),
        10 => drawn,
    ]
}

struct Session {
    url: String,
    metadata: String,
    length: String,
    received: Vec<u8>,
}

/// A server that keeps the `Upload-Metadata` of every session it opens and
/// loses one connection after `cut` bytes of it.
struct MetadataServer {
    sessions: Vec<Session>,
    cut: Option<usize>,
}

impl MetadataServer {
    fn handle(&mut self, request: &HttpRequest) -> Result<HttpResponse, HttpError> {
        if request.method == HttpMethod::Post {
            let url = format!("{UPLOAD_URL}{}", self.sessions.len());
            self.sessions.push(Session {
                url: url.clone(),
                metadata: request.header("Upload-Metadata").unwrap().to_owned(),
                length: request.header("Upload-Length").unwrap().to_owned(),
                received: Vec::new(),
            });
            return Ok(empty(201, vec![("Location".into(), url)]));
        }
        let session = self
            .sessions
            .iter_mut()
            .find(|session| session.url == request.url)
            .unwrap();
        if request.method == HttpMethod::Head {
            return Ok(empty(
                200,
                vec![
                    ("Upload-Metadata".into(), session.metadata.clone()),
                    ("Upload-Offset".into(), session.received.len().to_string()),
                    ("Upload-Length".into(), session.length.clone()),
                ],
            ));
        }
        assert_eq!(offset_of(request), session.received.len() as u64);
        if let Some(cut) = self.cut.take() {
            session.received.extend_from_slice(&request.body[..cut]);
            return Err(HttpError::Transport("connection lost".into()));
        }
        session.received.extend_from_slice(&request.body);
        let next = session.received.len().to_string();
        Ok(empty(204, vec![("Upload-Offset".into(), next)]))
    }
}

proptest::proptest! {
    #![proptest_config(proptest::prelude::ProptestConfig::with_cases(256))]

    #[test]
    fn a_session_resumes_only_the_object_it_was_created_for(
        (first, second) in object_pair(),
        cut in any::<u64>(),
    ) {
        let server = Arc::new(Mutex::new(MetadataServer {
            sessions: Vec::new(),
            cut: Some(usize::try_from(cut % first.length).unwrap()),
        }));
        let transport = transport_over(&server, MetadataServer::handle);
        let transfer = TusTransfer::with_transport(config(), transport.clone());
        let (target, bytes) = (first.upload_target(), first.bytes());
        let url = block_on(transfer.create_session(&target, first.length))?;
        let interrupted = block_on(transfer.upload_resumable(&target, &bytes, &url, Some(0)));
        proptest::prop_assert_eq!(interrupted, Err(TransferError::Interrupted { offset: 0 }));
        let before = transport.requests().len();

        block_on(send(&transfer, &second.upload_target(), &second.bytes(), Some(&url)))?;

        let sent = transport.requests().split_off(before);
        let created = sent.iter().filter(|r| r.method == HttpMethod::Post).count();
        proptest::prop_assert_eq!(created, usize::from(first != second));
        if first != second {
            let written_into_first = sent
                .iter()
                .any(|r| r.method == HttpMethod::Patch && r.url == url);
            proptest::prop_assert!(!written_into_first, "{sent:?}");
        }
        let server = server.lock().unwrap();
        let last = server.sessions.last().unwrap();
        proptest::prop_assert_eq!(&last.length, &second.length.to_string());
        proptest::prop_assert_eq!(&last.received, &second.bytes());
    }
}

// MARK: - Every Storage answer on download and removal

/// The status Storage means by one answer, and the answer that says it.
struct MeantAnswer {
    meant: u16,
    response: HttpResponse,
}

fn storage_answers() -> Vec<MeantAnswer> {
    let answer = |status: u16, meant: u16, body: String| MeantAnswer {
        meant,
        response: HttpResponse {
            status,
            headers: Vec::new(),
            body: body.into_bytes(),
        },
    };
    let mut answers = Vec::new();
    for status in 200_u16..=599 {
        let success = (200..300).contains(&status);
        for body in ["", "upstream says no", r#"{"message":"refused"}"#] {
            answers.push(answer(status, status, body.to_owned()));
        }
        for (name, means) in [("NoSuchKey", 404), ("InvalidJWT", 401)] {
            let meant = if success { status } else { means };
            let body = serde_json::json!({ "code": name });
            answers.push(answer(status, meant, body.to_string()));
        }
    }
    for meant in [401_u16, 403, 404, 409, 500, 503] {
        let text = serde_json::json!({ "statusCode": meant.to_string() });
        let number = serde_json::json!({ "statusCode": meant });
        answers.push(answer(400, meant, text.to_string()));
        answers.push(answer(400, meant, number.to_string()));
    }
    answers
}

async fn check_download(answer: &MeantAnswer) {
    let response = answer.response.clone();
    let transport = Arc::new(FakeTransport::new(move |request| {
        Ok(if request.method == HttpMethod::Post {
            json_response(
                200,
                r#"{"signedURL":"/object/sign/media/u1/p1.bin?token=t"}"#,
            )
        } else {
            response.clone()
        })
    }));
    let transfer = TusTransfer::with_transport(config(), transport.clone());

    let fetched = transfer.fetch_object_bytes(&object_target(), None).await;

    let case = &answer.response;
    match answer.meant {
        404 => assert_eq!(fetched, Err(TransferError::NotYetAvailable), "{case:?}"),
        200..=299 => assert_eq!(fetched.as_ref(), Ok(&case.body), "{case:?}"),
        meant => assert_eq!(
            fetched.map_err(|error| error.status()),
            Err(Some(meant)),
            "{case:?}"
        ),
    }
    assert_eq!(transport.requests().len(), 2, "{case:?}");
}

async fn check_removal(answer: &MeantAnswer, vacuum: u16) {
    let response = answer.response.clone();
    let transport = Arc::new(FakeTransport::new(move |request| {
        Ok(if request.method == HttpMethod::Delete {
            response.clone()
        } else {
            empty(vacuum, Vec::new())
        })
    }));
    let transfer = TusTransfer::with_transport(config(), transport.clone());

    let removed = transfer.remove(&object_target()).await;

    let case = (&answer.response, vacuum);
    let gone = (200..300).contains(&answer.meant) || answer.meant == 404;
    let outcome = removed.map_err(|error| error.status());
    let requests = transport.requests();
    let sent: Vec<HttpMethod> = requests.iter().map(|r| r.method).collect();
    if !gone {
        assert_eq!(outcome, Err(Some(answer.meant)), "{case:?}");
        assert_eq!(sent, [HttpMethod::Delete], "{case:?}");
        return;
    }
    assert_eq!(sent, [HttpMethod::Delete, HttpMethod::Post], "{case:?}");
    assert!(
        requests[1].url.ends_with("/rpc/attachment_vacuum"),
        "{case:?}"
    );
    let expected = if (200..300).contains(&vacuum) {
        Ok(())
    } else {
        Err(Some(vacuum))
    };
    assert_eq!(outcome, expected, "{case:?}");
}

#[tokio::test]
async fn every_storage_answer_keeps_its_own_meaning_on_download_and_remove() {
    for answer in storage_answers() {
        check_download(&answer).await;
        for vacuum in [200, 204, 400, 401, 403, 404, 500, 503] {
            check_removal(&answer, vacuum).await;
        }
    }
}

// MARK: - Properties of a staged download

/// An adapter that works by path: its download reopens the file and needs the
/// lock the handle it was handed holds.
struct PathAdapter {
    payload: Vec<u8>,
    digest: String,
}

#[async_trait]
impl Transfer for PathAdapter {
    fn supports_resumable(&self) -> bool {
        false
    }

    async fn upload_single_shot(&self, _: &UploadTarget, _: &[u8]) -> Result<(), TransferError> {
        Err(TransferError::Failed("downloads only".into()))
    }

    async fn confirm(
        &self,
        _: &ObjectTarget,
        _: &ConfirmMeta,
        _: &str,
    ) -> Result<(), TransferError> {
        Err(TransferError::Failed("downloads only".into()))
    }

    async fn download(
        &self,
        _: &ObjectTarget,
        to_local_path: &str,
        sha256: Option<&str>,
    ) -> Result<(), TransferError> {
        use std::io::Write as _;

        assert_eq!(sha256, Some(self.digest.as_str()));
        let mut reopened = std::fs::OpenOptions::new()
            .write(true)
            .open(to_local_path)
            .unwrap();
        reopened
            .try_lock()
            .map_err(|error| TransferError::Failed(format!("still locked: {error:?}")))?;
        reopened.write_all(&self.payload).unwrap();
        Ok(())
    }

    async fn remove(&self, _: &ObjectTarget) -> Result<(), TransferError> {
        Err(TransferError::Failed("downloads only".into()))
    }
}

/// What the operating system calls this file.
#[cfg(unix)]
fn file_identity(metadata: &std::fs::Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt as _;

    (metadata.dev(), metadata.ino())
}

#[cfg(not(unix))]
fn file_identity(_: &std::fs::Metadata) -> (u64, u64) {
    (0, 0)
}

fn pseudo_random(length: usize, seed: u64) -> Vec<u8> {
    let mut state = seed | 1;
    std::iter::repeat_with(|| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state.to_le_bytes()[3]
    })
    .take(length)
    .collect()
}

fn check_path_adapter(payload: &[u8], digest: &str, staged: &Path, handle: std::fs::File) {
    handle.lock().unwrap();
    let adapter = PathAdapter {
        payload: payload.to_vec(),
        digest: digest.to_owned(),
    };
    let settled = block_on(adapter.download_staged(&object_target(), staged, handle, digest));

    assert_eq!(settled, Ok(()));
    assert_eq!(sha256_file(staged).unwrap(), sha256_hex(payload));
}

fn check_open_handle(payload: &[u8], right: bool, staged: &Path, handle: std::fs::File) {
    use std::io::{Read as _, Seek as _};

    let digest = if right {
        sha256_hex(payload)
    } else {
        sha256_hex(&[payload, b"x"].concat())
    };
    let (transfer, transport) = signing_transfer("/object/sign/media/u1/p1.bin?token=t", payload);
    let mut observed = handle.try_clone().unwrap();
    let identity = file_identity(&observed.metadata().unwrap());

    let settled = block_on(transfer.download_staged(&object_target(), staged, handle, &digest));

    let mut read = Vec::new();
    observed.rewind().unwrap();
    observed.read_to_end(&mut read).unwrap();
    assert_eq!(transport.requests().len(), 2);
    if right {
        assert_eq!(settled, Ok(()));
        assert_eq!(read, payload);
        let named = file_identity(&std::fs::metadata(staged).unwrap());
        assert_eq!(named, identity, "the path names another file");
        assert_eq!(sha256_file(staged).unwrap(), sha256_hex(payload));
    } else {
        assert!(
            matches!(settled, Err(TransferError::HashMismatch { .. })),
            "{settled:?}"
        );
        assert!(read.is_empty(), "{} refused bytes written", read.len());
    }
}

proptest::proptest! {
    #![proptest_config(proptest::prelude::ProptestConfig::with_cases(128))]

    #[test]
    fn staged_downloads_use_one_file_and_release_it_for_path_adapters(
        length in prop_oneof![
            4 => proptest::sample::select(vec![0_usize, 1, 8191, 8192, 8193]),
            2 => 0_usize..=65_536,
        ],
        seed in any::<u64>(),
        right in any::<bool>(),
        by_path in any::<bool>(),
    ) {
        let payload = pseudo_random(length, seed);
        let directory = tempfile::tempdir()?;
        let staged = directory.path().join("staged");
        let handle = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&staged)?;
        if by_path {
            let other = [payload.as_slice(), b"x"].concat();
            let digest = sha256_hex(if right { &payload } else { &other });
            check_path_adapter(&payload, &digest, &staged, handle);
        } else {
            check_open_handle(&payload, right, &staged, handle);
        }
    }
}

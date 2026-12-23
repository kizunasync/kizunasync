//! Hosted-Postgres URL policy: rustls does not honour `sslmode` inside
//! `ClientConfig`, so Kizuna decides TLS *before* connect.
//!
//! Hosted TCP always connects over rustls: a missing `sslmode` (the shape of
//! the dashboard's Connect strings), `prefer`, `require`, `verify-ca`, and
//! `verify-full` all select driver `Require`, and rustls verifies the chain and
//! the host name under every one of them, so `require` and `verify-ca` are as
//! strict here as libpq's `verify-full`. `disable` and `allow` are refused on a
//! remote host. Loopback TCP may omit `sslmode`. Unix sockets use `NoTls`.
//!
//! `sslrootcert=<path>`, the libpq key, names a PEM file whose certificates the
//! rustls store trusts on top of its defaults. The driver rejects keys it does
//! not know, so this one is taken out of the string it parses. Duplicate
//! `sslmode` keys are rejected so a trailing `disable` cannot downgrade a
//! passing guard, and duplicate `sslrootcert` keys so the trusted file is never
//! a guess.

use std::net::IpAddr;
use std::path::PathBuf;
use std::str::FromStr;

use postgres::Config;
use postgres::config::{Host, SslMode};

use crate::error::{Error, Result};
use crate::target_url::{self, Param};

pub(crate) const SSLMODE: &str = "sslmode";
pub(crate) const SSLROOTCERT: &str = "sslrootcert";

/// rustls vs cleartext, chosen by [`prepare_connect`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TlsChoice {
    Rustls,
    NoTls,
}

/// A driver [`Config`], the connector [`postgres::Client::connect`] must use, and the
/// URL's `sslrootcert` file for the rustls store.
pub struct PreparedConnect {
    pub config: Config,
    pub tls: TlsChoice,
    pub root_cert: Option<PathBuf>,
}

/// Sentence hosted URLs get when they ask for a cleartext-capable `sslmode`.
pub const HOSTED_CLEARTEXT_REFUSED: &str =
    "hosted Postgres refuses sslmode=disable or sslmode=allow: remove it or set sslmode=require";

/// Parse `url`, enforce the hosted TLS policy, and return a connectable config.
///
/// # Errors
/// Returns [`Error::Db`] when the URL is malformed, lists `sslmode` or
/// `sslrootcert` twice, mixes Unix and TCP hosts, or targets a non-loopback
/// host with `sslmode=disable` or `sslmode=allow`.
pub fn prepare_connect(url: &str) -> Result<PreparedConnect> {
    let modes = param_values(url, SSLMODE);
    if modes.len() > 1 {
        return Err(Error::Db(
            "connection URL must not list sslmode more than once".into(),
        ));
    }

    let mode = modes.first().map(|value| value.to_ascii_lowercase());
    if let Some(value) = mode.as_deref()
        && !matches!(
            value,
            "disable" | "allow" | "prefer" | "require" | "verify-ca" | "verify-full"
        )
    {
        return Err(Error::Db(format!("unsupported sslmode={value}")));
    }

    let root_cert = root_cert(url)?;
    let mut config = Config::from_str(&driver_url(url))
        .map_err(|cause| Error::Db(format!("invalid Postgres URL: {cause}")))?;

    let unix = has_unix_host(&config);
    let remote = has_remote_tcp(&config);
    if unix && remote {
        return Err(Error::Db(
            "connection URL mixes Unix-socket and TCP hosts".into(),
        ));
    }

    if unix {
        config.ssl_mode(SslMode::Disable);
        return Ok(PreparedConnect {
            config,
            tls: TlsChoice::NoTls,
            root_cert,
        });
    }

    if remote {
        if let Some("disable" | "allow") = mode.as_deref() {
            return Err(Error::Db(HOSTED_CLEARTEXT_REFUSED.into()));
        }

        config.ssl_mode(SslMode::Require);
        return Ok(PreparedConnect {
            config,
            tls: TlsChoice::Rustls,
            root_cert,
        });
    }

    // Loopback TCP (remote already returned). Omit, disable, allow, and prefer
    // stay cleartext so local stacks without TLS keep working. Explicit
    // require / verify-ca / verify-full still selects rustls.
    if let Some("require" | "verify-ca" | "verify-full") = mode.as_deref() {
        config.ssl_mode(SslMode::Require);
        Ok(PreparedConnect {
            config,
            tls: TlsChoice::Rustls,
            root_cert,
        })
    } else {
        config.ssl_mode(SslMode::Disable);
        Ok(PreparedConnect {
            config,
            tls: TlsChoice::NoTls,
            root_cert,
        })
    }
}

/// Every value `key` takes in `conn`, a URL's query or a key-value string.
fn param_values(conn: &str, key: &str) -> Vec<String> {
    target_url::layout(conn).map_or_else(Vec::new, |layout| {
        layout
            .params
            .into_iter()
            .filter(|param| param.key.eq_ignore_ascii_case(key))
            .map(|param| param.value)
            .collect()
    })
}

/// The `sslrootcert` path `conn` names. A URL's value is percent-decoded the
/// way libpq and the driver read URL parameters; a key-value string's has its
/// quotes and backslashes resolved and nothing decoded, as libpq reads it.
pub(crate) fn root_cert(conn: &str) -> Result<Option<PathBuf>> {
    let values = param_values(conn, SSLROOTCERT);
    if values.len() > 1 {
        return Err(Error::Db(
            "connection URL must not list sslrootcert more than once".into(),
        ));
    }

    let Some(raw) = values.first() else {
        return Ok(None);
    };
    let path = if target_url::layout(conn).is_some_and(|layout| layout.is_url) {
        percent_decode(raw)
            .ok_or_else(|| Error::Db(format!("invalid percent-encoding in sslrootcert={raw}")))?
    } else {
        raw.clone()
    };

    Ok(Some(PathBuf::from(path)))
}

/// `value` with each `%XX` escape decoded. `+` stays a plus sign, as libpq
/// reads it; a truncated or non-hex escape, or bytes that are not UTF-8, is
/// `None`. `pub(crate)`: [`crate::target_url`] decodes a URL's query keys with
/// it too.
pub(crate) fn percent_decode(value: &str) -> Option<String> {
    let mut decoded = Vec::with_capacity(value.len());
    let mut bytes = value.bytes();
    while let Some(byte) = bytes.next() {
        if byte != b'%' {
            decoded.push(byte);
            continue;
        }

        let high = hex_digit(bytes.next()?)?;
        let low = hex_digit(bytes.next()?)?;
        decoded.push((high << 4) | low);
    }

    String::from_utf8(decoded).ok()
}

fn hex_digit(byte: u8) -> Option<u8> {
    char::from(byte)
        .to_digit(16)
        .and_then(|digit| u8::try_from(digit).ok())
}

/// `conn` as the driver must parse it: without `sslrootcert`, which the driver
/// rejects and the rustls store reads instead, and with its `sslmode` value
/// spelled the way the driver parses it. The driver knows neither `verify-ca`,
/// `verify-full`, nor `allow`: both verifying modes become `require` (rustls
/// verifies anyway) and `allow` becomes `disable`, so the URL parses and the
/// policy above, not the driver, decides what a cleartext-capable mode means
/// for the host it names.
pub(crate) fn driver_url(conn: &str) -> String {
    match target_url::layout(conn) {
        Some(layout) if !layout.is_url || layout.query.is_some() => {
            target_url::rewrite(conn, &layout, |param| driver_pair(conn, param), &[])
        }
        _ => conn.to_owned(),
    }
}

fn driver_pair(conn: &str, param: &Param) -> Option<String> {
    if param.key.eq_ignore_ascii_case(SSLROOTCERT) {
        return None;
    }
    let pair = &conn[param.pair.clone()];
    if !param.key.eq_ignore_ascii_case(SSLMODE) {
        return Some(pair.to_owned());
    }

    let value = param.value.to_ascii_lowercase();
    let driver = match value.as_str() {
        "verify-ca" | "verify-full" => "require",
        "allow" => "disable",
        other => other,
    };
    // The key stays as written, so the driver still refuses a spelling it does not know.
    let key = pair.split_once('=').map_or(pair, |(key, _)| key);

    Some(format!("{key}={driver}"))
}

fn has_unix_host(config: &Config) -> bool {
    #[cfg(unix)]
    {
        config
            .get_hosts()
            .iter()
            .any(|host| matches!(host, Host::Unix(_)))
    }
    #[cfg(not(unix))]
    {
        let _ = config;
        false
    }
}

pub(crate) fn has_remote_tcp(config: &Config) -> bool {
    let remote_name = config.get_hosts().iter().any(|host| match host {
        Host::Tcp(name) => !is_loopback_host(name),
        #[cfg(unix)]
        Host::Unix(_) => false,
    });
    let remote_addr = config
        .get_hostaddrs()
        .iter()
        .any(|addr| !addr.is_loopback());
    remote_name || remote_addr
}

pub(crate) fn is_loopback_host(name: &str) -> bool {
    let trimmed = name.trim().trim_matches(|c| c == '[' || c == ']');
    if trimmed.eq_ignore_ascii_case("localhost") {
        return true;
    }

    trimmed.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    #[test]
    fn loopback_without_sslmode_is_notls() {
        for url in [
            "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
            "postgresql://postgres:postgres@localhost:54322/postgres",
            "postgresql://postgres:postgres@[::1]:5432/postgres",
            "postgresql://postgres:postgres@127.0.0.2:5432/postgres",
        ] {
            let prepared = prepare_connect(url).unwrap();
            assert_eq!(prepared.tls, TlsChoice::NoTls);
            assert_eq!(prepared.config.get_ssl_mode(), SslMode::Disable);
        }
    }

    #[test]
    fn loopback_with_require_uses_rustls() {
        let prepared = prepare_connect(
            "postgresql://postgres:postgres@127.0.0.1:5432/postgres?sslmode=require",
        )
        .unwrap();
        assert_eq!(prepared.tls, TlsChoice::Rustls);
        assert_eq!(prepared.config.get_ssl_mode(), SslMode::Require);
    }

    #[test]
    fn hosted_without_sslmode_connects_over_rustls() {
        for url in [
            "postgresql://postgres:secret@db.abcdefghijklmnopqrst.supabase.co:5432/postgres",
            "postgresql://postgres.abcdefghijklmnopqrst:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres",
            "postgresql://postgres.abcdefghijklmnopqrst:secret@aws-0-eu-central-1.pooler.supabase.com:6543/postgres",
        ] {
            let prepared = prepare_connect(url).unwrap();
            assert_eq!(prepared.tls, TlsChoice::Rustls, "{url}");
            assert_eq!(prepared.config.get_ssl_mode(), SslMode::Require, "{url}");
        }
    }

    #[test]
    fn hosted_with_require_is_ok() {
        let prepared = prepare_connect(
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslmode=require",
        )
        .unwrap();
        assert_eq!(prepared.tls, TlsChoice::Rustls);
        assert_eq!(prepared.config.get_ssl_mode(), SslMode::Require);
    }

    #[test]
    fn hosted_verify_full_normalizes_to_require() {
        let prepared = prepare_connect(
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslmode=verify-full",
        )
        .unwrap();
        assert_eq!(prepared.tls, TlsChoice::Rustls);
        assert_eq!(prepared.config.get_ssl_mode(), SslMode::Require);
    }

    #[test]
    fn hosted_prefer_is_upgraded_to_require() {
        let prepared = prepare_connect(
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslmode=prefer",
        )
        .unwrap();
        assert_eq!(prepared.tls, TlsChoice::Rustls);
        assert_eq!(prepared.config.get_ssl_mode(), SslMode::Require);
    }

    #[test]
    fn duplicate_sslmode_is_rejected() {
        let error = prepare_connect(
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslmode=require&sslmode=disable",
        )
        .err()
        .expect("hosted URL must fail the TLS policy");
        assert!(matches!(error, Error::Db(ref message) if message.contains("more than once")));
    }

    #[cfg(unix)]
    #[test]
    fn unix_socket_uses_notls() {
        let prepared = prepare_connect("postgresql:///postgres?host=/var/run/postgresql").unwrap();
        assert_eq!(prepared.tls, TlsChoice::NoTls);
        assert_eq!(prepared.config.get_ssl_mode(), SslMode::Disable);
    }

    #[test]
    fn hosted_disable_is_refused() {
        let error = prepare_connect(
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslmode=disable",
        )
        .err()
        .expect("hosted URL must fail the TLS policy");
        assert!(matches!(error, Error::Db(ref message) if message == HOSTED_CLEARTEXT_REFUSED));
        assert!(!error.to_string().contains("secret"));
    }

    #[test]
    fn hosted_allow_is_refused_by_the_policy_not_the_driver() {
        for mode in ["allow", "ALLOW", "Disable"] {
            let error = prepare_connect(&format!(
                "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslmode={mode}"
            ))
            .err()
            .expect("hosted URL must fail the TLS policy");
            assert!(
                matches!(error, Error::Db(ref message) if message == HOSTED_CLEARTEXT_REFUSED),
                "{mode}: {error}"
            );
        }

        let error = prepare_connect(
            "host=db.example.supabase.co user=postgres password=secret sslmode=allow",
        )
        .err()
        .expect("hosted key-value string must fail the TLS policy");
        assert!(matches!(error, Error::Db(ref message) if message == HOSTED_CLEARTEXT_REFUSED));
        assert!(!error.to_string().contains("secret"));
    }

    #[test]
    fn loopback_disable_allow_and_prefer_stay_cleartext() {
        for mode in ["disable", "allow", "prefer", "ALLOW"] {
            let prepared = prepare_connect(&format!(
                "postgresql://postgres:postgres@127.0.0.1:54322/postgres?sslmode={mode}"
            ))
            .unwrap();
            assert_eq!(prepared.tls, TlsChoice::NoTls, "{mode}");
            assert_eq!(prepared.config.get_ssl_mode(), SslMode::Disable, "{mode}");
        }
    }

    #[test]
    fn verify_full_inside_the_password_is_not_rewritten() {
        let prepared = prepare_connect(
            "postgresql://u:sslmode=verify-full@db.example.supabase.co:5432/postgres?sslmode=require",
        )
        .unwrap();
        assert_eq!(prepared.tls, TlsChoice::Rustls);
        assert_eq!(
            prepared.config.get_password(),
            Some(&b"sslmode=verify-full"[..])
        );
    }

    #[test]
    fn verify_full_in_password_and_query_does_not_panic() {
        let prepared = prepare_connect(
            "postgresql://u:sslmode=verify-full@db.example.supabase.co:5432/postgres?sslmode=verify-full",
        )
        .unwrap();
        assert_eq!(prepared.tls, TlsChoice::Rustls);
        assert_eq!(
            prepared.config.get_password(),
            Some(&b"sslmode=verify-full"[..])
        );
        assert_eq!(prepared.config.get_ssl_mode(), SslMode::Require);
    }

    #[test]
    fn verify_ca_uses_rustls_like_verify_full() {
        for url in [
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslmode=verify-ca",
            "postgresql://postgres:postgres@127.0.0.1:54322/postgres?sslmode=verify-ca",
            "host=db.example.supabase.co user=postgres password=secret sslmode=VERIFY-CA",
        ] {
            let prepared = prepare_connect(url).unwrap();
            assert_eq!(prepared.tls, TlsChoice::Rustls, "{url}");
            assert_eq!(prepared.config.get_ssl_mode(), SslMode::Require, "{url}");
        }
    }

    #[test]
    fn sslrootcert_goes_to_the_tls_store_and_never_to_the_driver() {
        // The driver refuses the key outright, so every Ok below proves it was taken out.
        assert!(
            Config::from_str(
                "postgresql://postgres@db.example.supabase.co/postgres?sslrootcert=/ca.pem"
            )
            .is_err()
        );

        for url in [
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslrootcert=/etc/ssl/Custom-CA.pem&sslmode=verify-full",
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslmode=require&sslrootcert=/etc/ssl/Custom-CA.pem",
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslrootcert=/etc/ssl/Custom-CA.pem",
            "host=db.example.supabase.co user=postgres password=secret dbname=postgres sslrootcert=/etc/ssl/Custom-CA.pem",
        ] {
            let prepared = prepare_connect(url).unwrap();
            assert_eq!(
                prepared.root_cert,
                Some(PathBuf::from("/etc/ssl/Custom-CA.pem")),
                "{url}"
            );
            assert_eq!(prepared.tls, TlsChoice::Rustls, "{url}");
            assert_eq!(prepared.config.get_ssl_mode(), SslMode::Require, "{url}");
            assert_eq!(prepared.config.get_dbname(), Some("postgres"), "{url}");
        }
    }

    #[test]
    fn without_sslrootcert_no_extra_root_file_is_named() {
        for url in [
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslmode=require",
            "postgresql://postgres:postgres@127.0.0.1:54322/postgres",
        ] {
            assert_eq!(prepare_connect(url).unwrap().root_cert, None, "{url}");
        }
    }

    #[test]
    fn duplicate_sslrootcert_is_rejected() {
        for url in [
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslrootcert=/a.pem&sslrootcert=/b.pem",
            "postgresql://postgres:secret@db.example.supabase.co:5432/postgres?sslrootcert=/a.pem&SSLROOTCERT=/a.pem",
            "host=db.example.supabase.co user=postgres sslrootcert=/a.pem sslrootcert=/b.pem",
        ] {
            let error = prepare_connect(url)
                .err()
                .expect("a URL naming two root files must fail");
            assert!(
                matches!(error, Error::Db(ref message) if message == "connection URL must not list sslrootcert more than once"),
                "{url}: {error}"
            );
        }
    }

    #[test]
    fn a_url_sslrootcert_is_percent_decoded_like_libpq() {
        for (url, path) in [
            (
                "postgresql://postgres@db.example.com/postgres?sslrootcert=%2Fetc%2Fssl%2FMy%20CA.pem",
                "/etc/ssl/My CA.pem",
            ),
            (
                "postgresql://postgres@db.example.com/postgres?sslrootcert=%2fetc%2fssl%2f100%25%26more.pem",
                "/etc/ssl/100%&more.pem",
            ),
            (
                "postgresql://postgres@db.example.com/postgres?sslrootcert=/etc/ssl/a+b.pem",
                "/etc/ssl/a+b.pem",
            ),
            (
                "host=db.example.com user=postgres sslrootcert=/etc/ssl/100%25.pem",
                "/etc/ssl/100%25.pem",
            ),
            (
                "host=db.example.com user=postgres password='a://b' sslrootcert=/etc/ssl/100%25.pem",
                "/etc/ssl/100%25.pem",
            ),
        ] {
            assert_eq!(
                prepare_connect(url).unwrap().root_cert,
                Some(PathBuf::from(path)),
                "{url}"
            );
        }
    }

    #[test]
    fn a_bad_percent_escape_in_sslrootcert_is_refused() {
        for raw in [
            "/etc/ssl/ca.pem%",
            "/etc/ssl/ca.pem%2",
            "/etc/ssl/%ZZca.pem",
            "/etc/ssl/%2Gca.pem",
            "/etc/ssl/%FFca.pem",
        ] {
            let error = prepare_connect(&format!(
                "postgresql://postgres@db.example.com/postgres?sslrootcert={raw}"
            ))
            .err()
            .expect("a bad escape must fail");
            assert!(
                matches!(error, Error::Db(ref message) if *message == format!("invalid percent-encoding in sslrootcert={raw}")),
                "{raw}: {error}"
            );
        }
    }

    /// Where a generated host or address points, as the generator wrote it.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Reach {
        Loopback,
        Remote,
        Socket,
    }

    /// A host as a URL authority spells it and as a key-value string does.
    type Target = (&'static str, &'static str, Reach);

    const TARGETS: [Target; 12] = [
        ("LocalHost", "LocalHost", Reach::Loopback),
        ("127.0.0.1", "127.0.0.1", Reach::Loopback),
        ("127.9.9.9", "127.9.9.9", Reach::Loopback),
        ("[::1]", "::1", Reach::Loopback),
        (
            "db.example.supabase.co",
            "db.example.supabase.co",
            Reach::Remote,
        ),
        ("10.0.0.5", "10.0.0.5", Reach::Remote),
        ("192.0.2.1", "192.0.2.1", Reach::Remote),
        ("[2001:db8::1]", "2001:db8::1", Reach::Remote),
        (
            "localhost.example.com",
            "localhost.example.com",
            Reach::Remote,
        ),
        (
            "127.0.0.1.example.com",
            "127.0.0.1.example.com",
            Reach::Remote,
        ),
        ("0.0.0.0", "0.0.0.0", Reach::Remote),
        (
            "%2Fvar%2Frun%2Fpostgresql",
            "/var/run/postgresql",
            Reach::Socket,
        ),
    ];

    const ADDRESSES: [(&str, Reach); 5] = [
        ("127.0.0.1", Reach::Loopback),
        ("::1", Reach::Loopback),
        ("10.0.0.5", Reach::Remote),
        ("2001:db8::1", Reach::Remote),
        ("0.0.0.0", Reach::Remote),
    ];

    #[derive(Debug, Clone)]
    struct Connection {
        url: bool,
        targets: Vec<Target>,
        hostaddr: Option<(&'static str, Reach)>,
        modes: Vec<(&'static str, String)>,
    }

    impl Connection {
        fn render(&self) -> String {
            let mut params: Vec<String> = Vec::new();
            if let Some((address, _)) = self.hostaddr {
                params.push(format!("hostaddr={address}"));
            }
            params.extend(
                self.modes
                    .iter()
                    .map(|(key, value)| format!("{key}={value}")),
            );
            if self.url {
                let hosts: Vec<&str> = self.targets.iter().map(|target| target.0).collect();
                let query = if params.is_empty() {
                    String::new()
                } else {
                    format!("?{}", params.join("&"))
                };

                return format!("postgresql://u:p@{}/db{query}", hosts.join(","));
            }
            let hosts: Vec<&str> = self.targets.iter().map(|target| target.1).collect();

            format!("host={} user=u {}", hosts.join(","), params.join(" "))
        }

        fn any(&self, reach: Reach) -> bool {
            self.targets.iter().any(|target| target.2 == reach)
                || self.hostaddr.is_some_and(|(_, found)| found == reach)
        }
    }

    fn mode() -> impl Strategy<Value = (&'static str, String)> {
        let documented = proptest::sample::select(vec![
            "disable",
            "allow",
            "prefer",
            "require",
            "verify-ca",
            "verify-full",
            "bogus",
        ]);
        let key = prop_oneof![4 => Just("sslmode"), 1 => Just("SSLMODE")];

        (key, documented, any::<u16>()).prop_map(|(key, value, mask)| {
            let value = value
                .chars()
                .enumerate()
                .map(|(index, letter)| {
                    if mask & (1 << (index % 16)) == 0 {
                        letter
                    } else {
                        letter.to_ascii_uppercase()
                    }
                })
                .collect();

            (key, value)
        })
    }

    fn connection() -> impl Strategy<Value = Connection> {
        let target = proptest::sample::select(TARGETS.to_vec());
        let loopback = proptest::sample::select(TARGETS[..4].to_vec());
        let targets = prop_oneof![
            3 => proptest::collection::vec(target, 1..=3),
            1 => proptest::collection::vec(loopback, 1..=3),
        ];
        let modes = proptest::collection::vec(mode(), 0..=2);
        let hostaddr =
            proptest::option::weighted(0.3, proptest::sample::select(ADDRESSES.to_vec()));
        let random = (any::<bool>(), targets, hostaddr, modes).prop_map(
            |(url, targets, hostaddr, modes)| Connection {
                url,
                targets,
                hostaddr,
                modes,
            },
        );
        let hosted_without_a_mode = any::<bool>().prop_map(|url| Connection {
            url,
            targets: vec![TARGETS[4]],
            hostaddr: None,
            modes: Vec::new(),
        });
        let address_behind_localhost = (any::<bool>(), proptest::collection::vec(mode(), 0..=1))
            .prop_map(|(url, modes)| Connection {
                url,
                targets: vec![TARGETS[0]],
                hostaddr: Some(ADDRESSES[2]),
                modes,
            });

        // The fixed arms are the shapes random draws seldom take.
        prop_oneof![
            18 => random,
            1 => hosted_without_a_mode,
            1 => address_behind_localhost,
        ]
    }

    /// The table of `docs/cli/cli.md`, "Database connection".
    fn assert_the_documented_choice(
        connection: &Connection,
        prepared: &Result<PreparedConnect>,
    ) -> std::result::Result<(), TestCaseError> {
        let url = connection.render();
        let choice = prepared
            .as_ref()
            .ok()
            .map(|prepared| (prepared.tls, prepared.config.get_ssl_mode()));
        let tls = Some((TlsChoice::Rustls, SslMode::Require));
        let cleartext = Some((TlsChoice::NoTls, SslMode::Disable));
        let remote = connection.any(Reach::Remote);
        if remote {
            prop_assert!(choice.is_none() || choice == tls, "{url}: {choice:?}");
        }
        let mode = connection
            .modes
            .first()
            .map(|(_, value)| value.to_ascii_lowercase());
        let mode = mode.as_deref();
        // Postgres spells its keywords in lowercase, so `SSLMODE` is an unknown one.
        let unknown = connection.modes.iter().any(|(key, _)| *key != "sslmode");
        if unknown || connection.modes.len() > 1 || mode == Some("bogus") {
            prop_assert!(choice.is_none(), "{url}: {choice:?}");

            return Ok(());
        }
        let wants_cleartext = matches!(mode, Some("disable" | "allow"));
        let wants_tls = matches!(mode, Some("require" | "verify-ca" | "verify-full"));
        let socket = connection.any(Reach::Socket);
        let loopback = connection.any(Reach::Loopback);
        match (remote, socket) {
            (true, false) if wants_cleartext => prop_assert!(choice.is_none(), "{url}: {choice:?}"),
            (true, false) => prop_assert_eq!(choice, tls, "{}", url),
            (false, false) if wants_tls => prop_assert_eq!(choice, tls, "{}", url),
            (false, false) => prop_assert_eq!(choice, cleartext, "{}", url),
            (false, true) if !loopback => prop_assert_eq!(choice, cleartext, "{}", url),
            _ => {}
        }

        Ok(())
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(512))]

        #[test]
        fn only_loopback_and_sockets_may_connect_without_tls(connection in connection()) {
            assert_the_documented_choice(&connection, &prepare_connect(&connection.render()))?;
        }
    }
}

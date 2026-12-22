//! A connection string read the way the driver reads it: where its parameters
//! and its password are written, and which endpoints and project it names.

use std::fmt::Write as _;
use std::iter::Peekable;
use std::ops::Range;
use std::str::{CharIndices, FromStr};

use postgres::Config;
use postgres::config::Host;

use crate::project_ref::ProjectRef;
use crate::tls_url::{self, is_loopback_host, percent_decode};

/// The prefixes the driver reads a URL by; anything else is a key-value string.
const URL_SCHEMES: [&str; 2] = ["postgres://", "postgresql://"];

const POOLER_SUFFIX: &str = ".pooler.supabase.com";

const DIRECT_PREFIX: &str = "db.";

const DIRECT_SUFFIX: &str = ".supabase.co";

// MARK: - where a connection string writes what

/// One `key=value` parameter: a URL's query pair, or a key-value string's.
#[derive(Debug, Clone)]
pub(crate) struct Param {
    /// The key as the driver reads it.
    pub(crate) key: String,
    /// The value: a URL's as written, percent-encoded; a key-value string's
    /// with its quotes and backslashes resolved.
    pub(crate) value: String,
    /// Where the whole pair is written.
    pub(crate) pair: Range<usize>,
    /// Where the value is written, quotes included.
    pub(crate) written: Range<usize>,
}

/// Where a connection string writes its parts.
#[derive(Debug, Clone)]
pub(crate) struct Layout {
    pub(crate) is_url: bool,
    /// A URL's `:password` in the user information, the colon included.
    pub(crate) userinfo_password: Option<Range<usize>>,
    /// Where a URL's host list starts.
    pub(crate) host_start: usize,
    /// Where a URL's `?` is.
    pub(crate) query: Option<usize>,
    pub(crate) params: Vec<Param>,
}

/// The parts of `conn`, or `None` for a key-value string the driver's syntax
/// does not cover.
pub(crate) fn layout(conn: &str) -> Option<Layout> {
    match URL_SCHEMES.iter().find(|scheme| conn.starts_with(**scheme)) {
        Some(scheme) => Some(url_layout(conn, scheme.len())),
        None => conninfo_layout(conn),
    }
}

/// The driver takes everything up to the first `@` as the user information, a
/// raw `/` or `?` included. An `@` inside an `sslrootcert` path is not that one:
/// the key leaves the string before the driver reads it.
fn url_layout(conn: &str, start: usize) -> Layout {
    let at = conn[start..]
        .find('@')
        .filter(|&at| !conn[start..start + at].contains("sslrootcert="))
        .map(|at| start + at);
    let userinfo_password =
        at.and_then(|at| conn[start..at].find(':').map(|colon| start + colon..at));
    let host_start = at.map_or(start, |at| at + 1);
    let query = conn[host_start..].find('?').map(|found| host_start + found);
    let params = query.map_or_else(Vec::new, |query| query_params(conn, query + 1));

    Layout {
        is_url: true,
        userinfo_password,
        host_start,
        query,
        params,
    }
}

fn query_params(conn: &str, start: usize) -> Vec<Param> {
    let mut at = start;
    let mut params = Vec::new();
    for pair in conn[start..].split('&') {
        let end = at + pair.len();
        if !pair.is_empty() {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            params.push(Param {
                key: percent_decode(key).unwrap_or_else(|| key.to_owned()),
                value: value.to_owned(),
                pair: at..end,
                written: end - value.len()..end,
            });
        }
        at = end + 1;
    }

    params
}

type Chars<'a> = Peekable<CharIndices<'a>>;

fn skip_spaces(chars: &mut Chars<'_>) {
    while chars.next_if(|(_, found)| found.is_whitespace()).is_some() {}
}

fn position(chars: &mut Chars<'_>, end: usize) -> usize {
    chars.peek().map_or(end, |&(at, _)| at)
}

/// The driver's key-value grammar: spaces around `=`, single quotes, and a
/// backslash before any character of a value.
fn conninfo_layout(conn: &str) -> Option<Layout> {
    let mut chars = conn.char_indices().peekable();
    let mut params = Vec::new();
    loop {
        skip_spaces(&mut chars);
        let start = position(&mut chars, conn.len());
        if start == conn.len() {
            break;
        }

        while chars
            .next_if(|(_, found)| !found.is_whitespace() && *found != '=')
            .is_some()
        {}
        let key = &conn[start..position(&mut chars, conn.len())];
        skip_spaces(&mut chars);
        // The driver stops at a bare `=` and ignores the rest, which would hide a password.
        if key.is_empty() || chars.next_if(|(_, found)| *found == '=').is_none() {
            return None;
        }

        skip_spaces(&mut chars);
        let from = position(&mut chars, conn.len());
        let value = conninfo_value(&mut chars)?;
        let to = position(&mut chars, conn.len());
        params.push(Param {
            key: key.to_owned(),
            value,
            pair: start..to,
            written: from..to,
        });
    }

    Some(Layout {
        is_url: false,
        userinfo_password: None,
        host_start: 0,
        query: None,
        params,
    })
}

fn conninfo_value(chars: &mut Chars<'_>) -> Option<String> {
    let quoted = chars.next_if(|(_, found)| *found == '\'').is_some();
    let mut value = String::new();
    while let Some(&(_, found)) = chars.peek() {
        if quoted && found == '\'' {
            chars.next();

            return Some(value);
        }
        if !quoted && found.is_whitespace() {
            break;
        }

        chars.next();
        if found == '\\' {
            value.extend(chars.next().map(|(_, escaped)| escaped));
        } else {
            value.push(found);
        }
    }

    (!quoted && !value.is_empty()).then_some(value)
}

// MARK: - writing a connection string again

/// `conn` with the pairs `replace` answers `None` for left out, each other one
/// as `replace` writes it, and the `added` pairs at the end.
pub(crate) fn rewrite(
    conn: &str,
    layout: &Layout,
    replace: impl Fn(&Param) -> Option<String>,
    added: &[(&str, &str)],
) -> String {
    let mut pairs: Vec<String> = layout.params.iter().filter_map(replace).collect();
    pairs.extend(added.iter().map(|&(key, value)| {
        let value = if layout.is_url {
            percent_encode(value)
        } else {
            quote_conninfo(value)
        };

        format!("{key}={value}")
    }));
    if !layout.is_url {
        return pairs.join(" ");
    }

    let head = &conn[..layout.query.unwrap_or(conn.len())];
    if pairs.is_empty() {
        return head.to_owned();
    }

    format!("{head}?{}", pairs.join("&"))
}

fn percent_encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/') {
            encoded.push(char::from(byte));
        } else {
            // Writing to a String cannot fail.
            let _ = write!(encoded, "%{byte:02X}");
        }
    }

    encoded
}

fn quote_conninfo(value: &str) -> String {
    let bare = !value.is_empty()
        && !value
            .chars()
            .any(|found| found.is_whitespace() || found == '\'' || found == '\\');
    if bare {
        return value.to_owned();
    }

    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
}

// MARK: - what a connection string names

/// The driver's own reading of `conn`, without the policy
/// [`tls_url::prepare_connect`] adds.
pub(crate) fn parse(conn: &str) -> Option<Config> {
    Config::from_str(&tls_url::driver_url(conn)).ok()
}

/// The endpoints and the user of a connection string that names at least one
/// endpoint.
pub(crate) struct Target {
    config: Config,
}

impl Target {
    pub(crate) fn read(conn: &str) -> Option<Self> {
        let config = parse(conn)?;
        let named = !config.get_hosts().is_empty() || !config.get_hostaddrs().is_empty();

        named.then_some(Self { config })
    }

    /// Whether every host and `hostaddr` is loopback or a Unix socket.
    pub(crate) fn is_local(&self) -> bool {
        !tls_url::has_remote_tcp(&self.config)
    }

    /// Whether the string reaches a hosted project: it leaves this machine, or
    /// it names a project from it, as a tunnel does.
    pub(crate) fn is_hosted(&self) -> bool {
        !self.is_local() || self.project_ref().is_some()
    }

    /// The `db.<ref>.supabase.co` host, or the `<user>.<ref>` user of a pooler
    /// reached by its host or through a tunnel on this machine.
    pub(crate) fn project_ref(&self) -> Option<ProjectRef> {
        let hosts: Vec<String> = self.host_names().map(normalized).collect();
        let direct = hosts.iter().find_map(|host| {
            let label = host
                .strip_prefix(DIRECT_PREFIX)?
                .strip_suffix(DIRECT_SUFFIX)?;

            ProjectRef::parse(label).ok()
        });
        let pooled = self.is_local() || hosts.iter().any(|host| host.ends_with(POOLER_SUFFIX));

        direct.or_else(|| {
            let (name, reference) = self.config.get_user()?.rsplit_once('.')?;
            if !pooled || name.is_empty() {
                return None;
            }

            ProjectRef::parse(reference).ok()
        })
    }

    /// The first host, else `hostaddr`, that is not this machine.
    pub(crate) fn host_name(&self) -> Option<String> {
        self.host_names()
            .find(|name| !is_loopback_host(name))
            .map(ToOwned::to_owned)
            .or_else(|| {
                self.config
                    .get_hostaddrs()
                    .iter()
                    .find(|address| !address.is_loopback())
                    .map(ToString::to_string)
            })
    }

    /// Whether the string leaves this machine for Supabase hosts only, whose
    /// certificates chain to Supabase's own root.
    pub(crate) fn is_supabase_hosted(&self) -> bool {
        let remote: Vec<String> = self
            .host_names()
            .filter(|name| !is_loopback_host(name))
            .map(normalized)
            .collect();

        !remote.is_empty()
            && remote
                .iter()
                .all(|host| host.ends_with(DIRECT_SUFFIX) || host.ends_with(POOLER_SUFFIX))
    }

    fn host_names(&self) -> impl Iterator<Item = &str> {
        self.config
            .get_hosts()
            .iter()
            .filter_map(|host| match host {
                Host::Tcp(name) => Some(name.as_str()),
                #[cfg(unix)]
                Host::Unix(_) => None,
            })
    }
}

/// A host name as DNS compares it.
fn normalized(host: &str) -> String {
    host.trim_end_matches('.').to_ascii_lowercase()
}

/// Generated connection strings that carry a password, in every form the
/// driver reads one from.
#[cfg(test)]
pub(crate) mod test_support {
    use proptest::prelude::*;

    use super::percent_encode;

    /// Every generated password starts and ends with a mark no other part of a
    /// connection string holds, so a partly shown one is found too.
    const HEAD: &str = "Qz7";
    const TAIL: &str = "Jx9";

    #[derive(Debug, Clone)]
    pub(crate) struct Secret {
        pub(crate) password: String,
    }

    impl Secret {
        pub(crate) fn shows(text: &str) -> bool {
            text.contains(HEAD) || text.contains(TAIL)
        }
    }

    #[derive(Debug, Clone)]
    pub(crate) struct Generated {
        pub(crate) text: String,
        pub(crate) secret: Secret,
        /// Whether the string holds no white space, as a URL quoted in a message.
        pub(crate) is_one_word: bool,
    }

    #[derive(Debug, Clone, Copy)]
    enum Form {
        Userinfo,
        RawUserinfo,
        Query,
        RawQuery,
        Quoted,
        Escaped,
    }

    const HOSTS: [&str; 7] = [
        "db.abcdefghijklmnopqrst.supabase.co",
        "aws-0-eu-central-1.pooler.supabase.com",
        "db.example.com",
        "localhost",
        "127.0.0.1",
        "[::1]",
        "10.0.0.5",
    ];

    fn render(form: Form, user: &str, password: &str, host: &str, spaced: bool) -> String {
        // A raw URL keeps every character but the ones the driver reads as syntax.
        let raw = password.replace('%', "%25").replace('@', "%40");
        let bare_host = host.trim_matches(['[', ']']);
        let equals = if spaced { " = " } else { "=" };
        let url = format!("postgresql://{user}@{host}:5432/postgres?sslmode=require");
        match form {
            Form::Userinfo => format!(
                "postgresql://{user}:{}@{host}:5432/postgres?sslmode=require",
                percent_encode(password).replace('/', "%2F")
            ),
            Form::RawUserinfo => {
                format!("postgresql://{user}:{raw}@{host}:5432/postgres?sslmode=require")
            }
            Form::Query => format!("{url}&password={}", percent_encode(password)),
            Form::RawQuery => format!("{url}&password={}", raw.replace('&', "%26")),
            Form::Quoted => format!(
                "host{equals}{bare_host} user{equals}{user} password{equals}'{}' dbname=postgres",
                password.replace('\\', "\\\\").replace('\'', "\\'")
            ),
            Form::Escaped => {
                let value: String = password
                    .chars()
                    .flat_map(|found| {
                        let escape = found.is_whitespace() || matches!(found, '\\' | '\'');

                        escape.then_some('\\').into_iter().chain([found])
                    })
                    .collect();

                format!("host{equals}{bare_host} user{equals}{user} password{equals}{value}")
            }
        }
    }

    pub(crate) fn connection() -> impl Strategy<Value = Generated> {
        let form = prop_oneof![
            Just(Form::Userinfo),
            Just(Form::RawUserinfo),
            Just(Form::Query),
            Just(Form::RawQuery),
            Just(Form::Quoted),
            Just(Form::Escaped),
        ];
        let user = prop_oneof![
            Just("postgres".to_owned()),
            "[a-z][a-z_]{0,8}(\\.abcdefghijklmnopqrst)?",
        ];
        let middle = "[A-Za-z0-9@/:'\" %?#&=\\\\é.-]{0,16}";

        (
            form,
            user,
            middle,
            proptest::sample::select(HOSTS.to_vec()),
            any::<bool>(),
        )
            .prop_map(|(form, user, middle, host, spaced)| {
                let password = format!("{HEAD}{middle}{TAIL}");
                let text = render(form, &user, &password, host, spaced);

                Generated {
                    is_one_word: !text.contains(char::is_whitespace),
                    secret: Secret { password },
                    text,
                }
            })
    }
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    const REF: &str = "abcdefghijklmnopqrst";

    /// What a string says: whether it stays on this machine, its ref, and its
    /// first remote host.
    fn read(conn: &str) -> Option<(bool, Option<String>, Option<String>)> {
        Target::read(conn).map(|target| {
            (
                target.is_local(),
                target.project_ref().map(|found| found.to_string()),
                target.host_name(),
            )
        })
    }

    #[test]
    fn a_project_is_named_by_its_direct_host_or_its_pooler_user() {
        let pooler = "aws-0-eu-central-1.pooler.supabase.com";
        for (conn, host) in [
            (
                format!("postgresql://postgres:pw@db.{REF}.supabase.co:5432/postgres"),
                format!("db.{REF}.supabase.co"),
            ),
            (
                format!("host=DB.{REF}.SUPABASE.CO user=postgres"),
                format!("DB.{REF}.SUPABASE.CO"),
            ),
            (
                format!("postgresql:///postgres?host=db.{REF}.supabase.co"),
                format!("db.{REF}.supabase.co"),
            ),
            (
                format!("postgresql://prisma.{REF}:pa/ss@{pooler}:6543/postgres"),
                pooler.to_owned(),
            ),
        ] {
            assert_eq!(
                read(&conn),
                Some((false, Some(REF.to_owned()), Some(host))),
                "{conn}"
            );
        }
        assert_eq!(
            read(&format!(
                "postgres://prisma.{REF}:pw@127.0.0.1:6543/postgres"
            )),
            Some((true, Some(REF.to_owned()), None))
        );
    }

    #[test]
    fn a_remote_host_that_names_no_project_is_known_by_its_name() {
        for (conn, host) in [
            (
                "postgresql://postgres@db.example.com/postgres",
                "db.example.com",
            ),
            (
                "postgresql://app.prod@db.example.com/postgres",
                "db.example.com",
            ),
            ("host=localhost,10.0.0.5 user=postgres", "10.0.0.5"),
            ("host=localhost hostaddr=10.0.0.5", "10.0.0.5"),
            (
                "postgresql://postgres.pooler-dev@pool.example/postgres",
                "pool.example",
            ),
        ] {
            assert_eq!(
                read(conn),
                Some((false, None, Some(host.to_owned()))),
                "{conn}"
            );
        }
    }

    #[test]
    fn loopback_and_sockets_stay_on_this_machine() {
        for conn in [
            "postgresql://postgres:pw@127.0.0.1:54322/postgres",
            "postgresql://postgres@[::1]/postgres",
            "postgresql://postgres.pooler-dev:pw@127.0.0.1:54329/postgres",
            "host=localhost hostaddr=127.0.0.1 user=postgres",
            "postgresql://postgres@%2Fvar%2Frun%2Fpostgresql/postgres",
        ] {
            assert_eq!(read(conn), Some((true, None, None)), "{conn}");
        }
    }

    #[test]
    fn a_string_that_names_no_endpoint_is_not_a_target() {
        for conn in [
            "",
            "user=postgres",
            "postgresql:///postgres",
            "not a connection",
        ] {
            assert_eq!(read(conn), None, "{conn}");
        }
    }

    #[test]
    fn only_supabase_hosts_take_the_supabase_root() {
        for (conn, expected) in [
            ("host=db.x.supabase.co", true),
            ("host=a.pooler.supabase.com.", true),
            ("host=db.example.com", false),
            ("host=db.x.supabase.co,db.example.com", false),
            ("host=db.x.supabase.co.example.com", false),
            ("host=localhost", false),
        ] {
            let target = Target::read(conn).unwrap();

            assert_eq!(target.is_supabase_hosted(), expected, "{conn}");
        }
    }
}

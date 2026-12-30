#!/usr/bin/env bash
# Run TLC on one TLA+ module under properties/tla/.
# Usage: tools/run-tlc.sh <module-basename>   (e.g. prop_001_cursor_monotonic)
set -euo pipefail

base="${1:?usage: run-tlc.sh <module-basename>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"   # packages/protocol
jar="$here/tools/tla2tools.jar"
tla="$here/properties/tla/$base.tla"
cfg="$here/properties/tla/$base.cfg"

# ── download-on-demand ────────────────────────────────────────────────────────
EXPECTED_SHA="660e7b331afbf57249801377f8352d12d953c838bf94e1dedd6b4c42bc6766c8"
TLA_JAR_URL="https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar"

# shasum is available on macOS and most Linux distros.
sha_of() { shasum -a 256 "$1" | awk '{print $1}'; }

# Verify a fresh download before publishing it to concurrent runs.
if [[ ! -f "$jar" || "$(sha_of "$jar")" != "$EXPECTED_SHA" ]]; then
  tmp="$(mktemp "$jar.tmp.XXXXXXXX")"
  trap 'rm -f "$tmp"' EXIT
  echo "run-tlc: downloading tla2tools.jar v1.8.0 ..." >&2
  curl -fsSL -o "$tmp" "$TLA_JAR_URL" || { echo "run-tlc: download failed" >&2; exit 4; }
  actual_sha="$(sha_of "$tmp")"
  if [[ "$actual_sha" != "$EXPECTED_SHA" ]]; then
    echo "run-tlc: checksum mismatch for tla2tools.jar" >&2
    echo "  expected: $EXPECTED_SHA" >&2
    echo "  actual:   $actual_sha" >&2
    exit 5
  fi
  mv "$tmp" "$jar"
  trap - EXIT
fi
# ── end download-on-demand ───────────────────────────────────────────────────

for f in "$tla" "$cfg"; do
  [ -f "$f" ] || { echo "run-tlc: missing $f" >&2; exit 2; }
done

command -v java >/dev/null 2>&1 || { echo "run-tlc: java not on PATH (need JRE 17+)" >&2; exit 3; }

# -workers 1 keeps output deterministic for CI logs; TLC runs in the module dir
# so it finds the .cfg by relative name and writes scratch there (gitignored).
cd "$here/properties/tla"
exec java -XX:+UseParallelGC -jar "$jar" -workers 1 -config "$base.cfg" "$base.tla"

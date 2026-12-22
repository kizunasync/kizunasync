#!/usr/bin/env bash
# Runs the Kotlin client's tests inside the Android device on adb and, with the
# argument `with-example`, starts examples/todo-android and requires its process
# to stay alive. The android-device job of ci.yml calls it on a booted emulator,
# with the native libraries and the example's debug APK already built.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APK="$ROOT/examples/todo-android/app/build/outputs/apk/debug/app-debug.apk"
PACKAGE="com.kizunasync.todo"
EXAMPLES="${1:-}"

fail() {
  echo "error: $1" >&2
  adb logcat -d | tail -200 >&2
  exit 1
}

case "$EXAMPLES" in
  with-example | client-only) ;;
  *)
    echo "usage: $0 with-example|client-only" >&2
    exit 1
    ;;
esac

cd "$ROOT/crates/kizunasync-ffi/bindings/kotlin"
./gradlew :android:connectedDebugAndroidTest --no-daemon

if [[ "$EXAMPLES" != "with-example" ]]; then
  exit 0
fi

adb install -r "$APK"
adb logcat -c
adb shell am start -W -n "$PACKAGE/.MainActivity" || fail "$PACKAGE did not start"

first=""
for _ in 1 2 3 4 5; do
  sleep 2
  pid="$(adb shell pidof "$PACKAGE" || true)"
  if [[ -z "$pid" || "$pid" != "${first:-$pid}" ]]; then
    fail "the $PACKAGE process did not stay alive"
  fi
  first="$pid"
done

# Captured whole: a grep that stops at its first match would break the pipe and hide it under pipefail.
log="$(adb logcat -d)"
if [[ "$log" == *"FATAL EXCEPTION"* ]]; then
  fail "the log holds a FATAL EXCEPTION"
fi
echo "$PACKAGE stayed alive"

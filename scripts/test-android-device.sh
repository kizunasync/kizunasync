#!/usr/bin/env bash
# Runs the Kotlin client's tests inside the Android device on adb and, with the
# argument `with-example`, starts the shrunk release build of
# examples/todo-android and requires it to open its database and stay alive. The
# android-device job of ci.yml calls it on a booted emulator whose image allows
# `adb root`, with the native libraries and that APK already built.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APK="$ROOT/examples/todo-android/app/build/outputs/apk/release/app-release.apk"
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

adb root
adb wait-for-device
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
# The database TodoViewModel.boot names in examples/todo-android.
files="$(adb shell ls "/data/data/$PACKAGE/files" || true)"
if [[ "$files" != *"kizunasync-todos.sqlite"* ]]; then
  fail "$PACKAGE did not open its database (files: '$files')"
fi
echo "$PACKAGE opened its database and stayed alive"

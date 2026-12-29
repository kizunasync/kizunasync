#!/usr/bin/env bash
# Runs the Kotlin client's tests inside the Android device on adb and, with the
# argument `with-example`, starts the shrunk release build of
# examples/todo-android and requires it to queue and read a todo and stay alive. The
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
probe="$(bun -e 'console.log(crypto.randomUUID())')"
adb shell am start -W -n "$PACKAGE/.MainActivity" --es ksyncTodoProbe "$probe" || fail "$PACKAGE did not start"

first=""
receipt=""
for attempt in {1..10}; do
  sleep 2
  pid="$(adb shell pidof "$PACKAGE" || true)"
  if [[ -z "$pid" || "$pid" != "${first:-$pid}" ]]; then
    fail "the $PACKAGE process did not stay alive"
  fi
  first="$pid"
  receipt="$(adb shell cat "/data/data/$PACKAGE/cache/kizunasync-todo.txt" 2>/dev/null || true)"
  if [[ "$receipt" == "$probe" && "$attempt" -ge 5 ]]; then
    break
  fi
done

# Captured whole: a grep that stops at its first match would break the pipe and hide it under pipefail.
log="$(adb logcat -d)"
if [[ "$log" == *"FATAL EXCEPTION"* ]]; then
  fail "the log holds a FATAL EXCEPTION"
fi
if [[ "$receipt" != "$probe" ]]; then
  fail "$PACKAGE did not confirm a local write and read on this launch"
fi
echo "$PACKAGE queued and read a local todo and stayed alive."

#!/usr/bin/env bash
# Installs a release APK of examples/todo-expo on the Android device on adb, starts
# it, and requires the app to report the Rust engine. The expo-android job of
# ci.yml calls it on a booted emulator whose image allows `adb root`.
set -euo pipefail

APK="${1:?usage: $0 <apk>}"
# expo.android.package in examples/todo-expo/app.config.js
PACKAGE="com.kizunasync.exampletodo"
# Written by writeEngineProbe in examples/todo-expo/src/kizunasync-shim.ts.
PROBE="/data/data/$PACKAGE/files/kizunasync-engine.txt"

pid=""
fail() {
  echo "error: $1" >&2
  adb logcat -b crash -d -t 80 >&2 || true
  if [[ -n "$pid" ]]; then
    adb logcat -d --pid="$pid" | tail -100 >&2 || true
  fi
  exit 1
}

adb root
adb wait-for-device
adb install -r "$APK"
adb shell test ! -e "$PROBE" || fail "could not confirm a clean launch of $PACKAGE"

# An injected launcher event can succeed before the activity starts.
launch="$(adb shell am start -W -n "$PACKAGE/.MainActivity" -a android.intent.action.MAIN -c android.intent.category.LAUNCHER)" || fail "$PACKAGE did not start"
echo "$launch"
grep -qx 'Status: ok' <<< "$launch" || fail "$PACKAGE did not finish launching"
pid="$(adb shell pidof "$PACKAGE" || true)"
[[ "$pid" =~ ^[0-9]+$ ]] || fail "$PACKAGE has no running process"

read_engine() {
  engine="$(adb shell cat "$PROBE" 2>/dev/null || true)"
  [[ "$(adb shell pidof "$PACKAGE" || true)" == "$pid" ]] || fail "$PACKAGE stopped or restarted"
}

for _ in {1..30}; do
  sleep 2
  read_engine
  if [[ "$engine" == rust ]]; then
    # The engine probe can precede a fatal error during the first React render.
    sleep 10
    read_engine
    [[ "$engine" == rust ]] || fail "$PACKAGE lost the rust engine probe"
    echo "$PACKAGE runs the rust engine"
    exit 0
  fi
done
fail "$PROBE did not report the rust engine within 60 seconds"

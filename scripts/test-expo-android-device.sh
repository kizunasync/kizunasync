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

fail() {
  echo "error: $1" >&2
  adb logcat -d | tail -200 >&2
  exit 1
}

adb root
adb wait-for-device
adb install -r "$APK"
adb shell monkey -p "$PACKAGE" -c android.intent.category.LAUNCHER 1 || fail "$PACKAGE did not start"

deadline=$((SECONDS + 60))
engine=""
until [[ "$engine" == *rust* ]]; do
  if ((SECONDS >= deadline)); then
    fail "$PROBE did not report the rust engine within 60 seconds (read: '$engine')"
  fi
  sleep 2
  engine="$(adb shell cat "$PROBE" 2>/dev/null || true)"
done
echo "$PACKAGE runs the rust engine"

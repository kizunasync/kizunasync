#!/usr/bin/env bash
# The simulator writes a receipt only after Add has queued a row and the board has read it back.
set -euo pipefail

udid="${1:?expected a booted iPhone simulator}"
bundle_id=com.kizunasync.todo-ios
probe="$(uuidgen | tr '[:lower:]' '[:upper:]')"
launch="$(SIMCTL_CHILD_KSYNC_TODO_PROBE="$probe" xcrun simctl launch "$udid" "$bundle_id")"
pid="${launch##*: }"
if [[ ! "$pid" =~ ^[1-9][0-9]*$ ]]; then
  echo "No launch PID for $bundle_id ($launch)." >&2
  exit 1
fi

check_todo_process() {
  xcrun simctl spawn "$udid" launchctl list | awk -v pid="$pid" -v bundle="$bundle_id" '
    $1 == pid && index($3, bundle) { alive = 1 }
    END { exit !alive }
  ' || { echo "$bundle_id process $pid did not stay alive." >&2; exit 1; }
}

container="$(xcrun simctl get_app_container "$udid" "$bundle_id" data)"
receipt="$container/Documents/kizunasync-todo.txt"
for _ in {1..10}; do
  sleep 2
  check_todo_process
  if [[ -f "$receipt" && "$(cat "$receipt")" == "$probe" ]]; then
    sleep 2
    check_todo_process
    echo "todo-ios queued and read a local todo and stayed alive."
    exit 0
  fi
done
echo "todo-ios did not confirm a local write and read on this launch." >&2
exit 1

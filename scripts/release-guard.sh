#!/usr/bin/env bash
set -euo pipefail

refuse() {
  printf '::error::%s\n' "$1" >&2
  exit 1
}

mode="${1:?expected guard or publisher}"
case "$mode" in
  guard) version="${GITHUB_REF_NAME#v}" ;;
  publisher) version="${VERSION_INPUT:?missing publisher version}" ;;
  *) refuse "Unknown release operation" ;;
esac
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || refuse "Invalid version"
[[ "$version" == "$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)" ]] || refuse "Cargo version mismatch"
[[ "$version" == "$(node -p "require('./package.json').version")" ]] || refuse "Package version mismatch"

turso=false
swift_branch=main
npm_tag=latest
if [[ "$version" == *-* ]]; then
  channel="${version#*-}"
  npm_tag="${channel%%.*}"
fi
if [[ "$version" == *[Tt][Uu][Rr][Ss][Oo]* ]]; then
  [[ "$version" =~ ^0\.2\.7-turso\.[1-9][0-9]*$ ]] || refuse "Invalid Turso alpha"
  [[ "$GITHUB_EVENT_NAME" == push && "$GITHUB_WORKFLOW" == release &&
     "$GITHUB_REF" == "refs/tags/v$version" && "$GITHUB_REF_NAME" == "v$version" ]] ||
    refuse "Turso requires the guarded tag workflow"
  turso=true
  swift_branch=turso
  npm_tag=turso
fi

if [[ "$mode" == publisher ]]; then
  [[ "${TURSO_GATE:-false}" == "$turso" ]] || refuse "Publisher channel mismatch"
  {
    echo "VERSION=$version"
    echo "NPM_TAG=$npm_tag"
    echo "SWIFT_BRANCH=$swift_branch"
    echo "TURSO=$turso"
  } >> "$GITHUB_ENV"
  exit 0
fi

[[ "$GITHUB_REF" == "refs/tags/v$version" ]] || refuse "Expected a version tag"
commit="$(git rev-parse --verify "refs/tags/v$version^{commit}")"
[[ "$commit" == "$(git rev-parse --verify HEAD)" && "$commit" == "$(git rev-parse --verify "$GITHUB_SHA^{commit}")" ]] ||
  refuse "The checkout, event and tag must identify the same commit"

if [[ "$turso" == true ]]; then
  [[ "$(git cat-file -t "refs/tags/v$version")" == tag ]] || refuse "Expected an annotated Turso tag"
  [[ "$commit" == "$(git rev-parse --verify refs/remotes/origin/feat/turso-expo58)" ]] ||
    refuse "The Turso tag must point at the current feat/turso-expo58 tip"
  merges="$(gh api --paginate "repos/$GITHUB_REPOSITORY/pulls?state=closed&base=feat%2Fturso-expo58&per_page=100" \
    --jq '.[] | select(.merged_at != null and .base.ref == "feat/turso-expo58") | .merge_commit_sha')"
  grep -Fxq "$commit" <<<"$merges" || refuse "No merged Turso pull request matches the tag"
else
  git merge-base --is-ancestor "$commit" origin/main || refuse "The release commit must be reachable from origin/main"
fi

{
  echo "version=$version"
  echo "turso=$turso"
} >> "$GITHUB_OUTPUT"

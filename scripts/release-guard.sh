#!/usr/bin/env bash
# Checks a release tag before anything is built or published, and derives its npm dist-tag.
set -euo pipefail
refuse() { printf '::error::%s\n' "$1" >&2; exit 1; }
tag="${1:?usage: release-guard.sh v<version>}"
version="${tag#v}"
[[ "$tag" == v* && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || refuse "Invalid version tag: $tag"
[[ "$version" == "$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)" ]] || refuse "Cargo.toml does not carry $version"
[[ "$version" == "$(node -p "require('./package.json').version")" ]] || refuse "package.json does not carry $version"
grep -Eq "^## \[${version//./\\.}\] - [0-9]{4}-[0-9]{2}-[0-9]{2}$" CHANGELOG.md || refuse "CHANGELOG.md has no dated $version section"
[[ "$(git cat-file -t "refs/tags/$tag")" == tag ]] || refuse "$tag must be an annotated tag"
commit="$(git rev-parse --verify "refs/tags/$tag^{commit}")"
[[ "$commit" == "$(git rev-parse --verify HEAD)" ]] || refuse "The checkout is not at $tag"
[[ "${GITHUB_REF:-}" == "refs/tags/$tag" ]] || refuse "Run the release from refs/tags/$tag"
[[ "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || refuse "The workflow revision is missing or invalid"
[[ "$(git rev-parse --verify "${GITHUB_SHA}^{commit}")" == "$commit" ]] || refuse "The workflow revision does not match $tag"
git merge-base --is-ancestor "$commit" origin/main || refuse "$tag is not on origin/main"
npm_tag=latest prerelease=false
if [[ "$version" == *-* ]]; then
  npm_tag="${version#*-}" npm_tag="${npm_tag%%.*}" prerelease=true
  [[ "$npm_tag" =~ ^[a-z][a-z-]*$ ]] || refuse "The prerelease must start with a word, as in 1.0.0-rc.1"
fi
printf '%s\n' "version=$version" "npm_tag=$npm_tag" "prerelease=$prerelease" "commit=$commit" >> "$GITHUB_OUTPUT"

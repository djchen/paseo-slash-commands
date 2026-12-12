#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }

[[ ${1:-} == prepare || ${1:-} == draft ]] || fail "Expected prepare or draft."
if [[ $1 == draft ]]; then
  VERSION=${GITHUB_HEAD_REF#release/v}
  previous=$(git show HEAD^:package.json | jq -er .version)
  target=$(git rev-parse HEAD)
else
  previous=$(jq -er .version package.json)
fi

part='(0|[1-9][0-9]*)'
[[ $VERSION =~ ^$part\.$part\.$part$ ]] || fail "Expected X.Y.Z without leading zeros."
printf '%s\n' "$previous" "$VERSION" | sort -uVC || fail "Version must exceed $previous."

tag="v$VERSION"
branch="release/$tag"
marker="<!-- slash-commands-release:$tag -->"

check_version() {
  jq -es --arg v "$1" '.[0].version == $v and .[1].version == $v and
    .[1].packages[""].version == $v' package.json package-lock.json >/dev/null ||
    fail "Package and lockfile must agree on $1."
}

if [[ $1 == draft ]]; then
  jq -e --arg marker "$marker" '.pull_request.body | contains($marker)' \
    "$GITHUB_EVENT_PATH" >/dev/null || fail "Missing release PR marker."
  check_version "$VERSION"
else
  check_version "$previous"
fi

gh auth setup-git
# Include unpublished drafts, and resolve annotated tags to their commits.
release=$(gh api --paginate 'repos/{owner}/{repo}/releases?per_page=100' \
  --jq ".[] | select(.tag_name == \"$tag\") | if .draft then .target_commitish else \"published\" end")
refs=$(git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}" "refs/heads/$branch")
commit=$(awk '$2 ~ /^refs\/tags\// {sha=$1} END {print sha}' <<<"$refs")

if [[ $1 == draft ]]; then
  [[ -z $commit || $commit == "$target" ]] || fail "$tag points to another commit."
  if [[ $release == "$target" || ($release == published && $commit == "$target") ]]; then
    echo "Release $tag already exists at $target."
    exit 0
  fi
  [[ -z $release ]] || fail "Conflicting release for $tag."
  gh release create "$tag" --target "$target" --draft --generate-notes --title "$tag"
  exit 0
fi

[[ -z $commit && -z $release ]] || fail "Tag or release $tag already exists."
pr=$(gh pr list --base main --head "$branch" --state open --json isCrossRepository,url \
  --jq '.[] | select(.isCrossRepository == false) | .url')
if [[ -n $pr ]]; then
  echo "Release PR already open: $pr"
  exit 0
fi
[[ -z $refs ]] || fail "$branch exists without an open PR. Inspect it before retrying."

npm version "$VERSION" --no-git-tag-version --ignore-scripts
check_version "$VERSION"
bot="${APP_SLUG}[bot]"
id=$(gh api "users/$bot" --jq .id)
git config user.name "$bot"
git config user.email "$id+$bot@users.noreply.github.com"
title="chore: prepare $tag release"
git switch -c "$branch"
git add package.json package-lock.json
git commit -m "$title"
git push origin "$branch"
gh pr create --base main --head "$branch" --title "$title" --body "$marker

### Type of change
- [x] CI, build, or dependencies

### Summary
Bump the package and lockfile from $previous to $VERSION. Merging drafts $tag for review.

### Verification
Checked both files against $VERSION. Wait for required CI checks before merging.

### Checklist
- [x] One focused change
- [x] Version metadata verified"

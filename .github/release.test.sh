#!/usr/bin/env bash
# Run from the repository root. Only the local bare repository receives pushes.
set -euo pipefail
script=$PWD/.github/release.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git init -q --bare "$tmp/origin"
git init -q -b main "$tmp/work"
cd "$tmp/work"
git remote add origin "$tmp/origin"
echo '{"name":"fixture","version":"0.9.0"}' >package.json
echo '{"version":"0.9.0","lockfileVersion":3,"packages":{"":{"version":"0.9.0"}}}' >package-lock.json
git add .
git -c user.name=test -c user.email=test@example.org commit -qm initial

gh() {
  case "$1 $2" in
    'auth setup-git') ;;
    'api users/'*) echo 123 ;;
    'api --paginate') echo "${release:-}" ;;
    'pr list') echo "${pr:-}" ;;
    'pr create') jq -n --arg body "${!#}" '{pull_request:{body:$body}}' >"$GITHUB_EVENT_PATH" ;;
    'release create') echo "$*" >>"$tmp/drafts" ;;
    *) return 1 ;;
  esac
}
export -f gh
export tmp APP_SLUG=test GITHUB_EVENT_PATH="$tmp/event"
for version in 0.8.0 0.9.0 0.10.00 v1.0.0 1.0.0-beta; do
  if VERSION=$version bash "$script" prepare; then exit 1; fi
done

export VERSION=0.10.0 GITHUB_HEAD_REF=release/v0.10.0
bash "$script" prepare
git switch -q main
pr=existing bash "$script" prepare
git merge -q --ff-only "$GITHUB_HEAD_REF"
target=$(git rev-parse HEAD)
bash "$script" draft
release=$target bash "$script" draft
git tag v0.10.0
git push -q origin v0.10.0
release=published bash "$script" draft
[[ $(cat "$tmp/drafts") == "release create v0.10.0 --target $target --draft --generate-notes --title v0.10.0" ]]

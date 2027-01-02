#!/usr/bin/env bash
# upgrade-packages.sh: take newer packages, test, and commit what passes.
#
# Our own ax25sdl goes first and by itself, so a bad third-party release cannot hold it back, nor
# the other way round. Each step that fails its tests is undone, and the script then exits 1 so
# that the run is red: nothing is skipped quietly. It commits but does not push.
set -euo pipefail

checks() {
  npm run typecheck && npm run typecheck:examples && npm run build && npm test
}

version() { node -p "require('./package.json').dependencies.ax25sdl"; }

failed=()
take() { # take <what> <commit subject> <command...>
  local what="$1" subject="$2"
  shift 2
  echo "::group::$what"
  # Not `if "$@" && checks`: bash would then ignore set -e inside them.
  local rc=0
  "$@" || rc=$?
  if [ "$rc" -eq 0 ] && ! git diff --quiet; then
    checks || rc=$?
  fi
  echo "::endgroup::"
  if [ "$rc" -ne 0 ]; then
    echo "::error::$what: the upgrade failed, and was not taken. See the log above."
    git diff -- package.json
    git reset -q --hard
    npm ci --silent
    failed+=("$what")
  elif git diff --quiet; then
    echo "$what: nothing newer"
  else
    git commit -qam "$subject"
    git show --stat --format=%s HEAD
  fi
}

upgrade_tables() {
  local was now
  was="$(version)"
  npm install --save "ax25sdl@latest" || return
  now="$(version)"
  [ "$was" = "$now" ] || node scripts/changelog-changed.mjs "- \`ax25sdl\` is now \`$now\` (was \`$was\`)."
}

npm ci
take "ax25sdl" "chore(deps): take the newest ax25sdl tables" upgrade_tables
take "third-party packages" "chore(deps): package upgrades" npm update
[ "${#failed[@]}" -eq 0 ]

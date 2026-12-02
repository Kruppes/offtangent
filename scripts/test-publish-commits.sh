#!/usr/bin/env bash
# Tests for scripts/publish-commits.sh against throwaway local repositories
# (a source repo and a bare "public" repo, PUBLISH_SKIP_FETCH=yes). No network.
#
#   scripts/test-publish-commits.sh
#
# Cases:
#   1. first-parent line (incl. a merge): new script builds exactly the same
#      public commits as the version on origin/main (if available) and the
#      published tip tree equals the source tree minus excludes
#   2. bridge: the public tip names a commit that entered main only as the
#      second parent of a merge; the merge is published as bridge, the next
#      run has nothing to do
#   3. a Source-Commit that is no ancestor of SOURCE_REF aborts
#   4. squash (PUBLISH_SQUASH=yes): one public commit with the tree of the
#      source tip, a neutral message (or the override file), no checks of the
#      squashed messages, a release tag only for the source tip itself; the
#      next normal run has nothing to do, a later commit is published normally
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
script="$here/publish-commits.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/publish-test.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

fail=0
ok() { printf 'PASS %s\n' "$*"; }
bad() { printf 'FAIL %s\n' "$*"; fail=1; }

printf 'zz-never-matches-zz\n' > "$tmp/blocklist"
export BLOCKLIST_FILE="$tmp/blocklist"
export REPLACE_FILE="$tmp/none" MESSAGE_GREP_FILE="$tmp/none" MESSAGE_DIR="$tmp/none"
export PUBLISH_SKIP_FETCH=yes SOURCE_REF=main PUBLISH_BRANCH=main
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
unset PUBLISH_CONFIRM PUBLISH_ALLOW_REPLACE PUBLISH_EXCLUDE

n=0
commit() { # commit <file> <content> <message>
  n=$((n + 1))
  mkdir -p "$(dirname "$1")"
  printf '%s\n' "$2" > "$1"
  git add -A
  GIT_AUTHOR_DATE="2026-01-01T00:00:$(printf '%02d' "$n")Z" GIT_COMMITTER_DATE="2026-01-01T00:00:$(printf '%02d' "$n")Z" \
    git commit -q -m "$3"
}
merge() { # merge <branch> <message>
  n=$((n + 1))
  GIT_AUTHOR_DATE="2026-01-01T00:00:$(printf '%02d' "$n")Z" GIT_COMMITTER_DATE="2026-01-01T00:00:$(printf '%02d' "$n")Z" \
    git merge -q --no-ff "$1" -m "$2"
}
new_repo() { # new_repo <dir>
  rm -rf "$1"; git init -q -b main "$1"; cd "$1"
  git config user.name Src; git config user.email src@example.invalid
}
# bare public repo whose root commit mirrors source commit $1
init_public() {
  local src=$1 pub=$2 tree root
  rm -rf "$pub"; git init -q --bare -b main "$pub"
  rm -f "$tmp/idx"
  GIT_INDEX_FILE="$tmp/idx" git read-tree "$src"
  GIT_INDEX_FILE="$tmp/idx" git rm -q -r -f --cached --ignore-unmatch -- .forgejo >/dev/null
  tree=$(GIT_INDEX_FILE="$tmp/idx" git write-tree)
  root=$(GIT_AUTHOR_NAME=Pub GIT_AUTHOR_EMAIL=pub@example.invalid GIT_COMMITTER_NAME=Pub GIT_COMMITTER_EMAIL=pub@example.invalid \
    git commit-tree "$tree" -m "Offtangent 0.29.0" -m "Source-Commit: $src")
  git push -q "$pub" "$root:refs/heads/main"
}
public_tree_of() { # transformed tree of a source commit
  rm -f "$tmp/idx2"
  GIT_INDEX_FILE="$tmp/idx2" git read-tree "$1"
  GIT_INDEX_FILE="$tmp/idx2" git rm -q -r -f --cached --ignore-unmatch -- .forgejo >/dev/null
  GIT_INDEX_FILE="$tmp/idx2" git write-tree
}

# --- 1. first-parent line ------------------------------------------------------
new_repo "$tmp/src1"
commit a.txt one "feat: a"
base=$(git rev-parse HEAD)
commit b.txt two "feat: b"
git checkout -q -b topic
commit c.txt three "feat: c"
commit .forgejo/ci.yml private "ci: private only"
git checkout -q main
commit a.txt one-two "fix: a"
merge topic "Merge branch 'topic'"
commit .forgejo/ci.yml private2 "ci: private only on main"
commit d.txt four "feat: d"
init_public "$base" "$tmp/pub1.git"
export PUBLISH_URL="$tmp/pub1.git"
out=$("$script" 2>&1) || { bad "1: dry run failed"; printf '%s\n' "$out"; }
line=$(grep 'would publish' <<< "$out" || true)
case "$line" in *"would publish 4 commit(s)"*) ok "1: dry run builds 4 commits (private-only commit skipped)" ;; *) bad "1: $line" ;; esac
grep -q 'bridge' <<< "$out" && bad "1: bridge reported on a first-parent line" || ok "1: no bridge on first-parent line"
if git -C "$here/.." cat-file -e origin/main:scripts/publish-commits.sh 2>/dev/null; then
  git -C "$here/.." show origin/main:scripts/publish-commits.sh > "$tmp/old-publish.sh"
  old=$(bash "$tmp/old-publish.sh" 2>&1 | grep 'would publish' || true)
  if [ -n "$old" ] && [ "$old" = "$line" ]; then ok "1: identical public commits as origin/main version ($old)"
  else bad "1: differs from origin/main version: old='$old' new='$line'"; fi
fi
PUBLISH_CONFIRM=yes "$script" >/dev/null 2>&1 || bad "1: publish failed"
tip=$(git ls-remote "$tmp/pub1.git" refs/heads/main | cut -f1)
git fetch -q "$tmp/pub1.git" main
[ "$(git rev-parse "$tip^{tree}")" = "$(public_tree_of main)" ] && ok "1: public tip tree = source tree minus excludes" || bad "1: tip tree mismatch"
out=$("$script" 2>&1) || bad "1: second run failed"
grep -q 'nothing to publish' <<< "$out" && ok "1: second run has nothing to publish" || bad "1: second run: $(tail -n1 <<< "$out")"

# --- 2. bridge -------------------------------------------------------------------
new_repo "$tmp/src2"
commit a.txt one "feat: a"
commit b.txt two "feat: b"
git checkout -q -b prep
commit p.txt prep1 "prep: one"
commit a.txt one-prep "prep: two"
prep=$(git rev-parse HEAD)
init_public "$prep" "$tmp/pub2.git"
git checkout -q main
commit m1.txt m1 "main: one"
commit m2.txt m2 "main: two"
commit .forgejo/ci.yml private "main: three private"
commit b.txt two-main "main: four"
merge prep "Merge prep into main"
bridge=$(git rev-parse HEAD)
commit e.txt five "feat: after bridge"
export PUBLISH_URL="$tmp/pub2.git"
out=$("$script" 2>&1) || { bad "2: dry run failed"; printf '%s\n' "$out"; }
grep -q "would publish 2 commit(s)" <<< "$out" && ok "2: dry run builds 2 commits (bridge + 1)" || { bad "2: $(grep 'would publish\|ABORT' <<< "$out")"; }
grep -q "bridge: Source-Commit .* (4 first-parent commit(s) before it are folded into it)" <<< "$out" && ok "2: bridge log line" || bad "2: no bridge log line"
grep -q "bridge: tree of ${bridge:0:12} matches its source" <<< "$out" && ok "2: bridge tree check" || bad "2: bridge tree check missing"
PUBLISH_CONFIRM=yes "$script" >/dev/null 2>&1 || bad "2: publish failed"
git fetch -q "$tmp/pub2.git" main
tip=$(git rev-parse FETCH_HEAD)
[ "$(git rev-list --count "$tip")" = 3 ] && ok "2: public history root + 2" || bad "2: public history length $(git rev-list --count "$tip")"
[ "$(git rev-parse "$tip^{tree}")" = "$(public_tree_of main)" ] && ok "2: public tip tree = source tree minus excludes" || bad "2: tip tree mismatch"
[ "$(git rev-parse "$tip^^{tree}")" = "$(public_tree_of "$bridge")" ] && ok "2: bridge commit tree = transformed tree of the merge" || bad "2: bridge tree mismatch"
msg=$(git log -1 --format=%B "$tip^")
if grep -q '^- main: one$' <<< "$msg" && grep -q '^- main: four$' <<< "$msg" && ! grep -q 'prep: one' <<< "$msg" \
   && grep -q "^Source-Commit: $bridge$" <<< "$msg"; then ok "2: bridge message lists the folded main commits, trailer = merge"
else bad "2: bridge message: $msg"; fi
out=$("$script" 2>&1) || bad "2: second run failed: $(tail -n1 <<< "$out")"
grep -q 'nothing to publish' <<< "$out" && ok "2: second run passes gate 5 and has nothing to publish" || bad "2: second run: $(tail -n1 <<< "$out")"

# --- 3. Source-Commit is no ancestor ------------------------------------------------
new_repo "$tmp/src3"
commit a.txt one "feat: a"
git checkout -q -b side
commit s.txt side "side: never merged"
side=$(git rev-parse HEAD)
git checkout -q main
commit b.txt two "feat: b"
init_public "$side" "$tmp/pub3.git"
export PUBLISH_URL="$tmp/pub3.git"
if out=$("$script" 2>&1); then bad "3: run succeeded"
else
  grep -q "ABORT: Source-Commit $side is not an ancestor of main" <<< "$out" && ok "3: aborts (not an ancestor)" || bad "3: wrong abort: $(tail -n1 <<< "$out")"
fi

# --- 4. squash --------------------------------------------------------------------
new_repo "$tmp/src4"
commit a.txt one "feat: a"
git checkout -q -b prep
commit a.txt one-prep "prep: published first"
prep=$(git rev-parse HEAD)
init_public "$prep" "$tmp/pub4.git"
git checkout -q main
commit m1.txt m1 "main: mentions forbiddenword in the message"
commit .forgejo/ci.yml private "ci: private only"
commit m1.txt forbiddenword-in-old-content "main: private content"
commit m1.txt clean "main: content cleaned"
commit v.txt 1.0.0 "chore(release): 1.0.0"
merge prep "Merge branch 'prep'"
commit b.txt two "chore(release): 1.1.0"
squash_src=$(git rev-parse HEAD)
export PUBLISH_URL="$tmp/pub4.git"
printf 'forbiddenword\n' > "$tmp/blocklist4"
out=$(PUBLISH_SQUASH=yes BLOCKLIST_FILE="$tmp/blocklist4" "$script" 2>&1) || { bad "4: squash dry run failed"; printf '%s\n' "$out"; }
grep -q "would publish 1 commit(s)" <<< "$out" && ok "4: squash dry run builds 1 commit" || bad "4: $(grep 'would publish\|ABORT' <<< "$out")"
grep -q "squash: tree of ${squash_src:0:12} matches its source" <<< "$out" && ok "4: squash tree check" || bad "4: squash tree check missing"
grep -q "blocklist: clean" <<< "$out" && ok "4: squashed messages and old contents are not checked" || bad "4: blocklist not clean"
grep -q "bridge" <<< "$out" && bad "4: bridge path taken in squash mode" || ok "4: no bridge in squash mode"
grep -q "tag v1.1.0 -> " <<< "$out" && ! grep -q "tag v1.0.0" <<< "$out" && ok "4: only the release tag of the source tip" || bad "4: tags: $(grep ' tag ' <<< "$out")"
PUBLISH_SQUASH=yes BLOCKLIST_FILE="$tmp/blocklist4" PUBLISH_CONFIRM=yes "$script" >/dev/null 2>&1 || bad "4: squash publish failed"
git fetch -q "$tmp/pub4.git" main
tip=$(git rev-parse FETCH_HEAD)
[ "$(git rev-list --count "$tip")" = 2 ] && ok "4: public history root + 1" || bad "4: public history length $(git rev-list --count "$tip")"
[ "$(git rev-parse "$tip^{tree}")" = "$(public_tree_of main)" ] && ok "4: squash tip tree = source tree minus excludes" || bad "4: squash tree mismatch"
msg=$(git log -1 --format=%B "$tip")
if grep -q "^Source-Commit: $squash_src$" <<< "$msg" && ! grep -qi 'main:\|forbiddenword\|release\|^- ' <<< "$msg"; then
  ok "4: neutral message, trailer = source tip"
else bad "4: squash message: $msg"; fi
git ls-remote "$tmp/pub4.git" refs/tags/v1.1.0 | grep -q "^$tip" && ok "4: tag v1.1.0 on the squash commit" || bad "4: tag v1.1.0 missing"
out=$("$script" 2>&1) || bad "4: normal run after squash failed: $(tail -n1 <<< "$out")"
grep -q "public tip $tip = source $squash_src" <<< "$out" && grep -q 'nothing to publish' <<< "$out" \
  && ok "4: next normal run recognises the source and has nothing to publish" || bad "4: normal run: $(tail -n1 <<< "$out")"
commit c.txt three "feat: after squash"
out=$("$script" 2>&1) || bad "4: normal run with a new commit failed: $(tail -n1 <<< "$out")"
grep -q "would publish 1 commit(s)" <<< "$out" && grep -q '1\. .* feat: after squash$' <<< "$out" \
  && ok "4: a later commit is published normally with its own message" || bad "4: $(grep 'would publish\|ABORT' <<< "$out")"
# an override file replaces the generated message
new_repo "$tmp/src5"
commit a.txt one "feat: a"
init_public "$(git rev-parse HEAD)" "$tmp/pub5.git"
commit b.txt two "feat: b"
mkdir -p "$tmp/msgs"
printf 'Hand-written squash message\n' > "$tmp/msgs/$(git rev-parse HEAD).msg"
export PUBLISH_URL="$tmp/pub5.git"
PUBLISH_SQUASH=yes MESSAGE_DIR="$tmp/msgs" PUBLISH_CONFIRM=yes "$script" >/dev/null 2>&1 || bad "4: squash with override failed"
git fetch -q "$tmp/pub5.git" main
[ "$(git log -1 --format=%s FETCH_HEAD)" = "Hand-written squash message" ] && ok "4: override file used as squash message" || bad "4: override not used"

[ "$fail" -eq 0 ] && printf 'all publish-commits tests passed\n' || { printf 'publish-commits tests FAILED\n'; exit 1; }

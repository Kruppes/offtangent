#!/bin/bash
# Auto-track packages explicitly installed by the agent beyond the base image.
# Runs as two apt hooks (/etc/apt/apt.conf.d/99track-packages):
#   DPkg::Pre-Invoke  -> track-packages.sh --pre   (snapshot before dpkg runs)
#   DPkg::Post-Invoke -> track-packages.sh         (update the list after dpkg)
# Only manually (explicitly) installed packages are added, not auto-installed
# dependencies, so the list stays small.
#
# Update rule (Post-Invoke):
#   new list = (old list ∪ (apt-mark showmanual − base image))
#              − packages that THIS apt run uninstalled
# "Uninstalled by this run" = installed in the Pre-Invoke snapshot OF THIS
# apt RUN and not installed now. The snapshot lives in /run (or /tmp), never
# on /data, so a full or read-only /data cannot disable the protection.
# Run binding: apt starts both hooks as `sh -c` from a forked child of the
# apt process (hook <- sh <- apt child <- apt main; the child differs per
# hook, the main process is the same, verified for apt and apt-get). The run
# id is boot id + PID + start time (/proc/<pid>/stat field 22) of that main
# process, the topmost process of the apt-named fork chain. Pre-Invoke writes
# the id into the snapshot; Post-Invoke searches every snapshot location and
# accepts only a snapshot with exactly its own run id. A stale snapshot (an
# aborted apt run, `docker restart`, a file that cannot be deleted or
# replaced) therefore never counts. No run id (unknown frontend, /proc not
# readable) or no matching snapshot -> nothing is removed. Consequences:
#   - a listed package that is not installed (failed or partial restore, no
#     network, package gone from the archive) stays listed until it is
#     removed by hand from /data/agent-packages.txt; no extra file needed;
#   - an explicit `apt-get remove/purge` (or autoremove) of a listed,
#     installed package still drops it from the list;
#   - no snapshot of this run (Pre-Invoke failed, file deleted, only a stale
#     snapshot of another run, no run id) -> nothing is removed from the
#     list, additions still happen.
# The list is replaced atomically (temp file + mv) with owner agent:agent and
# the mode of the existing list (0644 for a new one), and only if it changes.
#
# These hooks never fail: apt treats a failing Pre-/Post-Invoke as an error.

BASE_FILE="/etc/dpkg-base-packages.txt"
TRACKED_FILE="/data/agent-packages.txt"
LIST_OWNER="agent:agent"
LIST_MODE="0644"
SNAP_NAME="pre-invoke.snapshot"
SNAP_DIRS=("/run/offtangent-track" "/tmp/offtangent-track-root")
SNAP_HEAD="# offtangent track-packages snapshot v2"
SNAP_RUN="# run "
SNAP_TAIL="# end of snapshot"

log() { echo "track-packages: $*" >&2; }

# The boot-time restore in entrypoint.sh sets OT_PKG_RESTORE=1: it only
# installs packages that are already in the list, so it needs no tracking.
[ "${OT_PKG_RESTORE:-}" = "1" ] && exit 0

# Only track if prerequisites exist
[ -f "$BASE_FILE" ] || exit 0
[ -d "/data" ] || exit 0

native_arch=$(dpkg --print-architecture 2>/dev/null) || native_arch=""

# installed_keys: every installed package as "name:arch", plus "name" for the
# native architecture and arch "all" (the forms used in the list). Fails if
# dpkg-query fails.
installed_keys() {
    local out
    out=$(dpkg-query -W -f='${db:Status-Status} ${Package} ${Architecture}\n' 2>/dev/null) || return 1
    printf '%s\n' "$out" | awk -v nat="$native_arch" '
        $1 == "installed" && $2 != "" {
            print $2 ":" $3
            if ($3 == nat || $3 == "all") print $2
        }'
}

# key_of <list entry>: lookup key in installed_keys form
key_of() {
    case "$1" in
        *:any) printf '%s' "${1%:any}" ;;
        *) printf '%s' "$1" ;;
    esac
}

# remove_snapshots: delete all snapshots. A failure is harmless (a snapshot
# only counts for the apt run whose id it carries) but is logged.
remove_snapshots() {
    local dir f
    for dir in "${SNAP_DIRS[@]}"; do
        for f in "$dir/$SNAP_NAME" "$dir/$SNAP_NAME".tmp.*; do
            [ -e "$f" ] || [ -L "$f" ] || continue
            rm -f "$f" 2>/dev/null
            if [ -e "$f" ] || [ -L "$f" ]; then
                log "could not remove old snapshot $f (ignored, it does not match a later run id)"
            fi
        done
    done
}

# Frontends whose process runs the hooks (comm, at most 15 characters).
APT_COMMS=" apt apt-get aptitude aptitude-curs unattended-upgr "

# proc_stat <pid>: sets ps_comm, ps_ppid, ps_start from /proc/<pid>/stat
# (comm may contain blanks or parentheses: fields are read after the last ")").
proc_stat() {
    local s rest
    local -a f
    s=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
    ps_comm=${s#*(}; ps_comm=${ps_comm%)*}
    rest=${s##*) }
    read -r -a f <<< "$rest"
    ps_ppid=${f[1]:-}; ps_start=${f[19]:-}
    [[ "$ps_ppid" =~ ^[0-9]+$ && "$ps_start" =~ ^[0-9]+$ ]]
}

# run_id: id of the apt run that started this hook, empty if unknown.
# Walk up from the parent, skipping shells, to the first apt frontend
# process; then climb while the parent has the same comm (apt forks a child
# per hook) and take the topmost one.
run_id() {
    local pid=$PPID comm="" top="" top_start="" boot
    local ps_comm ps_ppid ps_start
    while [ "$pid" -gt 1 ] 2>/dev/null; do
        proc_stat "$pid" || return 1
        case "$ps_comm" in
            sh|dash|bash) pid=$ps_ppid; continue ;;
        esac
        case "$APT_COMMS" in *" $ps_comm "*) ;; *) return 1 ;; esac
        comm=$ps_comm; top=$pid; top_start=$ps_start
        break
    done
    [ -n "$top" ] || return 1
    pid=$ps_ppid
    while [ "$pid" -gt 1 ] 2>/dev/null && proc_stat "$pid" && [ "$ps_comm" = "$comm" ]; do
        top=$pid; top_start=$ps_start; pid=$ps_ppid
    done
    boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null) || boot=""
    printf '%s %s %s %s' "${boot:-noboot}" "$comm" "$top" "$top_start"
}

if ! RUN_ID=$(run_id) || [ -z "$RUN_ID" ]; then
    RUN_ID=""
fi

# --- Pre-Invoke: snapshot of the installed packages -------------------------
if [ "${1:-}" = "--pre" ]; then
    remove_snapshots
    if [ -z "$RUN_ID" ]; then
        log "apt run id unknown, no snapshot (this apt run removes nothing from the list)"
        exit 0
    fi
    if ! keys=$(installed_keys); then
        log "dpkg-query failed, no snapshot (this apt run removes nothing from the list)"
        exit 0
    fi
    for dir in "${SNAP_DIRS[@]}"; do
        # only a root-owned directory (the /tmp fallback is world-writable)
        # parents (/run, /tmp) always exist; only the last level is created
        [ -d "$dir" ] || mkdir -m 700 "$dir" 2>/dev/null || continue
        [ -d "$dir" ] && [ ! -L "$dir" ] && [ -O "$dir" ] || continue
        tmp="$dir/$SNAP_NAME.tmp.$$"
        if { printf '%s\n%s\n%s\n%s\n' "$SNAP_HEAD" "$SNAP_RUN$RUN_ID" "$keys" "$SNAP_TAIL" > "$tmp"; } 2>/dev/null \
                && mv -f "$tmp" "$dir/$SNAP_NAME" 2>/dev/null; then
            exit 0
        fi
        rm -f "$tmp" 2>/dev/null
    done
    log "could not write a snapshot (${SNAP_DIRS[*]}), this apt run removes nothing from the list"
    exit 0
fi

# --- Post-Invoke: update the list -------------------------------------------

# write_atomic <target>: stdin -> target via a temp file in the same
# directory, so a full disk or a crash never leaves a truncated list behind.
# The temp file gets owner agent:agent and the mode of the current target
# (0644 for a new file) before it replaces the target.
write_atomic() {
    local tmp="$1.tmp.$$"
    if cat > "$tmp" 2>/dev/null; then
        if [ -e "$1" ]; then
            chmod --reference="$1" "$tmp" 2>/dev/null || chmod "$LIST_MODE" "$tmp" 2>/dev/null
        else
            chmod "$LIST_MODE" "$tmp" 2>/dev/null
        fi
        chown "$LIST_OWNER" "$tmp" 2>/dev/null || log "could not chown $1 to $LIST_OWNER"
        if mv -f "$tmp" "$1" 2>/dev/null; then
            return 0
        fi
    fi
    rm -f "$tmp" 2>/dev/null
    log "could not write $1, left unchanged"
    return 1
}

finish() { remove_snapshots; exit 0; }

# Snapshot of this apt run: every location is searched, only a complete
# snapshot (head, run line, tail) with exactly this run id counts.
declare -A before=()
snap_ok=0
if [ -z "$RUN_ID" ]; then
    log "apt run id unknown, nothing is removed from the list"
else
    for dir in "${SNAP_DIRS[@]}"; do
        snap="$dir/$SNAP_NAME"
        [ -f "$snap" ] && [ -O "$snap" ] || continue
        [ "$(sed -n 1p "$snap" 2>/dev/null)" = "$SNAP_HEAD" ] || continue
        [ "$(sed -n 2p "$snap" 2>/dev/null)" = "$SNAP_RUN$RUN_ID" ] || continue
        [ "$(tail -n1 "$snap" 2>/dev/null)" = "$SNAP_TAIL" ] || continue
        while IFS= read -r key; do
            [ -n "$key" ] && before[$key]=1
        done < <(sed '1,2d;$d' "$snap" 2>/dev/null)
        [ ${#before[@]} -gt 0 ] && snap_ok=1
        break
    done
    [ "$snap_ok" = 1 ] || log "no Pre-Invoke snapshot of this apt run, nothing is removed from the list"
fi

if ! now_keys=$(installed_keys); then
    log "dpkg-query failed, list left unchanged"
    finish
fi
declare -A now=()
while IFS= read -r key; do
    [ -n "$key" ] && now[$key]=1
done <<< "$now_keys"

# Get only explicitly (manually) installed packages, diff against base image.
# If apt-mark fails, keep the list as it is instead of overwriting it.
if ! manual=$(apt-mark showmanual 2>/dev/null); then
    log "apt-mark showmanual failed, list left unchanged"
    finish
fi
current=$(printf '%s\n' "$manual" | sed '/^$/d' | sort -u | comm -23 - "$BASE_FILE")

# Old list: every non-empty entry (comments and surrounding blanks stripped)
# is kept unless this apt run uninstalled it. An unreadable list is never
# replaced.
old=()
if [ -e "$TRACKED_FILE" ]; then
    if [ ! -r "$TRACKED_FILE" ] || ! old_content=$(cat "$TRACKED_FILE" 2>/dev/null); then
        log "cannot read $TRACKED_FILE, left unchanged"
        finish
    fi
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%%#*}"
        line="${line#"${line%%[![:space:]]*}"}"
        line="${line%"${line##*[![:space:]]}"}"
        [ -n "$line" ] && old+=("$line")
    done <<< "$old_content"
fi

keep=()
dropped=()
for pkg in "${old[@]}"; do
    key=$(key_of "$pkg")
    if [ "$snap_ok" = 1 ] && [ -n "${before[$key]:-}" ] && [ -z "${now[$key]:-}" ]; then
        dropped+=("$pkg")
    else
        keep+=("$pkg")
    fi
done
[ ${#dropped[@]} -gt 0 ] && log "removed by this apt run, dropped from the list: ${dropped[*]}"

new=$( {
    [ ${#keep[@]} -gt 0 ] && printf '%s\n' "${keep[@]}"
    [ -n "$current" ] && printf '%s\n' "$current"
} | sed '/^$/d' | sort -u)

# Only write when the content changes (keeps mtime, owner and mode stable).
if [ ! -e "$TRACKED_FILE" ] || [ "$new" != "${old_content-}" ]; then
    if [ -n "$new" ] || [ -e "$TRACKED_FILE" ]; then
        printf '%s\n' "$new" | sed '/^$/d' | write_atomic "$TRACKED_FILE"
    fi
fi
finish

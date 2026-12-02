# Goal mode: check sidecar, sandbox and approval directory (S3b, 2026-11-20)

Goal checks (`goal_check_id`) never run in the app container. They run in a separate
**check sidecar** (`sidecar/goal-check/`) under bubblewrap. The app container keeps the
Docker default rights: no bubblewrap, no `security_opt`, no extra capability.

```
app container (docker default)            goal-check sidecar (network_mode: none, read_only, cap_drop ALL)
  goal loop ── {v,token,check_id,            loads the definition itself from /etc/goal-checks (ro)
               expected_sha256,worktree} ──▶ checks sha256 pin, worktree, cwd rule
  /run/goal-checks/goal-checks.sock ◀──────  runs argv under bwrap (no net, ro root, rw only write_paths)
  /workspace/goal-worktrees  (shared volume)  /workspace/goal-worktrees (same volume, same path)
```

- **Request:** exactly `v`, `token`, `check_id`, `expected_sha256` and `worktree`. Never a command,
  argv or env. Any other key is refused. The request is at most 4 KB, and the token is compared in
  constant time.
- **Fail closed:** If the sidecar is unreachable, times out or sends a broken answer, the check is
  `refused`. A goal never counts as met because of that. The same holds for a missing sandbox in
  the sidecar (bwrap probe fails ⇒ every check refused) and for a definition that needs network.
- **Cancel:** `cancel_task` closes the connection, and the sidecar kills the check's process group.
- **What the sidecar sees:** the worktree area (volume), the approval directory (ro) at `/etc/goal-checks`,
  the socket volume and its token. It does not see `/data`, the app's `/etc/axiom` or any other secret.
  Inside bwrap the approval directory and the socket directory are additionally hidden behind a tmpfs.
- **Worktree mask (S6, closes the S3b gap):** the sidecar still mounts the whole worktree area, but inside bwrap
  the area is covered by an empty tmpfs, only the task's own worktree is bound back read-only, the tmpfs is
  remounted read-only, and only then the `write_paths` are bound rw. A check therefore sees exactly one
  worktree under `/workspace/goal-worktrees`; other task worktrees do not exist for it, and it cannot create
  anything in the area. A `write_path` inside the area but outside the own worktree is refused before the run
  (it would punch a hole into the mask). Without `goal_worktree` the exposed directory is the first path
  segment of the check `cwd` below the area. Measured on the Mac, see below.
- **Secrets:** a check gets only `env_allow` and the secrets it names. The sidecar removes its own token
  from its environment at start.

## Worktree: how a task gets one, and the cwd rule

- `create_task` / `create_cronjob` / `edit_cronjob` have the parameter `goal_worktree`: an absolute
  path of an existing directory **inside the worktree area** `/workspace/goal-worktrees`
  (`AXIOM_GOAL_WORKTREES_DIR`). No symlink may appear anywhere in that path. The agent creates it
  itself, e.g. `git -C /workspace/<repo> worktree add /workspace/goal-worktrees/<name> -b goal/<name>`, and installs
  dependencies there (the check runs offline).
- `continuation_of` inherits the worktree of the goal predecessor. It is stored in `goal_state.worktree`
  and shown in the `<goal>` block.
- A definition's `cwd` is either `<worktree>` or `<worktree>/<relative path without ..>`, or an absolute path.
  **Rule "cwd lies in the allowed worktree":**
  - `<worktree>[/rel]` is resolved against the task worktree. Without a worktree the goal is refused at
    creation (`needs a task worktree`).
  - An absolute cwd must lie inside the task worktree (if the task has one) and in every case inside the
    worktree area. Otherwise the check is refused.
  - The rule is checked at `create_task` (with the pinned definition) and again in the sidecar before every
    run, including realpath: a symlinked sub-directory planted in the worktree is refused.
- Why: the sidecar mounts only the worktree area. With a fixed path in the definition, one definition per
  checkout would be needed. With `<worktree>` one approved definition serves every task worktree, and
  the agent still cannot choose a directory outside the area.

## Measured on the Mac Studio (throwaway setup, 2026-11-20)

Mac Studio, colima VM: Ubuntu 24.04.2, kernel 6.8.0-64-generic, Docker 28.4.0, AppArmor parser 4.0.1.
`kernel.apparmor_restrict_unprivileged_userns = 1`. Image `offtangent-goal-check:s3b` built from this branch.
The sidecar ran with `--network none --read-only --tmpfs /tmp --cap-drop ALL` and three security options:
the own seccomp profile, `apparmor=offtangent-goal-check` and `systempaths=unconfined`.
The "app" was a plain `node:22-bookworm-slim` container with docker-default rights and `--cap-drop ALL`.

| Test | Result |
|---|---|
| Sidecar starts, sandbox probe | `sandbox=bwrap`, socket listening |
| Sidecar process | CapEff `0000000000000000`, Seccomp 2 (filter), AppArmor `offtangent-goal-check (enforce)`, `/data` and `/etc/axiom` do not exist |
| App container | CapEff 0, AppArmor `docker-default (enforce)`, no bwrap, reaches the socket only via the shared volume |
| Passing check | `pass`, cwd `/workspace/goal-worktrees/t1`, uid 1000 |
| Failing check | `fail`, exit 1 |
| Network inside the check | Only `lo` exists. `connect` fails with `ENETUNREACH` |
| Check that needs network (`network:true`) | `refused` ("the check sidecar has none") |
| Write protection | Writing to the worktree source fails (`Read-only file system`). The write_path `out/` is writable. `/opt/goal-check` and `/tmp` (outside its TMPDIR) are read-only. `/data` and `/etc/axiom` are absent. `/etc/goal-checks` and `/run/goal-checks` appear empty and are read-only (tmpfs mask). The host approval directory still had the same 8 files afterwards. |
| Environment | Only `PWD`, `TMPDIR` (+ `env_allow`). The sidecar env variable `LEAK_ME` and the token do not reach the check |
| Real vitest run in the worktree | `pass`, 423 ms |
| cwd `/etc` in the definition | `refused`: "not inside the task worktree" |
| Worktree = symlink / area itself / `/etc` / missing | each `refused` |
| Wrong sha256 pin | `check_error`, integrity violation |
| Wrong token | `refused`: "unauthorised" |
| Extra key `argv` in the request | `refused`: "request must have exactly the keys …" |
| Sidecar stopped | Client gets `ECONNREFUSED` ⇒ backend reports `refused` (fail closed) |

**Worktree mask (S6, same setup, image rebuilt from the S6 branch, 2026-11-20).** The area held `t1` (task
worktree), `t2/secret.txt` (`OTHER_TASK_SECRET`, another task) and a symlink `link → t1`.

| Test | Result |
|---|---|
| `ls -la /workspace/goal-worktrees` inside the check (worktree `t1`) | only `.`, `..`, `t1` — no `t2`, no `link` |
| `cat /workspace/goal-worktrees/t2/secret.txt` / `ls …/t2` | `No such file or directory` (both) |
| Own worktree | readable (`src.txt`), write_path `out/` writable (`out/m.txt` created), `src.txt` `Read-only file system` |
| `touch /workspace/goal-worktrees/plant`, `mkdir …/t3` | `Read-only file system` (both) |
| Definition with absolute cwd `/workspace/goal-worktrees/t1`, no worktree | only `t1` visible, `t2/secret.txt` absent |
| Definition with write_path `/workspace/goal-worktrees/t2` | `refused`: "write path … lies in the masked worktree area outside the task worktree" |
| Same files seen from the app container afterwards | `t1`, `t2`, `link` all present, `t2/secret.txt` unchanged, `t1/out/m.txt` written |
| Earlier rows (write protection, vitest `pass` 408 ms, sidecar down ⇒ `ECONNREFUSED`) | unchanged |

Which security options bwrap needs in the sidecar (same VM):

| Sidecar options (all with `--cap-drop ALL --network none --read-only`) | Probe |
|---|---|
| docker default | bwrap: "No permissions to create new namespace" ⇒ checks refused |
| own seccomp only | bwrap: "Failed to make / slave: Permission denied" |
| own seccomp + own AppArmor | bwrap: "Can't mount proc on /newroot/proc" (Docker masks /proc paths) |
| **own seccomp + own AppArmor + `systempaths=unconfined`** | **bwrap OK** |
| own seccomp + `apparmor=unconfined` + systempaths | bwrap: "loopback: Failed RTM_NEWADDR" (with sysctl = 1 unconfined is *worse*) |
| docker-default seccomp + own AppArmor + systempaths | no namespace |

**What the rights mean:**
- The seccomp profile is Docker's default plus `clone/clone3/unshare/setns/mount/umount2/pivot_root`
  as unconditional allows.
- The AppArmor profile is docker-default plus `userns`, `mount`, `umount`, `pivot_root` and `netlink raw`,
  plus capability rules. The capability rules apply only inside the user namespace bwrap creates. The
  container itself keeps CapEff 0.
- `systempaths=unconfined` removes Docker's masks over `/proc` and `/sys`: normally Docker binds `/dev/null`
  over `/proc/kcore`, `/proc/keys`, `/proc/timer_list`, `/proc/sched_debug`, `/sys/firmware` and friends, and
  mounts `/proc/{asound,acpi,bus,fs,irq,sys,sysrq-trigger}` read-only. bwrap needs this because the kernel only
  allows a fresh `proc` mount in a new PID namespace when no part of the outer `/proc` is over-mounted
  ("mount_too_revealing"); with the masks in place the proc mount is denied (measured, table above).
  **What becomes visible:** host-wide kernel information under `/proc` and `/sys` (kernel timers, scheduler
  debug, key-ring metadata of the container's uid, ACPI/firmware tables, `/proc/sys` readable). Writing stays
  impossible: the container runs with CapEff 0 and a read-only rootfs, `/proc/sys` and `/proc/sysrq-trigger`
  need capabilities the container does not have, and the AppArmor profile keeps the docker-default `deny`
  rules (`deny @{PROC}/kcore`, `deny @{PROC}/sysrq-trigger rwklx`, `deny @{PROC}/sys/** w`, `deny /sys/firmware/**`, …),
  so `/proc/kcore` stays unreadable even unmasked.
  **Why acceptable here:** the sidecar has no network (`network_mode: none`), no secret store, no `/data`, no
  provider keys and only its own socket token (removed from its environment at start, hidden in bwrap). What a
  check could read there is kernel metadata, not user data, and it has no channel to send it anywhere except
  its own capped check output, which the app redacts and stores locally. The app container keeps Docker's
  default masks. On a host without AppArmor the `deny` rules fall away: there `systempaths=unconfined` is a
  real loss (kcore readable only with CAP_SYS_RAWIO, which the container lacks, but the rest of the list
  becomes readable); measure before using it on such a host.
- **uid of app and sidecar:** the app image creates `agent` with `USER_UID=1000` (Dockerfile build arg) and
  the entrypoint ends in `exec gosu agent …`; checked live in the running app container: `id` →
  `uid=1000(agent) gid=1000(agent)`. The sidecar image runs as `node` (uid 1000). Hence the token file is
  owned by 1000 with mode 0400 and both containers can read it. If the app image is ever built with another
  `USER_UID`, the token needs a shared group (mode 0440) instead.
- No `--privileged`, no `CAP_SYS_ADMIN` in the container.

**Caveat about the Mac kernel:** the colima VM runs with `apparmor_restrict_unprivileged_userns = 1`
(Ubuntu ≥ 23.10 default). There, a user namespace is only allowed under an AppArmor profile with `userns`,
which is why the own profile is required. The prod LXC (Proxmox kernel 7.0.14-pve) has the sysctl at `0`. The
own profile works there as well, but the `apparmor=unconfined` row may behave differently. Not measured on
the prod Docker host. Measure once after installation (step 5 below). On a host **without AppArmor** the
`apparmor=` option fails at container start. Then remove that line, but keep the seccomp profile.

## Off by default: compose profile `goal` (S16, operator decision 2026-11-20)

The `goal-check` service carries `profiles: ["goal"]`. A plain `docker compose up -d` / `build` / `pull`
(no profile, no `COMPOSE_PROFILES`) neither builds nor starts the sidecar, and the app does not depend on
it (no `depends_on`). A host without the goal setup therefore deploys exactly like before the goal merge:

| Mount in the app container | Without host setup (variables unset) | After host setup |
|---|---|---|
| `/etc/axiom/goal-checks` (ro) | empty named volume `goal-checks-off` | `${GOAL_CHECKS_HOST_DIR}` |
| `/run/secrets/goal-check-token` (ro) | `/dev/null` (empty token) | `${GOAL_CHECK_TOKEN_FILE}` |
| `/workspace/goal-worktrees`, `/run/goal-checks` | empty named volumes | shared with the sidecar |

Nothing is created on the host: the defaults are no longer relative paths (`./goal-check.token`), which
Docker would have created as a root-owned **directory** under short syntax.

Behaviour without the setup (fail closed, tested in `goal-sidecar.test.ts` and `task-tools.goal.test.ts`):
- `create_task` with `goal_check_id` is refused up front: "goal checks are off on this host: no check
  sidecar token …" or "… the check sidecar is not running (no socket at …)", with the hint to enable the
  profile. No goal task is created.
- Should a check still be requested (e.g. sidecar stopped later), the sidecar backend refuses it
  (`token missing or too short` / `check sidecar unreachable`). A refused check never counts as met, and
  nothing ever falls back to running a check in the app container.
- Goal mode without `goal_check_id` (judge only) is unaffected.

**Enabling** after host steps 1–3 below: either per command `docker compose --profile goal build goal-check`
and `docker compose --profile goal up -d`, or once in `.env`: `COMPOSE_PROFILES=goal` (then every plain
`docker compose up -d` includes the sidecar). Recreate the app container afterwards so it picks up the token
and the approval directory (`docker compose up -d` does this when the mount sources changed).
**Disabling:** remove `COMPOSE_PROFILES=goal`, then `docker compose --profile goal stop goal-check` and
`docker compose --profile goal rm -f goal-check`.

**Upgrading a host that already ran the sidecar without a profile** (any checkout between the goal-mode
merge `411b069c`/`f3e8692e` and this change): add `COMPOSE_PROFILES=goal` to `.env` *before* pulling and
running `docker compose up -d`. Without it the plain `up` no longer starts or updates `goal-check`, the old
container is left as an orphan, and every goal check is refused (fail closed, but goal checks silently stop
working). Check afterwards with `docker compose ps goal-check` and the log line from host step 5.

**Start window:** the app does not wait for the sidecar. Until the sidecar has created its socket (first
start, or a sidecar restart), `create_task` with `goal_check_id` is refused with "check sidecar not running";
retry once `docker logs offtangent-goal-check` shows the sandbox line. Goals without a check are not affected.

## Host steps for the operator (Docker host of Offtangent, as admin)

1. **Approval directory** (owned by you, not writable for uid 1000):
   ```sh
   sudo install -d -o root -g root -m 0755 /srv/offtangent/goal-checks
   ```
   In `.env` next to `docker-compose.yml`: `GOAL_CHECKS_HOST_DIR=/srv/offtangent/goal-checks`.
   The directory is mounted read-only into both containers (app: `/etc/axiom/goal-checks`, sidecar:
   `/etc/goal-checks`). Both check it themselves: it must be on a read-only mount, not writable, not a symlink.
2. **Token** (shared secret app ↔ sidecar, ≥ 32 characters):
   ```sh
   sudo sh -c 'umask 077; openssl rand -hex 32 > /srv/offtangent/goal-check.token'
   sudo chown 1000:1000 /srv/offtangent/goal-check.token; sudo chmod 0400 /srv/offtangent/goal-check.token
   ```
   In `.env`: `GOAL_CHECK_TOKEN_FILE=/srv/offtangent/goal-check.token`.
3. **AppArmor profile** (from the repo checkout):
   ```sh
   sudo cp sidecar/goal-check/apparmor-goal-check /etc/apparmor.d/offtangent-goal-check
   sudo apparmor_parser -r -W /etc/apparmor.d/offtangent-goal-check
   sudo aa-status | grep offtangent-goal-check     # must be listed (enforce)
   ```
   The seccomp profile is referenced by compose directly from the repo (`./sidecar/goal-check/seccomp-goal-check.json`).
4. **Enable the profile and build the image:** in `.env` `COMPOSE_PROFILES=goal` (or pass
   `--profile goal` to every command below). `docker compose --profile goal build goal-check`
   (or `docker build -f sidecar/goal-check/Dockerfile -t offtangent-goal-check:local .` from the repo root,
   or set `GOAL_CHECK_IMAGE_REF`). Then `docker compose --profile goal up -d` (starts the sidecar and
   recreates the app with the real token and approval directory).
5. **Check:** `docker logs offtangent-goal-check` must show `goal sidecar: sandbox=bwrap`.
   `sandbox=none` with a reason means the profile is missing or the kernel refuses user namespaces.
   In that case no check runs (fail closed), and goal mode without `goal_check_id` still works.
6. **Approve the first definition.** Draft for the sidecar paths (`check-drafts/offtangent-core-vitest.json` adapted):
   ```json
   {
     "id": "offtangent-core-vitest",
     "argv": ["node", "node_modules/vitest/vitest.mjs", "run", "packages/core/src"],
     "cwd": "<worktree>",
     "env_allow": ["PATH", "NODE_OPTIONS", "HOME", "LANG"],
     "secrets": [],
     "network": false,
     "write_paths": ["<cwd>/node_modules/.vite", "<cwd>/node_modules/.vitest", "$TMPDIR"],
     "timeout_s": 600,
     "max_output_chars": 4000,
     "protected_paths": [
       "packages/core/src/**/*.test.ts", "vitest.config.*", "packages/core/vitest.config.*",
       "package.json", "packages/core/package.json", "tsconfig*.json"
     ]
   }
   ```
   Differences from the old draft:
   - `cwd` is `<worktree>` and no longer the fixed `/workspace/ot-goal-mode`.
   - vitest comes from the worktree's own `node_modules` (`node node_modules/vitest/vitest.mjs`, the form
     measured in the sidecar). The sidecar has no `/app/node_modules`, and the worktree needs `npm ci` before
     the first check.
   - The file is in the research folder as `check-drafts/offtangent-core-vitest.sidecar.json`. Both the
     runtime parser and `goal-check-admin.mjs` accept it.
   ```sh
   node scripts/goal-check-admin.mjs --dir /srv/offtangent/goal-checks approve offtangent-core-vitest.sidecar.json
   node scripts/goal-check-admin.mjs --dir /srv/offtangent/goal-checks list
   ```
   (`approve` needs a TTY and asks you to type the id, and stamps `approved_by: "operator"`. Files end up 0644.)
7. **Use it:** create a worktree under `/workspace/goal-worktrees/<name>` and run `npm ci` in it. Then call
   `create_task` with `goal_condition`, `goal_check_id: "offtangent-core-vitest"` and
   `goal_worktree: "/workspace/goal-worktrees/<name>"`.

## Without the sidecar

Compose always sets `AXIOM_GOAL_CHECK_SIDECAR_SOCKET` in the app container, so in production the sidecar
backend is used even when the profile is off; then every check is refused (see "Off by default" above).
If `AXIOM_GOAL_CHECK_SIDECAR_SOCKET` is not set (dev, tests), the app falls back to the in-process backend. The
production app image has no bwrap, so that backend refuses every check (fail closed). It exists only for
dev and tests. The old measurements of bwrap in the app container are in git history (fe219ff3).

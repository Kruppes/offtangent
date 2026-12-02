#!/usr/bin/env node
/**
 * Host-side admin CLI for goal-mode check definitions (Spec v2 §4).
 *
 * Only the operator approves check definitions (decision 2026-11-20). Agents and the
 * orchestrator must not, not even with chat confirmation. The enforcement is
 * not this script but the storage: approved definitions live in a HOST
 * directory that docker-compose bind-mounts READ-ONLY into the container
 * (/etc/axiom/goal-checks). The operator runs this script on the host; inside the
 * container the directory is read-only and the runtime refuses every check if
 * it is not (packages/core/src/goal-checks.ts, verifyChecksDirReadOnly).
 *
 * Zero dependencies (node:crypto/fs/path/readline only), so it runs with any
 * Node >= 18 on the host, or without Node via the official image:
 *
 *   node scripts/goal-check-admin.mjs --dir /srv/axiom/goal-checks list
 *   node scripts/goal-check-admin.mjs --dir /srv/axiom/goal-checks show <id>
 *   node scripts/goal-check-admin.mjs --dir /srv/axiom/goal-checks approve <body.json>
 *
 *   docker run --rm -it -v "$PWD/scripts:/s:ro" -v /srv/axiom/goal-checks:/out \
 *     -v "$PWD/goal-check-drafts:/drafts:ro" node:22-alpine \
 *     node /s/goal-check-admin.mjs --dir /out approve /drafts/<id>.json
 *
 * Canonical JSON, sha256 and body validation MUST stay identical to
 * goal-checks.ts; packages/core/src/goal-check-admin.parity.test.ts enforces it.
 * The runtime re-validates every file anyway, so a divergence fails closed.
 */
/* global console, process */
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

export const GOAL_CHECK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const GOAL_CHECK_MAX_TIMEOUT_S = 900
export const GOAL_CHECK_DEFAULT_TIMEOUT_S = 600
export const GOAL_CHECK_MAX_OUTPUT_CHARS = 20000
export const GOAL_CHECK_DEFAULT_OUTPUT_CHARS = 4000
export const GOAL_CHECK_APPROVER = 'operator'

const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string')

/** Mirror of parseCheckBody in goal-checks.ts. */
/** Same rule as isValidCheckCwd in goal-checks.ts (parity test). */
export function isValidCheckCwd(cwd) {
  if (cwd === '<worktree>') return true
  if (cwd.startsWith('<worktree>/')) {
    const rel = cwd.slice('<worktree>/'.length)
    return rel.length > 0 && !rel.split('/').some((seg) => seg === '..' || seg === '')
  }
  return path.isAbsolute(cwd)
}

export function parseCheckBody(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'definition must be a JSON object' }
  const r = raw
  if (typeof r.id !== 'string' || !GOAL_CHECK_ID_RE.test(r.id)) return { ok: false, error: 'id must match ' + GOAL_CHECK_ID_RE }
  if (!isStringArray(r.argv) || r.argv.length === 0 || r.argv.some((a) => a.length === 0)) {
    return { ok: false, error: 'argv must be a non-empty array of non-empty strings (no shell string)' }
  }
  if (typeof r.cwd !== 'string' || !isValidCheckCwd(r.cwd)) {
    return { ok: false, error: 'cwd must be an absolute path or <worktree>[/relative] (task worktree, S3b)' }
  }
  const envAllow = r.env_allow ?? []
  if (!isStringArray(envAllow) || envAllow.some((e) => !/^[A-Z_][A-Z0-9_]*$/.test(e))) {
    return { ok: false, error: 'env_allow must be an array of environment variable names' }
  }
  const secrets = r.secrets ?? []
  if (!isStringArray(secrets)) return { ok: false, error: 'secrets must be an array of strings' }
  const network = r.network ?? false
  if (typeof network !== 'boolean') return { ok: false, error: 'network must be a boolean' }
  const writePaths = r.write_paths ?? []
  if (!isStringArray(writePaths)) return { ok: false, error: 'write_paths must be an array of strings' }
  const timeout = r.timeout_s ?? GOAL_CHECK_DEFAULT_TIMEOUT_S
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > GOAL_CHECK_MAX_TIMEOUT_S) {
    return { ok: false, error: `timeout_s must be an integer 1–${GOAL_CHECK_MAX_TIMEOUT_S}` }
  }
  const maxOut = r.max_output_chars ?? GOAL_CHECK_DEFAULT_OUTPUT_CHARS
  if (typeof maxOut !== 'number' || !Number.isInteger(maxOut) || maxOut < 100 || maxOut > GOAL_CHECK_MAX_OUTPUT_CHARS) {
    return { ok: false, error: `max_output_chars must be an integer 100–${GOAL_CHECK_MAX_OUTPUT_CHARS}` }
  }
  const protectedPaths = r.protected_paths ?? []
  if (!isStringArray(protectedPaths)) return { ok: false, error: 'protected_paths must be an array of glob strings' }
  return {
    ok: true,
    value: {
      id: r.id,
      argv: [...r.argv],
      cwd: r.cwd,
      env_allow: [...envAllow],
      secrets: [...secrets],
      network,
      write_paths: [...writePaths],
      timeout_s: timeout,
      max_output_chars: maxOut,
      protected_paths: [...protectedPaths],
    },
  }
}

function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
  }
  return JSON.stringify(v)
}

/** Mirror of computeCheckSha256 in goal-checks.ts. */
export function computeCheckSha256(body, approvedBy, approvedAt) {
  const b = parseCheckBody(body)
  if (!b.ok) throw new Error(b.error)
  return createHash('sha256').update(canonical({ ...b.value, approved_by: approvedBy, approved_at: approvedAt })).digest('hex')
}

/** Builds the stamped definition (no I/O). */
export function stampDefinition(rawBody, now = new Date()) {
  const body = parseCheckBody(rawBody)
  if (!body.ok) return body
  const approvedAt = now.toISOString()
  return {
    ok: true,
    value: {
      ...body.value,
      approved_by: GOAL_CHECK_APPROVER,
      approved_at: approvedAt,
      definition_sha256: computeCheckSha256(body.value, GOAL_CHECK_APPROVER, approvedAt),
    },
  }
}

function verifyStored(file) {
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return 'not valid JSON'
  }
  const b = parseCheckBody(raw)
  if (!b.ok) return b.error
  if (raw.approved_by !== GOAL_CHECK_APPROVER) return 'approved_by wrong'
  if (typeof raw.approved_at !== 'string') return 'approved_at missing'
  if (computeCheckSha256(b.value, raw.approved_by, raw.approved_at) !== raw.definition_sha256) return 'definition_sha256 mismatch'
  if (path.basename(file) !== `${b.value.id}.json`) return 'file name does not match id'
  return null
}

async function main(argv) {
  let dir = null
  const args = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir') dir = argv[++i]
    else args.push(argv[i])
  }
  const [cmd, arg] = args
  if (!dir || !path.isAbsolute(dir)) {
    console.error('usage: goal-check-admin.mjs --dir <absolute host dir> list | show <id> | approve <body.json>')
    return 2
  }
  if (cmd === 'list') {
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : []
    for (const f of files) {
      const err = verifyStored(path.join(dir, f))
      console.log(`${f.slice(0, -5)}\t${err ? `INVALID: ${err}` : 'ok'}`)
    }
    return 0
  }
  if (cmd === 'show' && arg) {
    if (!GOAL_CHECK_ID_RE.test(arg)) return console.error('invalid id'), 1
    const file = path.join(dir, `${arg}.json`)
    const err = verifyStored(file)
    console.log(err ? `INVALID: ${err}` : fs.readFileSync(file, 'utf8'))
    return err ? 1 : 0
  }
  if (cmd === 'approve' && arg) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error('approve needs an interactive terminal (admin action by the operator on the host)')
      return 2
    }
    const stamped = stampDefinition(JSON.parse(fs.readFileSync(arg, 'utf8')))
    if (!stamped.ok) return console.error(`invalid definition: ${stamped.error}`), 1
    const def = stamped.value
    console.log(JSON.stringify(def, null, 2))
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    const answer = (await rl.question(`Approve as "${GOAL_CHECK_APPROVER}"? Type the id "${def.id}" to confirm: `)).trim()
    rl.close()
    if (answer !== def.id) return console.error('not confirmed'), 1
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 })
    const file = path.join(dir, `${def.id}.json`)
    const tmp = `${file}.tmp-${process.pid}`
    // 0644: the container user must be able to read it; nobody in the container can write (ro mount).
    fs.writeFileSync(tmp, JSON.stringify(def, null, 2) + '\n', { mode: 0o644 })
    fs.renameSync(tmp, file)
    console.log(`approved ${def.id} sha256=${def.definition_sha256} -> ${file}`)
    return 0
  }
  console.error('usage: goal-check-admin.mjs --dir <absolute host dir> list | show <id> | approve <body.json>')
  return 2
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code))
}

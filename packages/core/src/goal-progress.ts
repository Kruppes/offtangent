/**
 * Goal mode §8: progress files outside the worktree.
 *
 *   <DATA_DIR>/goal-runs/<task_id>/PROGRESS.md  — the task writes (done / open / next step)
 *   <DATA_DIR>/goal-runs/<task_id>/RUNNER.md    — only the runner writes (round state), the task reads
 *
 * Two files, two writers: there is never a second writer on one file. The
 * runner writes atomically (temp file + rename). PROGRESS.md is untrusted:
 * the evaluator gets it as a claim, never as evidence, capped at 32 KB
 * (head + tail beyond that, and the task is told to shorten it).
 * Both survive a restart: the "(resumed)" copy and a handoff restart get the
 * predecessor's PROGRESS.md copied into their own directory.
 */
import fs from 'node:fs'
import path from 'node:path'
import { getDataDir } from './uploads.js'
import type { GoalRound, GoalSnapshot } from './goal-store.js'

export const GOAL_PROGRESS_MAX_BYTES = 32 * 1024
/** Slice of each end that goes to the evaluator when PROGRESS.md is over the cap. */
const OVERSIZE_SLICE = 8 * 1024

export function goalRunsRoot(): string {
  return path.join(getDataDir(), 'goal-runs')
}

function safeId(taskId: string): string {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(taskId)) throw new Error(`invalid goal task id for a run directory: ${taskId}`)
  return taskId
}

export function goalRunDir(taskId: string): string {
  return path.join(goalRunsRoot(), safeId(taskId))
}

export function goalProgressPath(taskId: string): string {
  return path.join(goalRunDir(taskId), 'PROGRESS.md')
}

export function goalRunnerPath(taskId: string): string {
  return path.join(goalRunDir(taskId), 'RUNNER.md')
}

/** True for a RUNNER.md inside the goal-runs tree (write guard: runner-only file). */
export function isGoalRunnerFile(absPath: string): boolean {
  if (path.basename(absPath) !== 'RUNNER.md') return false
  const roots = [goalRunsRoot()]
  try { roots.push(fs.realpathSync(goalRunsRoot())) } catch { /* not created yet */ }
  return roots.some((root) => {
    const rel = path.relative(root, path.resolve(absPath))
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
  })
}

function atomicWrite(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  fs.writeFileSync(tmp, content, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

const PROGRESS_TEMPLATE = [
  '# Progress',
  '',
  '<!-- Goal mode: keep this file current. Done / open / next step. Max 32 KB. -->',
  '',
  '## Done',
  '',
  '## Open',
  '',
  '## Next step',
  '',
].join('\n')

/**
 * Creates the run directory (0700) and an empty PROGRESS.md template when
 * missing. With `fromTaskId` the predecessor's PROGRESS.md is carried over
 * (restart recovery, handoff restart). Never overwrites an existing file.
 */
export function ensureGoalRunDir(taskId: string, fromTaskId?: string | null): string {
  const dir = goalRunDir(taskId)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const progress = goalProgressPath(taskId)
  if (!fs.existsSync(progress)) {
    let carried: string | null = null
    if (fromTaskId) {
      try {
        carried = fs.readFileSync(goalProgressPath(fromTaskId), 'utf8')
      } catch {
        carried = null
      }
    }
    atomicWrite(progress, carried ?? PROGRESS_TEMPLATE)
  }
  return dir
}

export interface GoalProgressRead {
  /** Text handed on (whole file, or head + tail when over the cap). */
  excerpt: string | null
  bytes: number
  oversize: boolean
}

/** Reads PROGRESS.md for the evaluator (untrusted; capped per §8). */
export function readGoalProgress(taskId: string): GoalProgressRead {
  let buf: Buffer
  try {
    buf = fs.readFileSync(goalProgressPath(taskId))
  } catch {
    return { excerpt: null, bytes: 0, oversize: false }
  }
  const bytes = buf.length
  if (bytes <= GOAL_PROGRESS_MAX_BYTES) {
    const text = buf.toString('utf8').trim()
    return { excerpt: text && text !== PROGRESS_TEMPLATE.trim() ? text : null, bytes, oversize: false }
  }
  const head = buf.subarray(0, OVERSIZE_SLICE).toString('utf8')
  const tail = buf.subarray(bytes - OVERSIZE_SLICE).toString('utf8')
  return {
    excerpt: `${head}\n[… PROGRESS.md is ${bytes} bytes, over the ${GOAL_PROGRESS_MAX_BYTES}-byte limit; middle omitted …]\n${tail}`,
    bytes,
    oversize: true,
  }
}

/** Hint for the continuation when the task's PROGRESS.md is over the cap. */
export function goalProgressOversizeHint(taskId: string): string | null {
  const r = readGoalProgress(taskId)
  return r.oversize
    ? `Note: your progress file ${goalProgressPath(taskId)} is ${r.bytes} bytes, over the ${GOAL_PROGRESS_MAX_BYTES}-byte limit. Shorten it; only its start and end are read.`
    : null
}

/** Writes RUNNER.md (runner-only, atomic): goal state and the round table. */
export function writeGoalRunnerFile(snapshot: GoalSnapshot, rounds: GoalRound[], now: Date = new Date()): void {
  ensureGoalRunDir(snapshot.taskId)
  const lines = [
    '# Runner state (written by the runner; read only)',
    '',
    `Updated: ${now.toISOString()}`,
    `State: ${snapshot.state}`,
    `Round: ${snapshot.round} of ${snapshot.maxRounds}`,
    `Deadline: ${snapshot.deadlineAt ?? '-'}`,
    `Check: ${snapshot.checkId ?? 'none'}`,
    '',
    '| Round | Restart | Check | Verdict | Reason |',
    '|---|---|---|---|---|',
    ...rounds.map((r) => `| ${r.round} | ${r.restart ? (r.restartKind ?? 'yes') : ''} | ${r.checkClass ?? ''} | ${r.verdict ?? ''} | ${(r.reason ?? '').replace(/[|\n]/g, ' ').slice(0, 200)} |`),
  ]
  const open = rounds.length ? rounds[rounds.length - 1]!.gaps : []
  if (open.length) lines.push('', 'Open gaps of the last round:', ...open.map((g, i) => `${i + 1}. ${g.replace(/\n/g, ' ').slice(0, 300)}`))
  atomicWrite(goalRunnerPath(snapshot.taskId), `${lines.join('\n')}\n`)
}

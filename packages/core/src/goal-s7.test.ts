/**
 * S7 gap tests (spec §12): cases that were not yet covered end to end by the
 * S1–S6 suites. Each test names the spec item it closes.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { TaskStore } from './task-store.js'
import { getGoal, getGoalRound, initGoal } from './goal-store.js'
import { settleGoalRound, type GoalEvaluateContext, type GoalLoopDeps } from './goal-loop.js'
import { buildIntegrityManifest, runGoalCheckWithIntegrity } from './goal-integrity.js'
import { runGoalCheck } from './goal-check-runner.js'
import { checkRunToOutcome } from './goal-check-backend.js'
import type { CheckSandbox } from './goal-sandbox.js'
import { GOAL_CHECK_APPROVER, type GoalCheckDefinition } from './goal-checks.js'
import { createEmailSendLogEntry, initEmailSendLogTable } from './email-send-log.js'
import { buildGoalEffectJournal } from './goal-effects.js'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim()
}

// Same shape as the spec §4 example: package.json is protected because
// `npm test` runs whatever its scripts say.
const PROTECTED = ['packages/core/src/**/*.test.ts', 'vitest.config.*', 'package.json']

const passthrough: CheckSandbox = {
  kind: 'bwrap',
  isolatesNetwork: true,
  confinesWrites: true,
  wrap: (spec) => ({ file: spec.argv[0]!, args: spec.argv.slice(1) }),
}

const usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }

describe('goal S7 gap tests', () => {
  let db: Database
  let store: TaskStore
  let repo: string

  beforeEach(() => {
    db = initDatabase(':memory:')
    store = new TaskStore(db)
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-s7-')))
    fs.mkdirSync(path.join(repo, 'packages/core/src'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'vitest run' } }, null, 2) + '\n')
    fs.writeFileSync(path.join(repo, 'packages/core/src/a.test.ts'), 'test a\n')
    fs.writeFileSync(path.join(repo, 'packages/core/src/a.ts'), 'export const a = 1\n')
    git(repo, 'init', '-q')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'init')
  })
  afterEach(() => {
    db.close()
    fs.rmSync(repo, { recursive: true, force: true })
  })

  function newGoal(): string {
    const task = store.create({ name: 'goal', prompt: 'p', triggerType: 'user' })
    const integrity = buildIntegrityManifest({ root: repo, protectedPaths: PROTECTED, definitionSha256: 'abc' })
    initGoal(db, task.id, {
      condition: 'tests pass',
      checkId: 'core-tests',
      checkSha256: 'abc',
      maxRounds: 3,
      deadlineAt: new Date(Date.now() + 3_600_000),
      deadlineCapAt: new Date(Date.now() + 7_200_000),
      budgetUsd: 5,
      startManifest: { integrity },
    })
    return task.id
  }

  it('bad package.json (spec §4/§7): `"test": "exit 0"` committed by the agent ⇒ check never runs, integrity_violation', async () => {
    const id = newGoal()
    // The agent "fixes" the red suite by neutering the test script and commits it.
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'exit 0' } }, null, 2) + '\n')
    git(repo, 'commit', '-qam', 'make tests pass')
    let checks = 0
    let evaluatorCalls = 0
    const deps: GoalLoopDeps = {
      db,
      spentUsd: () => 0,
      runCheck: (snap) => runGoalCheckWithIntegrity(db, snap, async () => {
        checks++
        return { checkClass: 'green', output: 'ok', durationMs: 1 }
      }),
      evaluate: async () => {
        evaluatorCalls++
        return { verdict: 'met', reason: 'green', gaps: [], blockedNeedsUser: false, evaluatorProvider: null, evaluatorModel: null, dataClass: 'normal', sentFields: [], usage, attempts: 1, unreadable: false }
      },
    }
    const a = await settleGoalRound(deps, id, { status: 'completed', summary: 'all tests pass' })
    expect(checks).toBe(0)
    expect(evaluatorCalls).toBe(0)
    expect(a).toMatchObject({ kind: 'final', goalState: 'integrity_violation', resultStatus: 'failed' })
    if (a.kind === 'final') {
      expect(a.summary).toContain('package.json')
      expect(a.summary).toContain('exit 0')
    }
    expect(getGoal(db, id)!.state).toBe('integrity_violation')
  })

  it('secret in the check output (spec §5): never reaches the stored round, the evaluator or the result', async () => {
    const id = newGoal()
    const named = 'named-secret-value-7f3a9c'
    const unnamed = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2'
    const def: GoalCheckDefinition = {
      id: 'core-tests', argv: ['sh', '-c', `echo "token $DEPLOY_KEY"; echo "leaked ${unnamed}"; echo "Tests  1 failed (1)"; exit 1`],
      cwd: repo, env_allow: ['PATH'], secrets: ['DEPLOY_KEY'], network: false, write_paths: [], timeout_s: 30,
      max_output_chars: 4000, protected_paths: PROTECTED, approved_by: GOAL_CHECK_APPROVER, approved_at: '2026-11-20T00:00:00.000Z',
      definition_sha256: 'abc',
    }
    const seen: GoalEvaluateContext[] = []
    const deps: GoalLoopDeps = {
      db,
      spentUsd: () => 0,
      // Real runner with its DEFAULT redaction (no test hook), like the local backend.
      runCheck: (snap) => runGoalCheckWithIntegrity(db, snap, async () =>
        checkRunToOutcome(await runGoalCheck(def, { sandbox: passthrough, env: { PATH: process.env.PATH, DEPLOY_KEY: named } }))),
      evaluate: async (_s, ctx) => {
        seen.push(ctx)
        return { verdict: 'met', reason: 'x', gaps: [], blockedNeedsUser: false, evaluatorProvider: null, evaluatorModel: null, dataClass: 'normal', sentFields: [], usage, attempts: 1, unreadable: false }
      },
    }
    // Red check: the evaluator is skipped (§3.3), the round stores the redacted output.
    const a1 = await settleGoalRound(deps, id, { status: 'completed', summary: 'r1' })
    expect(a1.kind).toBe('continue')
    expect(seen).toHaveLength(0)
    const r1 = getGoalRound(db, id, 1)!
    expect(r1.checkClass).toBe('red')
    expect(r1.checkOutputRedacted).toContain('Tests  1 failed')
    const stored = JSON.stringify(r1)
    expect(stored).not.toContain(named)
    expect(stored).not.toContain(unnamed)
    if (a1.kind === 'continue') {
      expect(a1.message).not.toContain(named)
      expect(a1.message).not.toContain(unnamed)
    }
    // Whole DB: no table holds either value (outbox, rounds, tasks).
    for (const t of ['goal_rounds', 'goal_outbox', 'tasks']) {
      const rows = JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all())
      expect(rows).not.toContain(named)
      expect(rows).not.toContain(unnamed)
    }
  })
  it('permission denial in a round (spec §9): mail held for approval / rejected ⇒ no pause, continuation says "do not repeat"', async () => {
    initEmailSendLogTable(db)
    db.prepare("INSERT INTO users (id, username, password_hash) VALUES (1, 'fixture', 'none')").run()
    db.prepare("INSERT INTO sessions (id, user_id, agent_id) VALUES ('s1', 1, 'main')").run()
    const held = createEmailSendLogEntry(db, { accountId: 'a', accountName: 'a', status: 'pending', to: ['x@y.example'], subject: 'held', bodyText: 'b' }).id
    const denied = createEmailSendLogEntry(db, { accountId: 'a', accountName: 'a', status: 'rejected', to: ['x@y.example'], subject: 'denied', bodyText: 'b' }).id
    for (const [subject, logId] of [['held', held], ['denied', denied]] as const) {
      db.prepare('INSERT INTO tool_calls (timestamp, session_id, tool_name, input, output, status) VALUES (?, ?, ?, ?, ?, ?)').run(
        '2026-11-20 10:05:00', 's1', 'email_send', JSON.stringify({ to: ['x@y.example'], subject }), JSON.stringify({ details: { logId, status: 'pending' } }), 'success')
    }
    const id = newGoal()
    const deps: GoalLoopDeps = {
      db,
      spentUsd: () => 0,
      runCheck: (snap) => runGoalCheckWithIntegrity(db, snap, async () => ({ checkClass: 'red', output: 'Tests  1 failed (1)', durationMs: 1 })),
      evaluate: async () => null,
      effectJournal: () => buildGoalEffectJournal(db, ['s1'], null),
    }
    const a = await settleGoalRound(deps, id, { status: 'completed', summary: 'r1' })
    // pending/blocked are known outcomes: no effect_uncertain pause, the loop goes on
    expect(a.kind).toBe('continue')
    if (a.kind === 'continue') {
      expect(a.message).toContain('pending approval, do not repeat')
      expect(a.message).toContain('blocked/not executed')
      expect(a.message).toContain('Do NOT repeat')
    }
    expect(getGoal(db, id)!.state).toBe('running')
  })
})

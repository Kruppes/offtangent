import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { TaskStore } from './task-store.js'
import { advanceGoal, getGoal, initGoal } from './goal-store.js'
import { formatGoalAudit, formatGoalListLine } from './task-control-tools.js'
import { listTasksTool } from './task-tools.js'
import type { TaskRuntimeTaskBoundary } from './task-runtime.js'
import type { GoalEffectEntry } from './goal-effects.js'

/** S6 display: goal state, pauses and cancel flag in get_task / list_tasks. */
describe('goal display (get_task / list_tasks)', () => {
  let db: Database
  let store: TaskStore
  let file: string
  const T0 = new Date('2026-11-20T10:00:00.000Z')

  function newGoal(worktree: string | null = null): string {
    const task = store.create({ name: 'goal', prompt: 'p', triggerType: 'user' })
    expect(initGoal(db, task.id, {
      condition: 'tests pass',
      checkId: 'core-tests',
      checkSha256: 'abc',
      maxRounds: 3,
      deadlineAt: new Date(T0.getTime() + 3600_000),
      deadlineCapAt: new Date(T0.getTime() + 7200_000),
      budgetUsd: 5,
      worktree,
    }, T0)).toBe(true)
    return task.id
  }

  beforeEach(() => {
    file = path.join(os.tmpdir(), `ot-goal-display-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
    db = initDatabase(file)
    store = new TaskStore(db)
  })

  afterEach(() => {
    db.close()
    try { fs.unlinkSync(file) } catch { /* ignore */ }
  })

  it('effect_uncertain: get_task names the unknown effects, list_tasks marks the pause', async () => {
    const id = newGoal('/workspace/goal-worktrees/t1')
    const entries: GoalEffectEntry[] = [
      { tool: 'email_send', line: '[action] email_send to="a@b.example": completed', class: 'done', provenance: 'recorded' },
      { tool: 'shell', line: '[action] shell effect="git push": outcome unknown', class: 'unknown', provenance: 'inferred' },
    ]
    const r = advanceGoal(db, id, getGoal(db, id)!.version, { type: 'effect_uncertain', externalActions: { entries, omitted: 0 } }, { now: T0 })
    expect(r.ok).toBe(true)

    const audit = formatGoalAudit(db, id).join('\n')
    expect(audit).toMatch(/^Goal: effect_uncertain \| round 1 of 3 \| check core-tests/)
    expect(audit).toContain('Goal worktree: /workspace/goal-worktrees/t1')
    expect(audit).toContain('Goal paused (effect_uncertain): 1 effect(s) with unknown outcome')
    expect(audit).toContain('? [action] shell effect="git push": outcome unknown')
    expect(audit).not.toContain('? [action] email_send')
    expect(audit).toContain('(1 confirmed/pending effect(s) also recorded)')

    const line = formatGoalListLine(db, id)
    expect(line).toContain('Goal: effect_uncertain | round 1/3')
    expect(line).toContain('paused, effect outcome unknown')

    const runtime = { list: () => [store.getById(id)!] } as unknown as TaskRuntimeTaskBoundary
    const res = await listTasksTool({ taskRuntime: runtime, db }).execute('c1', {}, undefined as never) as { content: Array<{ text?: string }> }
    const text = res.content.map((c) => c.text ?? '').join('')
    expect(text).toContain('Goal: effect_uncertain | round 1/3 — paused, effect outcome unknown')
  })

  it('running goal: no pause lines; tasks without a goal show nothing', () => {
    const id = newGoal()
    const audit = formatGoalAudit(db, id).join('\n')
    expect(audit).toMatch(/^Goal: running \| round 1 of 3/)
    expect(audit).not.toContain('paused')
    expect(audit).not.toContain('Goal worktree')
    expect(formatGoalListLine(db, id)).toBe('\n  Goal: running | round 1/3')

    const plain = store.create({ name: 'plain', prompt: 'p', triggerType: 'user' })
    expect(formatGoalAudit(db, plain.id)).toEqual([])
    expect(formatGoalListLine(db, plain.id)).toBe('')
  })
})

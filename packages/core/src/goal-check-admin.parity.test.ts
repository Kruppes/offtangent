/**
 * The host admin CLI (scripts/goal-check-admin.mjs) is zero-dependency and
 * re-implements validation, canonical JSON and sha256. This test pins it to
 * goal-checks.ts so a host-approved file always loads in the runtime.
 */
import { describe, expect, it } from 'vitest'
import * as host from '../../../scripts/goal-check-admin.mjs'
import { computeCheckSha256, parseCheckBody, parseCheckDefinition, GOAL_CHECK_APPROVER } from './goal-checks.js'

const base = {
  id: 'core-tests',
  argv: ['npx', 'vitest', 'run', 'packages/core'],
  cwd: '/workspace/ot-x',
  env_allow: ['PATH', 'NODE_OPTIONS'],
  network: false,
  write_paths: ['$TMPDIR'],
  protected_paths: ['packages/core/src/**/*.test.ts', 'package.json'],
}

const variants: unknown[] = [
  base,
  { ...base, secrets: ['GH_TOKEN'], network: true, timeout_s: 900, max_output_chars: 20000 },
  { ...base, argv: 'npm test' },
  { ...base, argv: [] },
  { ...base, argv: [''] },
  { ...base, cwd: 'rel' },
  { ...base, env_allow: ['bad name'] },
  { ...base, network: 'no' },
  { ...base, timeout_s: 901 },
  { ...base, timeout_s: 0 },
  { ...base, timeout_s: 1.5 },
  { ...base, max_output_chars: 99 },
  { ...base, id: 'Upper' },
  { ...base, protected_paths: 'x' },
  { ...base, extra_field: 1 },
  null,
  [],
]

describe('host admin CLI parity', () => {
  it('validates exactly like goal-checks.ts', () => {
    for (const v of variants) {
      const a = host.parseCheckBody(v)
      const b = parseCheckBody(v)
      expect({ v, ok: a.ok }).toEqual({ v, ok: b.ok })
      if (a.ok && b.ok) expect(a.value).toEqual(b.value)
    }
  })

  it('computes the same sha256, and a host-stamped definition loads in the runtime', () => {
    const at = '2026-11-20T09:00:00.000Z'
    const p = parseCheckBody(base)
    if (!p.ok) throw new Error(p.error)
    expect(host.computeCheckSha256(base, GOAL_CHECK_APPROVER, at)).toBe(computeCheckSha256(p.value, GOAL_CHECK_APPROVER, at))
    const stamped = host.stampDefinition(base, new Date(at))
    expect(stamped.ok).toBe(true)
    if (!stamped.ok) return
    expect(host.GOAL_CHECK_APPROVER).toBe(GOAL_CHECK_APPROVER)
    const loaded = parseCheckDefinition(JSON.parse(JSON.stringify(stamped.value)))
    expect(loaded.ok).toBe(true)
  })
})

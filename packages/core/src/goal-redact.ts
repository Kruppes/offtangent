/**
 * Goal mode redaction (Spec v2 §5, step S4): one path for everything the goal
 * mode persists (`goal_rounds`) or sends to the evaluator.
 *
 * Order (§5): `redactKnown` → `sealText` (strong tier) → cut. The cut keeps
 * 25 % head and 75 % tail (the end of a test run or an answer carries the
 * verdict-relevant part). Both redaction steps are deterministic and
 * idempotent, so text that was already redacted (the check runner output)
 * passes unchanged.
 */
import { redactKnown, sealText } from './secret-boundary.js'

/** Caps text to `max` chars: 25 % head, 75 % tail, with a visible marker. */
export function capGoalText(text: string, max: number): string {
  if (text.length <= max) return text
  const marker = `\n[… cut to ${max} chars …]\n`
  const room = Math.max(0, max - marker.length)
  const head = Math.floor(room / 4)
  return text.slice(0, head) + marker + text.slice(text.length - (room - head))
}

/**
 * Redact for persistence and egress. `null`/`undefined` stay `null`.
 * Never throws: if a redaction step fails the text is withheld entirely
 * (fail closed) instead of being passed through unredacted.
 */
export function redactGoalText(text: string | null | undefined, maxChars: number, source = 'goal'): string | null {
  if (text === null || text === undefined) return null
  if (text === '') return ''
  try {
    const known = redactKnown(text)
    const sealed = sealText(known, { tier: 'strong', source }).text
    return capGoalText(sealed, maxChars)
  } catch {
    return '[withheld: redaction failed]'
  }
}

/** Persistence limits for `goal_rounds` (store-side, defence in depth). */
export const GOAL_PERSIST_LIMITS = {
  /** ≥ GOAL_CHECK_MAX_OUTPUT_CHARS, so an approved larger cap is not cut twice. */
  checkOutput: 20_000,
  reason: 2000,
  gap: 500,
  maxGaps: 5,
} as const

/**
 * Review R2, should 2: the fixed refusal notice makes no false claim about
 * what a request carries, says it was not retried, and keeps the practical
 * advice (fresh strand, short handoff). One constant, one wording.
 */
import { describe, expect, it } from 'vitest'
import { SAFETY_REFUSAL_NOTICE } from './log-safe-error.js'
import { TURN_RETRY_RESOLUTIONS } from './turn-retry-action.js'

describe('safety refusal wording (review R2, should 2)', () => {
  it('uses the agreed notice text', () => {
    expect(SAFETY_REFUSAL_NOTICE).toBe("The provider's safety filter declined this request (safety_refusal). "
      + 'It was not retried. Requests in this strand carry its recent history, so asking again here will likely be declined again. '
      + 'Start a new strand with a short handoff instead.')
  })
  it('never claims the whole history is sent', () => {
    expect(SAFETY_REFUSAL_NOTICE).not.toMatch(/whole history/i)
    expect(TURN_RETRY_RESOLUTIONS.refusal).not.toMatch(/whole history/i)
  })
  it('the retry answer says not retried and keeps the handoff advice', () => {
    expect(TURN_RETRY_RESOLUTIONS.refusal).toMatch(/Not retried/)
    expect(TURN_RETRY_RESOLUTIONS.refusal).toMatch(/new strand with a short handoff/)
  })
})

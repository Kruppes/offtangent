import { afterEach, describe, expect, it, vi } from 'vitest'
import { sendLogDecisionBody, useEmailApi } from './email'

afterEach(() => vi.unstubAllGlobals())

/**
 * Review APP-4aaa43a: the confirmed resend of an entry with unclear delivery
 * must tell the server which attempt the user confirmed.
 */
describe('email send-log decision body', () => {
  it('sends the confirmed attempt with a confirmed retry', () => {
    expect(sendLogDecisionBody('retry', { confirmUncertain: true, expectedAttemptId: 'attempt-A' }))
      .toEqual({ confirmUncertain: true, expectedAttemptId: 'attempt-A' })
  })

  it('passes an explicit null (shown entry had no attempt) through', () => {
    expect(sendLogDecisionBody('retry', { confirmUncertain: true, expectedAttemptId: null }))
      .toEqual({ confirmUncertain: true, expectedAttemptId: null })
  })

  it('never turns a missing attempt id into null (the server then refuses the confirmation)', () => {
    const body = sendLogDecisionBody('retry', { confirmUncertain: true })
    expect(body).toEqual({ confirmUncertain: true })
    expect(body).not.toHaveProperty('expectedAttemptId')
  })

  it('keeps plain retries and approvals unchanged', () => {
    expect(sendLogDecisionBody('retry')).toBeNull()
    expect(sendLogDecisionBody('approve', { revision: 2 })).toEqual({ revision: 2 })
    expect(sendLogDecisionBody('reject')).toBeNull()
  })

  it('posts the body to the retry route', async () => {
    const apiFetch = vi.fn().mockResolvedValue({ entry: {} })
    vi.stubGlobal('useApi', () => ({ apiFetch }))
    await useEmailApi().decideSendLogEntry('e1', 'retry', { confirmUncertain: true, expectedAttemptId: 'attempt-A' })
    expect(apiFetch).toHaveBeenCalledWith('/api/email/sent-log/e1/retry', {
      method: 'POST',
      body: JSON.stringify({ confirmUncertain: true, expectedAttemptId: 'attempt-A' }),
    })
  })
})

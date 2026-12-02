import { describe, it, expect } from 'vitest'
import { inspect } from 'node:util'
import { errorClass, errorTextClass, formatProviderErrorDiagnostic, isSafetyRefusal, isSafetyRefusalError, providerErrorDiagnostic, publicProviderError, SAFETY_REFUSAL_NOTICE, withRawError } from './log-safe-error.js'

const MARKER = 'PRIVATE_SPOKEN_PHRASE_SAMPLE'

describe('errorClass', () => {
  it('maps known shapes to fixed classes', () => {
    expect(errorClass(new Error('Request timed out'))).toBe('timeout')
    expect(errorClass(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe('aborted')
    expect(errorClass(Object.assign(new Error('x'), { status: 429 }))).toBe('rate_limited')
    expect(errorClass(new Error('401 Unauthorized'))).toBe('auth')
    expect(errorClass(Object.assign(new Error('x'), { status: 503 }))).toBe('http_503')
    expect(errorClass(new Error('upstream said 500: boom'))).toBe('http_500')
    expect(errorClass(new Error('connect ECONNREFUSED 127.0.0.1:1'))).toBe('network')
    expect(errorClass(new Error('model p:x is not available'))).toBe('model_unavailable')
    expect(errorClass(new TypeError('x'))).toBe('type_error')
    expect(errorClass('a string')).toBe('non_error')
  })

  it('never returns any part of the message', () => {
    for (const err of [
      new Error(`provider echo ${MARKER}`),
      new Error(`Incorrect API key provided: sk-${MARKER}`),
      Object.assign(new Error(MARKER), { name: MARKER, code: MARKER, status: MARKER }),
      { message: MARKER, name: MARKER },
    ]) {
      expect(errorClass(err)).not.toContain(MARKER)
      expect(errorClass(err)).toMatch(/^[a-z_0-9]+$/)
    }
  })
})

describe('withRawError (review K0-K2-5, hardening)', () => {
  const MARKER = 'PRIVATE_CLOCK_DICTATION_MARKER_007'

  it('keeps the raw text readable in process, but out of JSON, inspect, keys and spread', () => {
    const chunk = withRawError({ type: 'error', error: 'The model provider reported an error (auth).' }, `401 ${MARKER}`)
    expect(chunk.rawError).toBe(`401 ${MARKER}`)
    expect(Object.keys(chunk)).toEqual(['type', 'error'])
    expect(JSON.stringify(chunk)).not.toContain(MARKER)
    expect(inspect(chunk, { depth: 5 })).not.toContain(MARKER)
    expect(inspect({ wrapped: [chunk] }, { depth: 5 })).not.toContain(MARKER)
    expect(({ ...chunk } as { rawError?: string }).rawError).toBeUndefined()
  })

  it('a forwarder can re-attach it to a spread copy; undefined attaches nothing', () => {
    const chunk = withRawError({ type: 'error', error: 'x' }, `raw ${MARKER}`)
    const forwarded = withRawError({ ...chunk, sessionId: 's' }, chunk.rawError)
    expect(forwarded.rawError).toBe(`raw ${MARKER}`)
    expect(JSON.stringify(forwarded)).not.toContain(MARKER)
    const plain = withRawError({ type: 'error', error: 'x' }, undefined)
    expect('rawError' in plain).toBe(false)
  })
})

describe('providerErrorDiagnostic (http_400 incident 2026-11-12)', () => {
  const VERBATIM = '400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.0: a system message that holds tool blocks cannot be the first message; declare these tools in tools[] or place the message after the first user message"},"request_id":"req_011CgyMZ2iUKefZeQMYMsPGx"}'
  // Record and log line of the incident message as produced on 5e14c56f (before the H1 allowlists).
  const INCIDENT_RECORD = {
    status: 400, type: 'invalid_request_error', path: 'messages.0',
    phrases: ['system message', 'tool blocks', 'first message', 'first user message', 'tools[]', 'user'],
    fingerprint: 'f4f81932f674',
  }
  const INCIDENT_LINE = 'status=400 type=invalid_request_error path=messages.0 '
    + 'phrases=[system message|tool blocks|first message|first user message|tools[]|user] fp=f4f81932f674'

  it('keeps status, error type, path and fixed phrases of the verbatim Anthropic rejection', () => {
    const d = providerErrorDiagnostic(VERBATIM)
    expect(d).not.toBeNull()
    expect(d!.status).toBe(400)
    expect(d!.type).toBe('invalid_request_error')
    expect(d!.path).toBe('messages.0')
    expect(d!.phrases).toEqual(expect.arrayContaining(['system message', 'tool blocks', 'first message', 'first user message', 'tools[]']))
    expect(d!.fingerprint).toMatch(/^[0-9a-f]{12}$/)
    // Same message, other request id: same fingerprint.
    expect(providerErrorDiagnostic(VERBATIM.replace('req_011CgyMZ2iUKefZeQMYMsPGx', 'req_other'))!.fingerprint).toBe(d!.fingerprint)
  })

  it('never carries text the provider echoed from the request', () => {
    const MARKER = 'PRIVATE_DICTATION_MARKER_4242'
    const raw = `400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: unexpected text ${MARKER} in tool_result"}}`
    const d = providerErrorDiagnostic(raw)!
    expect(d.path).toBe('messages.3.content.0')
    expect(JSON.stringify(d)).not.toContain(MARKER)
    expect(formatProviderErrorDiagnostic(d)).not.toContain(MARKER)
    const plain = providerErrorDiagnostic(`400 bad request, request was: ${MARKER}`)!
    expect(JSON.stringify(plain)).not.toContain(MARKER)
    // A non-allowlisted error type becomes the fixed word, never the provider value (review H1).
    expect(providerErrorDiagnostic(`400 {"error":{"type":"${MARKER} x","message":"m"}}`)!.type).toBe('other')
  })

  it('H1: an identifier-shaped echo in the path is cut, never stored or logged', () => {
    const cases: Array<[string, string, string]> = [
      ['MY_PRIVATE_ACCESS_TOKEN', 'messages.MY_PRIVATE_ACCESS_TOKEN: invalid argument', 'messages.<cut>'],
      ['SecretName', 'tools.3.custom.SecretName: field required', 'tools.3.custom.<cut>'],
      ['Hidden_Word', 'messages.2.content.0.Hidden_Word.text: bad', 'messages.2.content.0.<cut>'],
      ['secret_prop', 'tools.0.input_schema.properties.secret_prop: invalid', 'tools.0.input_schema.properties.<cut>'],
    ]
    for (const [word, message, expected] of cases) {
      const raw = `400 {"type":"error","error":{"type":"invalid_request_error","message":${JSON.stringify(message)}}}`
      const d = providerErrorDiagnostic(raw)!
      expect(d.path).toBe(expected)
      expect(JSON.stringify(d)).not.toContain(word)
      expect(formatProviderErrorDiagnostic(d)).not.toContain(word)
      expect(formatProviderErrorDiagnostic(d)).toContain(`path=${expected} `)
      // Same for a non-JSON body.
      const plain = providerErrorDiagnostic(`400 invalid argument ${message}`)!
      expect(plain.path).toBe(expected)
      expect(formatProviderErrorDiagnostic(plain)).not.toContain(word)
    }
    // Known fields and indexes pass unchanged.
    expect(providerErrorDiagnostic('400 messages.1.content.2.tool_use_id: bad')!.path).toBe('messages.1.content.2.tool_use_id')
  })

  it('H1: an unknown error.type is replaced by the fixed word "other"', () => {
    for (const word of ['my_private_access_token', 'secretname', 'invalid_request_error_x']) {
      const d = providerErrorDiagnostic(`400 {"type":"error","error":{"type":"${word}","message":"messages.0: bad"}}`)!
      expect(d.type).toBe('other')
      expect(JSON.stringify(d)).not.toContain(word)
      expect(formatProviderErrorDiagnostic(d)).not.toContain(word)
    }
    for (const known of ['invalid_request_error', 'overloaded_error', 'rate_limit_error', 'not_found_error', 'exceed_context_size_error']) {
      expect(providerErrorDiagnostic(`400 {"error":{"type":"${known}","message":"m"}}`)!.type).toBe(known)
    }
  })

  it('H1: the incident message gives exactly the same record as before the allowlists', () => {
    expect(providerErrorDiagnostic(VERBATIM)).toEqual(INCIDENT_RECORD)
    expect(formatProviderErrorDiagnostic(providerErrorDiagnostic(VERBATIM)!)).toBe(INCIDENT_LINE)
  })

  it('returns null for anything that is not a 4xx', () => {
    expect(providerErrorDiagnostic('529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')).toBeNull()
    expect(providerErrorDiagnostic('fetch failed (ECONNRESET)')).toBeNull()
    expect(providerErrorDiagnostic(undefined)).toBeNull()
  })
})

describe('safety refusal class', () => {
  // Known refusal texts (tasks.error_message) and pi-ai's own fixed texts.
  // A secret word is appended to each: the class and notice must never carry it.
  const SECRET = 'PRIVATE_REFUSED_PROMPT_ECHO'
  const REFUSALS = [
    `Cyber safeguards flagged this message. ${SECRET}`,
    `Cyber safeguards flagged this message. You have Defense Access, and this message was still flagged. ${SECRET}`,
    `This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy. ${SECRET}`,
    `Codex error: This content was flagged for possible cybersecurity risk. ${SECRET}`,
    'The model refused to complete the request',
    'Provider stopped with: sensitive',
    'Provider stopped with: refusal',
    'Provider finish_reason: content_filter',
  ]

  it.each(REFUSALS)('classifies %s as safety_refusal', text => {
    expect(errorTextClass(text)).toBe('safety_refusal')
    expect(isSafetyRefusal(text)).toBe(true)
    expect(publicProviderError(text)).toBe(SAFETY_REFUSAL_NOTICE)
  })

  it('prefers the structural pi-ai stop reason, whatever the text says', () => {
    for (const reason of ['refusal', 'sensitive', 'content_filter', 'incomplete.content_filter', 'SAFETY']) {
      expect(errorTextClass(`some unrelated text ${SECRET}`, reason)).toBe('safety_refusal')
      expect(publicProviderError(undefined, reason)).toBe(SAFETY_REFUSAL_NOTICE)
    }
    expect(errorTextClass('Request timed out', 'stop')).toBe('timeout')
    expect(isSafetyRefusal('anything', 'end_turn')).toBe(false)
  })

  it('leaves the existing classes alone', () => {
    expect(errorTextClass('429 Too Many Requests: rate limit exceeded')).toBe('rate_limited')
    expect(errorTextClass('401 invalid_api_key')).toBe('auth')
    expect(errorTextClass('503 Service Unavailable')).toBe('http_503')
    expect(errorTextClass('upstream said 500: boom')).toBe('http_500')
    expect(errorTextClass('Request timed out')).toBe('timeout')
    expect(errorTextClass('prompt is too long: 250000 tokens > 200000 maximum')).toBe('context_overflow')
    expect(errorTextClass('529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')).toBe('http_529')
    expect(errorTextClass('Overloaded')).not.toBe('safety_refusal')
    expect(errorTextClass('Provider stopped with: MAX_TOKENS')).not.toBe('safety_refusal')
    expect(errorTextClass('Provider finish_reason: network_error')).not.toBe('safety_refusal')
    expect(errorTextClass('something odd happened')).toBe('error')
    expect(publicProviderError('401 invalid_api_key')).toBe('The model provider reported an error (auth).')
  })

  it('never returns a word of the provider text', () => {
    for (const text of REFUSALS) {
      const out = `${errorTextClass(text)} ${publicProviderError(text)}`
      expect(out).not.toContain(SECRET)
      for (const phrase of ['Cyber safeguards', 'Defense Access', 'violative', 'Usage Policy', 'flagged', 'cybersecurity', 'refused to complete', 'Codex error']) {
        expect(out).not.toContain(phrase)
      }
    }
  })
})

describe('safety refusal never overrides a transport class (review 2026-11-22, blocker 3)', () => {
  const QUOTE = 'Cyber safeguards flagged this message.'
  const DEFAULT = 'The model refused to complete the request'

  it.each([
    [`401 Unauthorized: ${QUOTE}`, 'auth'],
    [`403 {"type":"error","error":{"type":"permission_error","message":"${QUOTE}"}}`, 'auth'],
    [`429 Too Many Requests, see "${DEFAULT}"`, 'rate_limited'],
    [`rate limit exceeded; last answer: ${DEFAULT}`, 'rate_limited'],
    [`500 Internal Server Error: ${QUOTE}`, 'http_500'],
    [`503 Service Unavailable: ${QUOTE}`, 'http_503'],
    [`529 {"type":"error","error":{"type":"overloaded_error","message":"${QUOTE}"}}`, 'http_529'],
    [`HTTP 502 upstream: ${QUOTE}`, 'http_502'],
    [`Request timed out while ${DEFAULT}`, 'timeout'],
    [`connect ECONNRESET: ${QUOTE}`, 'network'],
    [`fetch failed: ${QUOTE}`, 'network'],
  ])('%s keeps its class (%s)', (text, cls) => {
    expect(isSafetyRefusal(text)).toBe(false)
    expect(errorTextClass(text)).not.toBe('safety_refusal')
    expect(errorTextClass(text)).toBe(cls)
    expect(publicProviderError(text)).not.toBe(SAFETY_REFUSAL_NOTICE)
  })

  it('a structured status, timeout or network code on a thrown error wins over the text', () => {
    for (const status of [401, 403, 429, 500, 502, 503, 529]) {
      expect(isSafetyRefusalError(Object.assign(new Error(QUOTE), { status }))).toBe(false)
    }
    expect(isSafetyRefusalError(Object.assign(new Error(QUOTE), { name: 'TimeoutError' }))).toBe(false)
    expect(isSafetyRefusalError(Object.assign(new Error(QUOTE), { code: 'ECONNRESET' }))).toBe(false)
  })

  it('a refusal delivered as an HTTP 400 body stays safety_refusal (pi-ai: SDK message "400 <body>")', () => {
    const body = `400 {"type":"error","error":{"type":"invalid_request_error","message":"${QUOTE}"}}`
    expect(errorTextClass(body)).toBe('safety_refusal')
    expect(isSafetyRefusalError(Object.assign(new Error(body), { status: 400 }))).toBe(true)
  })

  it('a bare number in free refusal text is not a status', () => {
    expect(errorTextClass(`${QUOTE} Diagnostic reference: 502.`)).toBe('safety_refusal')
    expect(isSafetyRefusalError(new Error(`${QUOTE} Diagnostic reference: 502.`))).toBe(true)
  })

  it('the structural stop reason still wins first', () => {
    expect(errorTextClass(`503 Service Unavailable`, 'refusal')).toBe('safety_refusal')
  })
})

describe('SAFETY_REFUSAL_NOTICE is idempotent (review 2026-11-22)', () => {
  it('the exact notice is recognised and maps to itself', () => {
    expect(isSafetyRefusal(SAFETY_REFUSAL_NOTICE)).toBe(true)
    expect(errorTextClass(SAFETY_REFUSAL_NOTICE)).toBe('safety_refusal')
    expect(publicProviderError(SAFETY_REFUSAL_NOTICE)).toBe(SAFETY_REFUSAL_NOTICE)
    expect(publicProviderError(publicProviderError(SAFETY_REFUSAL_NOTICE))).toBe(SAFETY_REFUSAL_NOTICE)
  })

  it('only by exact equality, never by a part of it', () => {
    expect(isSafetyRefusal(`${SAFETY_REFUSAL_NOTICE} `)).toBe(false)
    expect(isSafetyRefusal(`x ${SAFETY_REFUSAL_NOTICE}`)).toBe(false)
    expect(isSafetyRefusal("The provider's safety filter declined this request (safety_refusal).")).toBe(false)
    expect(isSafetyRefusal('(safety_refusal)')).toBe(false)
  })
})

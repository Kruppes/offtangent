import { buildTurnErrorMetadata, errorTextClass, extractUploadsFromToolResult, formatTurnErrorContent, recordMessageArtifacts, SAFETY_REFUSAL_NOTICE, serializeUploadsMetadata } from '@axiom/core'
import type { Database, LogSafeErrorClass, UploadDescriptor } from '@axiom/core'

/**
 * The transcript of one task-injection turn.
 *
 * A task injection is the agent reacting to "your background task finished".
 * It is a real turn with real tool calls, but it does not run through
 * `TurnRunner` — its chunks arrive on `agentCore.setOnTaskInjectionChunk`, and
 * the composition writes the assistant row itself. This class is that writer,
 * extracted so the rule "what an injection produced ends up in history" can be
 * tested without booting the whole runtime.
 *
 * It deliberately mirrors `TurnTranscript` in `core/src/turn-runner.ts`:
 * collect text, collect the uploads of every `tool_call_end`, and persist both
 * on one assistant row — files in `metadata.files`, the same envelope an
 * incoming upload uses.
 */
export class TaskInjectionTranscript {
  private text = ''
  private readonly collected: UploadDescriptor[] = []

  /** True when a Telegram delivery was made for this injection. */
  telegramDelivered = false

  /**
   * True when the stream carried an `error` chunk. The durable injection
   * queue (W4) uses this to decide whether the `done` chunk is an ack: a turn
   * that died must stay `pending` so the sweeper re-delivers it, otherwise a
   * provider outage would silently swallow a task result.
   */
  failed = false

  /**
   * True when the error was a provider safety refusal. Such a turn is final:
   * re-delivering it would send the same history again and produce another
   * flagged request (review 2026-11-22, blocker 3). The composition abandons
   * the injection instead of leaving it pending.
   */
  refused = false

  /**
   * Consume one chunk. Returns the uploads this chunk added, so the caller can
   * put an `attachment` frame on the bus for each of them — without that frame
   * a live client shows the answer but not the file it talks about.
   */
  record(chunk: { type: string; text?: string; toolResult?: unknown; error?: string; rawError?: string; safetyRefusal?: boolean; errorClass?: LogSafeErrorClass }): UploadDescriptor[] {
    if (chunk.type === 'error') {
      this.failed = true
      if (isTaskInjectionRefusal(chunk)) this.refused = true
      return []
    }
    if (chunk.type === 'text' && chunk.text) {
      this.text += chunk.text
      return []
    }
    if (chunk.type === 'tool_call_end') {
      const uploads = extractUploadsFromToolResult(chunk.toolResult)
        .filter(upload => !this.collected.some(known => known.relativePath === upload.relativePath))
      this.collected.push(...uploads)
      return uploads
    }
    return []
  }

  get responseText(): string {
    return this.text
  }

  /**
   * The content the history row gets. A refused injection keeps what the
   * provider produced before the refusal (like an interactive turn's terminal
   * failure), but visibly marked as incomplete (review R3, should 1), so
   * neither the reader nor a later request mistakes it for a finished answer.
   */
  get persistedText(): string {
    if (!this.refused) return this.text
    return this.text ? `${this.text}\n\n${INCOMPLETE_REFUSAL_MARKER}` : INCOMPLETE_REFUSAL_MARKER
  }

  get uploads(): readonly UploadDescriptor[] {
    return this.collected
  }

  /** Nothing to persist: no text and no file. */
  get isEmpty(): boolean {
    return !this.text && this.collected.length === 0
  }

  /**
   * The row's metadata. `type` and `telegramDelivered` are what the clients
   * already read for an injection; `files` is the same key an incoming upload
   * (and every other outgoing one) uses, so no client needs a second parser.
   */
  buildMetadata(): string {
    const base = {
      type: 'task_injection_response',
      telegramDelivered: this.telegramDelivered,
      ...(this.refused ? { incomplete: 'safety_refusal' as const } : {}),
    }
    if (this.collected.length === 0) return JSON.stringify(base)
    const files = JSON.parse(serializeUploadsMetadata([...this.collected])) as { files: UploadDescriptor[] }
    return JSON.stringify({ ...base, ...files })
  }

  /**
   * Write the assistant row. A turn that produced only a file still gets a row
   * (with empty content), otherwise the file exists on disk with nothing in
   * history pointing at it.
   *
   * The row's canvas artifacts are recorded here for the same reason
   * `TurnRunner.finalize()` records them: the injection is the writer of this
   * row, and a surface that only reads `artifacts` (the canvas, the view chip)
   * cannot see an html file or an ```html fence that nobody extracted. Before
   * this, an injection that answered with a view produced a download card only.
   */
  persist(db: Database, target: { sessionId: string; userId: number; agentId: string }): number | null {
    if (this.isEmpty) return null
    const result = db.prepare(
      'INSERT INTO chat_messages (session_id, user_id, role, content, metadata, agent_id) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(target.sessionId, target.userId, 'assistant', this.persistedText, this.buildMetadata(), target.agentId)
    const messageId = Number(result.lastInsertRowid)
    this.recordArtifacts(db, messageId, target)
    return messageId
  }

  /**
   * Persist the fixed refusal notice as a typed `turn_error` row (cause
   * `refusal`, no `retryActionId`), exactly like the TurnRunner does for an
   * interactive turn (review R2, should 1). Written once, at the refusal's
   * error frame; the caller guards the transition. Returns the row id and the
   * row's text, which is what a channel without structured rendering
   * (Telegram) shows. Never carries provider text.
   */
  persistRefusalNotice(
    db: Database,
    target: { sessionId: string; userId: number; agentId: string },
  ): { messageId: number; content: string } {
    const info = {
      cause: 'refusal' as const,
      error: SAFETY_REFUSAL_NOTICE,
      attempts: 0,
      retryable: false,
      occurredAt: new Date().toISOString(),
    }
    const content = formatTurnErrorContent(info)
    const result = db.prepare(
      'INSERT INTO chat_messages (session_id, user_id, role, content, metadata, agent_id) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(target.sessionId, target.userId, 'system', content, JSON.stringify(buildTurnErrorMetadata(info)), target.agentId)
    return { messageId: Number(result.lastInsertRowid), content }
  }

  /** Never throws: a canvas that cannot be stored must not lose the answer. */
  private recordArtifacts(
    db: Database,
    messageId: number,
    target: { sessionId: string; userId: number; agentId: string },
  ): void {
    if (!Number.isInteger(messageId) || messageId <= 0) return
    try {
      const recorded = recordMessageArtifacts(db, {
        messageId,
        strandId: target.sessionId,
        userId: target.userId,
        agentId: target.agentId,
        content: this.persistedText,
        uploads: [...this.collected],
      })
      for (const skip of recorded.skipped) {
        if (skip.reason === 'duplicate') continue
        console.warn(`[task-injection] Skipped artifact "${skip.title}": ${skip.reason}`)
      }
    } catch (err) {
      console.error('[task-injection] Failed to record artifacts:', err)
    }
  }
}

/**
 * Visible marker on the history row of a refused injection that had already
 * produced text or files: the answer was stopped, not finished. Fixed text,
 * never provider text.
 */
export const INCOMPLETE_REFUSAL_MARKER = '_[Incomplete: the provider\'s safety filter stopped this answer here.]_'

/**
 * Whether an injection error chunk is a provider safety refusal, decided in
 * the same order as the TurnRunner (review R3, blocker 3):
 * 1. the runtime flag `safetyRefusal`;
 * 2. the structured `errorClass` the runtime decided once from the error
 *    (status, name/code, pi-ai stop reason). When it is present it is final:
 *    a structured `auth` error whose text quotes a refusal phrase stays `auth`
 *    and the injection stays `pending` for the sweeper;
 * 3. only a legacy chunk without a class is classified from its text: the raw
 *    provider text first, then the public text (the fixed notice for a
 *    refusal, matched by exact equality).
 */
export function isTaskInjectionRefusal(chunk: { type: string; error?: string; rawError?: string; safetyRefusal?: boolean; errorClass?: LogSafeErrorClass }): boolean {
  if (chunk.type !== 'error') return false
  if (chunk.safetyRefusal === true) return true
  if (chunk.errorClass !== undefined) return chunk.errorClass === 'safety_refusal'
  if (chunk.rawError !== undefined && errorTextClass(chunk.rawError) === 'safety_refusal') return true
  return errorTextClass(chunk.error) === 'safety_refusal'
}

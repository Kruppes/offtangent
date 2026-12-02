// Types for the zero-dependency host admin CLI (used by the parity test only).
export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }
export function parseCheckBody(raw: unknown): ParseResult<Record<string, unknown>>
export function computeCheckSha256(body: unknown, approvedBy: string, approvedAt: string): string
export function stampDefinition(rawBody: unknown, now?: Date): ParseResult<Record<string, unknown> & { definition_sha256: string; approved_at: string }>
export const GOAL_CHECK_APPROVER: string

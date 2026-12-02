/**
 * Strand search for `GET /api/strands?q=` (web redesign W1).
 *
 * A strand matches when its title contains the query (case-insensitive LIKE,
 * `%`, `_` and `\` escaped) OR one of its user/assistant messages matches the
 * query in the existing `chat_messages_fts` index (FTS5, every token as a
 * quoted prefix term, implicit AND). Every value is bound as a parameter; the
 * user's text never becomes SQL or FTS syntax.
 *
 * Fallback: when the FTS index cannot answer (an SQLite build without FTS5,
 * a missing or broken index) or the query has no word characters at all
 * (e.g. `%%`), message content is searched with a parameterised
 * `LIKE ? ESCAPE '\'` substring match instead, wildcards escaped.
 *
 * The result is an ID SET plus, per strand, a short excerpt of its best
 * matching message, and the hit class of each id: title, then tag or visible
 * preview (the first 200 characters of the last user/assistant message),
 * then message content only. Pagination stays with `listThreads`, exactly
 * like the attention/unread chips, so a search page never comes back short;
 * it orders by these classes first and keeps its usual order inside one.
 */
import { readDbFor, ReadQueryTimeoutError, type Database } from '@axiom/core'

export const STRAND_SEARCH_MIN_LENGTH = 2
export const STRAND_SEARCH_MAX_LENGTH = 200
/** Upper bound of message hits read per search; the best ranked come first. */
const MESSAGE_HIT_CAP = 2000
/** Tokens of an FTS query; more is noise and only slows the index down. */
const MAX_TOKENS = 12

export interface StrandSearchHits {
  /** Matching strand ids, best message rank first, title-only hits after. */
  ids: string[]
  /** Plain-text excerpt of the best matching message per strand (no markup). */
  snippets: Map<string, string>
  /** Hits whose title contains the query (best class). */
  titleIds: string[]
  /** Other hits with the query in a tag name or in the visible preview. */
  metaIds: string[]
}

/** Length of the list preview (`Thread.lastMessage.content`, core). */
const PREVIEW_LENGTH = 200

/** Escape LIKE wildcards so `%`, `_` and `\` match themselves (ESCAPE '\'). */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, char => `\\${char}`)
}

/**
 * Turn free text into a safe FTS5 query: letters/digits/underscore tokens,
 * each quoted (so `AND`, `NEAR`, `*`, `"` lose their meaning) and used as a
 * prefix term, so a search-as-you-type query matches the word being typed.
 * Returns null when nothing searchable is left (e.g. `%%`).
 */
export function toFtsPrefixQuery(text: string): string | null {
  const tokens = text.replace(/[^\p{L}\p{N}_]+/gu, ' ').trim().split(/\s+/).filter(Boolean).slice(0, MAX_TOKENS)
  if (tokens.length === 0) return null
  return tokens.map(token => `"${token}"*`).join(' ')
}

/** Characters of context on each side of a LIKE fallback match. */
const SNIPPET_CONTEXT = 60

/**
 * Plain-text excerpt around the first case-insensitive occurrence of `needle`
 * (used by the LIKE fallback, which has no FTS `snippet()`).
 */
export function excerptAround(content: string, needle: string): string {
  const flat = content.replace(/\s+/g, ' ').trim()
  const at = flat.toLowerCase().indexOf(needle.toLowerCase())
  if (at < 0) return flat.slice(0, SNIPPET_CONTEXT * 2)
  const start = Math.max(0, at - SNIPPET_CONTEXT)
  const end = Math.min(flat.length, at + needle.length + SNIPPET_CONTEXT)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

/** Flatten an excerpt to one line; the client renders it as plain text. */
function cleanSnippet(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

export async function searchStrands(
  db: Database,
  userId: number,
  q: string,
  options: { includeArchived: boolean },
): Promise<StrandSearchHits> {
  const read = readDbFor(db)
  // Defence in depth (review m6): the route already refuses q longer than
  // STRAND_SEARCH_MAX_LENGTH, but any other caller must not be able to push a
  // huge string through the regex, FTS and LIKE paths. Cut it here as well.
  q = q.trim().slice(0, STRAND_SEARCH_MAX_LENGTH).trim()
  if (q.length === 0) return { ids: [], snippets: new Map(), titleIds: [], metaIds: [] }
  const user = String(userId)
  const archived = options.includeArchived ? '' : 'AND s.archived = 0'
  const ids: string[] = []
  const seen = new Set<string>()
  const snippets = new Map<string, string>()

  const ftsQuery = toFtsPrefixQuery(q)
  let rows: Array<{ id: string; snippet: string | null }> | null = null
  if (ftsQuery) {
    try {
      rows = await read.all<{ id: string; snippet: string | null }>(
        `SELECT cm.session_id AS id,
                snippet(chat_messages_fts, 0, '', '', '…', 16) AS snippet
         FROM chat_messages_fts
         JOIN chat_messages cm ON cm.id = chat_messages_fts.rowid
         JOIN sessions s ON s.id = cm.session_id
         WHERE chat_messages_fts MATCH ?
           AND cm.role IN ('user', 'assistant')
           AND s.type = 'interactive'
           AND (s.session_user = ? OR CAST(s.user_id AS TEXT) = ?)
           ${archived}
         ORDER BY chat_messages_fts.rank
         LIMIT ?`,
        [ftsQuery, user, user, MESSAGE_HIT_CAP],
        { label: 'strand search' },
      )
    } catch (err) {
      if (err instanceof ReadQueryTimeoutError) throw err
      // A malformed FTS expression cannot come from toFtsPrefixQuery, so this
      // is a missing/unusable index: fall through to the LIKE search below.
      rows = null
    }
  }
  if (rows === null) {
    const likeRows = await read.all<{ id: string; content: string }>(
      `SELECT cm.session_id AS id, cm.content AS content
       FROM chat_messages cm
       JOIN sessions s ON s.id = cm.session_id
       WHERE cm.content LIKE ? ESCAPE '\\'
         AND cm.role IN ('user', 'assistant')
         AND s.type = 'interactive'
         AND (s.session_user = ? OR CAST(s.user_id AS TEXT) = ?)
         ${archived}
       ORDER BY cm.id DESC
       LIMIT ?`,
      [`%${escapeLike(q)}%`, user, user, MESSAGE_HIT_CAP],
      { label: 'strand search (substring)' },
    )
    rows = likeRows.map(row => ({ id: row.id, snippet: excerptAround(row.content, q) }))
  }
  for (const row of rows) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    ids.push(row.id)
    const snippet = row.snippet ? cleanSnippet(row.snippet) : ''
    if (snippet) snippets.set(row.id, snippet)
  }

  const titleRows = await read.all<{ id: string }>(
    `SELECT s.id AS id
     FROM sessions s
     WHERE s.type = 'interactive'
       AND (s.session_user = ? OR CAST(s.user_id AS TEXT) = ?)
       AND s.title LIKE ? ESCAPE '\\'
       ${archived}`,
    [user, user, `%${escapeLike(q)}%`],
    { label: 'strand title search' },
  )
  const titleIds = titleRows.map(row => row.id)
  for (const id of titleIds) {
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }

  // Second class: the query shows up in a tag or in the preview line the list
  // renders. Only classifies the hits found above, it adds none: the check
  // runs on exactly those ids (one JSON parameter, indexed lookup by id), not
  // on every strand of the user, so its cost follows the hit count. CROSS
  // JOIN pins the hit list as the outer loop; left to the planner it scans
  // sessions and rescans json_each per row (quadratic).
  const titled = new Set(titleIds)
  const rest = ids.filter(id => !titled.has(id))
  let metaIds: string[] = []
  if (rest.length > 0) {
    const pattern = `%${escapeLike(q)}%`
    const metaRows = await read.all<{ id: string }>(
      `SELECT s.id AS id
       FROM json_each(?) hit
       CROSS JOIN sessions s ON s.id = hit.value
       WHERE s.type = 'interactive'
         AND (s.session_user = ? OR CAST(s.user_id AS TEXT) = ?)
         ${archived}
         AND (
           EXISTS (SELECT 1 FROM strand_tags st JOIN tags t ON t.id = st.tag_id
                   WHERE st.strand_id = s.id AND t.name LIKE ? ESCAPE '\\')
           OR substr((SELECT cm.content FROM chat_messages cm
                      WHERE cm.session_id = s.id AND cm.role IN ('user', 'assistant')
                      ORDER BY cm.id DESC LIMIT 1), 1, ?) LIKE ? ESCAPE '\\'
         )`,
      [JSON.stringify(rest), user, user, pattern, PREVIEW_LENGTH, pattern],
      { label: 'strand search classes' },
    )
    const restSet = new Set(rest)
    metaIds = metaRows.map(row => row.id).filter(id => restSet.has(id))
  }

  return { ids, snippets, titleIds, metaIds }
}

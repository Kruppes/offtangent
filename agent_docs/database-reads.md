# Database reads off the main thread

The server has one better-sqlite3 connection on the main thread. Every
statement on it is synchronous: while it runs, no HTTP request, WebSocket frame
or timer is served. That is fine for the short indexed reads and writes that
make up most of the code, and wrong for anything that can take longer than a
few milliseconds on a large installation. Searches are the main case.

## `ReadDb` (`core/src/db-read-pool.ts`)

`readDbFor(db)` returns a `ReadDb` with `all`, `get` and `vectorTopK`. All
three return promises.

- On a file database with the pool attached, the statement runs in a **reader
  process** with its own read-only connection. WAL lets readers run beside the
  writer.
- On an in-memory database (tests), with `DB_READ_WORKERS=0`, or before
  `attachReadPool(db)` was called, it runs inline on the given connection.
  Code written against `ReadDb` therefore behaves the same in tests.

The pool is attached in `web-backend/src/bootstrap/runtime-composition.ts`
right after `initDatabase()`. Readers start lazily on the first query.

### Rules

- Use `ReadDb` for a read whose cost grows with the installation: anything
  with `MATCH`, `LIKE '%…%'`, an unbounded scan, or scoring in JavaScript.
  Keep point lookups and writes on the main connection.
- A reader sees committed data only. A read that must see rows of an open
  transaction on the main connection has to stay on that connection.
- Give every call a `label`. It is what the slow-read log prints
  (`[db-read] <label> took N ms`, from 500 ms). Never put query parameters in
  the label.
- Do not select megabyte columns you do not need. Rows cross a process
  boundary and are deserialized on the main thread. `chat_messages.metadata`
  of `role = 'tool'` rows and `tool_calls.input` / `.output` are the large
  ones; select a bounded `substr(...)` for list views.

### Time budget

Each read has a budget (`timeoutMs`, default 30 s). When it is exceeded the
reader process is killed with `SIGKILL` and the promise rejects with
`ReadQueryTimeoutError`; the next read starts a new reader.

Readers are processes, not worker threads, for exactly this reason:
better-sqlite3 has no interrupt, and terminating a worker thread does not stop
a native `sqlite3_step` that is already running. A "cancelled" thread kept one
core busy forever.

Code that falls back to a second query when the first one throws (the search
routes fall back from FTS to `LIKE`) must rethrow `ReadQueryTimeoutError`
instead of starting another expensive read.

### When readers cannot start

A reader that crashes hands its job to the main connection. After three
crashes in a row the pool stops trying and serves everything inline, with one
log line. Search then blocks as it did before the pool, but it keeps working.

## Tool call index (`core/src/tool-calls-fts.ts`)

`tool_calls_fts` is a contentless FTS5 table over the first
`TOOL_CALL_FTS_MAX_CHARS` characters of `tool_calls.input` and `.output`,
maintained by triggers. `read_chat_history` matches tool calls through it.
Before, it ran `LIKE '%…%'` over both columns of every row, twice per call.

Rows that existed before the table was created are indexed by
`startToolCallsFtsBackfill`, started after `listen`. It works newest first in
slices of about 20 ms on the main connection (SQLite has one writer, so a
thread would not help) and stores its cursor in `schema_backfills` in the same
transaction as the index rows. Until it has finished, a search finds tool
calls of the newer part of the history only.

The tool call log (`queryToolCalls`) still uses `LIKE`: it is a substring
search for a human reading logs. It runs through `ReadDb` and returns bounded
previews.

## Join from the match set

The stall that started this work (190 s, 2026-11-23) was one statement in
`read_chat_history`:

```sql
FROM chat_messages cm
LEFT JOIN (SELECT rowid, bm25(...) AS rank FROM chat_messages_fts WHERE ... MATCH ?) ranked_matches
  ON ranked_matches.rowid = cm.id
```

With bound parameters SQLite planned `SCAN ranked_matches` as the inner loop:
every chat message scanned the whole materialized match set. The cost is
messages × matches, so a rare word took two seconds and a query with common
words took minutes. The `sqlite3` shell with literal values chose an automatic
index for the same statement, which is why the statement looked fine there.

A full-text result must be the **outer** side of the join, and the base table
must be reached by primary key:

```sql
WITH ranked AS MATERIALIZED (SELECT rowid AS id, bm25(...) AS rank FROM ..._fts WHERE ... MATCH ?)
SELECT ... FROM ranked CROSS JOIN chat_messages cm ON cm.id = ranked.id
```

`CROSS JOIN` makes SQLite keep that order. Check new search statements with
`EXPLAIN QUERY PLAN` through better-sqlite3 and with bound parameters: the
base table has to show up as `SEARCH ... USING INTEGER PRIMARY KEY`, never as
`SCAN`. `chat-history-tools.test.ts` asserts this for `read_chat_history`.

## Memory vectors

`searchMemoriesByEmbedding` sends the query vector to `ReadDb.vectorTopK`. The
reader keeps the decoded vectors in memory and reloads them when the epoch it
is given changes or after 60 s. Call `markMemoryVectorsChanged()` after every
write to `memories.embedding`. Vector jobs are pinned to one reader, so only
one process holds the matrix.

## Event-loop watchdog (`web-backend/src/bootstrap/event-loop-watchdog.ts`)

A worker thread watches a counter the main thread increments on a timer. After
five seconds without an increment it connects to the main thread through
`inspector`, pauses it, writes the JavaScript call stack to stderr with a
synchronous `write(2)` and resumes it. The write does not go through
`process.stderr`, which the stuck main thread would have to relay.

Only function names and source positions are logged. A stall inside native
code is reported with the frame that made the call, once that call returns.

If you see `[event-loop] blocked for …` in the log, the first frames name the
synchronous work to move behind `ReadDb`, split into slices, or make async.

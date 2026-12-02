export const HEALTH_MONITOR_FALLBACK_TRIGGERS = ['down', 'degraded'] as const
export type HealthMonitorFallbackTrigger = (typeof HEALTH_MONITOR_FALLBACK_TRIGGERS)[number]

export const TASK_TELEGRAM_DELIVERY_VALUES = ['auto', 'always'] as const
export type TaskTelegramDelivery = (typeof TASK_TELEGRAM_DELIVERY_VALUES)[number]

export const TASK_LOOP_DETECTION_METHODS = ['systematic', 'smart', 'auto'] as const
export type TaskLoopDetectionMethod = (typeof TASK_LOOP_DETECTION_METHODS)[number]

export const SETTINGS_TTS_PROVIDERS = ['openai', 'mistral', 'deepgram', 'gemini'] as const
export type TtsProvider = (typeof SETTINGS_TTS_PROVIDERS)[number]

/**
 * Gemini TTS models reachable through the Interactions API. The list is a
 * UI hint; the settings schema accepts any non-empty model id so a new
 * preview can be used before this list catches up.
 */
export const SETTINGS_TTS_GEMINI_MODELS = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
  'gemini-3.1-flash-tts-preview',
  'gemini-2.5-flash-preview-tts',
  'gemini-2.5-pro-preview-tts',
] as const
export type TtsGeminiModel = (typeof SETTINGS_TTS_GEMINI_MODELS)[number]
export const DEFAULT_TTS_GEMINI_MODEL: TtsGeminiModel = 'gemini-3.1-flash-tts-preview'
export const DEFAULT_TTS_GEMINI_VOICE = 'Charon'

/** The 30 prebuilt Gemini voices with Google's one-word characterisation. */
export const SETTINGS_TTS_GEMINI_VOICES: ReadonlyArray<{ name: string; style: string }> = [
  { name: 'Zephyr', style: 'Bright' },
  { name: 'Puck', style: 'Upbeat' },
  { name: 'Charon', style: 'Informative' },
  { name: 'Kore', style: 'Firm' },
  { name: 'Fenrir', style: 'Excitable' },
  { name: 'Leda', style: 'Youthful' },
  { name: 'Orus', style: 'Firm' },
  { name: 'Aoede', style: 'Breezy' },
  { name: 'Callirrhoe', style: 'Easy-going' },
  { name: 'Autonoe', style: 'Bright' },
  { name: 'Enceladus', style: 'Breathy' },
  { name: 'Iapetus', style: 'Clear' },
  { name: 'Umbriel', style: 'Easy-going' },
  { name: 'Algieba', style: 'Smooth' },
  { name: 'Despina', style: 'Smooth' },
  { name: 'Erinome', style: 'Clear' },
  { name: 'Algenib', style: 'Gravelly' },
  { name: 'Rasalgethi', style: 'Informative' },
  { name: 'Laomedeia', style: 'Upbeat' },
  { name: 'Achernar', style: 'Soft' },
  { name: 'Alnilam', style: 'Firm' },
  { name: 'Schedar', style: 'Even' },
  { name: 'Gacrux', style: 'Mature' },
  { name: 'Pulcherrima', style: 'Forward' },
  { name: 'Achird', style: 'Friendly' },
  { name: 'Zubenelgenubi', style: 'Casual' },
  { name: 'Vindemiatrix', style: 'Gentle' },
  { name: 'Sadachbia', style: 'Lively' },
  { name: 'Sadaltager', style: 'Knowledgeable' },
  { name: 'Sulafat', style: 'Warm' },
]

export const SETTINGS_TTS_OPENAI_MODELS = ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd'] as const
export type TtsOpenAiModel = (typeof SETTINGS_TTS_OPENAI_MODELS)[number]

/**
 * OpenAI voices. `gpt4oOnly` marks the ones only `gpt-4o-mini-tts` knows;
 * `tts-1`/`tts-1-hd` reject them. Served to clients via `GET /api/tts/catalog`.
 */
export const SETTINGS_TTS_OPENAI_VOICES: ReadonlyArray<{ name: string; gpt4oOnly?: boolean }> = [
  { name: 'alloy' },
  { name: 'ash' },
  { name: 'ballad', gpt4oOnly: true },
  { name: 'coral' },
  { name: 'echo' },
  { name: 'fable' },
  { name: 'nova' },
  { name: 'onyx' },
  { name: 'sage' },
  { name: 'shimmer' },
  { name: 'verse', gpt4oOnly: true },
  { name: 'marin', gpt4oOnly: true },
  { name: 'cedar', gpt4oOnly: true },
]

/**
 * `pcm` is raw 16 bit little endian mono without container. Only an
 * OpenAI-compatible endpoint delivers it, and it exists because a chunked
 * stream of headerless samples is the cheapest thing a small device can play
 * while it is still arriving.
 */
export const SETTINGS_TTS_RESPONSE_FORMATS = ['mp3', 'wav', 'opus', 'flac', 'pcm'] as const
export type TtsResponseFormat = (typeof SETTINGS_TTS_RESPONSE_FORMATS)[number]

/**
 * Which of the user-facing formats each provider can actually deliver.
 * Gemini returns raw PCM that the core packages itself, so it is limited to
 * the two containers buildable without ffmpeg. One table for the synthesizer,
 * the catalog endpoint and the clients' format negotiation.
 */
export const SETTINGS_TTS_FORMATS_BY_PROVIDER: Record<TtsProvider, readonly TtsResponseFormat[]> = {
  openai: ['mp3', 'wav', 'opus', 'flac', 'pcm'],
  mistral: ['mp3', 'wav', 'opus', 'flac'],
  deepgram: ['mp3', 'wav', 'opus', 'flac'],
  gemini: ['opus', 'wav'],
}

/**
 * Formats that can be handed to the client chunk by chunk, because a later
 * chunk never rewrites an earlier byte. Everything else (mp3 frames, Ogg
 * pages, flac) stays on the buffered path.
 */
export const SETTINGS_TTS_STREAMABLE_FORMATS: readonly TtsResponseFormat[] = ['wav', 'pcm']

export const SETTINGS_STT_PROVIDERS = ['whisper-url', 'openai', 'ollama', 'deepgram'] as const
export type SttProvider = (typeof SETTINGS_STT_PROVIDERS)[number]

export const SETTINGS_STT_OPENAI_MODELS = ['whisper-1', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe'] as const
export type SttOpenAiModel = (typeof SETTINGS_STT_OPENAI_MODELS)[number]

/**
 * Thinking / reasoning level for the agent.
 * - `off`: no reasoning (fastest, cheapest, default)
 * - `minimal` → `xhigh`: progressively more reasoning effort
 *
 * Note: `xhigh` is only supported by a subset of models (e.g. OpenAI gpt-5.x).
 * Providers that don't support the requested level usually map it down.
 */
export const SETTINGS_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const
export type SettingsThinkingLevel = (typeof SETTINGS_THINKING_LEVELS)[number]

export interface HealthMonitorNotificationTogglesContract {
  healthyToDegraded: boolean
  degradedToHealthy: boolean
  degradedToDown: boolean
  healthyToDown: boolean
  downToFallback: boolean
  fallbackToHealthy: boolean
}

export interface HealthMonitorSettingsContract {
  enabled: boolean
  fallbackTrigger: HealthMonitorFallbackTrigger
  failuresBeforeFallback: number
  recoveryCheckIntervalMinutes: number
  successesBeforeRecovery: number
  notifications: HealthMonitorNotificationTogglesContract
}

export interface MemoryConsolidationSettingsContract {
  enabled: boolean
  runAtHour: number
  lookbackDays: number
  providerId: string
}

export interface FactExtractionSettingsContract {
  enabled: boolean
  providerId: string
  minSessionMessages: number
}

/**
 * Privacy block. `modelGate` is the mode of the data-policy gate every
 * AUTOMATIC model choice passes through (see `data-policy.ts`):
 * `off` (no filtering, no log), `audit` (allow + log, the default) and
 * `enforce` (a violating choice drops out of the chain).
 */
export interface PrivacySettingsContract {
  modelGate: 'off' | 'audit' | 'enforce'
  /**
   * Model families that are never an AUTOMATIC choice, in EVERY mode. Prefix
   * match on the model id without its registry namespace, case-insensitive
   * (`glm` blocks `glm-4.7-flash:latest` and `library/glm-ocr:latest`).
   * Default `['glm', 'kimi']`; Qwen is deliberately not on the list.
   */
  blockedModelFamilies: string[]
}

export interface UploadsSettingsContract {
  /**
   * How many days uploaded files in `/data/uploads/` are kept before the cleanup job
   * removes them. `0` means files are deleted on the next cleanup run.
   */
  retentionDays: number
}

/**
 * Provider-stall watchdog thresholds. Read by the turn runner at turn start,
 * so edits apply to the next turn without a backend restart.
 */
export interface WatchdogSettingsContract {
  stallWarnMs: number
  stallAbortMs: number
}

/** Auto-retry policy for turns that failed with a retryable provider error. */
export interface RetrySettingsContract {
  enabled: boolean
  maxRetries: number
  baseDelayMs: number
  /**
   * Optional transport-level retries per LLM request of a background task /
   * sub-agent (pi-ai `maxRetries`, capped at 4). Unset = 4 for local
   * providers (bridges a 4-5 s oMLX reload), 2 for cloud providers. Chat keeps
   * at most one transport retry regardless; `enabled: false` disables both.
   */
  taskTransportRetries?: number
}

export const DEFAULT_WATCHDOG_SETTINGS: WatchdogSettingsContract = {
  stallWarnMs: 30_000,
  stallAbortMs: 90_000,
}

export const DEFAULT_RETRY_SETTINGS: RetrySettingsContract = {
  enabled: true,
  maxRetries: 3,
  baseDelayMs: 2_000,
}

export interface AgentHeartbeatNightModeContract {
  enabled: boolean
  startHour: number
  endHour: number
}

export interface AgentHeartbeatSettingsContract {
  enabled: boolean
  intervalMinutes: number
  nightMode: AgentHeartbeatNightModeContract
}

/**
 * Multi-persona mode settings. When enabled, each persona gets its own
 * files under /data/agents/<id>/, isolated sessions + memory, and
 * optionally its own Telegram bot account.
 */
export interface MultiPersonaSettingsContract {
  enabled: boolean
  defaultAgentId: string
}

export interface TasksLoopDetectionSettingsContract {
  enabled: boolean
  method: TaskLoopDetectionMethod
  maxConsecutiveFailures: number
  smartProvider: string
  smartCheckInterval: number
}

export interface TasksStatusUpdatesSettingsContract {
  enabled: boolean
  intervalMinutes: number
}

export interface TasksVerificationSettingsContract {
  enabled: boolean
  providerId: string
}

/**
 * Goal mode evaluator (Spec v2 §5). There is deliberately no evaluator
 * provider setting: the evaluator always runs on the task's own provider
 * (operator decision 2026-11-20, override refused).
 */
export interface TasksGoalSettingsContract {
  /**
   * Private tasks on a cloud provider: `redacted` sends the minimal redacted
   * field set to the SAME provider; `local_only` evaluates locally or lets the
   * check decide alone.
   */
  privateEvaluation: 'redacted' | 'local_only'
  /** Owner overrides of the goal defaults; null = built-in default (10 USD / 5 USD cron / 3 rounds). */
  defaultBudgetUsd?: number | null
  defaultBudgetUsdCron?: number | null
  /** 1–5. */
  defaultMaxRounds?: number | null
  /** 1–8, pool for goal checks + evaluator calls (§10); null = default 1. */
  maxConcurrentChecks?: number | null
}

export interface TasksSettingsContract {
  defaultProvider: string
  maxDurationMinutes: number
  /**
   * Global task concurrency cap across all providers (host safety net,
   * default 12). A task starts only when its provider is below its own limit
   * (`maxConcurrentPerProvider` / `maxConcurrentByProvider`) AND the total is
   * below this cap. Further `user`/`agent` tasks wait in a FIFO queue (DB row
   * at `status='running'` with `startedAt = NULL`) and start automatically
   * when a slot frees up. `0` disables the cap. Cronjob/heartbeat tasks and
   * resumed tasks bypass the wait but still count towards both limits.
   */
  maxConcurrent: number
  /** Tasks one provider may run at the same time (default 5, `0` = unlimited). */
  maxConcurrentPerProvider: number
  /** Per-provider overrides of `maxConcurrentPerProvider`, keyed by provider id. */
  maxConcurrentByProvider: Record<string, number>
  telegramDelivery: TaskTelegramDelivery
  loopDetection: TasksLoopDetectionSettingsContract
  /**
   * Periodic `<task_status type="periodic_update">` signals from the task
   * runner back to the user's parent chat while a background task is
   * running. Disabled by default — enable it to get a visible heartbeat
   * (duration, tool-call count, token estimate) that is delivered via the
   * chat event bus and (optionally) Telegram without invoking the LLM.
   */
  statusUpdates: TasksStatusUpdatesSettingsContract
  /**
   * Independent reviewer pass over completed user/agent/cronjob task
   * results with one revision round on a failed verdict. `providerId`
   * routes the reviewer call to a specific provider (e.g. a local model);
   * empty string uses the task's own provider.
   */
  verification: TasksVerificationSettingsContract
  goal: TasksGoalSettingsContract
  /**
   * Thinking level used for background task agents, the task runner's loop
   * detection calls, and internal background jobs (fact extraction, memory
   * consolidation, session summaries). Defaults to `off`.
   */
  backgroundThinkingLevel: SettingsThinkingLevel
}

/**
 * Accepted range of `tts.voiceNote.maxChars`, shared by the backend
 * validation (`voice-note-config.ts`) and the settings UI so both agree on
 * what a user may type.
 */
export const VOICE_NOTE_MAX_CHARS_RANGE = { min: 100, max: 5000 } as const

/**
 * Optional voice-note route (`settings.tts.voiceNote`). EVERY field is
 * optional and every unset field is inherited from the read-aloud block
 * around it: no block at all means voice notes use exactly the read-aloud TTS.
 * Nothing instance specific ships in the repo — the defaults live in code
 * (`voice-note-config.ts`), the values in the instance's settings file.
 */
export interface VoiceNoteSettingsContract {
  /** TTS provider for voice notes; inherited from `tts.provider` when unset. */
  provider?: TtsProvider
  /** Provider-config id whose key is used; inherited with the provider. */
  providerId?: string
  /** Model id for the selected provider; inherited from that provider's read-aloud model. */
  model?: string
  /** Voice id for the selected provider; inherited from that provider's read-aloud voice. */
  voice?: string
  /** Delivery hint / instructions, where the provider supports one. */
  style?: string
  /** Character cap of the spoken text. */
  maxChars?: number
  /**
   * Whether the automatic mode and the long-press endpoint rewrite the answer
   * for the ear (one model call) before speaking. The `send_voice_message`
   * tool never rewrites, whatever this says.
   */
  rewrite?: boolean
}

export interface TtsSettingsContract {
  enabled: boolean
  provider: TtsProvider
  providerId: string
  openaiModel: TtsOpenAiModel
  openaiVoice: string
  openaiInstructions: string
  mistralVoice: string
  responseFormat: TtsResponseFormat
  deepgramModel: string
  deepgramApiKey: string
  /** Gemini TTS model id (Interactions API). */
  geminiModel: string
  /** One of the prebuilt Gemini voice names. */
  geminiVoice: string
  /**
   * Optional natural-language delivery instruction prepended to the text
   * ("Sprich ruhig und deutlich:"). Gemini TTS steers style from the prompt
   * itself, there is no separate instructions field.
   */
  geminiStyle: string
  /** Optional voice-note route; unset fields inherit from the fields above. */
  voiceNote?: VoiceNoteSettingsContract
}

export interface SttRewriteSettingsContract {
  enabled: boolean
  providerId: string
}

export interface SttSettingsContract {
  enabled: boolean
  provider: SttProvider
  whisperUrl: string
  providerId: string
  openaiModel: SttOpenAiModel
  ollamaModel: string
  deepgramModel: string
  deepgramLanguage: string
  deepgramApiKey: string
  rewrite: SttRewriteSettingsContract
}

/** Default and bounds of `offtangent.nowSetMax`, mirrored from `strand-store.ts`. */
export const DEFAULT_NOW_SET_MAX = 4
export const NOW_SET_MAX_RANGE = { min: 1, max: 12 } as const

/**
 * Default and bounds of `offtangent.attentionMaxAgeHours`: how long an open
 * question keeps claiming "waiting on you" (`strand-attention.ts`). The unit is
 * hours because this is edited by hand as often as through the settings page;
 * 48 h covers a weekend, the range spans one hour to 30 days.
 */
export const DEFAULT_ATTENTION_MAX_AGE_HOURS = 48
export const ATTENTION_MAX_AGE_HOURS_RANGE = { min: 1, max: 720 } as const

/**
 * How the now set is filled (`offtangent.nowSetMode`).
 *
 * `auto` (default) ranks the strands by the user's own activity
 * (`rankStrandsByActivity` in `strand-store.ts`) and never writes the
 * `now_set` table; `manual` is the curated set that table holds. Manual stays
 * the escape hatch and the rollback path, so the table is kept either way.
 */
export const NOW_SET_MODES = ['auto', 'manual'] as const
export type NowSetMode = typeof NOW_SET_MODES[number]
export const DEFAULT_NOW_SET_MODE: NowSetMode = 'auto'

/** Narrow an unknown value to a {@link NowSetMode}, or `null` if it is none. */
export function parseNowSetMode(value: unknown): NowSetMode | null {
  return NOW_SET_MODES.includes(value as NowSetMode) ? value as NowSetMode : null
}

/**
 * Narrow an unknown `offtangent.attentionMaxAgeHours` to a valid value, or
 * `null` for anything the range does not allow. One implementation, shared by
 * the settings contract, the settings API response and the reader in
 * `strand-attention.ts`, so the page, the file and the derivation agree on what
 * counts as valid.
 */
export function parseAttentionMaxAgeHours(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null
  if (value < ATTENTION_MAX_AGE_HOURS_RANGE.min || value > ATTENTION_MAX_AGE_HOURS_RANGE.max) return null
  return value
}

/**
 * Default of {@link PrivacySettingsContract.blockedModelFamilies}. GLM and
 * Kimi weights are Chinese-origin models that stay out of every AUTOMATIC
 * choice even when they run locally; Qwen is deliberately absent (allowed
 * locally).
 */
export const DEFAULT_BLOCKED_MODEL_FAMILIES: readonly string[] = Object.freeze(['glm', 'kimi'])

/**
 * Normalize an untrusted `privacy.blockedModelFamilies` value.
 *
 * A list of strings wins (trimmed, lower-cased, de-duplicated, empty entries
 * dropped) — the EMPTY list included, because that is how an operator turns
 * the family rule off on purpose. Anything that is not a list of strings is
 * garbage and falls back to the default.
 *
 * Lives in the contract (not in `data-policy.ts`) so the settings normalizer,
 * the API schema and the gate share one implementation.
 */
export function normalizeBlockedFamilyList(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_BLOCKED_MODEL_FAMILIES]
  if (value.some(entry => typeof entry !== 'string')) return [...DEFAULT_BLOCKED_MODEL_FAMILIES]
  const out: string[] = []
  for (const entry of value as string[]) {
    const family = entry.trim().toLowerCase()
    if (!family || out.includes(family)) continue
    out.push(family)
  }
  return out
}

/**
 * Capture mode „Kurzfrage" (U10a): a capture the client marks as `mode:
 * 'quick'` skips the router entirely and is answered in one fixed strand.
 *
 * The point is latency, not intelligence: a question asked into a voice puck
 * waits for the router call, the strand choice and the persona's default
 * model, and each of the three costs seconds. A quick capture pays none of
 * them. Every field here is a setting because the right answer depends on the
 * installation's provider list, and a wrong default must be fixable without a
 * deploy.
 */
export interface CaptureQuickModeSettingsContract {
  /** Provider the quick turn runs on. Empty = the persona's current provider. */
  providerId: string
  /** Model of that provider. Empty = the persona's current model. */
  modelId: string
  /** Thinking level of the quick turn only; `off` keeps it cheapest. */
  thinkingLevel: SettingsThinkingLevel
  /**
   * Style instruction handed to the model for this turn alone (never
   * persisted into the strand). Empty = no instruction at all.
   */
  styleHint: string
  /** Title of the strand every quick capture is answered in. */
  strandTitle: string
}

/**
 * Capture mode `assist` (puck assist waves, W1): a spoken request whose
 * ANSWER contains something the user wants to type somewhere.
 *
 * Unlike `quick` this mode pins neither a model nor a strand — the router
 * decides where the capture goes, the persona's own model writes it. The only
 * thing the mode owns is the style instruction that forces the answer into
 * the shape a screenless device can act on: short prose, at most one
 * question, and the typable text in exactly one `draft` block.
 */
export interface CaptureAssistModeSettingsContract {
  /**
   * Style instruction handed to the model for this turn alone (never
   * persisted into the strand). Empty = no instruction at all.
   */
  styleHint: string
}

export interface CaptureModesSettingsContract {
  quick: CaptureQuickModeSettingsContract
  assist: CaptureAssistModeSettingsContract
}

/** Per-source style instruction, added on top of the mode's own hint. */
export interface CaptureSourceSettingsContract {
  styleHint: string
}

/**
 * Settings that depend on WHERE a capture came from. Only sources whose
 * physics differ from a screen need an entry: the puck has no display, so an
 * answer that opens with a bulleted list is unusable on it.
 */
export interface CaptureSourcesSettingsContract {
  puck: CaptureSourceSettingsContract
  clock: CaptureClockSourceSettingsContract
}

/**
 * The TC002 clock (stage 3, companion K1). Its spoken questions are captures
 * with `source 'clock'` like any other; the router files them.
 *
 * `enabled` is the product switch of `POST /api/device/clock/voice` (default
 * off). The environment variable `CLOCK_VOICE_ENABLED` stays as the hard
 * emergency stop on top: the route answers only when BOTH are on.
 */
export interface CaptureClockSourceSettingsContract extends CaptureSourceSettingsContract {
  enabled: boolean
}

/**
 * Capture defaults that are not tied to a mode or a source (W6b).
 *
 * `defaultAgentId` is the persona a capture lands at when the request names
 * none: `'auto'` (the default) keeps the behaviour from before the setting
 * existed (the router decides, `multiPersona.defaultAgentId` stays the global
 * fallback), any other value is a persona id. Deliberately separate from
 * `multiPersona.defaultAgentId`, which is the catch-all persona of the whole
 * instance and has a different meaning.
 */
export interface CaptureSettingsContract {
  defaultAgentId: string
}

/** Value of `capture.defaultAgentId` that means "no fixed persona". */
export const CAPTURE_DEFAULT_AGENT_AUTO = 'auto'

/** Upper bounds for the free-text capture-mode fields, enforced by `PUT /api/settings`. */
export const CAPTURE_STYLE_HINT_MAX_LENGTH = 2000
export const CAPTURE_STRAND_TITLE_MAX_LENGTH = 120

/** Strand title a quick capture falls back to when the setting is blank. */
export const DEFAULT_QUICK_STRAND_TITLE = 'Kurzfragen'

/** Style hint of the quick mode: short spoken answer, no markup. */
export const DEFAULT_QUICK_STYLE_HINT =
  'Antworte in maximal drei Saetzen, gesprochen und ohne Aufzaehlungen, Markdown oder Ueberschriften. '
  + 'Wenn die Frage nicht eindeutig ist, nimm die naheliegendste Lesart und sage in einem Satz, welche du genommen hast.'

/**
 * Style hint of the assist mode: short prose, one question at most, and the
 * typable text exclusively inside one `draft` block.
 *
 * Written as an instruction a model can check itself against ("exactly one
 * block", "never repeat it outside") rather than as a description, because
 * the device typing the text has no way to tell prose from draft.
 */
export const DEFAULT_ASSIST_STYLE_HINT =
  'Assist-Modus: der Nutzer diktiert an einem Geraet ohne Tastatur und tippt deinen Entwurf per Knopfdruck weiter. '
  + 'Antworte ausserhalb des Entwurfs in hoechstens drei kurzen Saetzen, ohne Aufzaehlungen, ohne Markdown. '
  + 'Stelle hoechstens EINE Rueckfrage und nur, wenn du ohne sie nicht schreiben kannst; sonst schreib los und nenne deine Annahme in einem Satz. '
  + 'Jeden Text, den der Nutzer irgendwo hineintippen will (Mail, Nachricht, Notiz), lieferst du AUSSCHLIESSLICH in genau einem Codeblock '
  + 'der Sprache offtangent mit dem JSON {"block":"draft","text":"..."}. '
  + 'Der Entwurf darin ist reiner Plaintext: kein Markdown, keine Sternchen, keine Ueberschriften, Zeilenumbrueche als \\n. '
  + 'Wiederhole den Entwurf niemals ausserhalb dieses Blocks, und schreibe hoechstens einen solchen Block pro Antwort. '
  + 'Bei einer Ueberarbeitung lieferst du immer den vollstaendigen neuen Entwurf, nie nur die geaenderte Stelle.'

/** Style hint of the puck source: no screen, so nothing visual. */
export const DEFAULT_PUCK_STYLE_HINT =
  'Die Antwort wird vorgelesen, der Empfaenger hat keinen Bildschirm: keine Tabellen, keine Links, keine Codebloecke.'

/**
 * Style hint of the clock source, variant H2 "core answer first" (companion
 * concept §3.2): the first paragraph is what the clock speaks and shows, the
 * rest stays a normal answer in the strand. Turn-local, never stored.
 */
export const DEFAULT_CLOCK_STYLE_HINT =
  'Die Frage kam ueber die Uhr, der erste Absatz deiner Antwort wird dort vorgelesen und angezeigt. '
  + 'Beginne deshalb mit einem ersten Absatz aus ein bis zwei kurzen, gesprochenen Saetzen mit der Kernantwort, '
  + 'ohne Markdown, ohne Listen, ohne Links, ohne Codebloecke. '
  + 'Danach darfst du normal weiterschreiben, mit Listen und Links, wenn die Sache sie braucht.'

/** Offtangent-specific behaviour the product owner can tune. */
export interface OfftangentSettingsContract {
  /**
   * How many strands the now set holds. Lowering it never drops strands that
   * are already in the set; it only refuses further additions until the set
   * fits again.
   */
  nowSetMax: number
  /**
   * `auto` fills the now set from the user's activity (read only, `PUT
   * /api/now` answers 409), `manual` keeps the hand-curated set.
   */
  nowSetMode: NowSetMode
  /**
   * How many hours an open question stays "waiting on you" (the `attention`
   * field, the `attention=1` filter and the attention summary). Integer
   * {@link ATTENTION_MAX_AGE_HOURS_RANGE}, default
   * {@link DEFAULT_ATTENTION_MAX_AGE_HOURS}. Only the badge ages out — the
   * card itself stays answerable in the chat.
   */
  attentionMaxAgeHours: number
}

/** Upper bounds for `instanceIdentity`, enforced by `PUT /api/settings`. */
export const INSTANCE_IDENTITY_NAME_MAX_LENGTH = 120
export const INSTANCE_IDENTITY_NOTES_MAX_LENGTH = 4000

/**
 * Self-identification of this installation, rendered as `<runtime_instance>`
 * at the top of every system prompt (all prompt profiles, all personas).
 * An empty `name` disables the block entirely, so installations that never
 * set it get a byte-identical prompt. Meant for setups where several
 * instances run side by side and the agent must not infer which one it is
 * from retained upstream branding (`axiom.db`, `@axiom/*`, `<axiom_docs>`).
 */
export interface InstanceIdentitySettingsContract {
  /** Display name of this instance, e.g. `Offtangent`. Empty = block off. */
  name: string
  /** Free-text facts about the instance (host, port, neighbours, caveats). */
  notes: string
}

/**
 * Telegram bot settings exposed via the Settings API.
 *
 * On disk these fields live in `/data/config/telegram.json`, not in
 * `settings.json`. The API still nests them under a `telegram` object so the
 * shape mirrors other namespaced groups (`tasks`, `agentHeartbeat`, ...).
 */
export interface TelegramSettingsContract {
  enabled: boolean
  botToken: string
  /** Input batching delay in ms. `0` disables batching. */
  batchingDelayMs: number
  sendVoiceReply: boolean
  /**
   * Deliver provider-stall warnings to Telegram. Off by default so transient
   * hiccups don't spam the chat; terminal errors are always delivered.
   */
  sendStallWarnings: boolean
}

/** Admin-managed instance-wide MQTT integration. Passwords are stored as secret handles. */
export interface HomeAssistantMqttSettingsContract {
  enabled: boolean
  host: string
  port: number
  tls: boolean
  username: string
  passwordSecret: string
  clientId: string
  discoveryPrefix: string
  baseTopic: string
  intervalSeconds: number
  groups: { limits: boolean; usage: boolean; activity: boolean; status: boolean }
}

export interface SettingsContract {
  sessionTimeoutMinutes: number
  sessionSummaryProviderId: string
  language: string
  timezone: string
  /**
   * Thinking level used for the main chat agent (web + telegram).
   * Defaults to `off` so existing installations keep zero-cost behavior.
   */
  thinkingLevel: SettingsThinkingLevel
  healthMonitorIntervalMinutes: number
  privacy: PrivacySettingsContract
  uploads: UploadsSettingsContract
  watchdog: WatchdogSettingsContract
  retry: RetrySettingsContract
  telegram: TelegramSettingsContract
  healthMonitor: HealthMonitorSettingsContract
  memoryConsolidation: MemoryConsolidationSettingsContract
  factExtraction: FactExtractionSettingsContract
  agentHeartbeat: AgentHeartbeatSettingsContract
  multiPersona: MultiPersonaSettingsContract
  tasks: TasksSettingsContract
  tts: TtsSettingsContract
  stt: SttSettingsContract
  offtangent: OfftangentSettingsContract
  captureModes: CaptureModesSettingsContract
  captureSources: CaptureSourcesSettingsContract
  capture: CaptureSettingsContract
  instanceIdentity: InstanceIdentitySettingsContract
}

export type SettingsUpdateContract = DeepPartial<SettingsContract> & { modelConsentTokens?: string[] }

export interface SettingsStorageContract {
  homeAssistantMqtt?: Partial<HomeAssistantMqttSettingsContract>
  sessionTimeoutMinutes?: number
  sessionSummaryProviderId?: string
  language?: string
  timezone?: string
  thinkingLevel?: SettingsThinkingLevel
  healthMonitorIntervalMinutes?: number
  healthMonitor?: Partial<HealthMonitorSettingsContract> & { intervalMinutes?: number }
  privacy?: Partial<PrivacySettingsContract>
  uploads?: Partial<UploadsSettingsContract>
  watchdog?: Partial<WatchdogSettingsContract>
  retry?: Partial<RetrySettingsContract>
  memoryConsolidation?: Partial<MemoryConsolidationSettingsContract>
  factExtraction?: Partial<FactExtractionSettingsContract>
  agentHeartbeat?: Partial<AgentHeartbeatSettingsContract>
  multiPersona?: Partial<MultiPersonaSettingsContract>
  tasks?: Partial<TasksSettingsContract>
  tts?: Partial<TtsSettingsContract>
  stt?: Partial<SttSettingsContract>
  offtangent?: Partial<OfftangentSettingsContract>
  captureModes?: DeepPartial<CaptureModesSettingsContract>
  captureSources?: DeepPartial<CaptureSourcesSettingsContract>
  capture?: Partial<CaptureSettingsContract>
  instanceIdentity?: Partial<InstanceIdentitySettingsContract>
}

export interface TelegramSettingsStorageContract {
  enabled?: boolean
  botToken?: string
  adminUserIds?: number[]
  pollingMode?: boolean
  webhookUrl?: string
  batchingDelayMs?: number
  sendVoiceReply?: boolean
  sendStallWarnings?: boolean
}

export type HealthMonitorSettingsUpdateContract = DeepPartial<HealthMonitorSettingsContract> & {
  intervalMinutes?: number
}

export type LegacyCompatibleSettingsUpdateContract = SettingsUpdateContract & {
  healthMonitor?: HealthMonitorSettingsUpdateContract
}

export const DEFAULT_HEALTH_MONITOR_NOTIFICATION_TOGGLES: HealthMonitorNotificationTogglesContract = {
  healthyToDegraded: false,
  degradedToHealthy: false,
  degradedToDown: true,
  healthyToDown: true,
  downToFallback: true,
  fallbackToHealthy: true,
}

export const DEFAULT_SETTINGS_CONTRACT: SettingsContract = {
  sessionTimeoutMinutes: 30,
  sessionSummaryProviderId: '',
  language: 'match',
  timezone: 'UTC',
  thinkingLevel: 'off',
  healthMonitorIntervalMinutes: 5,
  privacy: {
    modelGate: 'audit',
    blockedModelFamilies: ['glm', 'kimi'],
  },
  uploads: {
    retentionDays: 30,
  },
  watchdog: { ...DEFAULT_WATCHDOG_SETTINGS },
  retry: { ...DEFAULT_RETRY_SETTINGS },
  telegram: {
    enabled: false,
    botToken: '',
    batchingDelayMs: 2500,
    sendVoiceReply: false,
    sendStallWarnings: false,
  },
  healthMonitor: {
    enabled: true,
    fallbackTrigger: 'down',
    failuresBeforeFallback: 1,
    recoveryCheckIntervalMinutes: 1,
    successesBeforeRecovery: 3,
    notifications: { ...DEFAULT_HEALTH_MONITOR_NOTIFICATION_TOGGLES },
  },
  memoryConsolidation: {
    enabled: true,
    runAtHour: 3,
    lookbackDays: 3,
    providerId: '',
  },
  factExtraction: {
    enabled: true,
    providerId: '',
    minSessionMessages: 3,
  },
  agentHeartbeat: {
    enabled: false,
    intervalMinutes: 60,
    nightMode: {
      enabled: true,
      startHour: 23,
      endHour: 8,
    },
  },
  multiPersona: {
    enabled: false,
    defaultAgentId: 'main',
  },
  tasks: {
    defaultProvider: '',
    maxDurationMinutes: 60,
    maxConcurrent: 12,
    maxConcurrentPerProvider: 5,
    maxConcurrentByProvider: {},
    telegramDelivery: 'auto',
    loopDetection: {
      enabled: true,
      method: 'systematic',
      maxConsecutiveFailures: 3,
      smartProvider: '',
      smartCheckInterval: 5,
    },
    statusUpdates: {
      enabled: false,
      intervalMinutes: 10,
    },
    verification: {
      enabled: true,
      providerId: '',
    },
    goal: {
      privateEvaluation: 'redacted',
    },
    backgroundThinkingLevel: 'off',
  },
  tts: {
    enabled: false,
    provider: 'openai',
    providerId: '',
    openaiModel: 'gpt-4o-mini-tts',
    openaiVoice: 'nova',
    openaiInstructions: '',
    mistralVoice: '',
    responseFormat: 'mp3',
    deepgramModel: 'aura-2-thalia-en',
    deepgramApiKey: '',
    geminiModel: DEFAULT_TTS_GEMINI_MODEL,
    geminiVoice: DEFAULT_TTS_GEMINI_VOICE,
    geminiStyle: '',
  },
  stt: {
    enabled: false,
    provider: 'whisper-url',
    whisperUrl: '',
    providerId: '',
    openaiModel: 'whisper-1',
    ollamaModel: '',
    deepgramModel: 'nova-3',
    deepgramLanguage: '',
    deepgramApiKey: '',
    rewrite: {
      enabled: false,
      providerId: '',
    },
  },
  offtangent: {
    nowSetMax: DEFAULT_NOW_SET_MAX,
    nowSetMode: DEFAULT_NOW_SET_MODE,
    attentionMaxAgeHours: DEFAULT_ATTENTION_MAX_AGE_HOURS,
  },
  captureModes: {
    quick: {
      providerId: '',
      modelId: '',
      thinkingLevel: 'off',
      styleHint: DEFAULT_QUICK_STYLE_HINT,
      strandTitle: DEFAULT_QUICK_STRAND_TITLE,
    },
    assist: {
      styleHint: DEFAULT_ASSIST_STYLE_HINT,
    },
  },
  captureSources: {
    puck: { styleHint: DEFAULT_PUCK_STYLE_HINT },
    clock: { enabled: false, styleHint: DEFAULT_CLOCK_STYLE_HINT },
  },
  capture: {
    defaultAgentId: CAPTURE_DEFAULT_AGENT_AUTO,
  },
  instanceIdentity: {
    name: '',
    notes: '',
  },
}

function normalizeStrandTitle(value: string | undefined, fallback: string): string {
  const trimmed = (value ?? '').trim()
  return trimmed === '' ? fallback : trimmed
}

function normalizeThinkingLevel(
  value: SettingsThinkingLevel | undefined,
  fallback: SettingsThinkingLevel,
): SettingsThinkingLevel {
  if (value && (SETTINGS_THINKING_LEVELS as readonly string[]).includes(value)) {
    return value
  }
  return fallback
}

/**
 * Normalize `tasks.statusUpdates` with migration from the legacy flat
 * `tasks.statusUpdateIntervalMinutes` field. When only the legacy value is
 * present, it is carried over as the interval; `enabled` stays `false` so
 * existing installations don't suddenly start emitting status-update chat
 * messages after upgrading. Setups that had explicitly set the legacy value
 * to a custom interval keep that interval — only the explicit opt-in is
 * new.
 */
function normalizeTasksStatusUpdates(
  source: DeepPartial<TasksSettingsContract> | undefined,
): TasksStatusUpdatesSettingsContract {
  const fallback = DEFAULT_SETTINGS_CONTRACT.tasks.statusUpdates
  const statusUpdates = source?.statusUpdates
  const legacyInterval = (source as { statusUpdateIntervalMinutes?: number } | undefined)?.statusUpdateIntervalMinutes
  const validLegacyInterval = typeof legacyInterval === 'number' && legacyInterval > 0 ? legacyInterval : undefined
  if (statusUpdates && (statusUpdates.enabled !== undefined || statusUpdates.intervalMinutes !== undefined)) {
    return {
      enabled: statusUpdates.enabled ?? fallback.enabled,
      intervalMinutes: statusUpdates.intervalMinutes ?? validLegacyInterval ?? fallback.intervalMinutes,
    }
  }
  if (validLegacyInterval !== undefined) {
    return {
      enabled: fallback.enabled,
      intervalMinutes: validLegacyInterval,
    }
  }
  return { ...fallback }
}

export function normalizeSettingsContract(input: DeepPartial<SettingsContract> | null | undefined): SettingsContract {
  const source = input ?? {}

  return {
    sessionTimeoutMinutes: source.sessionTimeoutMinutes ?? DEFAULT_SETTINGS_CONTRACT.sessionTimeoutMinutes,
    sessionSummaryProviderId: source.sessionSummaryProviderId ?? DEFAULT_SETTINGS_CONTRACT.sessionSummaryProviderId,
    language: source.language ?? DEFAULT_SETTINGS_CONTRACT.language,
    timezone: source.timezone ?? DEFAULT_SETTINGS_CONTRACT.timezone,
    thinkingLevel: normalizeThinkingLevel(source.thinkingLevel, DEFAULT_SETTINGS_CONTRACT.thinkingLevel),
    healthMonitorIntervalMinutes: source.healthMonitorIntervalMinutes ?? DEFAULT_SETTINGS_CONTRACT.healthMonitorIntervalMinutes,
    privacy: {
      modelGate: source.privacy?.modelGate ?? DEFAULT_SETTINGS_CONTRACT.privacy.modelGate,
      blockedModelFamilies: normalizeBlockedFamilyList(source.privacy?.blockedModelFamilies),
    },
    uploads: {
      retentionDays: source.uploads?.retentionDays ?? DEFAULT_SETTINGS_CONTRACT.uploads.retentionDays,
    },
    watchdog: {
      stallWarnMs: source.watchdog?.stallWarnMs ?? DEFAULT_SETTINGS_CONTRACT.watchdog.stallWarnMs,
      stallAbortMs: source.watchdog?.stallAbortMs ?? DEFAULT_SETTINGS_CONTRACT.watchdog.stallAbortMs,
    },
    retry: {
      enabled: source.retry?.enabled ?? DEFAULT_SETTINGS_CONTRACT.retry.enabled,
      maxRetries: source.retry?.maxRetries ?? DEFAULT_SETTINGS_CONTRACT.retry.maxRetries,
      baseDelayMs: source.retry?.baseDelayMs ?? DEFAULT_SETTINGS_CONTRACT.retry.baseDelayMs,
      ...(source.retry?.taskTransportRetries !== undefined ? { taskTransportRetries: source.retry.taskTransportRetries } : {}),
    },
    telegram: {
      enabled: source.telegram?.enabled ?? DEFAULT_SETTINGS_CONTRACT.telegram.enabled,
      botToken: source.telegram?.botToken ?? DEFAULT_SETTINGS_CONTRACT.telegram.botToken,
      batchingDelayMs: source.telegram?.batchingDelayMs ?? DEFAULT_SETTINGS_CONTRACT.telegram.batchingDelayMs,
      sendVoiceReply: source.telegram?.sendVoiceReply ?? DEFAULT_SETTINGS_CONTRACT.telegram.sendVoiceReply,
      sendStallWarnings: source.telegram?.sendStallWarnings ?? DEFAULT_SETTINGS_CONTRACT.telegram.sendStallWarnings,
    },
    healthMonitor: {
      enabled: source.healthMonitor?.enabled ?? DEFAULT_SETTINGS_CONTRACT.healthMonitor.enabled,
      fallbackTrigger: source.healthMonitor?.fallbackTrigger ?? DEFAULT_SETTINGS_CONTRACT.healthMonitor.fallbackTrigger,
      failuresBeforeFallback:
        source.healthMonitor?.failuresBeforeFallback ?? DEFAULT_SETTINGS_CONTRACT.healthMonitor.failuresBeforeFallback,
      recoveryCheckIntervalMinutes:
        source.healthMonitor?.recoveryCheckIntervalMinutes
        ?? DEFAULT_SETTINGS_CONTRACT.healthMonitor.recoveryCheckIntervalMinutes,
      successesBeforeRecovery:
        source.healthMonitor?.successesBeforeRecovery ?? DEFAULT_SETTINGS_CONTRACT.healthMonitor.successesBeforeRecovery,
      notifications: {
        healthyToDegraded:
          source.healthMonitor?.notifications?.healthyToDegraded
          ?? DEFAULT_SETTINGS_CONTRACT.healthMonitor.notifications.healthyToDegraded,
        degradedToHealthy:
          source.healthMonitor?.notifications?.degradedToHealthy
          ?? DEFAULT_SETTINGS_CONTRACT.healthMonitor.notifications.degradedToHealthy,
        degradedToDown:
          source.healthMonitor?.notifications?.degradedToDown
          ?? DEFAULT_SETTINGS_CONTRACT.healthMonitor.notifications.degradedToDown,
        healthyToDown:
          source.healthMonitor?.notifications?.healthyToDown
          ?? DEFAULT_SETTINGS_CONTRACT.healthMonitor.notifications.healthyToDown,
        downToFallback:
          source.healthMonitor?.notifications?.downToFallback
          ?? DEFAULT_SETTINGS_CONTRACT.healthMonitor.notifications.downToFallback,
        fallbackToHealthy:
          source.healthMonitor?.notifications?.fallbackToHealthy
          ?? DEFAULT_SETTINGS_CONTRACT.healthMonitor.notifications.fallbackToHealthy,
      },
    },
    memoryConsolidation: {
      enabled: source.memoryConsolidation?.enabled ?? DEFAULT_SETTINGS_CONTRACT.memoryConsolidation.enabled,
      runAtHour: source.memoryConsolidation?.runAtHour ?? DEFAULT_SETTINGS_CONTRACT.memoryConsolidation.runAtHour,
      lookbackDays: source.memoryConsolidation?.lookbackDays ?? DEFAULT_SETTINGS_CONTRACT.memoryConsolidation.lookbackDays,
      providerId: source.memoryConsolidation?.providerId ?? DEFAULT_SETTINGS_CONTRACT.memoryConsolidation.providerId,
    },
    factExtraction: {
      enabled: source.factExtraction?.enabled ?? DEFAULT_SETTINGS_CONTRACT.factExtraction.enabled,
      providerId: source.factExtraction?.providerId ?? DEFAULT_SETTINGS_CONTRACT.factExtraction.providerId,
      minSessionMessages:
        source.factExtraction?.minSessionMessages ?? DEFAULT_SETTINGS_CONTRACT.factExtraction.minSessionMessages,
    },
    agentHeartbeat: {
      enabled: source.agentHeartbeat?.enabled ?? DEFAULT_SETTINGS_CONTRACT.agentHeartbeat.enabled,
      intervalMinutes: source.agentHeartbeat?.intervalMinutes ?? DEFAULT_SETTINGS_CONTRACT.agentHeartbeat.intervalMinutes,
      nightMode: {
        enabled: source.agentHeartbeat?.nightMode?.enabled ?? DEFAULT_SETTINGS_CONTRACT.agentHeartbeat.nightMode.enabled,
        startHour:
          source.agentHeartbeat?.nightMode?.startHour ?? DEFAULT_SETTINGS_CONTRACT.agentHeartbeat.nightMode.startHour,
        endHour: source.agentHeartbeat?.nightMode?.endHour ?? DEFAULT_SETTINGS_CONTRACT.agentHeartbeat.nightMode.endHour,
      },
    },
    multiPersona: {
      enabled: source.multiPersona?.enabled ?? DEFAULT_SETTINGS_CONTRACT.multiPersona.enabled,
      defaultAgentId: source.multiPersona?.defaultAgentId ?? DEFAULT_SETTINGS_CONTRACT.multiPersona.defaultAgentId,
    },
    tasks: {
      defaultProvider: source.tasks?.defaultProvider ?? DEFAULT_SETTINGS_CONTRACT.tasks.defaultProvider,
      maxDurationMinutes: source.tasks?.maxDurationMinutes ?? DEFAULT_SETTINGS_CONTRACT.tasks.maxDurationMinutes,
      maxConcurrent: source.tasks?.maxConcurrent ?? DEFAULT_SETTINGS_CONTRACT.tasks.maxConcurrent,
      maxConcurrentPerProvider:
        source.tasks?.maxConcurrentPerProvider ?? DEFAULT_SETTINGS_CONTRACT.tasks.maxConcurrentPerProvider,
      maxConcurrentByProvider: Object.fromEntries(
        Object.entries(source.tasks?.maxConcurrentByProvider ?? DEFAULT_SETTINGS_CONTRACT.tasks.maxConcurrentByProvider)
          .filter((entry): entry is [string, number] => typeof entry[1] === 'number'),
      ),
      telegramDelivery: source.tasks?.telegramDelivery ?? DEFAULT_SETTINGS_CONTRACT.tasks.telegramDelivery,
      loopDetection: {
        enabled: source.tasks?.loopDetection?.enabled ?? DEFAULT_SETTINGS_CONTRACT.tasks.loopDetection.enabled,
        method: source.tasks?.loopDetection?.method ?? DEFAULT_SETTINGS_CONTRACT.tasks.loopDetection.method,
        maxConsecutiveFailures:
          source.tasks?.loopDetection?.maxConsecutiveFailures
          ?? DEFAULT_SETTINGS_CONTRACT.tasks.loopDetection.maxConsecutiveFailures,
        smartProvider:
          source.tasks?.loopDetection?.smartProvider ?? DEFAULT_SETTINGS_CONTRACT.tasks.loopDetection.smartProvider,
        smartCheckInterval:
          source.tasks?.loopDetection?.smartCheckInterval
          ?? DEFAULT_SETTINGS_CONTRACT.tasks.loopDetection.smartCheckInterval,
      },
      statusUpdates: normalizeTasksStatusUpdates(source.tasks),
      verification: {
        enabled: source.tasks?.verification?.enabled ?? DEFAULT_SETTINGS_CONTRACT.tasks.verification.enabled,
        providerId: source.tasks?.verification?.providerId ?? DEFAULT_SETTINGS_CONTRACT.tasks.verification.providerId,
      },
      goal: {
        // Unknown values fail closed to the stricter mode.
        privateEvaluation: source.tasks?.goal?.privateEvaluation === undefined
          ? DEFAULT_SETTINGS_CONTRACT.tasks.goal.privateEvaluation
          : source.tasks.goal.privateEvaluation === 'redacted' ? 'redacted' : 'local_only',
      },
      backgroundThinkingLevel: normalizeThinkingLevel(
        source.tasks?.backgroundThinkingLevel,
        DEFAULT_SETTINGS_CONTRACT.tasks.backgroundThinkingLevel,
      ),
    },
    tts: {
      enabled: source.tts?.enabled ?? DEFAULT_SETTINGS_CONTRACT.tts.enabled,
      provider: source.tts?.provider ?? DEFAULT_SETTINGS_CONTRACT.tts.provider,
      providerId: source.tts?.providerId ?? DEFAULT_SETTINGS_CONTRACT.tts.providerId,
      openaiModel: source.tts?.openaiModel ?? DEFAULT_SETTINGS_CONTRACT.tts.openaiModel,
      openaiVoice: source.tts?.openaiVoice ?? DEFAULT_SETTINGS_CONTRACT.tts.openaiVoice,
      openaiInstructions: source.tts?.openaiInstructions ?? DEFAULT_SETTINGS_CONTRACT.tts.openaiInstructions,
      mistralVoice: source.tts?.mistralVoice ?? DEFAULT_SETTINGS_CONTRACT.tts.mistralVoice,
      responseFormat: source.tts?.responseFormat ?? DEFAULT_SETTINGS_CONTRACT.tts.responseFormat,
      deepgramModel: source.tts?.deepgramModel ?? DEFAULT_SETTINGS_CONTRACT.tts.deepgramModel,
      deepgramApiKey: source.tts?.deepgramApiKey ?? DEFAULT_SETTINGS_CONTRACT.tts.deepgramApiKey,
      geminiModel: source.tts?.geminiModel ?? DEFAULT_SETTINGS_CONTRACT.tts.geminiModel,
      geminiVoice: source.tts?.geminiVoice ?? DEFAULT_SETTINGS_CONTRACT.tts.geminiVoice,
      geminiStyle: source.tts?.geminiStyle ?? DEFAULT_SETTINGS_CONTRACT.tts.geminiStyle,
      // Passed through as it stands: an absent block means "inherit
      // everything", which is not the same as an empty object.
      ...(source.tts?.voiceNote ? { voiceNote: { ...source.tts.voiceNote } } : {}),
    },
    stt: {
      enabled: source.stt?.enabled ?? DEFAULT_SETTINGS_CONTRACT.stt.enabled,
      provider: source.stt?.provider ?? DEFAULT_SETTINGS_CONTRACT.stt.provider,
      whisperUrl: source.stt?.whisperUrl ?? DEFAULT_SETTINGS_CONTRACT.stt.whisperUrl,
      providerId: source.stt?.providerId ?? DEFAULT_SETTINGS_CONTRACT.stt.providerId,
      openaiModel: source.stt?.openaiModel ?? DEFAULT_SETTINGS_CONTRACT.stt.openaiModel,
      ollamaModel: source.stt?.ollamaModel ?? DEFAULT_SETTINGS_CONTRACT.stt.ollamaModel,
      deepgramModel: source.stt?.deepgramModel ?? DEFAULT_SETTINGS_CONTRACT.stt.deepgramModel,
      deepgramLanguage: source.stt?.deepgramLanguage ?? DEFAULT_SETTINGS_CONTRACT.stt.deepgramLanguage,
      deepgramApiKey: source.stt?.deepgramApiKey ?? DEFAULT_SETTINGS_CONTRACT.stt.deepgramApiKey,
      rewrite: {
        enabled: source.stt?.rewrite?.enabled ?? DEFAULT_SETTINGS_CONTRACT.stt.rewrite.enabled,
        providerId: source.stt?.rewrite?.providerId ?? DEFAULT_SETTINGS_CONTRACT.stt.rewrite.providerId,
      },
    },
    offtangent: {
      nowSetMax: source.offtangent?.nowSetMax ?? DEFAULT_SETTINGS_CONTRACT.offtangent.nowSetMax,
      nowSetMode: parseNowSetMode(source.offtangent?.nowSetMode)
        ?? DEFAULT_SETTINGS_CONTRACT.offtangent.nowSetMode,
      attentionMaxAgeHours: parseAttentionMaxAgeHours(source.offtangent?.attentionMaxAgeHours)
        ?? DEFAULT_SETTINGS_CONTRACT.offtangent.attentionMaxAgeHours,
    },
    captureModes: {
      quick: {
        providerId: source.captureModes?.quick?.providerId ?? DEFAULT_SETTINGS_CONTRACT.captureModes.quick.providerId,
        modelId: source.captureModes?.quick?.modelId ?? DEFAULT_SETTINGS_CONTRACT.captureModes.quick.modelId,
        thinkingLevel: normalizeThinkingLevel(
          source.captureModes?.quick?.thinkingLevel,
          DEFAULT_SETTINGS_CONTRACT.captureModes.quick.thinkingLevel,
        ),
        // An EMPTY hint is a decision ("no instruction"), a MISSING one is an
        // installation that never configured the mode. Only the second gets
        // the default, otherwise clearing the field in the UI would silently
        // restore the text the user just deleted.
        styleHint: source.captureModes?.quick?.styleHint ?? DEFAULT_SETTINGS_CONTRACT.captureModes.quick.styleHint,
        // A blank title is different: the strand needs a name, so there is no
        // "off" to express here and the default stands in.
        strandTitle: normalizeStrandTitle(
          source.captureModes?.quick?.strandTitle,
          DEFAULT_SETTINGS_CONTRACT.captureModes.quick.strandTitle,
        ),
      },
      assist: {
        // Same rule as the quick hint: an empty string is "no instruction",
        // only a missing field falls back to the shipped default.
        styleHint: source.captureModes?.assist?.styleHint ?? DEFAULT_SETTINGS_CONTRACT.captureModes.assist.styleHint,
      },
    },
    captureSources: {
      puck: {
        styleHint: source.captureSources?.puck?.styleHint ?? DEFAULT_SETTINGS_CONTRACT.captureSources.puck.styleHint,
      },
      clock: {
        // Only an explicit `true` switches the clock on; anything else is off.
        enabled: source.captureSources?.clock?.enabled === true,
        styleHint: typeof source.captureSources?.clock?.styleHint === 'string'
          ? source.captureSources.clock.styleHint
          : DEFAULT_SETTINGS_CONTRACT.captureSources.clock.styleHint,
      },
    },
    capture: {
      defaultAgentId: typeof source.capture?.defaultAgentId === 'string' && source.capture.defaultAgentId.trim()
        ? source.capture.defaultAgentId.trim()
        : DEFAULT_SETTINGS_CONTRACT.capture.defaultAgentId,
    },
    instanceIdentity: {
      name: source.instanceIdentity?.name ?? DEFAULT_SETTINGS_CONTRACT.instanceIdentity.name,
      notes: source.instanceIdentity?.notes ?? DEFAULT_SETTINGS_CONTRACT.instanceIdentity.notes,
    },
  }
}

export function withLegacySettingsPayloadCompatibility(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (payload.healthMonitorIntervalMinutes !== undefined) {
    return payload
  }

  const healthMonitor = payload.healthMonitor
  if (!healthMonitor || typeof healthMonitor !== 'object') {
    return payload
  }

  const intervalMinutes = (healthMonitor as Record<string, unknown>).intervalMinutes
  if (intervalMinutes === undefined) {
    return payload
  }

  return {
    ...payload,
    healthMonitorIntervalMinutes: intervalMinutes,
  }
}

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object
    ? DeepPartial<T[K]>
    : T[K]
}

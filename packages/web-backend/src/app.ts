import { createHaRelayRouter, HA_RELAY_MOUNT } from './integrations/ha-relay.js'
import { createHomeAssistantMqttRouter } from './integrations/home-assistant-mqtt/route.js'
import type { HomeAssistantMqttService } from './integrations/home-assistant-mqtt/service.js'
import path from 'node:path'
import { appVersion, buildShaField } from './build-info.js'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import express from 'express'
import type { Database } from '@axiom/core'
import type { AgentCore } from '@axiom/core'
import { registerInteractionAnswerPort, shortenForVoice, skipPrivateMcpSession } from '@axiom/core'
import { createAuthRouter } from './routes/auth.js'
import { createChatRouter } from './routes/chat.js'
import { createThreadsRouter } from './routes/threads.js'
import { createModelsRouter } from './routes/models.js'
import { createProjectsRouter } from './routes/projects.js'
import { createLogsRouter } from './routes/logs.js'
import { createProvidersRouter } from './api/modules/providers/route.js'
import { createMemoryRouter } from './api/modules/memory/route.js'
import { createMemoryViewRouter } from './api/modules/memory-view/route.js'
import { createModelPolicyRouter } from './api/modules/model-policy/route.js'
import { createSettingsRouter } from './api/modules/settings/route.js'
import { createPersonasRouter } from './api/modules/personas/route.js'
import { createPersonasClientRouter } from './routes/personas-client.js'
import { createUsersRouter } from './routes/users.js'
import { createTelegramUsersRouter } from './routes/telegram-users.js'
import type { TelegramBot } from '@axiom/telegram'
import { createSkillsRouter } from './routes/skills.js'
import { createStatsRouter } from './routes/stats.js'
import { createHealthRouter } from './routes/health.js'
import { createTasksRouter } from './api/modules/tasks/route.js'
import type { ReplyToTask } from './task-reply.js'
import { createEmailRouter } from './api/modules/email/route.js'
import { createConnectorsRouter } from './api/modules/connectors/route.js'
import { createCronjobsRouter } from './routes/cronjobs.js'
import { createSecretsRouter } from './routes/secrets.js'
import { createSecretHandlesRouter } from './routes/secret-handles.js'
import { createTtsRouter } from './routes/tts.js'
import { createSttRouter } from './routes/stt.js'
import { createDeepgramRouter } from './routes/deepgram.js'
import { createCapturesRouters } from './api/modules/captures/route.js'
import { createFeedRouter } from './api/modules/feed/route.js'
import { createBoardsRouter } from './api/modules/boards/route.js'
import { createInteractionsRouter, createSharedInteractionsService, createStrandInteractionsRouter } from './api/modules/interactions/route.js'
import type { ClockTurnSource } from './api/modules/clock-device/exchange.js'
import { createClockDeviceRouter } from './api/modules/clock-device/route.js'
import { createDevicesRouter, createStatusRouter } from './api/modules/devices/route.js'
import type { CaptureTurnStarter } from './api/modules/captures/service.js'
import type { StrandTurnGuard } from './api/modules/strands/service.js'
import type { PersonaTurnGuard } from './api/modules/personas/service.js'
import { createStrandsRouters } from './api/modules/strands/route.js'
import { createSearchRouter } from './api/modules/search/route.js'
import { createPushRouter } from './api/modules/push/route.js'
import type { PushSender } from './push/sender.js'
import { sendCaptureDoorbell } from './push/triggers.js'
import { createArtifactsRouter } from './api/modules/artifacts/route.js'
import { createSpeechRouter } from './api/modules/speech/route.js'
import { createSpeechDiskCache, speechCacheMaxBytesFromEnv } from './api/modules/speech/speech-cache.js'
import { SPEECH_BODY_LIMIT } from './api/modules/speech/schema.js'
import type { ChatEventBus } from './chat-event-bus.js'
import type { ProviderConfig, TaskRuntimeBoundary, TaskEventBus, AgentHeartbeatService } from '@axiom/core'
import type { ProviderQuotaContract } from '@axiom/core/contracts'
import { ensureAdminUser, jwtHeaderOrQueryMiddleware } from './auth.js'
import type { HealthMonitorService } from './health-monitor.js'
import type { RuntimeMetrics } from './runtime-metrics.js'
import type { MemoryConsolidationScheduler } from './memory-consolidation-scheduler.js'
import { createUploadsRouter } from './routes/uploads.js'
import { ISOLATED_INFER_MOUNT, createIsolatedInferenceRouter } from './routes/isolated-inference.js'
import type { ChatActionRegistry } from './chat-actions.js'

const startTime = Date.now()

export interface AppOptions {
  db: Database
  homeAssistantMqtt?: HomeAssistantMqttService
  agentCore?: AgentCore | null
  getAgentCore?: () => AgentCore | null
  healthMonitorService?: HealthMonitorService | null
  runtimeMetrics?: RuntimeMetrics | null
  consolidationScheduler?: MemoryConsolidationScheduler | null
  agentHeartbeatService?: AgentHeartbeatService | null
  onAgentHeartbeatSettingsChanged?: () => void
  getTelegramBot?: () => TelegramBot | null
  onTelegramSettingsChanged?: () => void
  onActiveProviderChanged?: () => void
  getTaskRuntime?: () => TaskRuntimeBoundary | null
  /**
   * Answer a background task (`POST /api/tasks/:id/reply`). Built once in the
   * runtime composition and handed in here so the HTTP route shares the exact
   * decision tree of a Telegram reply. Omitted in tests that never reply — the
   * route then answers 503.
   */
  replyToTask?: ReplyToTask
  /**
   * Look up a provider by id/name. Used by the tasks restart endpoint to
   * resolve the (optionally overridden) provider the user picked in the
   * edit form.
   */
  resolveProvider?: (nameOrId: string) => ProviderConfig | null
  /**
   * Configured task default provider. Used by the tasks restart endpoint
   * when neither the user nor the original task pinned a provider/model.
   */
  getTaskDefaultProvider?: () => ProviderConfig | null
  /**
   * Returns the names of the tools available to background task agents.
   * Used by the cronjob UI to render the tool-override list dynamically.
   * If omitted, the meta endpoint falls back to an empty list.
   */
  getBackgroundTaskToolNames?: () => string[]
  taskEventBus?: TaskEventBus | null
  /** Backs the interactive action buttons rendered inside chat messages. */
  chatActions?: ChatActionRegistry | null
  /**
   * Returns the latest cached subscriber usage snapshots keyed by provider id.
   * Used by the providers list endpoint to surface quota in the UI without
   * blocking the request on a live usage fetch.
   */
  getQuotaSnapshot?: () => Record<string, ProviderQuotaContract>
  refreshQuota?: (providerId: string) => Promise<ProviderQuotaContract | null>
  /**
   * Offtangent captures: the shared chat event bus (routing and now set
   * frames on /ws/chat) and the process wide turn runner (an `ask` capture
   * starts a turn in its strand).
   */
  chatEventBus?: ChatEventBus | null
  getTurnRunner?: () => (CaptureTurnStarter & StrandTurnGuard & PersonaTurnGuard) | null
  /**
   * Companion K2, H3 fallback: a short spoken version of an answer whose
   * first paragraph ignored the clock style (small model). Null = word cut.
   */
  clockVoiceShorten?: ((text: string, maxChars: number, strandId?: string | null) => Promise<string | null>) | null
  /**
   * The process wide push sender (PROTOCOL chapter 7). Used by the captures
   * path: when the router files a capture as a note but the text might be
   * addressed at the persona, the service writes one question into the strand
   * and rings for it. No turn runs there, so no other doorbell would.
   */
  getPushSender?: () => PushSender | null
}

/** Mount path of the LED clock router (`createClockDeviceRouter`). */
export const CLOCK_DEVICE_MOUNT = '/api/device/clock'

/** True for every path the clock router would see (case-insensitive like express). */
export function isClockDevicePath(path: string): boolean {
  const lower = path.toLowerCase()
  return lower === CLOCK_DEVICE_MOUNT || lower.startsWith(`${CLOCK_DEVICE_MOUNT}/`)
}

export function createApp(options?: AppOptions): express.Express {
  const app = express()
  // Dedicated HA bearer, raw bounded body, no JWT/CORS/agent/memory access.
  app.use(HA_RELAY_MOUNT, createHaRelayRouter())

  // The speech routes accept an inline message text of up to
  // SPEECH_TEXT_MAX_CHARS (200.000 chars), which does not fit the 100 kB
  // default below. This path scoped parser runs first; the generic
  // `express.json()` then sees an already parsed body and skips it. Without
  // it express would answer 413 and the documented
  // `400 { error: 'text_too_large' }` could never reach a client.
  app.use('/api/speech', express.json({ limit: SPEECH_BODY_LIMIT }))

  // Isolated inference (contract `isolated-inference.v1`): ONE profile bound
  // completion for a registered external service. Mounted FIRST, before the
  // generic body parser, the CORS middleware and the JWT gated routers, and
  // without the database handle:
  //  - its own `express.json()` limit only applies while `req.body` is unset,
  //  - the credentialed CORS headers must never be answered for this path,
  //  - it brings its own service scoped bearer credential and can reach
  //    nothing but the provider layer.
  app.use(ISOLATED_INFER_MOUNT, createIsolatedInferenceRouter())

  // The clock routes parse their own bodies AFTER their gates (review K0-K2,
  // MAJOR-3): `/voice` reads raw PCM with its own 512 kB bound, `/answer`
  // and the owner routes run `express.json()` behind the LAN gate and the
  // device token / JWT. The generic parser would otherwise read (and answer
  // 400/413 for) a JSON body of an unauthenticated peer outside the LAN
  // before any gate ran. Express matches mount paths case-insensitively, so
  // the skip does too.
  const genericJson = express.json()
  app.use((req, res, next) => (isClockDevicePath(req.path) ? next() : genericJson(req, res, next)))

  // CORS: allow frontend dev server (different port) to access API
  app.use((_req, res, next) => {
    const origin = _req.headers.origin
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
      res.setHeader('Access-Control-Allow-Credentials', 'true')
    }
    if (_req.method === 'OPTIONS') {
      res.status(204).end()
      return
    }
    next()
  })

  app.get('/health', (_req, res) => {
    const uptimeMs = Date.now() - startTime
    const uptimeSeconds = Math.floor(uptimeMs / 1000)

    res.json({
      status: 'ok',
      uptime: uptimeSeconds,
      version: appVersion(),
      timestamp: new Date().toISOString(),
      // W6b, additive: short build commit, only when the image knows it.
      ...buildShaField(),
    })
  })

  // Build dynamic agentCore getter: prefer explicit getter, fall back to static reference
  const getAgentCore = options?.getAgentCore ?? (() => options?.agentCore ?? null)

  if (options?.db) {
    ensureAdminUser(options.db)
    // Uploads are user content: require a valid access token. The token may be
    // passed as `?token=` because <img src>/<a href> cannot send headers.
    app.use('/api/uploads', jwtHeaderOrQueryMiddleware, createUploadsRouter())
    app.use('/api/auth', createAuthRouter(options.db))
    app.use('/api/chat', createChatRouter({
      db: options.db,
      getAgentCore,
      chatActions: options.chatActions ?? null,
    }))
    app.use('/api/threads', createThreadsRouter({ getAgentCore }))
    app.use('/api/models', createModelsRouter(options.getQuotaSnapshot))
    app.use('/api/projects', createProjectsRouter({ db: options.db }))
    // Offtangent (SPEC 6.1 to 6.3): captures + router, strands, tags, now set, resurface.
    const capturesDb = options.db
    const captureRouters = createCapturesRouters({
      db: capturesDb,
      getAgentCore,
      chatEventBus: options.chatEventBus ?? null,
      getTurnRunner: options.getTurnRunner,
      sendDoorbell: (input) => {
        const sender = options.getPushSender?.()
        if (!sender) return
        sendCaptureDoorbell(capturesDb, sender, input)
      },
    })
    app.use('/api/captures', captureRouters.captures)
    app.use('/api/router', captureRouters.router)
    // Offtangent (SPEC 6.4): the feed. `ask` reuses the captures service so a
    // question about a feed item takes the ordinary router path.
    app.use('/api/feed', createFeedRouter({
      db: options.db,
      getCaptureCreator: () => captureRouters.service,
    }))
    // Boards (plan 2026-09-25): the read side of what `publish_board` writes.
    app.use('/api/boards', createBoardsRouter({ db: options.db }))
    // Offtangent (SPEC 7.4c): answering an interactive block. The answer is
    // filed as an ordinary user message in the strand, so it shares the turn
    // runner with the captures path.
    const interactionsService = createSharedInteractionsService({
      db: options.db,
      getTurnRunner: options.getTurnRunner,
      chatEventBus: options.chatEventBus ?? null,
      // The confirmation card of a filed note is answered here, but resolved
      // by the captures service: same instance as the one that wrote it, so
      // "answer it" takes exactly the path the `needs_review` confirmation
      // takes.
      getCaptureConfirmer: () => captureRouters.service,
    })
    app.use('/api/interactions', createInteractionsRouter({ db: options.db, service: interactionsService }))
    // S1-C: Telegram answers and dismisses cards through this very service
    // (core port), not over HTTP against its own server.
    registerInteractionAnswerPort(interactionsService)
    // The LED clock (TC002 Berry app): status, notices and knob answers. Own
    // device tokens, LAN only; answers go through the same service as a tap.
    app.use(CLOCK_DEVICE_MOUNT, createClockDeviceRouter({
      db: options.db,
      getInteractions: () => interactionsService,
      // Stage 3 (push-to-talk, companion K1): a spoken question is a capture
      // with source 'clock' through the very service `POST /api/captures`
      // uses, so the router files it. Answers 404 until BOTH switches are on:
      // `captureSources.clock.enabled` and CLOCK_VOICE_ENABLED (default off).
      voice: {
        getCaptures: () => captureRouters.service,
        // K2: the exchange tracker follows the answer turns on the runner's
        // own subscription (TurnRunner.subscribe), filtered on the turn ids.
        getTurnRunner: () => {
          const runner = options.getTurnRunner?.() as Partial<ClockTurnSource> | null | undefined
          return runner && typeof runner.subscribe === 'function' ? runner as ClockTurnSource : null
        },
        // H3 fallback (§2.3): a small router-chain model shortens a first
        // paragraph that ignored H2; null in an option turns it off.
        shorten: options.clockVoiceShorten === undefined
          // MCP local_only: a private strand's answer is cut at a word instead.
          ? (text: string, max: number, strandId?: string | null) => (skipPrivateMcpSession(options.db, strandId, 'clock voice shorten')
            ? Promise.resolve(null)
            : shortenForVoice(text, max))
          : options.clockVoiceShorten,
      },
    }))
    // General status for polling screens (Pi dashboard, ...): device token
    // (LAN only) or user JWT; answers through the same service as a tap.
    app.use('/api/status', createStatusRouter({
      db: options.db,
      getInteractions: () => interactionsService,
    }))
    // Owner side of every device token (create/list/scopes/privacy/revoke).
    app.use('/api/devices', createDevicesRouter({ db: options.db }))
    const strandRouters = createStrandsRouters({
      db: options.db,
      getAgentCore,
      chatEventBus: options.chatEventBus ?? null,
      getTurnRunner: options.getTurnRunner,
      getQuotaSnapshot: options.getQuotaSnapshot,
    })
    // S1-A: open/closed question cards of a strand, from the `interactions` table.
    app.use('/api/strands', createStrandInteractionsRouter({ service: interactionsService }))
    app.use('/api/strands', strandRouters.strands)
    app.use('/api/tags', strandRouters.tags)
    app.use('/api/now', strandRouters.now)
    app.use('/api/resurface', strandRouters.resurface)
    // W5b: full text over the user's own messages (existing chat_messages_fts).
    app.use('/api/search', createSearchRouter({ db: options.db }))
    // Offtangent (SPEC 7.4b): canvas artifacts. Its content route brings its
    // own capability-token auth, so it is NOT behind the generic JWT gate.
    app.use('/api/artifacts', createArtifactsRouter({ db: options.db }))
    // Companion app "summarize aloud": a spoken short form of one message.
    app.use('/api/speech', createSpeechRouter({
      db: options.db,
      // W6b: read-aloud results on disk, LRU-bounded (SPEECH_CACHE_MAX_MB,
      // default 200; 0 = off). Lazy: nothing is touched before the first use.
      cache: speechCacheMaxBytesFromEnv() > 0
        ? createSpeechDiskCache({
          dir: path.join(process.env.DATA_DIR ?? '/data', 'cache', 'speech'),
          maxBytes: speechCacheMaxBytesFromEnv(),
        })
        : null,
      // The explicit voice note announces itself on every socket of the user,
      // exactly like the automatic one does.
      onVoiceNote: frame => options.chatEventBus?.broadcast({
        type: 'voice_note',
        userId: frame.userId,
        source: 'web',
        sessionId: frame.sessionId,
        messageId: frame.messageId,
        voiceNote: frame.voiceNote,
      }),
    }))
    app.use('/api/push', createPushRouter({ db: options.db }))
    app.use('/api/logs', createLogsRouter(options.db))
    app.use('/api/providers', createProvidersRouter({
      getQuotaSnapshot: options.getQuotaSnapshot,
      refreshQuota: options.refreshQuota,
      onActiveProviderChanged: () => {
        options.healthMonitorService?.restart({ resetState: true })
        options.onActiveProviderChanged?.()
      },
    }))
    // Offtangent (SPEC 6.4): the structured memory view is readable by every
    // logged-in user and therefore mounted BEFORE the admin memory router.
    // It only claims /tree, /graph, /fact/:id and /facts?node=...; everything
    // else falls through to the admin router unchanged.
    app.use('/api/memory', createMemoryViewRouter({ db: options.db }))
    app.use('/api/memory', createMemoryRouter({
      db: options.db,
      getAgentCore,
      consolidationScheduler: options.consolidationScheduler ?? null,
    }))
    app.use('/api/model-policy', createModelPolicyRouter())
    if (options.homeAssistantMqtt) app.use('/api/settings/mqtt', createHomeAssistantMqttRouter(options.homeAssistantMqtt))
    app.use('/api/settings', createSettingsRouter({
      getAgentCore,
      onHealthMonitorSettingsChanged: () => {
        options.healthMonitorService?.restart()
      },
      onConsolidationSettingsChanged: () => {
        options.consolidationScheduler?.restart()
      },
      onAgentHeartbeatSettingsChanged: () => {
        options.agentHeartbeatService?.restart()
        options.onAgentHeartbeatSettingsChanged?.()
      },
      onTelegramSettingsChanged: () => {
        options.onTelegramSettingsChanged?.()
      },
    }))
    // Mounted BEFORE the admin router: its `GET /:id` would otherwise swallow
    // `/client`. Every logged-in user may read this minimal projection.
    app.use('/api/personas/client', createPersonasClientRouter({ db: options.db }))
    app.use('/api/personas', createPersonasRouter({
      db: options.db,
      getTurnRunner: options.getTurnRunner,
    }))
    app.use('/api/users', createUsersRouter(options.db))
    app.use('/api/telegram-users', createTelegramUsersRouter({
      db: options.db,
      getTelegramBot: options.getTelegramBot ?? (() => null),
    }))
    app.use('/api/skills', createSkillsRouter({
      getAgentCore,
    }))
    app.use('/api/stats', createStatsRouter(options.db))
    app.use('/api/tasks', createTasksRouter({
      db: options.db,
      getTaskRuntime: () => options.getTaskRuntime?.()?.tasks ?? null,
      replyToTask: options.replyToTask,
      resolveProvider: options.resolveProvider,
      getDefaultProvider: options.getTaskDefaultProvider,
    }))
    app.use('/api/cronjobs', createCronjobsRouter({
      db: options.db,
      getTaskRuntime: () => options.getTaskRuntime?.()?.schedules ?? null,
      getBackgroundTaskToolNames: options.getBackgroundTaskToolNames,
    }))
    // Email tools are baked into the tool sets at build time, so an account
    // change must trigger the same rebuild a provider switch does.
    app.use('/api/email', createEmailRouter({
      db: options.db,
      onAccountsChanged: () => options.onActiveProviderChanged?.(),
    }))
    // Connectors (plan 2026-09-26, P1). Admin-only except the OAuth callback,
    // which the router mounts before its own JWT gate: the browser returns
    // from the upstream consent screen carrying only the single-use `state`.
    app.use('/api/connectors', createConnectorsRouter())
    // Mounted BEFORE the generic secrets router: sealed secret handles are a
    // different resource than the encrypted environment variables below, and
    // `DELETE /:key` of that router would otherwise claim `/handles`.
    app.use('/api/secrets/handles', createSecretHandlesRouter({ db: options.db }))
    app.use('/api/secrets', createSecretsRouter())
    app.use('/api/tts', createTtsRouter())
    app.use('/api/stt', createSttRouter())
    app.use('/api/deepgram', createDeepgramRouter())

    if (options.healthMonitorService && options.runtimeMetrics) {
      app.use('/api/health', createHealthRouter({
        db: options.db,
        healthMonitorService: options.healthMonitorService,
        runtimeMetrics: options.runtimeMetrics,
        getQuotaSnapshot: options.getQuotaSnapshot,
      }))
    }
  }

  // Serve frontend static files (SPA)
  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  // Resolve frontend dir: works from both src/ (dev) and dist/ (production)
  const candidatePaths = [
    process.env.FRONTEND_DIR,
    path.resolve(__dirname, '../../web-frontend/.output/public'),
    path.resolve(__dirname, '../../../web-frontend/.output/public'),
  ].filter(Boolean) as string[]
  const frontendDir = candidatePaths.find(p => fs.existsSync(path.join(p, 'index.html'))) || candidatePaths[0]

  if (fs.existsSync(frontendDir)) {
    console.log(`[axiom] Serving frontend from ${frontendDir}`)
    // The generated frontend is client-only: its middleware cannot emit HTTP
    // status codes. Keep old web deep links permanent at the serving boundary.
    app.get('/chat/:id', (req, res) => {
      const queryIndex = req.originalUrl.indexOf('?')
      const query = queryIndex < 0 ? '' : req.originalUrl.slice(queryIndex)
      res.redirect(301, `/strands/${encodeURIComponent(String(req.params.id))}${query}`)
    })
    app.use(express.static(frontendDir, {
      setHeaders: (res, filePath) => {
        // Explicit, so home-screen installs never depend on the mime table.
        if (filePath.endsWith('.webmanifest')) {
          res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8')
        }
      },
    }))

    // SPA fallback: serve index.html for all non-API/non-WS routes
    app.get('{*path}', (req, res, next) => {
      // Skip API and WebSocket paths — let them 404 naturally with JSON.
      // Install assets (manifest, touch/app icons) are fetched by the OS
      // without a session; a missing one must 404, never answer index.html.
      if (req.path.startsWith('/api/') || req.path.startsWith('/ws/') || req.path === '/health'
        || isInstallAssetPath(req.path)) {
        next()
        return
      }
      const indexPath = path.join(frontendDir, 'index.html')
      if (fs.existsSync(indexPath)) {
        // `root` + relative name: without it, `send` checks EVERY segment of
        // the absolute path for dotfiles and refuses Nuxt's `.output/` with a
        // 404, so deep links / reloads on nested routes (`/strands/<id>`) died.
        res.sendFile('index.html', { root: frontendDir }, (err) => {
          if (err && !res.headersSent) {
            res.status(404).send('Frontend not found')
          }
        })
      } else {
        res.status(404).send('Frontend not found')
      }
    })
  }

  return app
}

const INSTALL_ASSET_PATH = /^\/(?:manifest\.webmanifest|apple-touch-icon(?:-precomposed)?(?:-\d+x\d+)?\.png|icon-[\w-]+\.png)$/

function isInstallAssetPath(urlPath: string): boolean {
  return INSTALL_ASSET_PATH.test(urlPath)
}

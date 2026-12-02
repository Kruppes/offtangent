/**
 * What a persisted outgoing file actually renders as.
 *
 * The chain under test is the one a page reload takes: a `chat_messages` row
 * whose `metadata` holds `{"files":[…]}` → `mapHistoryRows` → the same
 * `ChatAttachments` component the incoming (user) side uses. No browser exists
 * in the build sandbox, so the component goes through Vue's SSR renderer: real
 * SFC compilation, real props, real template logic, real HTML.
 *
 * Run: npx vitest run --config packages/web-frontend/vitest.render.config.ts
 */
import { describe, expect, it, vi } from 'vitest'
import { createSSRApp, defineComponent, h, ref, computed } from 'vue'
import { renderToString } from 'vue/server-renderer'
import ChatAttachments from './ChatAttachments.vue'

// The real player only resolves its source on play; the stub resolves it at
// render time so the URL the bubble would play is visible in the HTML.
vi.mock('./audio/AudioPlayer.vue', async () => {
  const { defineComponent: define, h: hh } = await import('vue')
  return {
    default: define({
      props: { resolve: { type: Function, required: true }, clipId: String, label: String, durationHint: Number, showRate: Boolean },
      setup: props => () => hh('audio', { 'data-play-src': (props.resolve as () => string)() }),
    }),
  }
})
import { mapHistoryRows, type ChatHistoryRow } from '~/composables/useChat'

const globals = globalThis as Record<string, unknown>
globals.ref = ref
globals.computed = computed
globals.useRuntimeConfig = () => ({ public: { apiBase: 'https://ot.example' } })
globals.useAuth = () => ({ getAccessToken: () => 'jwt-token' })
globals.useI18n = () => ({ t: (key: string) => key })

const IconStub = defineComponent({
  props: { name: { type: String, default: '' } },
  setup: props => () => h('i', { 'data-icon': props.name }),
})

async function render(attachments: unknown[]): Promise<string> {
  const app = createSSRApp(ChatAttachments, { attachments })
  app.component('AppIcon', IconStub)
  app.config.globalProperties.$t = (key: string) => key
  return await renderToString(app)
}

/** Exactly what `serializeUploadsMetadata` writes for an agent-sent file. */
const APK_ROW: ChatHistoryRow = {
  id: 89648,
  role: 'assistant',
  content: '',
  metadata: JSON.stringify({
    files: [{
      kind: 'file',
      originalName: 'offtangent-0.9.1-cards.apk',
      storedName: '7a0cf020e89c798a8f13a866-offtangent-0.9.1-cards.apk',
      relativePath: '2026/09/15/7a0cf020e89c798a8f13a866-offtangent-0.9.1-cards.apk',
      urlPath: '/api/uploads/2026/09/15/7a0cf020e89c798a8f13a866-offtangent-0.9.1-cards.apk',
      mimeType: 'application/octet-stream',
      size: 5_459_816,
      caption: 'Offtangent 0.9.1',
    }],
  }),
  timestamp: '2026-09-15T08:39:48.000Z',
  session_id: 'strand-1',
}

describe('an outgoing file rendered from history', () => {
  it('becomes a download card with name, size and a tokenised url', async () => {
    const [message] = mapHistoryRows([APK_ROW])
    expect(message!.attachments).toHaveLength(1)

    const html = await render(message!.attachments!)

    expect(html).toContain('offtangent-0.9.1-cards.apk')
    expect(html).toContain('5.2 MB')
    expect(html).toContain(
      'https://ot.example/api/uploads/2026/09/15/7a0cf020e89c798a8f13a866-offtangent-0.9.1-cards.apk?download=1&amp;token=jwt-token',
    )
    expect(html).toContain('data-icon="download"')
  })

  it('renders an agent-sent image the same way an uploaded one renders', async () => {
    const image = {
      kind: 'image',
      originalName: 'shot.png',
      storedName: 'def-shot.png',
      relativePath: '2026/09/15/def-shot.png',
      urlPath: '/api/uploads/2026/09/15/def-shot.png',
      mimeType: 'image/png',
      size: 2048,
    }

    const html = await render([image])

    expect(html).toContain('<img')
    expect(html).toContain('https://ot.example/api/uploads/2026/09/15/def-shot.png?token=jwt-token')
    expect(html).toContain('alt="shot.png"')
  })

  it('renders nothing at all for a message without files', async () => {
    const [message] = mapHistoryRows([{ ...APK_ROW, metadata: undefined }])
    expect(message!.attachments).toEqual([])
    expect(await render(message!.attachments!)).toBe('<!---->')
  })
})

describe('held mail attachments with signed link urls (M6)', () => {
  const signedPdf = {
    kind: 'file',
    originalName: 'offer.pdf',
    storedName: 'offer.pdf',
    relativePath: 'log-1/0',
    urlPath: '/api/email/sent-log/log-1/attachments/0?t=mail-att.v1.abc.0.123.sig',
    mimeType: 'application/pdf',
    size: 1234,
  }

  async function renderSigned(): Promise<string> {
    const app = createSSRApp(ChatAttachments, { attachments: [signedPdf], signedUrls: true })
    app.component('AppIcon', IconStub)
    app.config.globalProperties.$t = (key: string) => key
    return await renderToString(app)
  }

  it('never appends the access token and keeps the link token intact', async () => {
    const html = await renderSigned()
    expect(html).not.toContain('jwt-token')
    expect(html).not.toContain('token=')
    expect(html).toContain('https://ot.example/api/email/sent-log/log-1/attachments/0?t=mail-att.v1.abc.0.123.sig&amp;download=1')
  })

  it('plays a signed audio attachment without the access token and with the link token intact', async () => {
    const signedAudio = {
      ...signedPdf,
      originalName: 'memo.mp3',
      storedName: 'memo.mp3',
      urlPath: '/api/email/sent-log/log-1/attachments/1?t=mail-att.v1.abc.1.123.sig',
      mimeType: 'audio/mpeg',
    }
    const app = createSSRApp(ChatAttachments, { attachments: [signedAudio], signedUrls: true })
    app.component('AppIcon', IconStub)
    app.config.globalProperties.$t = (key: string) => key
    const html = await renderToString(app)
    expect(html).toContain('data-play-src="https://ot.example/api/email/sent-log/log-1/attachments/1?t=mail-att.v1.abc.1.123.sig"')
    expect(html).not.toContain('jwt-token')
    expect(html).not.toContain('token=')
  })

  it('still plays an ordinary audio upload with the access token', async () => {
    const html = await render([{ ...signedPdf, originalName: 'memo.mp3', storedName: 'memo.mp3', urlPath: '/api/uploads/2026/memo.mp3', mimeType: 'audio/mpeg' }])
    expect(html).toContain('data-play-src="https://ot.example/api/uploads/2026/memo.mp3?token=jwt-token"')
  })

  it('still appends the access token for ordinary uploads', async () => {
    const html = await render([{ ...signedPdf, urlPath: '/api/uploads/2026/x.pdf' }])
    expect(html).toContain('token=jwt-token')
  })
})

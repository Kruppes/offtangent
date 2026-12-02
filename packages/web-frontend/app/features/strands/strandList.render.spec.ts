import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRenderer, defineComponent, h, nextTick, type Component } from 'vue'
import { useApi } from '~/composables/useApi'
import * as Vue from 'vue'
import * as pagination from './pagination'
import * as datetime from '~/utils/datetime'
import { readFileSync } from 'node:fs'
import { parse, compileScript } from '@vue/compiler-sfc'
import { transpileModule, ModuleKind } from 'typescript'
import * as shellCommands from '../../composables/useShellCommands'
import * as overview from '../../utils/strandOverview'
import * as transition from '../../utils/strandTransition'

// The existing render config compiles imports for SSR. Compile these four
// SFCs for Vue's client renderer instead, so onMounted and clicks really run.
function loadPage(path: string): Component {
  const filename = new URL(path, import.meta.url)
  const { descriptor } = parse(readFileSync(filename, 'utf8'))
  const script = compileScript(descriptor, { id: path, inlineTemplate: true })
  const { outputText } = transpileModule(script.content, { compilerOptions: { module: ModuleKind.CommonJS } })
  const exports: { default?: Component } = {}
  const modules: Record<string, unknown> = { vue: Vue, '~/composables/useShellCommands': shellCommands, './pagination': pagination, '~/utils/datetime': datetime, '~/utils/strandOverview': overview, '~/utils/strandTransition': transition, './StrandActions.vue': { default: defineComponent({ render: () => h('aside') }) }, './MessageSearchResults.vue': { default: defineComponent({ props: { query: String, limit: Number }, render: () => h('section', { 'data-message-search-stub': '' }) }) } }
  new Function('require', 'exports', outputText)((name: string) => {
    if (!(name in modules)) throw new Error(`Unexpected import: ${name}`)
    return modules[name]
  }, exports)
  return exports.default!
}
const List = loadPage('./StrandList.vue')

// Like the SSR render specs, compile the real SFCs without booting Nuxt.
// A tiny in-memory Vue host also exercises mounted fetches and retry clicks.
interface Node {
  tag: string
  text: string
  props: Record<string, unknown>
  children: Node[]
  parent: Node | null
  // v-show writes `el.style.display`.
  style: Record<string, string>
}
const node = (tag: string, text = ''): Node => ({ tag, text, props: {}, children: [], parent: null, style: {} })
const renderer = createRenderer<Node, Node>({
  createElement: tag => node(tag),
  createText: text => node('#text', text),
  createComment: text => node('#comment', text),
  setText: (el, text) => { el.text = text },
  setElementText: (el, text) => { el.text = text; el.children = [] },
  patchProp: (el, key, _prev, value) => { el.props[key] = value },
  parentNode: el => el.parent,
  nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  insert(el, parent, anchor) {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1)
    const index = anchor ? parent.children.indexOf(anchor) : -1
    parent.children.splice(index < 0 ? parent.children.length : index, 0, el)
    el.parent = parent
  },
  remove(el) {
    if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1)
    el.parent = null
  },
})
const trees: ReturnType<typeof mount>[] = []
function mount(component: Component): { app: Vue.App; root: Node } {
  const root = node('root')
  const app = renderer.createApp(component)
  app.config.globalProperties.$t = ((key: string, params?: unknown) => key + (params && typeof params === 'object' && 'count' in params ? `:${params.count}` : '')) as typeof app.config.globalProperties.$t
  for (const [name, tag] of Object.entries({ PageHeader: 'header', Alert: 'section', AlertDescription: 'p', Button: 'button', AppIcon: 'i', NuxtLink: 'a' })) {
    app.component(name, defineComponent({ setup: (_, { slots }) => () => h(tag, slots.default?.()) }))
  }
  app.mount(root)
  const result = { app, root }
  trees.push(result)
  return result
}
function all(root: Node): Node[] { return [root, ...root.children.flatMap(all)] }
function text(root: Node) { return all(root).map(n => n.text).join(' ') }
async function flush() {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve))
  await nextTick()
}
function setupFetch() {
  vi.stubGlobal('useApi', useApi)
  vi.stubGlobal('useAuth', () => ({ getAccessToken: () => 'test-token' }))
  vi.stubGlobal('useRuntimeConfig', () => ({ public: { apiBase: 'https://test.example' } }))
  return vi.fn<typeof fetch>()
}
afterEach(() => {
  trees.splice(0).forEach(({ app }) => app.unmount())
  vi.unstubAllGlobals()
})


function setup() {
  const route = Vue.reactive({ query: {} as Record<string, string> })
  const replace = vi.fn(({ query }) => { route.query = query })
  const push = vi.fn(({ query }) => { route.query = query })
  vi.stubGlobal('useRoute', () => route)
  vi.stubGlobal('useRouter', () => ({ replace, push }))
  vi.stubGlobal('useI18n', () => ({ locale: Vue.ref('en') }))
  const fetch = setupFetch()
  vi.stubGlobal('fetch', fetch)
  return { fetch, route, replace, push }
}
describe('shared strand list', () => {
  it('shows loading and then empty state', async () => {
    const { fetch } = setup()
    let resolve!: (response: Response) => void
    fetch.mockImplementation((url) => String(url).includes('/api/projects') ? Promise.resolve(new Response('{"projects":[]}')) : new Promise(r => { resolve = r }))
    const { root } = mount(List); await nextTick()
    expect(text(root)).toContain('common.loading')
    resolve(new Response('{"strands":[]}')); await flush()
    // W4d: no strands at all is its own state, distinct from "no matches".
    expect(text(root)).toContain('strandsW4d.noStrands')
    expect(text(root)).not.toContain('strandsW3.empty')
    expect(text(root)).not.toContain('common.loading')
  })
  it('shows a localized error and retries into content', async () => {
    const { fetch } = setup()
    let failed = false
    fetch.mockImplementation(async url => {
      if (String(url).includes('/api/projects')) return new Response('{"projects":[]}')
      if (!failed) { failed = true; return new Response('{}', { status: 500 }) }
      return new Response(JSON.stringify({ strands: [{ id: 's', title: 'Actual strand', tags: ['tag'], pinned: false, agentId: 'main', messageCount: 12, lastActivity: '2026-09-01', projectId: null, nowRank: 1 }] }))
    })
    const { root } = mount(List); await flush()
    expect(text(root)).toContain('strandsW3.error')
    const retry = all(root).find(n => n.tag === 'button' && text(n).includes('common.retry'))!
    ;(retry.props.onClick as () => void)(); await flush()
    expect(text(root)).toContain('Actual strand')
    expect(text(root)).toContain('strandsW3.messages:12')
    expect(text(root)).not.toContain('strandsW3.error')
  })
  it('renders a truncation hint at the 30-page ceiling', async () => {
    const { fetch } = setup()
    fetch.mockImplementation(async url => {
      if (String(url).includes('/api/projects')) return new Response('{"projects":[]}')
      const offset = Number(new URL(String(url)).searchParams.get('offset'))
      return new Response(JSON.stringify({ strands: Array.from({ length: 100 }, (_, i) => ({ id: String(offset + i), title: 'Strand', tags: [], pinned: false, archived: false, lastActivity: '', messageCount: 0 })) }))
    })
    const { root } = mount(List); await flush()
    for (let page = 1; page < 30; page++) {
      const more = all(root).find(n => n.tag === 'button' && text(n).includes('strandsW3.loadMore'))!
      ;(more.props.onClick as () => void)(); await flush()
    }
    expect(text(root)).toContain('strandsW3.truncated')
    expect(text(root)).toContain('strandsW3.loaded:3000')
    expect(text(root)).not.toContain('strandsW3.loadMore')
    // 30 cumulative re-renders of up to 3000 rows take ~3.5 s on an idle box and
    // tipped over the default 5 s during a Docker build next to the live container.
  }, 20_000)
  it('restores filters from URL and writes changes back while retaining unrelated query', async () => {
    const { fetch, route, replace } = setup()
    route.query = { project_id: 'none', tag: 'old', now: '1', keep: 'yes' }
    fetch.mockImplementation(async url => new Response(String(url).includes('/api/projects') ? '{"projects":[]}' : '{"strands":[]}'))
    const { root } = mount(List); await flush()
    expect(fetch.mock.calls.some(call => String(call[0]).includes('project_id=none&tag=old&now=1'))).toBe(true)
    const input = all(root).find(n => n.props['data-testid'] === 'tag-filter')!
    expect(input.props.value).toBe('old')
    ;(input.props.onChange as (e: unknown) => void)({ target: { value: 'new' } }); await flush()
    expect(replace).toHaveBeenCalledWith({ query: { project_id: 'none', tag: 'new', now: '1', keep: 'yes' } })
    expect(fetch.mock.calls.some(call => String(call[0]).includes('tag=new'))).toBe(true)
  })
  it('debounces the search into ?q=, shows the excerpt with escaped highlight, and resets', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { fetch, route, push, replace } = setup()
      route.query = { keep: 'yes' }
      fetch.mockImplementation(async (url) => {
        if (String(url).includes('/api/projects')) return new Response('{"projects":[]}')
        const q = new URL(String(url)).searchParams.get('q')
        if (q === 'nomatch') return new Response('{"strands":[]}')
        if (q) return new Response(JSON.stringify({ strands: [{ id: 'hit', title: 'Synthetic needle strand', tags: [], pinned: false, agentId: 'main', messageCount: 1, lastActivity: '2026-09-01', projectId: null, matchSnippet: 'a <b>needle</b> in text' }] }))
        return new Response('{"strands":[]}')
      })
      const { root } = mount(List); await flush()
      const input = () => all(root).find(n => n.props['data-testid'] === 'strand-search')!
      ;(input().props.onInput as (e: unknown) => void)({ target: { value: 'need' } })
      ;(input().props.onInput as (e: unknown) => void)({ target: { value: 'needle' } })
      await flush()
      expect(push).not.toHaveBeenCalled()
      vi.advanceTimersByTime(250); await flush()
      // One navigation for two keystrokes, other query keys kept.
      expect(push).toHaveBeenCalledTimes(1)
      expect(push).toHaveBeenCalledWith({ query: { keep: 'yes', q: 'needle' } })
      expect(fetch.mock.calls.some(call => String(call[0]).includes('q=needle'))).toBe(true)
      const snippet = all(root).find(n => n.props['data-testid'] === 'strand-snippet')!
      // The raw markup stays text; only the search word is a <mark>.
      expect(text(snippet)).toContain('<b>')
      expect(all(snippet).filter(n => n.tag === 'mark').map(text)).toEqual(['needle'])
      expect(all(root).some(n => n.tag === 'b')).toBe(false)

      ;(input().props.onInput as (e: unknown) => void)({ target: { value: 'nomatch' } })
      await flush(); vi.advanceTimersByTime(250); await flush()
      expect(replace).toHaveBeenCalledWith({ query: { keep: 'yes', q: 'nomatch' } })
      expect(text(root)).toContain('strandsW3.searchEmpty')
      const focus = vi.fn()
      Object.assign(input(), { focus })
      const reset = all(root).find(n => n.tag === 'button' && text(n).includes('strandsW3.searchReset'))!
      ;(reset.props.onClick as () => void)(); await flush()
      expect(focus).toHaveBeenCalled()
      expect(input().props.value).toBe('')
      expect(push).toHaveBeenLastCalledWith({ query: { keep: 'yes' } })
      expect(text(root)).toContain('strandsW4d.noStrands')
    } finally {
      vi.useRealTimers()
    }
  })
  it('keeps letters typed while its own debounced navigation is still settling, but follows an outside change', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const route = Vue.reactive({ query: {} as Record<string, string> })
      // The router settles asynchronously, so the route echoes `q` only after
      // the user has already typed on.
      const pending: Array<() => void> = []
      const navigate = vi.fn(({ query }) => new Promise<void>((resolve) => { pending.push(() => { route.query = query; resolve() }) }))
      vi.stubGlobal('useRoute', () => route)
      vi.stubGlobal('useRouter', () => ({ replace: navigate, push: navigate }))
      vi.stubGlobal('useI18n', () => ({ locale: Vue.ref('en') }))
      const fetch = setupFetch()
      vi.stubGlobal('fetch', fetch)
      fetch.mockImplementation(async url => new Response(String(url).includes('/api/projects') ? '{"projects":[]}' : '{"strands":[]}'))
      const { root } = mount(List); await flush()
      const input = () => all(root).find(n => n.props['data-testid'] === 'strand-search')!
      const type = (value: string) => (input().props.onInput as (e: unknown) => void)({ target: { value } })

      type('ab'); await flush()
      vi.advanceTimersByTime(250); await flush()
      expect(navigate).toHaveBeenLastCalledWith({ query: { q: 'ab' } })
      type('abc'); await flush()
      vi.advanceTimersByTime(250); await flush()
      expect(navigate).toHaveBeenLastCalledWith({ query: { q: 'abc' } })
      type('abcd'); await flush()
      // The echoes of the own navigations arrive, oldest first.
      pending.shift()!(); await flush()
      expect(input().props.value).toBe('abcd')
      pending.shift()!(); await flush()
      expect(input().props.value).toBe('abcd')
      vi.advanceTimersByTime(250); await flush()
      expect(navigate).toHaveBeenLastCalledWith({ query: { q: 'abcd' } })
      pending.shift()!(); await flush()
      expect(route.query.q).toBe('abcd')
      expect(input().props.value).toBe('abcd')

      // Back button / link: the URL changes from outside, the field follows.
      route.query = { q: 'ab' }; await flush()
      expect(input().props.value).toBe('ab')
      vi.advanceTimersByTime(250); await flush()
      expect(navigate).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })
  it('restores the search field from the URL', async () => {
    const { fetch, route } = setup()
    route.query = { q: 'needle' }
    fetch.mockImplementation(async url => new Response(String(url).includes('/api/projects') ? '{"projects":[]}' : '{"strands":[]}'))
    const { root } = mount(List); await flush()
    expect(all(root).find(n => n.props['data-testid'] === 'strand-search')!.props.value).toBe('needle')
    expect(fetch.mock.calls.some(call => String(call[0]).includes('q=needle'))).toBe(true)
    expect(text(root)).toContain('strandsW3.searchEmpty')
  })
  it('compact column marks the open strand and shows the turn state of the others', async () => {
    const { fetch } = setup()
    fetch.mockImplementation(async url => {
      if (String(url).includes('/api/projects')) return new Response('{"projects":[]}')
      return new Response(JSON.stringify({ strands: [
        { id: 'open-one', title: 'Open strand', tags: [], pinned: false, archived: false, lastActivity: '2026-09-01', messageCount: 1 },
        { id: 'busy-one', title: 'Busy strand', tags: [], pinned: false, archived: false, lastActivity: '2026-09-01', messageCount: 1 },
        { id: 'queued-one', title: 'Queued strand', tags: [], pinned: false, archived: false, lastActivity: '2026-09-01', messageCount: 1 },
      ] }))
    })
    const { root } = mount(Vue.defineComponent({ render: () => Vue.h(List, { compact: true, activeId: 'open-one', activity: { 'busy-one': { state: 'thinking' }, 'queued-one': { state: 'queued' } } }) }))
    await flush()
    const rows = all(root).filter(n => n.props['data-testid'] === 'strand-row')
    // W4d: the side column groups like the overview, live strands under "now".
    expect(rows.map(r => r.props['data-strand-id'])).toEqual(['busy-one', 'queued-one', 'open-one'])
    const [busy, queued, open] = rows as [Node, Node, Node]
    expect(open.props['data-active']).toBe('true')
    expect(busy.props['data-active']).toBeUndefined()
    expect(text(busy)).toContain('strandsW3.state.running')
    expect(text(queued)).toContain('strandsW3.state.queued')
    expect(text(open)).not.toContain('strandsW3.state')
    expect(all(open).some(n => n.props['aria-current'] === 'page')).toBe(true)
    // Only the open row carries the morph name of the view transition.
    expect((open.props.style as Record<string, string>).viewTransitionName).toBe('strand-active-row')
    expect(busy.props.style).toBeUndefined()
    // Row links carry the overview query along.
    expect(all(open).find(n => n.props['data-testid'] === 'strand-row-link')!.props.to).toEqual({ path: '/strands/open-one', query: {} })
  })
})

describe('strand overview (W4d)', () => {
  const hour = 3_600_000
  const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()
  const strands = [
    { id: 'today-a', title: 'Synthetic today', tags: ['alpha'], pinned: false, archived: false, lastActivity: at(0.1 * hour), startedAt: at(400 * 24 * hour), messageCount: 3, projectId: 'p1', lastMessage: { role: 'assistant', content: '## Heading\n\nA **bold** answer', timestamp: at(0.1 * hour) } },
    { id: 'pinned-old', title: 'Beta pinned', tags: [], pinned: true, archived: false, lastActivity: at(60 * 24 * hour), startedAt: at(61 * 24 * hour), messageCount: 1, projectId: null, lastMessage: { role: 'user', content: 'A question', timestamp: at(60 * 24 * hour) } },
    { id: 'live-old', title: 'Alpha live', tags: [], pinned: false, archived: false, lastActivity: at(90 * 24 * hour), startedAt: at(1 * hour), messageCount: 0, projectId: null, lastMessage: null },
  ]
  function overview(route: { query: Record<string, string> }, fetch: ReturnType<typeof setupFetch>, query: Record<string, string> = {}) {
    route.query = query
    fetch.mockImplementation(async url => new Response(String(url).includes('/api/projects')
      ? JSON.stringify({ projects: [{ id: 'p1', name: 'Synthetic project', color: '#336699' }] })
      : JSON.stringify({ strands })))
    return mount(Vue.defineComponent({ render: () => Vue.h(List, { activity: { 'live-old': { state: 'thinking' } } }) }))
  }
  const ids = (root: Node) => all(root).filter(n => n.props['data-testid'] === 'strand-row').map(n => n.props['data-strand-id'])
  const groups = (root: Node) => all(root).map(n => n.props['data-testid']).filter((id): id is string => typeof id === 'string' && id.startsWith('strand-group-'))
  const click = (root: Node, testid: string) => (all(root).find(n => n.props['data-testid'] === testid)!.props.onClick as () => void)()

  it('renders wide rows in time groups with live state, project, preview and pin', async () => {
    const { fetch, route } = setup()
    const { root } = overview(route, fetch); await flush()
    expect(all(root).find(n => n.props['data-mode'] === 'overview')).toBeTruthy()
    expect(groups(root)).toEqual(['strand-group-now', 'strand-group-today', 'strand-group-older'])
    expect(ids(root)).toEqual(['live-old', 'today-a', 'pinned-old'])
    const [live, today, pinned] = all(root).filter(n => n.props['data-testid'] === 'strand-row')
    expect(live!.props['data-live']).toBe('true')
    expect(all(live!).some(n => n.props['data-testid'] === 'strand-status')).toBe(true)
    expect(text(live!)).toContain('strandsW4d.turnRunning')
    expect(text(live!)).toContain('strandsW4d.noPreview')
    expect(text(today!)).toContain('Synthetic project')
    expect(text(all(today!).find(n => n.props['data-testid'] === 'strand-preview')!)).toContain('Heading A bold answer')
    expect(text(pinned!)).toContain('strandsW4d.you')
    expect(text(pinned!)).toContain('strandsW4d.pinnedLabel')
    // No side-column decorations in the overview.
    expect(all(root).some(n => n.props['aria-current'] === 'page')).toBe(false)
    expect(all(root).some(n => n.props['data-testid'] === 'strand-filters-toggle')).toBe(false)
    expect(all(root).find(n => n.props['data-testid'] === 'strand-filters')!.style.display).not.toBe('none')
  })
  it('filters by chips, writes the query and keeps foreign keys', async () => {
    const { fetch, route, replace } = setup()
    const { root } = overview(route, fetch, { keep: 'yes' }); await flush()
    click(root, 'strand-chip-pinned'); await flush()
    expect(replace).toHaveBeenLastCalledWith({ query: { keep: 'yes', pinned: '1' } })
    expect(ids(root)).toEqual(['pinned-old'])
    expect(all(root).find(n => n.props['data-testid'] === 'strand-chip-pinned')!.props['aria-pressed']).toBe(true)
    click(root, 'strand-chip-pinned'); await flush()
    click(root, 'strand-chip-running'); await flush()
    expect(replace).toHaveBeenLastCalledWith({ query: { keep: 'yes', running: '1' } })
    expect(ids(root)).toEqual(['live-old'])
    // Server side chips go to the list endpoint.
    click(root, 'strand-chip-unsorted'); await flush()
    expect(replace).toHaveBeenLastCalledWith({ query: { keep: 'yes', running: '1', project_id: 'none' } })
    expect(fetch.mock.calls.some(call => String(call[0]).includes('project_id=none'))).toBe(true)
    click(root, 'strand-chip-archived'); await flush()
    expect(fetch.mock.calls.some(call => String(call[0]).includes('include_archived=1'))).toBe(true)
    click(root, 'strand-filters-clear'); await flush()
    expect(replace).toHaveBeenLastCalledWith({ query: { keep: 'yes' } })
  })
  it('restores chips and sort from the URL and sorts flat by title or creation', async () => {
    const { fetch, route, replace } = setup()
    const { root } = overview(route, fetch, { sort: 'title' }); await flush()
    expect(groups(root)).toEqual(['strand-group-all'])
    expect(ids(root)).toEqual(['live-old', 'pinned-old', 'today-a'])
    expect(all(root).find(n => n.props['data-testid'] === 'strand-sort-title')!.props['aria-pressed']).toBe(true)
    click(root, 'strand-sort-created'); await flush()
    expect(replace).toHaveBeenLastCalledWith({ query: { sort: 'created' } })
    expect(ids(root)).toEqual(['live-old', 'pinned-old', 'today-a'])
    click(root, 'strand-sort-activity'); await flush()
    expect(replace).toHaveBeenLastCalledWith({ query: {} })
    expect(groups(root)[0]).toBe('strand-group-now')
  })
  it('shows "no matches" with a reset when the chips leave nothing', async () => {
    const { fetch, route, replace } = setup()
    const { root } = overview(route, fetch, { pinned: '1', running: '1' }); await flush()
    expect(ids(root)).toEqual([])
    expect(all(root).some(n => n.props['data-testid'] === 'strand-empty')).toBe(true)
    expect(text(root)).not.toContain('strandsW4d.noStrands')
    const reset = all(all(root).find(n => n.props['data-testid'] === 'strand-empty')!).find(n => n.tag === 'button')!
    ;(reset.props.onClick as () => void)(); await flush()
    expect(replace).toHaveBeenLastCalledWith({ query: {} })
    expect(ids(root)).toHaveLength(3)
  })
  it('does not reload when only client side state or foreign keys change', async () => {
    const { fetch, route } = setup()
    const { root } = overview(route, fetch); await flush()
    const listCalls = () => fetch.mock.calls.filter(call => String(call[0]).includes('/api/strands')).length
    const settled = listCalls()
    route.query = { pinned: '1', other: 'x' }; await flush()
    expect(ids(root)).toEqual(['pinned-old'])
    route.query = { pinned: '1', other: 'y' }; await flush()
    expect(listCalls()).toBe(settled)
    route.query = { pinned: '1', other: 'y', project_id: 'p1' }; await flush()
    expect(listCalls()).toBe(settled + 1)
  })
  it('shows a skeleton while the first page loads', async () => {
    const { fetch, route } = setup()
    route.query = {}
    fetch.mockImplementation(url => String(url).includes('/api/projects') ? Promise.resolve(new Response('{"projects":[]}')) : new Promise(() => {}))
    const { root } = mount(List); await flush()
    expect(all(root).some(n => n.props['data-testid'] === 'strand-skeleton')).toBe(true)
    expect(ids(root)).toEqual([])
  })
})


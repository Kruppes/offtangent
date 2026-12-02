import { createRouter, createMemoryHistory } from 'vue-router'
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


describe('independent review', () => {
  it('review: external link with a pending own q must replace newer input (real Vue Router)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let release!: () => void
    try {
      const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => null } }, { path: '/other', component: { render: () => null } }] })
      await router.push('/?q=xx')
      router.beforeEach(async to => { if (to.path === '/' && to.query.q === 'ab' && !to.query.tag) await new Promise<void>(r => { release = r }) })
      const route = Vue.reactive({ get query() { return router.currentRoute.value.query } })
      vi.stubGlobal('useRoute', () => route)
      vi.stubGlobal('useRouter', () => router)
      vi.stubGlobal('useI18n', () => ({ locale: Vue.ref('en') }))
      const fetch = setupFetch(); vi.stubGlobal('fetch', fetch)
      fetch.mockImplementation(async url => new Response(String(url).includes('/api/projects') ? '{"projects":[]}' : '{"strands":[]}'))
      const { root } = mount(List); await flush()
      const input = () => all(root).find(n => n.props['data-testid'] === 'strand-search')!
      const type = (value: string) => (input().props.onInput as (e: unknown) => void)({ target: { value } })
      type('ab'); await flush(); vi.advanceTimersByTime(250); await flush()
      expect(release).toBeTypeOf('function')
      type('abc'); await flush()
      // A real link navigation, not the echo of our blocked replace.
      await router.push('/?q=ab&tag=external'); await flush()
      expect(router.currentRoute.value.fullPath).toBe('/?q=ab&tag=external')
      expect(input().props.value).toBe('ab')
    } finally { if (release) release(); await flush(); vi.useRealTimers() }
  })
  it('external link during an own pending navigation is not overwritten by the debounce or the released navigation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let release!: () => void
    try {
      const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => null } }] })
      await router.push('/?q=xx')
      router.beforeEach(async to => { if (to.query.q === 'ab' && !to.query.tag) await new Promise<void>(r => { release = r }) })
      const route = Vue.reactive({ get query() { return router.currentRoute.value.query } })
      vi.stubGlobal('useRoute', () => route); vi.stubGlobal('useRouter', () => router)
      vi.stubGlobal('useI18n', () => ({ locale: Vue.ref('en') }))
      const fetch = setupFetch(); vi.stubGlobal('fetch', fetch)
      fetch.mockImplementation(async url => new Response(String(url).includes('/api/projects') ? '{"projects":[]}' : '{"strands":[]}'))
      const { root } = mount(List); await flush()
      const input = () => all(root).find(n => n.props['data-testid'] === 'strand-search')!
      const type = (value: string) => (input().props.onInput as (e: unknown) => void)({ target: { value } })
      type('ab'); await flush(); vi.advanceTimersByTime(250); await flush()
      type('abc'); await flush()
      await router.push('/?q=ab&tag=external'); await flush()
      vi.advanceTimersByTime(1000); await flush()
      release(); await flush(); await flush()
      expect(router.currentRoute.value.fullPath).toBe('/?q=ab&tag=external')
      expect(input().props.value).toBe('ab')
      // Typing afterwards works normally again and keeps the external tag.
      type('abz'); await flush(); vi.advanceTimersByTime(250); await flush(); await flush()
      expect(router.currentRoute.value.query).toEqual({ q: 'abz', tag: 'external' })
      expect(input().props.value).toBe('abz')
    } finally { if (release) release(); await flush(); vi.useRealTimers() }
  })
  it('review: repeated q cycle, settled external link and clear are adopted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => null } }] })
      await router.push('/')
      const route = Vue.reactive({ get query() { return router.currentRoute.value.query } })
      vi.stubGlobal('useRoute', () => route); vi.stubGlobal('useRouter', () => router)
      vi.stubGlobal('useI18n', () => ({ locale: Vue.ref('en') }))
      const fetch = setupFetch(); vi.stubGlobal('fetch', fetch)
      fetch.mockImplementation(async url => new Response(String(url).includes('/api/projects') ? '{"projects":[]}' : '{"strands":[]}'))
      const { root, app } = mount(List); await flush()
      const input = () => all(root).find(n => n.props['data-testid'] === 'strand-search')!
      const type = (value: string) => (input().props.onInput as (e: unknown) => void)({ target: { value } })
      for (const value of ['ab', 'abc', 'ab']) {
        type(value); await flush(); vi.advanceTimersByTime(250); await flush()
        expect(route.query.q).toBe(value); expect(input().props.value).toBe(value)
      }
      await router.push('/?q=xyz'); await flush(); expect(input().props.value).toBe('xyz')
      await router.push('/?q=ab'); await flush(); expect(input().props.value).toBe('ab')
      await router.push('/'); await flush(); expect(input().props.value).toBe('')
      type('last'); await flush(); app.unmount(); vi.advanceTimersByTime(500); await flush()
      expect(route.query.q).toBeUndefined()
    } finally { vi.useRealTimers() }
  })

})

async function reviewHarness(initial: string, props: Record<string, unknown> = {}) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => null } }] })
  await router.push(initial)
  const route = Vue.reactive({ get query() { return router.currentRoute.value.query } })
  vi.stubGlobal('useRoute', () => route); vi.stubGlobal('useRouter', () => router)
  vi.stubGlobal('useI18n', () => ({ locale: Vue.ref('en') }))
  const fetch = setupFetch(); vi.stubGlobal('fetch', fetch)
  fetch.mockImplementation(async url => new Response(String(url).includes('/api/projects') ? '{"projects":[]}' : '{"strands":[]}'))
  const { root } = mount(defineComponent({setup: () => () => h(List, props)})); await flush()
  const input = () => all(root).find(n => n.props['data-testid'] === 'strand-search')!
  const type = async (value: string) => { (input().props.onInput as (e: unknown) => void)({ target: { value } }); await flush() }
  return { router, root, input, type }
}

describe('review3 new independent probes', () => {
  for (const suffix of ['&z=last&a=first', '&tag=a%2Bb%20c%26d&project_id=p1&include_archived=1', '&empty=&bare&many=x&many=y', '&many=x&many&many=', '#section', '&tag=%C3%A4+%2B+%25']) {
    it(`own echo preserves newer letters with ${suffix}`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      let release!: () => void
      try {
        const t = await reviewHarness('/?q=xx' + suffix)
        t.router.beforeEach(async to => { if (to.query.q === 'ab') await new Promise<void>(r => { release = r }) })
        await t.type('ab'); vi.advanceTimersByTime(250); await flush()
        await t.type('abcd'); release(); await flush(); await flush()
        expect(t.input().props.value).toBe('abcd')
        vi.advanceTimersByTime(250); await flush(); await flush()
        expect(t.router.currentRoute.value.query.q).toBe('abcd')
      } finally { if (release) release(); await flush(); vi.useRealTimers() }
    })
  }
  it('project-scoped search deleting project_id preserves newer letters', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); let release!: () => void
    try {
      const t = await reviewHarness('/?q=xx&project_id=p1&tag=x', {projectId: 'p1'})
      t.router.beforeEach(async to => { if (to.query.q === 'ab') await new Promise<void>(r => { release = r }) })
      await t.type('ab'); vi.advanceTimersByTime(250); await flush(); await t.type('abcd'); release(); await flush(); await flush()
      expect(t.router.currentRoute.value.query.project_id).toBeUndefined()
      expect(t.input().props.value).toBe('abcd')
    } finally { if (release) release(); await flush(); vi.useRealTimers() }
  })
  for (const pending of [false, true]) {
    it(`UI pinned chip must retain typed letters (own navigation pending=${pending})`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); let release!: () => void
      try {
        const t = await reviewHarness('/?q=xx')
        if (pending) {
          t.router.beforeEach(async to => { if (to.query.q === 'ab' && !to.query.pinned) await new Promise<void>(r => { release = r }) })
          await t.type('ab'); vi.advanceTimersByTime(250); await flush()
        }
        await t.type('abcd')
        const chip = all(t.root).find(n => n.props['data-testid'] === 'strand-chip-pinned')!
        ;(chip.props.onClick as () => void)(); await flush(); await flush()
        console.log('CHIP_PROBE', pending, t.router.currentRoute.value.fullPath, t.input().props.value)
        expect(t.input().props.value).toBe('abcd')
        vi.advanceTimersByTime(250); await flush(); await flush()
        expect(t.router.currentRoute.value.query).toMatchObject({ q: 'abcd', pinned: '1' })
      } finally { if (release) release(); await flush(); vi.useRealTimers() }
    })
  }
  it('nine pending navigations: evicted first cannot echo through real Router', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); const releases: (() => void)[] = []
    try {
      const t = await reviewHarness('/?q=xx')
      t.router.beforeEach(async () => { await new Promise<void>(r => releases.push(r)) })
      for (let i=0; i<9; i++) { await t.type('q'+i); vi.advanceTimersByTime(250); await flush() }
      expect(releases).toHaveLength(9)
      await t.type('latest')
      releases[0]!(); await flush(); await flush()
      expect(t.router.currentRoute.value.query.q).toBe('xx')
      expect(t.input().props.value).toBe('latest')
      releases[8]!(); await flush(); await flush()
      expect(t.router.currentRoute.value.query.q).toBe('q8')
      expect(t.input().props.value).toBe('latest')
    } finally { releases.forEach(r => r()); await flush(); vi.useRealTimers() }
  })
})

// Every navigation the list starts itself must carry the text typed right now,
// take over the pending debounce and count as an own navigation, also while an
// earlier own search navigation is still held by the router.
describe('own list navigations carry the typed search text', () => {
  const find = (root: unknown, id: string) => all(root as never).find(n => n.props['data-testid'] === id)!
  const controls: Array<{ name: string, start: string, act: (root: unknown) => void, expect: Record<string, string>, absent?: string[] }> = [
    { name: 'pinned chip', start: '/?q=xx', act: root => (find(root, 'strand-chip-pinned').props.onClick as () => void)(), expect: { pinned: '1' } },
    { name: 'archive toggle', start: '/?q=xx', act: root => (find(root, 'strand-chip-archived').props.onClick as () => void)(), expect: { include_archived: '1' } },
    { name: 'running chip', start: '/?q=xx', act: root => (find(root, 'strand-chip-running').props.onClick as () => void)(), expect: { running: '1' } },
    { name: 'unsorted chip', start: '/?q=xx', act: root => (find(root, 'strand-chip-unsorted').props.onClick as () => void)(), expect: { project_id: 'none' } },
    { name: 'tag filter', start: '/?q=xx', act: root => (find(root, 'tag-filter').props.onChange as (e: unknown) => void)({ target: { value: ' work ' } }), expect: { tag: 'work' } },
    { name: 'project select', start: '/?q=xx', act: root => (find(root, 'project-filter').props.onChange as (e: unknown) => void)({ target: { value: 'p1' } }), expect: { project_id: 'p1' } },
    { name: 'sort', start: '/?q=xx', act: root => (find(root, 'strand-sort-title').props.onClick as () => void)(), expect: { sort: 'title' } },
    { name: 'reset filters', start: '/?q=xx&tag=t&pinned=1', act: root => (find(root, 'strand-filters-clear').props.onClick as () => void)(), expect: {}, absent: ['tag', 'pinned'] },
  ]
  for (const control of controls) {
    for (const pending of [false, true]) {
      it(`${control.name} keeps the typed text (own search navigation pending=${pending})`, async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); let release: (() => void) | undefined
        try {
          const t = await reviewHarness(control.start)
          if (pending) {
            t.router.beforeEach(async to => { if (to.query.q === 'ab') await new Promise<void>(r => { release = r }) })
            await t.type('ab'); vi.advanceTimersByTime(250); await flush()
            expect(release).toBeTypeOf('function')
          }
          await t.type('abcd')
          control.act(t.root); await flush(); await flush()
          const want = { ...control.expect, q: 'abcd' }
          expect(t.input().props.value).toBe('abcd')
          expect(t.router.currentRoute.value.query).toMatchObject(want)
          for (const key of control.absent ?? []) expect(t.router.currentRoute.value.query[key]).toBeUndefined()
          // The held search navigation, released late, is superseded; the
          // debounce taken over by the control does not navigate again.
          const before = t.router.currentRoute.value.fullPath
          release?.(); await flush(); await flush()
          vi.advanceTimersByTime(1000); await flush(); await flush()
          expect(t.router.currentRoute.value.fullPath).toBe(before)
          expect(t.input().props.value).toBe('abcd')
          // Typing on keeps the control's effect.
          await t.type('abcde'); vi.advanceTimersByTime(250); await flush(); await flush()
          expect(t.router.currentRoute.value.query).toMatchObject({ ...control.expect, q: 'abcde' })
        } finally { release?.(); await flush(); vi.useRealTimers() }
      })
    }
  }
  it('a strand link carries the typed text, not the stale URL q', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => null } }, { path: '/strands/:id', component: { render: () => null } }] })
      await router.push('/?q=xx&pinned=1&other=keep')
      const route = Vue.reactive({ get query() { return router.currentRoute.value.query } })
      vi.stubGlobal('useRoute', () => route); vi.stubGlobal('useRouter', () => router)
      vi.stubGlobal('useI18n', () => ({ locale: Vue.ref('en') }))
      const fetch = setupFetch(); vi.stubGlobal('fetch', fetch)
      const strand = { id: 's1', title: 'One', pinned: true, archived: false, startedAt: '2026-01-01 00:00:00', lastActivity: '2026-01-01 00:00:00', messageCount: 1, tags: [], projectId: null }
      fetch.mockImplementation(async url => new Response(String(url).includes('/api/projects') ? '{"projects":[]}' : JSON.stringify({ strands: [strand] })))
      const { root } = mount(defineComponent({ setup: () => () => h(List) })); await flush()
      const input = all(root).find(n => n.props['data-testid'] === 'strand-search')!
      ;(input.props.onInput as (e: unknown) => void)({ target: { value: 'abcd' } }); await flush()
      const link = all(root).find(n => n.props['data-testid'] === 'strand-row-link')!
      expect(link.props.to).toEqual({ path: '/strands/s1', query: { q: 'abcd', pinned: '1' } })
    } finally { vi.useRealTimers() }
  })
  it('an outside change (Back) while a control navigation is pending still wins', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); let release: (() => void) | undefined
    try {
      const t = await reviewHarness('/?q=old')
      await t.router.push('/?q=xx')
      t.router.beforeEach(async to => { if (to.query.pinned) await new Promise<void>(r => { release = r }) })
      await t.type('abcd')
      ;(find(t.root, 'strand-chip-pinned').props.onClick as () => void)(); await flush()
      expect(release).toBeTypeOf('function')
      await t.router.push('/?q=outside'); await flush(); await flush()
      expect(t.input().props.value).toBe('outside')
      release?.(); await flush(); await flush()
      vi.advanceTimersByTime(1000); await flush(); await flush()
      expect(t.router.currentRoute.value.fullPath).toBe('/?q=outside')
      expect(t.input().props.value).toBe('outside')
    } finally { release?.(); await flush(); vi.useRealTimers() }
  })
})

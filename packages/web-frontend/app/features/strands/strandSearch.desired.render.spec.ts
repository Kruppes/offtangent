import { createRouter, createMemoryHistory, RouterLink, type Router } from 'vue-router'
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
  createElement: tag => Object.assign(node(tag), { focus() {} }),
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
function mount(component: Component, router?: Router): { app: Vue.App; root: Node } {
  const root = node('root')
  const app = renderer.createApp(component)
  if (router) app.use(router)
  app.config.globalProperties.$t = ((key: string, params?: unknown) => key + (params && typeof params === 'object' && 'count' in params ? `:${params.count}` : '')) as typeof app.config.globalProperties.$t
  for (const [name, tag] of Object.entries({ PageHeader: 'header', Alert: 'section', AlertDescription: 'p', Button: 'button', AppIcon: 'i' })) {
    app.component(name, defineComponent({ setup: (_, { slots }) => () => h(tag, slots.default?.()) }))
  }
  app.component('NuxtLink', RouterLink)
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


const find = (root: Node, id: string) => { const n=all(root).find(n=>n.props['data-testid']===id); if(!n) throw new Error('missing '+id); return n }
const click = (n: Node) => (n.props.onClick as (e: unknown)=>unknown)({button:0,preventDefault(){},currentTarget:{getAttribute:()=>null}})
async function harness(initial='/?q=xx', props: Record<string,unknown>={}, rows=false) {
  const router=createRouter({history:createMemoryHistory(),routes:[{path:'/',component:{render:()=>null}},{path:'/strands/:id',component:{render:()=>null}},{path:'/projects/:id',component:{render:()=>null}}]})
  await router.push(initial)
  const route=Vue.reactive({get query(){return router.currentRoute.value.query}})
  vi.stubGlobal('useRoute',()=>route); vi.stubGlobal('useRouter',()=>router); vi.stubGlobal('useI18n',()=>({locale:Vue.ref('en')}))
  const fetch=setupFetch(); vi.stubGlobal('fetch',fetch)
  const strand={id:'s1',title:'One',pinned:false,archived:false,startedAt:'2026-01-01 00:00:00',lastActivity:'2026-01-01 00:00:00',messageCount:1,tags:[],projectId:null}
  fetch.mockImplementation(async url=>new Response(String(url).includes('/api/projects')?'{"projects":[{"id":"p1","name":"P1"}]}':JSON.stringify({strands:rows?[strand]:[]})))
  const {root}=mount(defineComponent({setup:()=>()=>h(List,props)}),router); await flush()
  const input=()=>find(root,'strand-search')
  const type=async(value:string)=>{(input().props.onInput as (e:unknown)=>void)({target:{value}}); await flush()}
  return {router,root,input,type,fetch}
}
function advance(){ vi.advanceTimersByTime(250); return flush() }
afterEach(()=>vi.useRealTimers())

// An own navigation that a newer own navigation overtook may still settle:
// cancelled by the router once its guard resumes, or finalized just before the
// newer one started, so that the route watcher sees it afterwards. Neither may
// overwrite what the user asked for, and neither may count as an outside change
// (which would drop the text typed since).
describe('overtaken own navigations that settle late', () => {
  function hold(router: Router, when: (query: Record<string, unknown>) => boolean) {
    const held: Array<() => void> = []
    router.beforeEach(async (to) => { if (when(to.query)) await new Promise<void>(resolve => held.push(resolve)) })
    return held
  }
  const pressed = (root: Node, id: string) => find(root, id).props['aria-pressed']
  const query = (router: Router) => router.currentRoute.value.query

  for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1], [0, 2, 1]]) {
    it(`three held chip navigations released in order ${order.join(',')} end at the last click`, async () => {
      const t = await harness('/?q=xx')
      const held = hold(t.router, () => true)
      click(find(t.root, 'strand-chip-pinned')); await flush()
      click(find(t.root, 'strand-chip-running')); await flush()
      click(find(t.root, 'strand-chip-pinned')); await flush()
      expect(held).toHaveLength(3)
      for (const index of order) {
        held[index]!(); await flush(); await flush()
        expect(pressed(t.root, 'strand-chip-pinned')).toBe(false)
        expect(pressed(t.root, 'strand-chip-running')).toBe(true)
        expect(t.input().props.value).toBe('xx')
      }
      expect(query(t.router)).toEqual({ q: 'xx', running: '1' })
    })
  }

  for (const late of ['newer chip', 'undo', 'undo and redo'] as const) {
    it(`an own navigation finalized right before a newer one (${late}) does not win`, async () => {
      const t = await harness('/?q=xx')
      let fired = false
      t.router.afterEach((to) => {
        if (fired || to.query.pinned !== '1') return
        fired = true
        // Still inside the router's finalize step: the route watcher has not run yet.
        if (late === 'newer chip') click(find(t.root, 'strand-chip-running'))
        else click(find(t.root, 'strand-chip-pinned'))
        if (late === 'undo and redo') click(find(t.root, 'strand-chip-pinned'))
      })
      click(find(t.root, 'strand-chip-pinned')); await flush(); await flush(); await flush()
      expect(fired).toBe(true)
      const want = late === 'newer chip' ? { q: 'xx', pinned: '1', running: '1' } : late === 'undo' ? { q: 'xx' } : { q: 'xx', pinned: '1' }
      expect(query(t.router)).toEqual(want)
      expect(pressed(t.root, 'strand-chip-pinned')).toBe(want.pinned === '1')
      expect(pressed(t.root, 'strand-chip-running')).toBe(late === 'newer chip')
      expect(t.input().props.value).toBe('xx')
    })
  }

  it('an own chip navigation that lands while the user types keeps the text and its debounce', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const t = await harness('/?q=xx')
    let fired = false
    t.router.afterEach((to) => {
      if (fired || to.query.pinned !== '1') return
      fired = true
      ;(t.input().props.onInput as (e: unknown) => void)({ target: { value: 'abcd' } })
    })
    click(find(t.root, 'strand-chip-pinned')); await flush(); await flush()
    expect(fired).toBe(true)
    expect(t.input().props.value).toBe('abcd')
    expect(query(t.router)).toEqual({ q: 'xx', pinned: '1' })
    await advance()
    expect(query(t.router)).toEqual({ q: 'abcd', pinned: '1' })
    expect(t.input().props.value).toBe('abcd')
  })

  for (const first of ['release chip first', 'debounce first'] as const) {
    it(`a held chip navigation and later typing (${first}) end with both`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const t = await harness('/?q=xx')
      const held = hold(t.router, q => q.pinned === '1')
      click(find(t.root, 'strand-chip-pinned')); await flush()
      await t.type('abcd')
      if (first === 'release chip first') {
        held[0]!(); await flush(); await flush()
        expect(t.input().props.value).toBe('abcd')
        expect(query(t.router)).toEqual({ q: 'xx', pinned: '1' })
        await advance()
        held[1]!(); await flush(); await flush()
      } else {
        await advance()
        held[0]!(); await flush(); await flush()
        expect(t.input().props.value).toBe('abcd')
        expect(pressed(t.root, 'strand-chip-pinned')).toBe(true)
        held[1]!(); await flush(); await flush()
      }
      expect(query(t.router)).toEqual({ q: 'abcd', pinned: '1' })
      expect(t.input().props.value).toBe('abcd')
      expect(pressed(t.root, 'strand-chip-pinned')).toBe(true)
    })
  }

  for (const order of [[0, 1], [1, 0]]) {
    it(`held search navigations released in order ${order.join(',')} keep the newest text and one history entry`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const t = await harness('/')
      const held = hold(t.router, q => typeof q.q === 'string')
      await t.type('ab'); await advance()
      await t.type('abc'); await advance()
      await t.type('abcd')
      expect(held).toHaveLength(2)
      for (const index of order) {
        held[index]!(); await flush(); await flush()
        expect(t.input().props.value).toBe('abcd')
      }
      expect(query(t.router)).toEqual({ q: 'abc' })
      await advance()
      held[2]!(); await flush(); await flush()
      expect(query(t.router)).toEqual({ q: 'abcd' })
      expect(t.input().props.value).toBe('abcd')
      t.router.back(); await flush()
      expect(t.router.currentRoute.value.fullPath).toBe('/')
      expect(t.input().props.value).toBe('')
    })
  }
})

// A guard that refuses the newest own navigation puts the controls back on the
// URL. A refused or cancelled navigation that a newer own one (or a pending
// search text) already overtook must leave `desired` alone.
describe('refused own navigations', () => {
  const pressed = (root: Node, id: string) => find(root, id).props['aria-pressed']
  const query = (router: Router) => router.currentRoute.value.query
  function refuseOnce(router: Router, when: (query: Record<string, unknown>) => boolean) {
    const held: Array<(allow: boolean) => void> = []
    let used = false
    router.beforeEach(async (to) => {
      if (used || !when(to.query)) return
      used = true
      return await new Promise<boolean>(resolve => held.push(resolve))
    })
    return held
  }

  it('an overtaken chip navigation refused by a guard does not reset the newer state', async () => {
    const t = await harness('/?q=xx')
    const held = refuseOnce(t.router, q => q.pinned === '1' && !q.running)
    click(find(t.root, 'strand-chip-pinned')); await flush()
    click(find(t.root, 'strand-chip-running')); await flush()
    expect(query(t.router)).toEqual({ q: 'xx', pinned: '1', running: '1' })
    held[0]!(false); await flush(); await flush()
    expect(pressed(t.root, 'strand-chip-pinned')).toBe(true)
    expect(pressed(t.root, 'strand-chip-running')).toBe(true)
    expect(query(t.router)).toEqual({ q: 'xx', pinned: '1', running: '1' })
  })

  it('an overtaken chip navigation refused while the newer one is still held does not reset', async () => {
    const t = await harness('/?q=xx')
    const older = refuseOnce(t.router, q => q.pinned === '1' && !q.running)
    const newer: Array<() => void> = []
    t.router.beforeEach(async (to) => { if (to.query.running === '1') await new Promise<void>(resolve => newer.push(resolve)) })
    click(find(t.root, 'strand-chip-pinned')); await flush()
    click(find(t.root, 'strand-chip-running')); await flush()
    older[0]!(false); await flush(); await flush()
    expect(pressed(t.root, 'strand-chip-pinned')).toBe(true)
    expect(pressed(t.root, 'strand-chip-running')).toBe(true)
    newer[0]!(); await flush(); await flush()
    expect(query(t.router)).toEqual({ q: 'xx', pinned: '1', running: '1' })
    expect(pressed(t.root, 'strand-chip-pinned')).toBe(true)
  })

  it('the newest chip navigation refused while a search text is pending keeps the text', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const t = await harness('/?q=xx')
    const held = refuseOnce(t.router, q => q.pinned === '1')
    click(find(t.root, 'strand-chip-pinned')); await flush()
    await t.type('abcd')
    held[0]!(false); await flush(); await flush()
    expect(t.input().props.value).toBe('abcd')
    await advance()
    expect(query(t.router)).toEqual({ q: 'abcd', pinned: '1' })
    expect(pressed(t.root, 'strand-chip-pinned')).toBe(true)
  })

  it('the newest chip navigation refused by a guard puts the chip back on the URL', async () => {
    const t = await harness('/?q=xx')
    const held = refuseOnce(t.router, q => q.pinned === '1')
    click(find(t.root, 'strand-chip-pinned')); await flush()
    expect(pressed(t.root, 'strand-chip-pinned')).toBe(true)
    held[0]!(false); await flush(); await flush()
    expect(query(t.router)).toEqual({ q: 'xx' })
    expect(pressed(t.root, 'strand-chip-pinned')).toBe(false)
    expect(t.input().props.value).toBe('xx')
  })
})

import { createRouter, createMemoryHistory, RouterLink, RouterView, useRoute as vueRoute, useRouter as vueRouter, type Router, type RouteLocationNormalized } from 'vue-router'
import { afterEach, expect, it, vi } from 'vitest'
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


function holdOnce(router: Router, predicate: (to: RouteLocationNormalized)=>boolean) {
  let release: (()=>void)|undefined
  const off=router.beforeEach(async to=> { if(!release && predicate(to)) await new Promise<void>(resolve=>{release=resolve}) })
  return { release: async()=>{off(); release?.(); await flush()}, pending:()=>!!release }
}
const pressed=(t: Awaited<ReturnType<typeof harness>>, id='pinned')=>find(t.root,'strand-chip-'+id).props['aria-pressed']

it('R6 old-a undo pending pin then running never resurrects pin',async()=>{
 const t=await harness(); const g=holdOnce(t.router,to=>to.query.pinned==='1')
 click(find(t.root,'strand-chip-pinned')); await flush(); expect(g.pending()).toBe(true)
 click(find(t.root,'strand-chip-pinned')); await flush(); click(find(t.root,'strand-chip-running')); await flush()
 await g.release(); expect(t.router.currentRoute.value.query).toEqual({q:'xx',running:'1'}); expect(pressed(t)).toBe(false)
})
it('R6 old-b actual row link carries pending pin and latest text',async()=>{
 const t=await harness('/?q=xx',{},true); const g=holdOnce(t.router,to=>to.path==='/' && to.query.pinned==='1')
 click(find(t.root,'strand-chip-pinned')); await flush(); await t.type('abcd')
 click(find(t.root,'strand-row-link')); await flush(); await g.release()
 expect(t.router.currentRoute.value.fullPath).toBe('/strands/s1?q=abcd&pinned=1')
})
it('R6 round2 external same q as own target with other overview must win',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']}); const t=await harness(); const g=holdOnce(t.router,to=>to.query.q==='ab' && !to.query.tag)
 await t.type('ab'); await advance(); expect(g.pending()).toBe(true); await t.type('abc')
 await t.router.push('/?q=ab&tag=external'); await flush(); await g.release(); await advance()
 expect(t.input().props.value).toBe('ab'); expect(t.router.currentRoute.value.query).toEqual({q:'ab',tag:'external'})
})
it('R6 round3 chip while text debounce pending carries text',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']}); const t=await harness(); await t.type('Äpfel  groß')
 click(find(t.root,'strand-chip-pinned')); await flush(); await advance()
 expect(t.router.currentRoute.value.query).toEqual({q:'Äpfel  groß',pinned:'1'})
})
it('R6 rejected search must reconcile visible input with URL',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']}); const t=await harness()
 t.router.beforeEach(to=>to.query.q==='blocked'?false:undefined)
 await t.type('blocked'); await advance(); await flush(); vi.advanceTimersByTime(10000); await flush()
 expect(t.router.currentRoute.value.query.q).toBe('xx'); expect(t.input().props.value).toBe('xx')
})
it('R6 rejected chip must reconcile visible chip with URL',async()=>{
 const t=await harness(); t.router.beforeEach(to=>to.query.pinned==='1'?false:undefined)
 click(find(t.root,'strand-chip-pinned')); await flush(); expect(t.router.currentRoute.value.query).toEqual({q:'xx'}); expect(pressed(t)).toBe(false)
})
it('R6 case3 observation stale strand link is followed by filter-preserving replace',async()=>{
 const t=await harness(); const g=holdOnce(t.router,to=>to.path==='/' && to.query.pinned==='1'); const calls:string[]=[]
 t.router.afterEach((to,from,failure)=>{if(!failure)calls.push(to.fullPath)})
 click(find(t.root,'strand-chip-pinned')); await flush(); await t.router.push('/strands/s1?q=xx'); await flush(); await g.release()
 console.log('R6_CASE3_STRAND',JSON.stringify(calls),t.router.currentRoute.value.fullPath)
 expect(t.router.currentRoute.value.fullPath).toBe('/strands/s1?q=xx')
})
it('R6 permanent-host diagnostic case3 writes list filters onto other page',async()=>{
 const t=await harness(); const g=holdOnce(t.router,to=>to.path==='/' && to.query.pinned==='1')
 click(find(t.root,'strand-chip-pinned')); await flush(); await t.router.push('/projects/p1?q=xx'); await flush(); await g.release()
 console.log('R6_CASE3_PROJECT',t.router.currentRoute.value.fullPath)
 expect(t.router.currentRoute.value.fullPath).toBe('/projects/p1?q=xx')
})
it('R6 back during pending chip is external intent, not a new filter navigation',async()=>{
 const t=await harness('/?q=xx&x=old'); await t.router.push('/?q=xx&x=new'); await flush()
 const g=holdOnce(t.router,to=>to.query.pinned==='1'); click(find(t.root,'strand-chip-pinned')); await flush()
 t.router.back(); await flush(); await g.release(); await flush()
 console.log('R6_BACK',t.router.currentRoute.value.fullPath,pressed(t))
 expect(t.router.currentRoute.value.fullPath).toBe('/?q=xx&x=old'); expect(pressed(t)).toBe(false)
})
it('R6 normalisation arrays empty values umlauts foreign keys project scope',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']}); const t=await harness('/?q=%20%C3%84pfel%20%20gro%C3%9F%20&q=ignored&tag=&pinned=&x=a&x=b&project_id=wrong',{projectId:'fixed'})
 expect(t.input().props.value).toBe('Äpfel  groß'); await t.type('  Bücher   schön  '); click(find(t.root,'strand-chip-archived')); await flush(); await advance()
 expect(t.router.currentRoute.value.query).toEqual({q:'Bücher   schön',include_archived:'1',x:['a','b']})
 expect(t.fetch.mock.calls.some(([url])=>String(url).includes('project_id=fixed'))).toBe(true)
})
it('R6 unmount cancels debounce, unresolved guard cannot restart timer',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']}); const t=await harness(); const g=holdOnce(t.router,to=>to.query.pinned==='1')
 click(find(t.root,'strand-chip-pinned')); await flush(); await t.type('not-sent')
 const navigated:string[]=[]; t.router.afterEach(to=>{navigated.push(to.fullPath)})
 trees.splice(0).forEach(({app})=>app.unmount()); await g.release(); vi.advanceTimersByTime(10000); await flush()
 expect(navigated.some(url=>url.includes('not-sent'))).toBe(false); expect(vi.getTimerCount()).toBe(0)
})

it('R6 array q must not display search while API silently fetches unfiltered rows',async()=>{
 const t=await harness('/?q=apple&q=banana')
 const shown=String(t.input().props.value)
 const urls=t.fetch.mock.calls.map(([u])=>String(u)).filter(u=>u.includes('/api/strands?'))
 console.log('R6_ARRAY_Q',shown,JSON.stringify(urls))
 expect(urls.length).toBeGreaterThan(0); expect(urls.every(u=>(new URL(u).searchParams.get('q')??'')===shown)).toBe(true)
})
it('R6 forward with changed overview wins during pending navigation',async()=>{
 const t=await harness('/?q=old'); await t.router.push('/?q=next&tag=next'); await flush(); t.router.back(); await flush()
 const g=holdOnce(t.router,to=>to.query.pinned==='1'); click(find(t.root,'strand-chip-pinned')); await flush()
 t.router.forward(); await flush(); await g.release()
 expect(t.router.currentRoute.value.query).toEqual({q:'next',tag:'next'}); expect(t.input().props.value).toBe('next'); expect(pressed(t)).toBe(false)
})
// Adjusted after case 3 was removed: formerly a diagnostic of the retry (retries 1, chip left pressed).
// Now the strand link is external intent: no retry, the chip follows the URL (main semantics).
it('R6 no case3 retry after a strand link, chip follows the URL',async()=>{
 const t=await harness(); const g=holdOnce(t.router,to=>to.path==='/' && to.query.pinned==='1'); let retries=0
 t.router.beforeEach(to=>{if(to.path.startsWith('/strands/') && to.query.pinned){retries++;return false}})
 click(find(t.root,'strand-chip-pinned')); await flush(); await t.router.push('/strands/s1?q=xx'); await flush(); await g.release(); await flush()
 expect(retries).toBe(0); expect(t.router.currentRoute.value.fullPath).toBe('/strands/s1?q=xx'); expect(pressed(t)).toBe(false)
})

it('R6 case3 redirect that rejects a filter must not create a retry loop',async()=>{
 const t=await harness(); let attempts=0
 t.router.beforeEach(to=>{
   if(to.query.pinned==='1') {
     attempts++
     if(attempts>5)return false // harness circuit breaker, not application behavior
     return {path:to.path,query:{q:'xx',guardRedirect:String(attempts)}}
   }
 })
 click(find(t.root,'strand-chip-pinned')); await flush(); await flush(); await flush()
 console.log('R6_REDIRECT_LOOP',attempts,t.router.currentRoute.value.fullPath)
 expect(attempts).toBe(1)
})
it('R6 real RouterView unmount when leaving list does not retrieve list or add filters',async()=>{
 const router=createRouter({history:createMemoryHistory(),routes:[{path:'/strands',component:defineComponent({setup:()=>()=>h(List)})},{path:'/projects/:id',component:{render:()=>h('div','projects')}}]})
 vi.stubGlobal('useRoute',vueRoute); vi.stubGlobal('useRouter',vueRouter); vi.stubGlobal('useI18n',()=>({locale:Vue.ref('en')}))
 const fetch=setupFetch(); vi.stubGlobal('fetch',fetch); fetch.mockImplementation(async url=>new Response(String(url).includes('/api/projects')?'{"projects":[]}':'{"strands":[]}'))
 await router.push('/strands?q=xx'); const {root}=mount(defineComponent({setup:()=>()=>h(RouterView)}),router); await flush()
 const g=holdOnce(router,to=>to.path==='/strands' && to.query.pinned==='1'); const calls:string[]=[]; router.afterEach((to,from,failure)=>{if(!failure)calls.push(to.fullPath)})
 click(find(root,'strand-chip-pinned')); await flush(); await router.push('/projects/p1?q=xx'); await flush(); await g.release()
 console.log('R6_REAL_LEAVE',JSON.stringify(calls)); expect(router.currentRoute.value.fullPath).toBe('/projects/p1?q=xx'); expect(calls).toEqual(['/projects/p1?q=xx'])
})
for(const order of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]){
 it('R6 mixed held chip text tag settled '+order.join(','),async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']}); const t=await harness(); const held:Array<()=>void>=[]
  const off=t.router.beforeEach(async()=>{await new Promise<void>(resolve=>held.push(resolve))})
  click(find(t.root,'strand-chip-pinned')); await flush(); await t.type('newest'); await advance()
  ;(find(t.root,'tag-filter').props.onChange as (e:unknown)=>void)({target:{value:'tagged'}}); await flush(); expect(held).toHaveLength(3)
  for(const i of order){held[i]!(); await flush()}; off(); await flush()
  expect(t.router.currentRoute.value.query).toEqual({q:'newest',pinned:'1',tag:'tagged'}); expect(t.input().props.value).toBe('newest'); expect(pressed(t)).toBe(true)
 })
}

it('R6 typing history has one start entry, replacements, one clear entry',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']}); const t=await harness('/')
 for(const text of ['ab','abc','abcd','abcde','abcdef']){await t.type(text); await advance()}
 t.router.back(); await flush(); expect(t.router.currentRoute.value.fullPath).toBe('/'); expect(t.input().props.value).toBe('')
 t.router.forward(); await flush(); expect(t.router.currentRoute.value.query.q).toBe('abcdef')
 await t.type(''); await advance(); expect(t.router.currentRoute.value.query.q).toBeUndefined()
 t.router.back(); await flush(); expect(t.router.currentRoute.value.query.q).toBe('abcdef')
})

// Restored after review 7: no count cap. An entry may only leave when its navigation is finished
// (settled+echo, refused, overtaken and processed, unmount); a cap evicted finished-but-unwatched echoes.
// So 32 open targets keep 32 entries, and both settlement and unmount leave 0.
it('R6 inFlight tracks every unresolved distinct target, clears on settlement and unmount',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
 const NativeMap=globalThis.Map; const maps:Map<unknown,unknown>[]=[]
 class ObservedMap extends NativeMap { constructor(...args:unknown[]){super(...args as []); maps.push(this)} }
 vi.stubGlobal('Map',ObservedMap)
 const t=await harness(); const releases:Array<()=>void>=[]
 t.router.beforeEach(async to=>{if(String(to.query.q).startsWith('q'))await new Promise<void>(r=>releases.push(r))})
 for(let i=0;i<32;i++){await t.type('q'+i);await advance()}
 const flight=maps.find(m=>m.size===32&&[...m].every(([k,v])=>typeof k==='string'&&k.startsWith('{')&&typeof v==='number'))
 expect(flight).toBeDefined();expect(releases).toHaveLength(32);console.log('R6_INFLIGHT_PENDING',flight!.size)
 releases[31]!();await flush();expect(flight!.size).toBe(0)
 releases.splice(0).forEach(r=>r());await flush()
 for(let i=0;i<32;i++){await t.type('qx'+i);await advance()};expect(flight!.size).toBe(32)
 const index=trees.findIndex(x=>x.root===t.root); const mounted=trees.splice(index,1)[0]!; mounted.app.unmount()
 console.log('R6_INFLIGHT_UNMOUNT',flight!.size);expect(flight!.size).toBe(0)
 releases.forEach(r=>r());await flush()
})

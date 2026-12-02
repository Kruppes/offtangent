import { createRouter, createMemoryHistory, RouterLink, type Router, type RouteLocationNormalized } from 'vue-router'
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
async function harness(initial='/?q=xx', props: Record<string,unknown>={}, rows=false, component: Component=List) {
  const router=createRouter({history:createMemoryHistory(),routes:[{path:'/',component:{render:()=>null}},{path:'/strands/:id',component:{render:()=>null}},{path:'/projects/:id',component:{render:()=>null}}]})
  await router.push(initial)
  const writes={push:vi.spyOn(router,'push'),replace:vi.spyOn(router,'replace')}
  const route=Vue.reactive({get query(){return router.currentRoute.value.query}})
  vi.stubGlobal('useRoute',()=>route); vi.stubGlobal('useRouter',()=>router); vi.stubGlobal('useI18n',()=>({locale:Vue.ref('en')}))
  const fetch=setupFetch(); vi.stubGlobal('fetch',fetch)
  const strand={id:'s1',title:'One',pinned:false,archived:false,startedAt:'2026-01-01 00:00:00',lastActivity:'2026-01-01 00:00:00',messageCount:1,tags:[],projectId:null}
  fetch.mockImplementation(async url=>new Response(String(url).includes('/api/projects')?'{"projects":[{"id":"p1","name":"P1"}]}':JSON.stringify({strands:rows?[strand]:[]})))
  const {root}=mount(defineComponent({setup:()=>()=>h(component,props)}),router); await flush()
  const input=()=>find(root,'strand-search')
  const type=async(value:string)=>{(input().props.onInput as (e:unknown)=>void)({target:{value}}); await flush()}
  return {router,root,input,type,fetch,writes}
}
function advance(){ vi.advanceTimersByTime(250); return flush() }
afterEach(()=>vi.useRealTimers())


function holdOnce(router: Router, predicate: (to: RouteLocationNormalized)=>boolean) {
  let release: (()=>void)|undefined
  const off=router.beforeEach(async to=> { if(!release && predicate(to)) await new Promise<void>(resolve=>{release=resolve}) })
  return { release: async()=>{off(); release?.(); await flush()}, pending:()=>!!release }
}
const pressed=(t: Awaited<ReturnType<typeof harness>>, id='pinned')=>find(t.root,'strand-chip-'+id).props['aria-pressed']

// Independent Review7 probes. Only the client SFC renderer/host helpers are reused.
const queryCalls=(t: Awaited<ReturnType<typeof harness>>)=>t.fetch.mock.calls.map(([u])=>String(u)).filter(u=>u.includes('/api/strands?')).map(u=>Object.fromEntries(new URL(u).searchParams))
const spyWrites=(t: Awaited<ReturnType<typeof harness>>)=>t.writes

it('R7 no autonomous navigation on mount, long idle, foreign URL, Back, Forward and guard redirect',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness('/?q=xx&foreign=1');const w=spyWrites(t)
 vi.advanceTimersByTime(3600000);await flush();expect([w.push.mock.calls.length,w.replace.mock.calls.length]).toEqual([0,0])
 await t.router.push('/?q=xx&foreign=2');await flush();t.router.back();await flush();t.router.forward();await flush()
 expect([w.push.mock.calls.length,w.replace.mock.calls.length]).toEqual([1,0])
 t.router.beforeEach(to=>to.query.pinned?{path:'/',query:{q:'xx',redirect:'done'}}:undefined)
 click(find(t.root,'strand-chip-pinned'));await flush();vi.advanceTimersByTime(10000);await flush()
 expect([w.push.mock.calls.length,w.replace.mock.calls.length]).toEqual([1,1]);expect(pressed(t)).toBe(false)
 console.log('R7_PASSIVE_WRITES',JSON.stringify({idle:0,externalPush:1,userReplace:1,final:t.router.currentRoute.value.fullPath}))
})

for(const mode of ['false','reject','cancel'] as const){
 it('R7 latest guard '+mode+' during debounce has at most one additional attempt, never loops',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness();const w=spyWrites(t);const pending:Array<(v?:boolean)=>void>=[]
  t.router.onError(()=>{});t.router.beforeEach(to=>{if(to.query.pinned)return new Promise<boolean|void>((resolve,reject)=>pending.push(mode==='reject'?()=>reject(Error('controlled')):resolve))})
  click(find(t.root,'strand-chip-pinned'));await flush();expect(pending).toHaveLength(1);await t.type('fresh')
  if(mode==='cancel'){await t.router.push('/?q=external');await flush()}else {pending[0]!(false);await flush()}
  await advance();await flush()
  if(mode==='cancel'){expect(t.input().props.value).toBe('external');expect(pending).toHaveLength(1);pending[0]!(false);await flush()}
  else {expect(pending).toHaveLength(2);pending[1]!(false);await flush();expect(t.input().props.value).toBe('xx');expect(pressed(t)).toBe(false)}
  vi.advanceTimersByTime(60000);await flush();expect(w.replace.mock.calls.length+w.push.mock.calls.length).toBe(mode==='cancel'?2:2)
  console.log('R7_REFUSAL_DEBOUNCE',mode,'writes',w.replace.mock.calls.length+w.push.mock.calls.length)
 })
}

for(const order of [[0,1],[1,0]]){
 it('R7 obsolete cancelled navigation cannot reset newer desired, release '+order.join(','),async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness();const release:Array<()=>void>=[]
  const off=t.router.beforeEach(()=>new Promise<void>(r=>release.push(r)))
  click(find(t.root,'strand-chip-pinned'));await flush();await t.type('newer');await advance();await t.type('newest')
  expect(release).toHaveLength(2);release[order[0]!]!();await flush();expect(t.input().props.value).toBe('newest');expect(pressed(t)).toBe(true)
  release[order[1]!]!();await flush();expect(t.input().props.value).toBe('newest');off();await advance();expect(t.router.currentRoute.value.query).toEqual({q:'newest',pinned:'1'})
 })
}

for(const edge of ['success','abort','reject'] as const){
 it('R7 watcher and settled ordering, new click inside afterEach '+edge,async()=>{
  const t=await harness();t.router.onError(()=>{});let once=false
  t.router.beforeEach(to=>{if(to.query.pinned && !to.query.running){if(edge==='abort')return false;if(edge==='reject')throw Error('controlled')}})
  t.router.afterEach(to=>{if(to.query.pinned && !to.query.running && !once){once=true;click(find(t.root,'strand-chip-running'))}})
  click(find(t.root,'strand-chip-pinned'));await flush()
  if(edge==='reject'){// Router does not run afterEach on thrown guards; explicitly issue a newer action after rejection.
    click(find(t.root,'strand-chip-running'));await flush();expect(t.router.currentRoute.value.query).toEqual({q:'xx',running:'1'})
  }else {expect(t.router.currentRoute.value.query).toEqual({q:'xx',pinned:'1',running:'1'});expect(pressed(t)).toBe(true)}
 })
}

for(const releaseOrder of ['old-first','latest-first','reverse'] as const){
 it('R7 cap eviction 40 real pending navigations '+releaseOrder,async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness();const pending:Array<()=>void>=[]
  const off=t.router.beforeEach(()=>new Promise<void>(r=>pending.push(r)))
  for(let i=0;i<40;i++){await t.type('query'+i);await advance()}
  expect(pending).toHaveLength(40)
  const order=releaseOrder==='old-first'?[...pending.keys()]:releaseOrder==='reverse'?[...pending.keys()].reverse():[39,...[...pending.keys()].slice(0,39)]
  for(const i of order){pending[i]!();await flush();expect(t.input().props.value).toBe('query39')}
  off();expect(t.router.currentRoute.value.query.q).toBe('query39');await advance();expect(t.router.currentRoute.value.query.q).toBe('query39')
 })
}

const L={limit:'100',offset:'0'}
const longQ='a'.repeat(210),cutQ='a'.repeat(200)
// Fixed expectations: the server parameters the pre-fix main component produced for these URLs.
const urls: Array<[string, Record<string,string>, Record<string,string>]>=[
 ['/',{},{project_id:'fixed'}],
 ['/?q=apple',{q:'apple'},{project_id:'fixed',q:'apple'}],
 ['/?q=%20%C3%84pfel%20%20gro%C3%9F%20&tag=red&project_id=p1&now=1&include_archived=1',{project_id:'p1',tag:'red',now:'1',include_archived:'1',q:'Äpfel  groß'},{project_id:'fixed',tag:'red',now:'1',include_archived:'1',q:'Äpfel  groß'}],
 ['/?q=x&tag=red&project_id=none&now=yes&include_archived=TRUE',{project_id:'none',tag:'red',now:'1',include_archived:'1'},{project_id:'fixed',tag:'red',now:'1',include_archived:'1'}],
 ['/?q='+longQ+'&tag=a%2Bb%26c&now=0&include_archived=no',{tag:'a+b&c',q:cutQ},{project_id:'fixed',tag:'a+b&c',q:cutQ}],
]
for(const [url,global,scoped] of urls)for(const projectId of [undefined,'fixed']){
 it('R7 normal URL API params '+url.slice(0,80)+' project '+projectId,async()=>{
  const t=await harness(url,{projectId})
  expect(queryCalls(t)).toEqual([{...(projectId?scoped:global),...L}])
 })
}
it('R7 repeated keys use first consistently for q tag project and flags without navigation',async()=>{
 const t=await harness('/?q=apple&q=pear&tag=red&tag=blue&project_id=p1&project_id=p2&now=yes&now=0&include_archived=TRUE&include_archived=0')
 expect(t.input().props.value).toBe('apple');expect(queryCalls(t)).toEqual([{project_id:'p1',tag:'red',now:'1',include_archived:'1',q:'apple',limit:'100',offset:'0'}])
 const w=spyWrites(t);await t.router.push('/?q=pear&q=apple&now=0&now=1');await flush();expect(t.input().props.value).toBe('pear');expect(queryCalls(t).at(-1)).toEqual({q:'pear',limit:'100',offset:'0'});expect(w.replace).not.toHaveBeenCalled()
})

it('R7 Back while pending guard plus fresh debounce cancels intent and never restores it',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness('/?q=xx&x=old');await t.router.push('/?q=xx&x=new');const g=holdOnce(t.router,to=>!!to.query.pinned)
 click(find(t.root,'strand-chip-pinned'));await flush();await t.type('future');t.router.back();await flush();await g.release();await advance();vi.advanceTimersByTime(10000);await flush()
 expect(t.router.currentRoute.value.fullPath).toBe('/?q=xx&x=old');expect(t.input().props.value).toBe('xx');expect(pressed(t)).toBe(false)
})
it('R7 independent old-a undo rejected pending pin followed by running',async()=>{
 const t=await harness('/?q=stable&foreign=keep');let release:((allow:boolean)=>void)|undefined
 t.router.beforeEach(to=>{if(to.query.pinned && !release)return new Promise<boolean>(r=>release=r)})
 click(find(t.root,'strand-chip-pinned'));await flush();click(find(t.root,'strand-chip-pinned'));await flush();click(find(t.root,'strand-chip-running'));await flush()
 release!(false);await flush();expect(t.router.currentRoute.value.query).toEqual({q:'stable',running:'1',foreign:'keep'});expect(pressed(t)).toBe(false)
 expect(t.input().props.value).toBe('stable');expect(pressed(t,'running')).toBe(true)
})
it('R7 independent old-b true rendered row carries unsent text plus held pinned across link and Back',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness('/?q=before',{},true);const g=holdOnce(t.router,to=>to.path==='/'&&!!to.query.pinned)
 click(find(t.root,'strand-chip-pinned'));await flush();await t.type('new title')
 click(find(t.root,'strand-row-link'));await flush();await g.release();await advance()
 expect(t.router.currentRoute.value.path).toBe('/strands/s1');expect(t.router.currentRoute.value.query).toEqual({q:'new title',pinned:'1'});expect(t.input().props.value).toBe('new title')
 t.router.back();await flush();expect(t.router.currentRoute.value.fullPath).toBe('/?q=before');expect(pressed(t)).toBe(false)
})
it('R7 independent R2 external equal q different tag wins pending own text',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness();const g=holdOnce(t.router,to=>to.query.q==='echo'&&!to.query.tag)
 await t.type('echo');await advance();await t.type('future');await t.router.push('/?q=echo&tag=external&project_id=p1&now=1');await flush();await g.release();await advance()
 expect(t.input().props.value).toBe('echo');expect(t.router.currentRoute.value.query).toEqual({q:'echo',tag:'external',project_id:'p1',now:'1'});expect(t.writes.replace.mock.calls.length).toBe(1)
})
it('R7 independent R3 chip consumes debounce and preserves full pending text once',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness();await t.type('  Bücher   schön  ');click(find(t.root,'strand-chip-archived'));await flush();await advance()
 expect(t.router.currentRoute.value.query).toEqual({q:'Bücher   schön',include_archived:'1'});expect(queryCalls(t).at(-1)).toEqual({q:'Bücher   schön',include_archived:'1',limit:'100',offset:'0'})
 expect(t.writes.replace).toHaveBeenCalledTimes(1)
})
for(const order of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]){
 it('R7 independent mixed chip text tag with refused obsolete navigation '+order.join(','),async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness();const release:Array<(v?:boolean)=>void>=[]
  t.router.beforeEach(()=>new Promise<boolean|void>(r=>release.push(r)))
  click(find(t.root,'strand-chip-pinned'));await flush();await t.type('all newest');await advance();(find(t.root,'tag-filter').props.onChange as (e:unknown)=>void)({target:{value:'red'}});await flush()
  expect(release).toHaveLength(3);for(const i of order){release[i]!(i===0?false:undefined);await flush()}
  expect(t.router.currentRoute.value.query).toEqual({q:'all newest',pinned:'1',tag:'red'});expect(t.input().props.value).toBe('all newest');expect(pressed(t)).toBe(true)
  expect(t.writes.replace).toHaveBeenCalledTimes(3)
 })
}
for(const count of [15,16,20]){
 it('R7 cap boundary finalized own route before watcher, synchronous burst '+count,async()=>{
  const t=await harness();let burst=false;const release:Array<()=>void>=[]
  t.router.beforeEach(to=>to.query.tag&&!to.query.running?new Promise<void>(r=>release.push(r)):undefined)
  t.router.afterEach((to,_from,failure)=>{
   if(!failure&&to.query.pinned&&!to.query.tag&&!burst){burst=true;for(let i=0;i<count;i++)(find(t.root,'tag-filter').props.onChange as (e:unknown)=>void)({target:{value:'tag'+i}})}
  })
  click(find(t.root,'strand-chip-pinned'));await flush();expect(t.writes.replace).toHaveBeenCalledTimes(count+1);expect(release).toHaveLength(1)
  const before=find(t.root,'tag-filter').props.value
  // A later real click must carry the latest requested tag, not the stale echo.
  click(find(t.root,'strand-chip-running'));await flush();release[0]!();await flush()
  console.log('R7_CAP_BOUNDARY',JSON.stringify({count,before,final:t.router.currentRoute.value.fullPath,calls:t.writes.replace.mock.calls.map(args=>args[0])}))
  expect(t.router.currentRoute.value.query).toEqual({q:'xx',pinned:'1',tag:'tag'+(count-1),running:'1'})
  expect(before).toBe('tag'+(count-1))
 })
}

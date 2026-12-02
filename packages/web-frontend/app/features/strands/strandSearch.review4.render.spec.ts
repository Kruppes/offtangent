import { createRouter, createMemoryHistory, RouterLink, type Router } from 'vue-router'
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
const change = (n: Node, value: string) => (n.props.onChange as (e: unknown)=>void)({target:{value}})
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
const controls=[
  {name:'Pinned',id:'strand-chip-pinned',start:'/?q=xx',want:{pinned:'1'}},
  {name:'Running',id:'strand-chip-running',start:'/?q=xx',want:{running:'1'}},
  {name:'Unsorted',id:'strand-chip-unsorted',start:'/?q=xx',want:{project_id:'none'}},
  {name:'Archiviert',id:'strand-chip-archived',start:'/?q=xx',want:{include_archived:'1'}},
  {name:'Now',id:'strand-chip-now',start:'/?q=xx&now=1',want:{},absent:['now']},
  {name:'Projekt',id:'project-filter',value:'p1',start:'/?q=xx',want:{project_id:'p1'}},
  {name:'Tag',id:'tag-filter',value:' work ',start:'/?q=xx',want:{tag:'work'}},
  {name:'Sortierung',id:'strand-sort-title',start:'/?q=xx',want:{sort:'title'}},
  {name:'Reset oben',id:'strand-filters-clear',start:'/?q=xx&pinned=1&tag=t',want:{},absent:['pinned','tag']},
  {name:'Reset Leerzustand Filter',id:'strand-empty',start:'/?pinned=1',want:{},absent:['pinned'],child:true},
  {name:'Reset Leerzustand Suche',id:'strand-search-empty',start:'/?q=xx',want:{},absent:['q'],child:true,clear:true},
  {name:'Reset Suchfeld',id:'strand-search-clear',start:'/?q=xx',want:{},absent:['q'],clear:true},
]
for(const c of controls) for(const pending of [false,true]) it(`review4 matrix ${c.name} pending=${pending}`,async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']}); const releases:Array<()=>void>=[]
  try{
    const t=await harness(c.start)
    if(pending){t.router.beforeEach(async to=>{if(to.query.q==='ab') await new Promise<void>(r=>releases.push(r))}); await t.type('ab'); await advance(); expect(releases.length).toBe(1)}
    await t.type('abcd')
    // Empty-filter reset disappears once the held search arrives; it is still rendered on the current route.
    let target=find(t.root,c.id); if(c.child) target=all(target).find(n=>n.tag==='button')!
    if('value' in c) change(target,c.value!); else click(target); await flush(); await flush()
    expect(t.router.currentRoute.value.query).toMatchObject(c.want)
    for(const key of c.absent??[]) expect(t.router.currentRoute.value.query[key]).toBeUndefined()
    expect(t.input().props.value).toBe(c.clear?'':'abcd')
    if(!c.clear) expect(t.router.currentRoute.value.query.q).toBe('abcd')
    const before=t.router.currentRoute.value.fullPath; releases.forEach(r=>r()); await flush(); await advance(); await flush()
    expect(t.router.currentRoute.value.fullPath).toBe(before)
    console.log('MATRIX',c.name,pending,before)
  }finally{releases.forEach(r=>r()); await flush()}
})
for(const pending of [false,true]) it(`review4 real Strand-Link pending=${pending} and Back`,async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']}); let release:(()=>void)|undefined
 try{
  const t=await harness('/?q=xx',{},true)
  if(pending){t.router.beforeEach(async to=>{if(to.query.q==='ab') await new Promise<void>(r=>release=r)});await t.type('ab');await advance();expect(release).toBeTypeOf('function')}
  await t.type('abcd'); click(find(t.root,'strand-row-link'));await flush();await flush()
  expect(t.router.currentRoute.value.fullPath).toBe('/strands/s1?q=abcd'); expect(t.input().props.value).toBe('abcd')
  release?.();await flush();await advance(); expect(t.router.currentRoute.value.fullPath).toBe('/strands/s1?q=abcd')
  t.router.back();await flush();expect(t.router.currentRoute.value.fullPath).toBe('/?q=xx');expect(t.input().props.value).toBe('xx')
 }finally{release?.();await flush()}
})
it('review4 superseded pending chip must not resurrect after undo duplicate',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});let release:(()=>void)|undefined
 try{
  const t=await harness(); let hold=true
  t.router.beforeEach(async to=>{if(hold&&to.query.pinned){hold=false;await new Promise<void>(r=>release=r)}})
  click(find(t.root,'strand-chip-pinned'));await flush();expect(release).toBeTypeOf('function')
  click(find(t.root,'strand-chip-pinned'));await flush();await flush();expect(t.router.currentRoute.value.query.pinned).toBeUndefined()
  click(find(t.root,'strand-chip-running'));await flush();await flush()
  expect(t.router.currentRoute.value.query.running).toBe('1')
  expect(t.router.currentRoute.value.query.pinned).toBeUndefined()
 }finally{release?.();await flush()}
})
for(const outside of ['Back','Forward','Link','URL leeren']) it(`review4 external ${outside} wins pending chip`,async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});let release:(()=>void)|undefined
 try{
  const t=await harness('/?q=old'); await t.router.push('/?q=xx'); await t.router.push('/?q=future');t.router.back();await flush()
  t.router.beforeEach(async to=>{if(to.query.pinned) await new Promise<void>(r=>release=r)})
  await t.type('abcd');click(find(t.root,'strand-chip-pinned'));await flush();expect(release).toBeTypeOf('function')
  if(outside==='Back') t.router.back();else if(outside==='Forward') t.router.forward();else await t.router.push(outside==='Link'?'/?q=outside&tag=link':'/')
  await flush();await flush();const q=outside==='Back'?'old':outside==='Forward'?'future':outside==='Link'?'outside':''
  expect(t.input().props.value).toBe(q);release?.();await flush();await advance();expect(t.input().props.value).toBe(q);expect(t.router.currentRoute.value.query.pinned).toBeUndefined()
 }finally{release?.();await flush()}
})
it('review4 history one search start and replace refinements',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness('/')
 await t.type('a');await advance();await t.type('ab');await advance();await t.type('abc');await advance()
 t.router.back();await flush();expect(t.router.currentRoute.value.fullPath).toBe('/')
 t.router.forward();await flush();expect(t.router.currentRoute.value.fullPath).toBe('/?q=abc')
})
it('review4 history search start via chip is push then refinements replace',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness('/')
 await t.type('abc');click(find(t.root,'strand-chip-pinned'));await flush();await t.type('abcd');await advance()
 t.router.back();await flush();expect(t.router.currentRoute.value.fullPath).toBe('/')
 t.router.forward();await flush();expect(t.router.currentRoute.value.query).toEqual({q:'abcd',pinned:'1'})
})
it('review4 project scope drops project_id but API keeps scope across own navigation',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});const t=await harness('/projects/p1?q=xx&project_id=alien',{projectId:'p1'})
 expect(all(t.root).some(n=>n.props['data-testid']==='project-filter')).toBe(false)
 await t.type('abcd');click(find(t.root,'strand-chip-pinned'));await flush();await flush()
 expect(t.router.currentRoute.value.query.project_id).toBeUndefined();expect(t.input().props.value).toBe('abcd')
 expect(t.fetch.mock.calls.filter(([u])=>String(u).includes('/api/strands')).every(([u])=>new URL(String(u)).searchParams.get('project_id')==='p1')).toBe(true)
})
it('review4 pending chip filter survives actual strand link',async()=>{
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});let release:(()=>void)|undefined
 try{
  const t=await harness('/?q=xx',{},true);let hold=true
  t.router.beforeEach(async to=>{if(hold&&to.query.pinned){hold=false;await new Promise<void>(r=>release=r)}})
  click(find(t.root,'strand-chip-pinned'));await flush();await t.type('abcd');click(find(t.root,'strand-row-link'));await flush();await flush()
  expect(t.router.currentRoute.value.path).toBe('/strands/s1');expect(t.router.currentRoute.value.query).toEqual({q:'abcd',pinned:'1'})
 }finally{release?.();await flush()}
})

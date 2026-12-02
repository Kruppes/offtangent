<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { Thread, Project } from '@axiom/core'
import { useModelsApi, type ModelSelection, type SelectableModel } from '~/api/models'
import { useProjectsApi } from '~/api/projects'
import { usePersonasApi, type PersonaListItem } from '~/api/personas'
import StrandActions from './StrandActions.vue'
import EcoModeSwitch from './EcoModeSwitch.vue'
import { strandErrorKey, useStrandDetailApi, type StrandDetail } from './detailApi'
import { messageRoute } from '~/api/strandW5b'
import { useStrandContext } from '~/composables/useStrandContext'
import { useActiveStrandProvider } from '~/composables/useTopBarQuota'
const props = withDefaults(defineProps<{ strandId: string; showBack?: boolean }>(), { showBack: true })
const emit = defineEmits<{ back: []; updated: [strand: StrandDetail]; deleted: [id: string] }>()
const { t } = useI18n()
const api = useStrandDetailApi()
const modelApi = useModelsApi()
const projectApi = useProjectsApi()
const personaApi = usePersonasApi()
const personas = ref<PersonaListItem[]>([])
const personaError = ref(false)
const strand = ref<StrandDetail | null>(null)
const scopeContext = useStrandContext(() => props.strandId)
scopeContext.watchGauge()
const scopeGauge = computed(() => scopeContext.gauge())
watch(() => strand.value?.projectId, () => scopeContext.refreshGauge())
const loading = ref(true)
const saving = ref(false)
const error = ref('')
const editing = ref(false)
/** Secondary settings of the strand; folded by default, opened by edit/actions. */
const detailsOpen = ref(false)
watch(editing, value => { if (value) detailsOpen.value = true })
const title = ref('')
const tags = ref('')
const projectId = ref('')
const projects = ref<Project[]>([])
const projectsError = ref(false)
const modelOpen = ref(false)
const modelLoading = ref(false)
const modelError = ref<string | null>(null)
const models = ref<SelectableModel[]>([])
const actionsDetails = ref<HTMLDetailsElement | null>(null)
/** A palette "archive" opens the actions so its undo is visible. */
function openActions() { detailsOpen.value = true; if (actionsDetails.value) actionsDetails.value.open = true }
const projectName = computed(() => projects.value.find(p => p.id === strand.value?.projectId)?.name ?? strand.value?.projectId)

/*
 * Model indicator (incident 2026-09-24): while a turn streams, the strand must
 * name the model that is producing THAT answer, not the one a meanwhile
 * changed global selection would use next. The backend reports the model
 * frozen at turn start as `runningTurnModel`; it only exists while the turn
 * runs, so the detail is re-read whenever this strand enters or leaves a turn.
 */
const { sessionActivity } = useChat()
const turnActive = computed(() => Boolean(sessionActivity.value[props.strandId]))
const runningModel = computed(() => strand.value?.runningTurnModel ?? null)
const displayedModel = computed(() => runningModel.value ?? strand.value?.effectiveModel ?? null)
/** Identity of the model the NEXT turn uses; the Eco/context-window status is read for exactly this model. */
const effectiveModelKey = computed(() => {
  const m = strand.value?.effectiveModel
  return m ? `${m.providerId}\u0000${m.modelId}` : ''
})
/** Only worth spelling out when the running model is NOT what the header would show otherwise. */
const modelDiffers = computed(() => {
  const running = runningModel.value
  const effective = strand.value?.effectiveModel
  if (!running) return false
  return running.providerId !== effective?.providerId || running.modelId !== effective?.modelId
})
watch(turnActive, () => { void load() })
// The top bar shows the subscriber quota of the provider this strand runs on.
const topBarProvider = useActiveStrandProvider()
watch(() => displayedModel.value?.providerId ?? null, providerId => { topBarProvider.publish(props.strandId, providerId) }, { immediate: true })
onUnmounted(() => { topBarProvider.release(props.strandId) })
function update(patch: Partial<StrandDetail>) {
  if (!strand.value) return
  strand.value = { ...strand.value, ...patch }
  emit('updated', strand.value)
}
async function load() {
  loading.value = true
  error.value = ''
  try { strand.value = await api.get(props.strandId); emit('updated', strand.value) }
  catch (cause) { error.value = t(strandErrorKey(cause)) }
  finally { loading.value = false }
}
async function loadPersonas() {
  personaError.value = false
  try { personas.value = await personaApi.listPersonas() }
  catch { personaError.value = true }
}
async function changeIdentity(event: Event, field: 'agentId' | 'workingMode') {
  const value = (event.target as HTMLSelectElement).value
  if (!strand.value) return
  const patch = field === 'workingMode'
    ? { workingMode: value as 'main' | 'auto', ...(value === 'auto' ? { agentId: 'main' } : {}) }
    : { agentId: value, ...(value !== 'main' ? { workingMode: 'main' as const } : {}) }
  await mutate(() => api.patch(props.strandId, patch))
}
async function loadProjects() {
  projectsError.value = false
  try { projects.value = await projectApi.list() }
  catch { projectsError.value = true }
}
const titleInput = ref<HTMLInputElement | null>(null)
async function edit(focus?: 'title') {
  title.value = strand.value?.title ?? ''
  tags.value = strand.value?.tags.join(', ') ?? ''
  projectId.value = strand.value?.projectId ?? ''
  editing.value = true
  if (focus === 'title') {
    await nextTick()
    titleInput.value?.focus()
    titleInput.value?.select()
  }
}
const titleButton = ref<HTMLButtonElement | null>(null)
/**
 * Esc inside the edit form cancels the edit and hands focus back to the
 * title. It is consumed here (preventDefault), so the page-level Esc (canvas
 * -> history) does not fire for the same key press; the next Esc does.
 */
function cancelEdit(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing) return
  event.preventDefault()
  if (saving.value) return
  editing.value = false
  void nextTick(() => titleButton.value?.focus())
}
async function mutate(action: () => Promise<Thread>) {
  if (saving.value) return
  saving.value = true
  error.value = ''
  try { update(await action()) }
  catch (cause) { error.value = t(strandErrorKey(cause)) }
  finally { saving.value = false }
}
/*
 * Auto-title (plan strand-titel, Paket 8): a model-set title carries a small
 * "auto" badge, and the title before it can be restored in one click. The
 * restore is a normal rename, so the backend marks it 'manual' and the
 * auto-title leaves the strand alone from then on (concept: "Rückgängig =
 * PATCH, setzt manual").
 */
const autoTitled = computed(() => strand.value?.titleSource === 'ai')
/** Same rule as Android's autoTitleUndoTarget: no undo that would restore the title already shown. */
const undoTitle = computed(() => {
  if (!autoTitled.value) return null
  const previous = strand.value?.previousTitle?.trim() || null
  return previous && previous !== (strand.value?.title ?? '').trim() ? previous : null
})
async function undoAutoTitle() {
  const previous = undoTitle.value
  if (!previous) return
  await mutate(() => api.patch(props.strandId, { title: previous }))
}
async function save() {
  if (!strand.value || saving.value) return
  saving.value = true
  error.value = ''
  try {
    // Each successful write is kept visible if a later independent endpoint fails.
    update(await api.patch(props.strandId, { title: title.value.trim() || null }))
    update(await api.tags(props.strandId, tags.value.split(',').map(tag => tag.trim()).filter(Boolean)))
    if (projectId.value !== (strand.value.projectId ?? '')) update(await api.project(props.strandId, projectId.value || null))
    editing.value = false
  } catch (cause) { error.value = t(strandErrorKey(cause)) }
  finally { saving.value = false }
}
async function loadModels() {
  modelLoading.value = true
  modelError.value = null
  try { models.value = await modelApi.listModels() }
  catch (cause) { modelError.value = t(strandErrorKey(cause)) }
  finally { modelLoading.value = false }
}
async function openModels() { modelOpen.value = true; await loadModels() }
async function chooseModel(selection: ModelSelection | null) {
  if (saving.value) return
  saving.value = true
  modelError.value = null
  try {
    update(await modelApi.setStrandModel(props.strandId, selection ? { providerId: selection.providerId, modelId: selection.modelId } : null))
    modelOpen.value = false
  } catch (cause) { modelError.value = t(strandErrorKey(cause)); error.value = modelError.value }
  finally { saving.value = false }
}
onMounted(() => { void load(); void loadProjects(); void loadPersonas() })
</script>

<template>
  <header class="max-h-[50dvh] shrink-0 overflow-y-auto border-b border-border bg-background px-2 py-1 md:px-4" :aria-busy="loading || saving" data-testid="strand-head">
    <!-- Compact head (strand view): one row with title, view tabs and the
         few controls used while working. Everything that is set once per
         strand (persona, mode, model, project, tags, lineage, actions) sits
         under "Details" so the conversation keeps the height. -->
    <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 md:flex-nowrap">
      <Button v-if="showBack" class="min-h-11 min-w-11" variant="ghost" :aria-label="t('strandDetail.back')" @click="emit('back')"><AppIcon name="arrowLeft" class="h-5 w-5" /></Button>
      <slot name="lead" />
      <h1 class="min-w-0 flex-1 truncate text-base font-semibold md:flex-initial md:max-w-[40%]">
        <button v-if="strand" type="button" class="group inline-flex min-h-11 max-w-full items-center gap-2 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default" :disabled="saving" :title="t('strandDetail.renameHint')" data-strand-title-rename @click="edit('title')" ref="titleButton">
          <span class="min-w-0 truncate">{{ strand.title || t('strandDetail.untitled') }}</span>
          <AppIcon name="edit" size="sm" class="shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100" />
          <span class="sr-only">{{ t('strandDetail.renameHint') }}</span>
        </button>
        <template v-else>{{ t('strandDetail.untitled') }}</template>
      </h1>
      <span v-if="autoTitled" data-strand-title-auto class="shrink-0 rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground" :title="undoTitle ? t('strandDetail.autoTitleHint', { previous: undoTitle }) : t('strandDetail.autoTitleHintNoPrevious')">{{ t('strandDetail.autoTitleBadge') }}</span>
      <Button v-if="undoTitle" data-strand-title-undo class="min-h-11" variant="ghost" :disabled="saving" :title="t('strandDetail.autoTitleHint', { previous: undoTitle })" @click="undoAutoTitle">{{ t('strandDetail.autoTitleUndo') }}</Button>
      <!-- View tabs (Verlauf / Canvas) sit right at the title. -->
      <div class="order-last basis-full md:order-none md:basis-auto"><slot name="tabs" /></div>
      <div class="ml-auto flex shrink-0 items-center gap-1">
        <!-- Shell controls of the strand view (running hint, context toggle). -->
        <slot name="actions" />
        <Button v-if="strand" data-testid="strand-details-toggle" class="min-h-11 gap-1 px-2" variant="ghost" :aria-expanded="detailsOpen" :aria-controls="`strand-details-${strandId}`" @click="detailsOpen = !detailsOpen">
          <span>{{ t('strandView.details') }}</span>
          <AppIcon name="chevronDown" size="sm" class="transition-transform" :class="detailsOpen ? 'rotate-180' : ''" />
        </Button>
      </div>
    </div>
    <p v-if="loading" role="status" class="text-sm text-muted-foreground">{{ t('strandDetail.loading') }}</p>
    <div v-show="detailsOpen" :id="`strand-details-${strandId}`" data-testid="strand-details" class="pb-2">
    <p v-if="scopeGauge.status === 'ready' && scopeGauge.data.isolation" class="mt-1 text-xs" role="status" data-effective-memory-scope>
      {{ t('context.provenance.effective') }}: {{ scopeGauge.data.isolation.effectivePolicy ?? 'unknown' }} · {{ scopeGauge.data.isolation.dataScope }}
      <span v-if="scopeGauge.data.isolation.historyRetained" class="block">{{ t('context.provenance.retained') }}</span>
    </p>
    <!-- W5b lineage: where this strand was forked from, and its forks. -->
    <nav v-if="strand && (strand.parentStrandId || strand.childStrands?.length)" class="mt-1 flex min-w-0 flex-col gap-1 text-sm text-muted-foreground" :aria-label="t('fork.lineageLabel')" data-strand-lineage>
      <p v-if="strand.parentStrandId" class="flex min-w-0 flex-wrap items-center gap-x-1" data-lineage-parent>
        <AppIcon name="gitBranch" size="sm" class="shrink-0" />
        <span>{{ t('fork.forkedFrom') }}</span>
        <NuxtLink :to="strand.forkedFromMessageId ? messageRoute(strand.parentStrandId, strand.forkedFromMessageId) : `/strands/${encodeURIComponent(strand.parentStrandId)}`"
          class="inline-flex min-h-11 min-w-0 max-w-full items-center rounded-md px-1 font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-fine:min-h-8">
          <span class="truncate">{{ strand.parentStrandTitle || t('fork.untitledParent') }}</span>
        </NuxtLink>
      </p>
      <div v-if="strand.childStrands?.length" class="flex min-w-0 flex-wrap items-center gap-x-1" data-lineage-children>
        <AppIcon name="gitBranch" size="sm" class="shrink-0" />
        <span>{{ t('fork.branches') }}</span>
        <ul class="flex min-w-0 flex-wrap items-center gap-x-1">
          <li v-for="child in strand.childStrands" :key="child.id" class="min-w-0 max-w-full">
            <NuxtLink :to="`/strands/${encodeURIComponent(child.id)}`"
              class="inline-flex min-h-11 min-w-0 max-w-full items-center rounded-md px-1 font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-fine:min-h-8">
              <span class="truncate">{{ child.title || t('fork.untitledChild') }}</span>
            </NuxtLink>
          </li>
        </ul>
      </div>
    </nav>
    </div>
    <Alert v-if="error" variant="destructive" role="alert" class="my-2"><AlertDescription>{{ error }}</AlertDescription><Button class="min-h-11" variant="ghost" :disabled="saving" @click="load">{{ t('strandDetail.retry') }}</Button><Button v-if="strand" class="min-h-11" variant="ghost" @click="error = ''">{{ t('strandDetail.dismiss') }}</Button></Alert>
    <div v-show="detailsOpen" data-testid="strand-details-settings" class="pb-2">
    <template v-if="strand">
      <!-- One compact status row: context, Eco, persona/mode, model. Long names
           truncate visually; native labels and the existing pickers remain accessible. -->
      <section class="mt-2 flex min-w-0 flex-nowrap items-center gap-1 text-sm" data-testid="strand-status-row" :aria-label="t('strandDetail.identity')">
        <slot name="status" />
        <EcoModeSwitch compact :strand-id="strandId" :disabled="loading || saving" :model-key="effectiveModelKey" />
        <p :id="`identity-hint-${strandId}`" class="sr-only">{{ t('strandDetail.identityHint') }}</p>
        <div class="flex min-w-[5.75rem] flex-1 items-center gap-1" data-testid="strand-identity">
          <label class="min-w-11 flex-1 overflow-hidden" :title="t('strandDetail.identityHint')"><span class="sr-only">{{ t('strandDetail.persona') }}</span>
            <select data-testid="strand-persona-select" :aria-describedby="`identity-hint-${strandId}`" :value="strand.agentId" :disabled="saving || turnActive" class="min-h-11 w-full min-w-0 rounded-md border border-input bg-background px-1" @change="changeIdentity($event, 'agentId')">
              <option v-if="!personas.some(p => p.id === strand!.agentId)" :value="strand.agentId">{{ strand.agentId }}</option>
              <option v-for="p in personas.filter(p => !p.archived || p.id === strand!.agentId)" :key="p.id" :value="p.id">{{ p.displayName }}</option>
            </select>
          </label>
          <label class="min-w-11 flex-1 overflow-hidden" :title="t('strandDetail.identityHint')"><span class="sr-only">{{ t('strandDetail.workingMode') }}</span>
            <select data-testid="strand-mode-select" :aria-describedby="`identity-hint-${strandId}`" :value="strand.workingMode || 'main'" :disabled="saving || turnActive" class="min-h-11 w-full min-w-0 rounded-md border border-input bg-background px-1" @change="changeIdentity($event, 'workingMode')">
              <option value="main">{{ t('strandDetail.modeMain') }}</option><option value="auto">{{ t('strandDetail.modeAuto') }}</option>
            </select>
          </label>
        </div>
        <Button data-testid="strand-model-select" class="min-h-11 min-w-11 max-w-[35%] flex-1 overflow-hidden px-1" variant="ghost" :disabled="saving" :title="`${t('strandDetail.model')}: ${displayedModel?.modelId || t('strandDetail.defaultModel')}`" @click="openModels"><span class="block truncate">{{ displayedModel?.modelId || t('strandDetail.defaultModel') }}</span><span class="sr-only">{{ t('strandDetail.model') }}</span></Button>
      </section>
      <div class="mt-1 flex flex-wrap items-center gap-2 text-xs [overflow-wrap:anywhere]">
        <span class="rounded-md bg-muted px-2 py-1">{{ projectName || t('strandDetail.noProject') }}</span>
        <span v-for="tag in strand.tags" :key="tag" class="rounded-md border border-border px-2 py-1">#{{ tag }}</span>
        <Button class="min-h-11" variant="outline" :disabled="saving" :aria-expanded="editing" @click="editing ? editing = false : edit()">{{ t('strandDetail.edit') }}</Button>
        <Button v-if="personaError" variant="ghost" class="min-h-11" @click="loadPersonas">{{ t('strandDetail.retry') }}</Button>
        <span v-if="modelDiffers" role="status" class="rounded-md bg-muted px-2 py-1 text-muted-foreground [overflow-wrap:anywhere]">{{ t('strandDetail.answeringWith', { model: runningModel!.modelId, next: strand.effectiveModel?.modelId || t('strandDetail.defaultModel') }) }}</span>
        <Button v-if="strand.pinnedModel" class="min-h-11" variant="ghost" :disabled="saving" @click="chooseModel(null)">{{ t('strandDetail.resetModel') }}</Button>
        <Button class="min-h-11" variant="ghost" :disabled="saving" :aria-pressed="strand.pinned" @click="mutate(() => api.patch(strandId, { pinned: !strand!.pinned }))">{{ t(strand.pinned ? 'strandDetail.unpin' : 'strandDetail.pin') }}</Button>
      </div>
      <section v-if="strand.projectSuggestion && !strand.projectId" class="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-border p-2" :aria-label="t('strandDetail.suggestion')">
        <p class="text-sm">{{ t('strandDetail.suggestProject', { project: strand.projectSuggestion.projectName || strand.projectSuggestion.projectId }) }} <span class="text-muted-foreground">{{ strand.projectSuggestion.reason }}</span></p>
        <Button class="min-h-11" variant="outline" :disabled="saving" @click="mutate(() => api.suggestion(strandId, 'accept'))">{{ t('strandDetail.accept') }}</Button>
        <Button class="min-h-11" variant="ghost" :disabled="saving" @click="mutate(() => api.suggestion(strandId, 'dismiss'))">{{ t('strandDetail.dismiss') }}</Button>
      </section>
      <form v-if="editing" class="my-3 grid gap-3 rounded-lg border border-border p-3" data-testid="strand-edit-form" @submit.prevent="save" @keydown.esc="cancelEdit">
        <label class="grid gap-1 text-sm">{{ t('strandDetail.title') }}<input ref="titleInput" v-model="title" maxlength="200" :disabled="saving" class="min-h-11 min-w-0 w-full rounded-md border border-input bg-background px-3 focus-visible:outline-ring" /></label>
        <label class="grid gap-1 text-sm">{{ t('strandDetail.project') }}<select v-model="projectId" :disabled="saving || projectsError" class="min-h-11 min-w-0 w-full rounded-md border border-input bg-background px-3"><option value="">{{ t('strandDetail.noProject') }}</option><option v-if="strand.projectId && !projects.some(p => p.id === strand!.projectId)" :value="strand.projectId">{{ projectName }}</option><option v-for="project in projects" :key="project.id" :value="project.id">{{ project.name }}</option></select></label>
        <div v-if="projectsError" role="alert" class="text-sm">{{ t('strandDetail.projectsError') }} <Button class="min-h-11" variant="outline" type="button" @click="loadProjects">{{ t('strandDetail.retry') }}</Button></div>
        <label class="grid gap-1 text-sm">{{ t('strandDetail.tags') }}<input v-model="tags" :disabled="saving" class="min-h-11 min-w-0 w-full rounded-md border border-input bg-background px-3 focus-visible:outline-ring" /></label>
        <div class="flex gap-2"><Button class="min-h-11" type="submit" :disabled="saving">{{ t('common.save') }}</Button><Button class="min-h-11" variant="outline" type="button" :disabled="saving" @click="editing = false">{{ t('common.cancel') }}</Button></div>
      </form>
      <details ref="actionsDetails" class="mt-2"><summary class="flex min-h-11 cursor-pointer items-center text-sm font-medium focus-visible:outline-ring">{{ t('strandDetail.actions') }}</summary><StrandActions :key="strandId" :strand-id="strandId" :archived="strand.archived" :disabled="saving || loading" offer-command @command-run="openActions" @changed="load" @update:archived="update({ archived: $event })" @deleted="emit('deleted', $event)" /></details>
    </template>
    </div>
    <ModelPickerDialog :open="modelOpen" :models="models" :pinned="strand?.pinnedModel ?? null" :loading="modelLoading" :error="modelError" :saving="saving" @close="!saving && (modelOpen = false)" @retry="loadModels" @select="chooseModel" />
  </header>
</template>

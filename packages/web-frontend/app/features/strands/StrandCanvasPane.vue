<script setup lang="ts">
/**
 * The canvas of an open strand as a full view (not a split): it takes the
 * place of the history including the composer. Which document is shown comes
 * from the shared canvas state, so a canvas link in the history opens exactly
 * the view and revision it points at. The document itself is `ChatArtifact`,
 * unchanged (one sandboxed renderer, see StrandCanvas.vue).
 *
 * The pane does not own "what runs": the strand head keeps the running hint,
 * and `attention` raises a question or error from the hidden history here, so
 * nothing that needs the reader disappears behind the canvas.
 */
import { computed } from 'vue'
import ChatArtifact from '~/components/ChatArtifact.vue'
import { useStrandCanvas } from '~/composables/useStrandCanvas'
import type { StrandAttention } from '~/utils/strandAttention'

const props = defineProps<{ strandId: string | null; attention: StrandAttention }>()
const emit = defineEmits<{ back: [] }>()

const canvas = useStrandCanvas(() => props.strandId)
const { views, openViewKey, openRevision, unseen } = canvas

const activeView = computed(() => views.value.find(view => view.viewKey === openViewKey.value) ?? null)
const activeRevision = computed(() => {
  const view = activeView.value
  if (!view) return null
  return view.revisions.find(entry => entry.revision === openRevision.value) ?? view.revisions[view.revisions.length - 1] ?? null
})
const activeArtifactId = computed(() => activeRevision.value?.artifactId ?? null)
const { locale } = useI18n()
function stamp(iso: string | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(locale.value, { dateStyle: 'short', timeStyle: 'short' })
}
</script>

<template>
  <section id="strand-panel-canvas" role="tabpanel" aria-labelledby="strand-tab-canvas" data-testid="strand-canvas-pane" class="flex h-full min-h-0 min-w-0 flex-col bg-background">
    <!-- What waits in the history stays visible while the canvas covers it. -->
    <div v-if="attention" role="status" data-testid="strand-canvas-attention" :data-kind="attention"
      class="flex min-h-11 shrink-0 items-center gap-2 border-b border-border px-3 text-sm md:px-4"
      :class="attention === 'running' ? 'bg-muted text-muted-foreground' : attention === 'error' ? 'bg-destructive/10 text-foreground' : 'bg-primary-subtle text-foreground'">
      <AppIcon :name="attention === 'running' ? 'loader' : attention === 'error' ? 'warning' : 'info'" size="sm" :class="attention === 'running' ? 'animate-spin' : attention === 'error' ? 'text-destructive' : 'text-primary'" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate">{{ $t(attention === 'question' ? 'strandView.attentionQuestion' : attention === 'error' ? 'strandView.attentionError' : 'strandView.attentionRunning') }}</span>
      <button v-if="attention !== 'running'" type="button" data-testid="strand-canvas-attention-open" class="inline-flex min-h-11 shrink-0 items-center rounded-md px-2 font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" @click="emit('back')">{{ $t('strandView.showInHistory') }}</button>
    </div>

    <div v-if="views.length === 0" class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center" data-testid="strand-canvas-empty">
      <AppIcon name="file" class="h-8 w-8 text-muted-foreground" aria-hidden="true" />
      <p class="text-sm text-muted-foreground">{{ $t('strandView.canvasEmpty') }}</p>
      <Button class="min-h-11 gap-2" variant="outline" @click="emit('back')"><AppIcon name="arrowLeft" size="sm" />{{ $t('strandView.backToHistory') }}</Button>
    </div>

    <template v-else>
      <!-- Document bar: which document, which revision. More than one document: a labelled list. -->
      <div class="flex min-h-11 shrink-0 items-center gap-2 border-b border-border px-2 md:px-4">
        <nav v-if="views.length > 1" class="flex min-w-0 flex-1 gap-1 overflow-x-auto py-1" :aria-label="$t('strandView.documents')" data-testid="strand-canvas-documents">
          <button v-for="view in views" :key="view.viewKey" type="button" :data-view-key="view.viewKey"
            class="inline-flex min-h-11 max-w-[16rem] shrink-0 items-center gap-2 rounded-md px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            :class="view.viewKey === openViewKey ? 'bg-accent font-medium text-foreground selected-marker-bottom' : 'text-muted-foreground hover:bg-accent hover:text-foreground'"
            :aria-current="view.viewKey === openViewKey ? 'true' : undefined" @click="canvas.open(view.viewKey)">
            <span v-if="unseen.includes(view.viewKey)" class="h-2 w-2 shrink-0 rounded-full bg-primary"><span class="sr-only">{{ $t('canvas.unseen') }}</span></span>
            <span class="truncate">{{ view.title }}</span>
          </button>
        </nav>
        <h2 v-else class="min-w-0 flex-1 truncate text-sm font-medium" data-testid="strand-canvas-title">{{ activeView?.title }}</h2>
        <time v-if="activeRevision" class="hidden shrink-0 text-xs tabular-nums text-muted-foreground md:inline" data-testid="strand-canvas-updated" :datetime="activeRevision.createdAt">{{ stamp(activeRevision.createdAt) }}</time>
      </div>
      <h2 v-if="views.length > 1" class="sr-only">{{ activeView?.title }}</h2>
      <div class="min-h-0 flex-1 overflow-auto" data-testid="strand-canvas-document">
        <ChatArtifact v-if="activeArtifactId" :key="activeArtifactId" :artifact-id="activeArtifactId" :title="activeView?.title" :strand-id="strandId"
          :view-key="activeView?.viewKey" :revision="openRevision" :latest-revision="activeView?.latestRevision" />
      </div>
    </template>
  </section>
</template>

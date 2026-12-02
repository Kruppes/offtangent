<script setup lang="ts">
/**
 * The two equal views of an open strand: its history (conversation plus
 * composer) and its canvas (the documents the strand wrote). Labelled tabs
 * right at the title, so the canvas is found without hunting for a rail.
 * Arrow keys move between the tabs (WAI-ARIA tabs pattern, automatic
 * activation); Tab leaves the tab list.
 */
import { ref } from 'vue'

export type StrandViewMode = 'history' | 'canvas'

const props = defineProps<{ mode: StrandViewMode; canvasCount: number; unseen: boolean; attention?: boolean }>()
const emit = defineEmits<{ select: [mode: StrandViewMode] }>()

const MODES: StrandViewMode[] = ['history', 'canvas']
const tabEls = ref<HTMLButtonElement[]>([])

function onKey(event: KeyboardEvent) {
  const index = MODES.indexOf(props.mode)
  let next = index
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % MODES.length
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index + MODES.length - 1) % MODES.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = MODES.length - 1
  else return
  event.preventDefault()
  emit('select', MODES[next]!)
  tabEls.value[next]?.focus()
}
defineExpose({ focus: (mode: StrandViewMode) => tabEls.value[MODES.indexOf(mode)]?.focus() })
</script>

<template>
  <div role="tablist" data-testid="strand-view-tabs" class="inline-flex items-center gap-1 rounded-lg bg-muted p-1" :aria-label="$t('strandView.modes')" @keydown="onKey">
    <button v-for="(entry, index) in MODES" :id="`strand-tab-${entry}`" :key="entry" :ref="el => { if (el) tabEls[index] = el as HTMLButtonElement }"
      type="button" role="tab" :data-testid="`strand-tab-${entry}`"
      :aria-selected="mode === entry" :aria-controls="`strand-panel-${entry}`" :tabindex="mode === entry ? 0 : -1"
      class="relative inline-flex min-h-11 min-w-[5.5rem] items-center justify-center gap-2 rounded-md px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      :class="mode === entry ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
      @click="emit('select', entry)">
      <AppIcon :name="entry === 'history' ? 'chat' : 'file'" size="sm" aria-hidden="true" />
      <span>{{ $t(`strandView.${entry}`) }}</span>
      <span v-if="entry === 'canvas' && canvasCount > 0" class="rounded bg-background px-1 text-xs tabular-nums text-muted-foreground" data-testid="strand-tab-canvas-count">{{ canvasCount }}</span>
      <span v-if="entry === 'canvas' && unseen && mode !== 'canvas'" class="h-2 w-2 rounded-full bg-primary" data-testid="strand-tab-canvas-unseen" :title="$t('canvas.unseen')"><span class="sr-only">{{ $t('canvas.unseen') }}</span></span>
      <span v-if="entry === 'history' && attention && mode !== 'history'" class="h-2 w-2 rounded-full bg-destructive" data-testid="strand-tab-history-attention" aria-hidden="true" />
    </button>
  </div>
</template>

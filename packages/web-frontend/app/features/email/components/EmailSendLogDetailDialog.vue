<template>
  <Dialog :open="open" @update:open="value => !value && emit('close')">
    <!-- Below sm the dialog is capped to the visible viewport (dvh, not vh: on mobile
         browsers vh is the height without the URL bar) and becomes a column whose middle
         scrolls, so header and decision buttons always stay on screen. Desktop unchanged. -->
    <DialogContent class="max-w-3xl max-sm:flex max-sm:max-h-[calc(100dvh-1rem)] max-sm:flex-col max-sm:p-4">
      <DialogHeader class="max-sm:shrink-0">
        <DialogTitle class="flex items-center gap-2">
          <Badge :variant="statusVariant(entry?.status)">
            {{ entry ? $t(`email.sentLog.status.${entry.status}`) : '' }}
          </Badge>
          <span class="truncate">{{ entry?.subject || $t('email.sentLog.noSubject') }}</span>
        </DialogTitle>
        <DialogDescription>
          {{ entry ? `${entry.accountName} · ${formatDateTime(entry.createdAt)}` : '' }}
        </DialogDescription>
      </DialogHeader>

      <div v-if="entry" class="max-h-[60vh] space-y-4 overflow-y-auto pr-1 text-sm max-sm:max-h-none max-sm:overscroll-contain max-sm:min-h-0 max-sm:flex-1">
        <!-- H4: the send broke off after the handover; the mail may already be out. -->
        <Alert v-if="uncertain" variant="destructive" data-uncertain-delivery>
          <AlertTitle>{{ $t('email.sentLog.uncertain.title') }}</AlertTitle>
          <AlertDescription class="space-y-2">
            <p>{{ $t('email.sentLog.uncertain.body') }}</p>
            <p v-if="entry.outgoingMessageId" class="break-all font-mono text-2xs">
              {{ $t('email.sentLog.uncertain.messageId') }}: {{ entry.outgoingMessageId }}
            </p>
            <label class="flex items-start gap-2 pt-1">
              <input v-model="confirmResend" type="checkbox" class="mt-0.5" data-uncertain-confirm>
              <span>{{ $t('email.sentLog.uncertain.confirm') }}</span>
            </label>
          </AlertDescription>
        </Alert>

        <Alert v-if="entry.errorMessage" variant="destructive">
          <AlertDescription>{{ entry.errorMessage }}</AlertDescription>
        </Alert>

        <div v-if="entry.reason" class="rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
          {{ entry.reason }}
        </div>

        <p v-if="decisionKey" class="measure text-help text-muted-foreground">
          {{ $t(decisionKey, { user: entry.decidedBy }) }}
          <span v-if="entry.decidedAt"> · {{ formatDateTime(entry.decidedAt) }}</span>
        </p>

        <Alert v-if="editError" variant="destructive" data-edit-error>
          <AlertDescription>{{ editError }}</AlertDescription>
        </Alert>

        <!-- Edit mode: only while the mail is held. Saving re-runs the account
             allowlist on the server; nothing is sent until "Approve". -->
        <form v-if="editing && draft" class="grid gap-3" data-edit-form @submit.prevent="save">
          <div v-for="field in (['to', 'cc', 'bcc'] as const)" :key="field" class="grid gap-1">
            <Label :for="`send-log-edit-${field}`">{{ $t(`email.sentLog.${field}`) }}</Label>
            <Input :id="`send-log-edit-${field}`" v-model="draft[field]" :data-edit-field="field" autocomplete="off" />
          </div>
          <p class="text-help text-muted-foreground">{{ $t('email.sentLog.edit.recipientHint') }}</p>
          <div class="grid gap-1">
            <Label for="send-log-edit-subject">{{ $t('email.sentLog.columns.subject') }}</Label>
            <Input id="send-log-edit-subject" v-model="draft.subject" data-edit-field="subject" />
          </div>
          <div class="grid gap-1">
            <Label for="send-log-edit-body">{{ $t('email.sentLog.body') }}</Label>
            <textarea
              id="send-log-edit-body"
              v-model="draft.bodyText"
              rows="10"
              data-edit-field="bodyText"
              class="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <p v-if="entry.bodyHtml" class="text-help text-muted-foreground">{{ $t('email.sentLog.edit.htmlDropped') }}</p>
          </div>
        </form>

        <dl v-else class="grid gap-2">
          <div v-for="field in recipientFields" :key="field.label" class="grid grid-cols-[4rem_1fr] gap-2">
            <dt class="text-xs font-medium uppercase tracking-label text-muted-foreground">{{ field.label }}</dt>
            <dd class="break-all">{{ field.value }}</dd>
          </div>
        </dl>

        <div v-if="entry.attachments.length > 0" data-send-log-attachments>
          <h3 class="mb-2 text-xs font-medium uppercase tracking-label text-muted-foreground">
            {{ $t('email.sentLog.attachments') }}
          </h3>
          <ul class="space-y-2">
            <li
              v-for="(attachment, index) in entry.attachments"
              :key="`${index}-${attachment.filename}`"
              class="rounded-lg border border-border px-3 py-2"
              :class="removed.has(index) ? 'opacity-50' : ''"
              :data-attachment-index="index"
            >
              <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                <AppIcon name="paperclip" class="h-4 w-4 shrink-0 text-muted-foreground" />
                <span class="min-w-0 truncate font-medium" :class="removed.has(index) ? 'text-muted-foreground' : ''">{{ attachment.filename }}</span>
                <span v-if="removed.has(index)" class="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground" data-attachment-removed>
                  <AppIcon name="archive" class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{{ $t('email.sentLog.edit.attachmentRemoved') }}
                </span>
                <span class="text-xs text-muted-foreground">{{ attachmentTypeLabel(attachment) }} · {{ formatBytes(attachment.size) }}</span>
                <code
                  v-if="attachment.sha256"
                  class="rounded bg-muted px-1 text-xs tabular-nums text-muted-foreground"
                  :title="`SHA-256 ${attachment.sha256}`"
                  data-attachment-sha
                >SHA-256 {{ shortHash(attachment.sha256) }}…</code>
                <span class="ml-auto flex shrink-0 items-center gap-1">
                  <a
                    v-if="isViewableAttachment(attachment) && attachmentUrl(index)"
                    :href="attachmentUrl(index)"
                    target="_blank"
                    rel="noopener noreferrer"
                    referrerpolicy="no-referrer"
                    class="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                    data-attachment-open
                  >
                    <AppIcon name="externalLink" :size="14" />{{ $t('email.sentLog.edit.open') }}
                  </a>
                  <Button
                    v-if="editing"
                    type="button"
                    size="sm"
                    variant="outline"
                    :data-attachment-remove="index"
                    @click="toggleRemove(index)"
                  >
                    {{ removed.has(index) ? $t('email.sentLog.edit.keepAttachment') : $t('email.sentLog.edit.removeAttachment') }}
                  </Button>
                </span>
              </div>
              <!-- The shared viewer (PDF preview, image lightbox, download)
                   reads the frozen copy: exactly the bytes that will be sent. -->
              <ChatAttachments
                v-if="hasInlineViewer(index) && !removed.has(index) && links[index]"
                :attachments="[toViewerAttachment(entry.id, index, attachment, links[index])]"
                signed-urls
              />
              <p v-else-if="!isViewableAttachment(attachment)" class="mt-1 text-help text-muted-foreground">
                {{ $t('email.sentLog.edit.notFrozen') }}
              </p>
            </li>
          </ul>
        </div>

        <div v-if="!editing">
          <h3 class="mb-2 text-xs font-medium uppercase tracking-label text-muted-foreground">
            {{ $t('email.sentLog.body') }}
          </h3>
          <pre class="whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 font-sans text-sm">{{ entry.bodyText }}</pre>
        </div>

        <p v-if="(entry.revision ?? 0) > 0" class="text-help text-muted-foreground" data-edit-revision>
          {{ $t('email.sentLog.edit.revision', { count: entry.revision }) }}
        </p>

        <div v-if="entry.bodyHtml && !editing">
          <h3 class="mb-2 text-xs font-medium uppercase tracking-label text-muted-foreground">
            {{ $t('email.sentLog.bodyHtml') }}
          </h3>
          <pre class="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 font-mono text-xs">{{ entry.bodyHtml }}</pre>
        </div>
      </div>

      <DialogFooter class="max-sm:mt-3 max-sm:shrink-0 max-sm:flex-row max-sm:flex-wrap max-sm:justify-end">
        <template v-if="entry?.status === 'pending' && editing">
          <Button variant="outline" :disabled="saving" data-edit-cancel @click="cancelEdit">
            {{ $t('common.cancel') }}
          </Button>
          <Button :disabled="saving" data-edit-save @click="save">
            {{ $t('email.sentLog.edit.save') }}
          </Button>
        </template>
        <template v-else-if="entry?.status === 'pending'">
          <Button variant="outline" :disabled="deciding" data-edit-start @click="startEdit">
            {{ $t('email.sentLog.edit.start') }}
          </Button>
          <Button variant="outline" :disabled="deciding" @click="emit('decide', 'reject')">
            {{ $t('email.sentLog.actions.reject') }}
          </Button>
          <Button :disabled="deciding" @click="emit('decide', 'approve')">
            {{ $t('email.sentLog.actions.approve') }}
          </Button>
        </template>
        <Button
          v-else-if="uncertain"
          variant="destructive"
          :disabled="deciding || !confirmResend"
          data-uncertain-retry
          @click="emit('decide', 'retry', confirmedRetryOptions(entry))"
        >
          {{ $t('email.sentLog.uncertain.retry') }}
        </Button>
        <Button
          v-else-if="entry?.status === 'failed'"
          variant="outline"
          :disabled="deciding"
          @click="emit('decide', 'retry')"
        >
          {{ $t('email.sentLog.actions.retry') }}
        </Button>
        <Button variant="outline" @click="emit('close')">{{ $t('common.close') }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import type { EmailSendLogDecision, EmailSendLogEditInput, EmailSendLogEntry } from '~/api/email'
import { useEmailApi } from '~/api/email'
import ChatAttachments from '~/components/ChatAttachments.vue'
import { attachmentMedia } from '~/utils/attachmentMedia'
import {
  attachmentTypeLabel,
  buildEditInput,
  confirmedRetryOptions,
  decisionLabelKey,
  draftFromEntry,
  formatBytes,
  formatDateTime,
  isViewableAttachment,
  signedAttachmentUrl,
  shortHash,
  statusVariant,
  isUncertainDelivery,
  toViewerAttachment,
  type EmailSendLogDraft,
} from '../sendLogFormat'

const props = defineProps<{
  open: boolean
  entry: EmailSendLogEntry | null
  deciding?: boolean
  /** Saves an edit; resolves with the stored entry or rejects with the server message. */
  saveEdit?: (id: string, input: EmailSendLogEditInput) => Promise<EmailSendLogEntry>
}>()
const emit = defineEmits<{ close: []; decide: [action: EmailSendLogDecision, options?: { confirmUncertain?: boolean; expectedAttemptId?: string | null }] }>()

const { t } = useI18n()
const config = useRuntimeConfig()

const editing = ref(false)

// H4: resending an entry whose delivery is unclear needs a ticked box; it is
// cleared whenever another entry (or a new state of this one) is shown.
const uncertain = computed(() => isUncertainDelivery(props.entry))
const confirmResend = ref(false)
watch(() => [props.entry?.id, props.entry?.status, props.entry?.updatedAt, props.entry?.sendAttemptId, props.open] as const, () => {
  confirmResend.value = false
})
const saving = ref(false)
const editError = ref<string | null>(null)
const draft = ref<EmailSendLogDraft | null>(null)
const removed = computed(() => new Set(editing.value ? draft.value?.removeAttachments ?? [] : []))

// A different entry (or one that left `pending`) ends the edit.
watch(() => [props.entry?.id, props.entry?.status, props.open] as const, ([id, status, open], old) => {
  if (!open || status !== 'pending' || id !== old?.[0]) {
    editing.value = false
    draft.value = null
    editError.value = null
  }
})

function startEdit(): void {
  if (!props.entry) return
  draft.value = draftFromEntry(props.entry)
  editError.value = null
  editing.value = true
}

function cancelEdit(): void {
  editing.value = false
  draft.value = null
  editError.value = null
}

function toggleRemove(index: number): void {
  if (!draft.value) return
  const list = draft.value.removeAttachments
  draft.value.removeAttachments = list.includes(index) ? list.filter(i => i !== index) : [...list, index]
}

async function save(): Promise<void> {
  const entry = props.entry
  if (!entry || !draft.value || !props.saveEdit) return
  const input = buildEditInput(entry, draft.value)
  if (!input) {
    cancelEdit()
    return
  }
  saving.value = true
  editError.value = null
  try {
    await props.saveEdit(entry.id, input)
    cancelEdit()
  } catch (err) {
    editError.value = (err as Error).message
  } finally {
    saving.value = false
  }
}

function hasInlineViewer(index: number): boolean {
  const attachment = props.entry?.attachments[index]
  if (!attachment || !isViewableAttachment(attachment)) return false
  return attachmentMedia(toViewerAttachment(props.entry!.id, index, attachment)) !== 'file'
}

/**
 * Links cannot send an Authorization header, and the access JWT must never go
 * into a URL (M6). Each frozen attachment gets its own five minute link token
 * from the server; the links are renewed while the dialog stays open.
 */
const LINK_REFRESH_MS = 4 * 60_000
const emailApi = useEmailApi()
const links = ref<Record<number, string>>({})
let linkTimer: ReturnType<typeof setInterval> | null = null
let linkGeneration = 0

async function loadLinks(): Promise<void> {
  const entry = props.entry
  const generation = ++linkGeneration
  if (!entry || !props.open) {
    links.value = {}
    return
  }
  const next: Record<number, string> = {}
  await Promise.all(entry.attachments.map(async (attachment, index) => {
    if (!isViewableAttachment(attachment)) return
    try {
      next[index] = (await emailApi.createSendLogAttachmentLink(entry.id, index)).path
    } catch {
      // No link: the row keeps its metadata, the viewer stays hidden.
    }
  }))
  if (generation === linkGeneration) links.value = next
}

function stopLinkTimer(): void {
  if (linkTimer) clearInterval(linkTimer)
  linkTimer = null
}

watch(() => [props.entry?.id, props.entry?.revision, props.entry?.attachments.length, props.open] as const, () => {
  stopLinkTimer()
  links.value = {}
  void loadLinks()
  if (props.open && props.entry) linkTimer = setInterval(() => void loadLinks(), LINK_REFRESH_MS)
}, { immediate: true })

onBeforeUnmount(stopLinkTimer)

function attachmentUrl(index: number): string | undefined {
  const path = links.value[index]
  return path ? signedAttachmentUrl(config.public.apiBase, path) : undefined
}

const decisionKey = computed(() => decisionLabelKey(props.entry))

const recipientFields = computed(() => {
  const entry = props.entry
  if (!entry) return []

  return ([
    ['to', entry.to],
    ['cc', entry.cc],
    ['bcc', entry.bcc],
  ] as const)
    .filter(([, list]) => list.length > 0)
    .map(([key, list]) => ({ label: t(`email.sentLog.${key}`), value: list.join(', ') }))
})
</script>

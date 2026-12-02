/**
 * Dry run "first boot" of the scheduler catch-up (plan scheduler-catchup,
 * review 1 extra task). NOT product code. Reads a JSON export of
 * `scheduled_tasks` (id, name, schedule, enabled, timestamps — no prompts)
 * and prints, per enabled cronjob, what the branch's decision logic would do
 * at an assumed boot time. Starts nothing, writes nothing.
 *
 *   python3 export (read-only, mode=ro) → /tmp/x.json
 *   TZ=Europe/Berlin npx tsx scripts/catchup-dryrun.ts /tmp/x.json <exportedAtIso> <bootIso> [downtimeMin]
 *
 * Variant A ("as is"): the DB state at export time, process down from the
 * export until the boot. Variant B ("deploy"): the old image keeps running
 * until boot − downtime and fires every slot in (export, boot − downtime]
 * on time; only the deploy gap is open at boot.
 */
import fs from 'node:fs'
import { evaluateMissedSlot, findMissedSlots, catchupReference, formatLocalShort } from '../packages/core/src/cron-catchup.js'
import type { ScheduledTask } from '../packages/core/src/scheduled-task-store.js'

interface Row { id: string; name: string; schedule: string; enabled: number; catchup_window_minutes: number | null; last_slot_at: string | null; last_run_at: string | null; created_at: string }

const [file, exportedAtIso, bootIso, downtimeArg] = process.argv.slice(2)
const rows = JSON.parse(fs.readFileSync(file, 'utf8')) as Row[]
const exportedAt = new Date(exportedAtIso).getTime()
const boot = new Date(bootIso).getTime()
const downtimeMs = Number(downtimeArg ?? 10) * 60_000

function toTask(r: Row, lastRunAt: string | null): ScheduledTask {
  return {
    id: r.id, name: r.name, schedule: r.schedule, enabled: !!r.enabled,
    catchupWindowMinutes: r.catchup_window_minutes, lastSlotAt: r.last_slot_at,
    lastRunAt, createdAt: r.created_at,
  } as unknown as ScheduledTask
}

const label = { run: 'nachholen', missed: 'ausgefallen melden', superseded: 'überholt', none: 'nichts' } as const
for (const variant of ['A', 'B'] as const) {
  const counts = { run: 0, missed: 0, superseded: 0, none: 0 }
  const lines: string[] = []
  for (const r of rows.filter(x => x.enabled)) {
    let lastRunAt = r.last_run_at
    if (variant === 'B') {
      const ref = catchupReference(toTask(r, r.last_run_at)) ?? exportedAt
      const ran = findMissedSlots(r.schedule, Math.max(ref, exportedAt), boot - downtimeMs)
      if (ran) lastRunAt = ran.latest.toISOString()
    }
    const d = evaluateMissedSlot(toTask(r, lastRunAt), boot)
    counts[d.action]++
    if (d.action === 'none') continue
    const extra = d.action === 'superseded' ? ` → regulär ${formatLocalShort(d.nextSlot)}`
      : d.action === 'run' || d.action === 'missed' ? (d.olderMissed ? ` (+${d.olderMissed} ältere)` : '') : ''
    lines.push(`  ${label[d.action].padEnd(18)} ${formatLocalShort(d.slot).padEnd(14)} ${r.name}${extra}`)
  }
  console.log(`== Boot ${formatLocalShort(new Date(boot))}, Variante ${variant}: nachholen ${counts.run} / ausgefallen ${counts.missed} / überholt ${counts.superseded} / nichts ${counts.none}`)
  for (const l of lines.sort()) console.log(l)
}

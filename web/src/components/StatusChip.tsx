import { STATE_LABEL, type EquipmentStatus } from '../api.js';
import { stateHelp } from '../help.js';
import { Help } from './Help.js';

/** The item's state as a chip, with hover help in plain words (the item's own hours where known). */
export function StatusChip({ status, hours }: { status?: EquipmentStatus; hours?: { dirty?: number | null; clean?: number | null } }) {
  if (!status) return null;
  const [label, cls] = STATE_LABEL[status.state] ?? [status.state, 'chip-warn'];
  return <Help text={stateHelp(status.state, hours ?? holdHours(status))}><span className={`chip ${cls}`}>{label}</span></Help>;
}

/** The allowed hours the status knows: the running cleaning deadline's. */
export function holdHours(s: Pick<EquipmentStatus, 'deadline'>): { dirty?: number; clean?: number } {
  const d = s.deadline;
  if (!d) return {};
  return d.kind === 'dirty_hold' ? { dirty: d.hours } : d.kind === 'clean_hold' ? { clean: d.hours } : {};
}

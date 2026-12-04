import type { z } from 'zod';
import { ENTRY_FIELD_LABEL } from './labels.js';

// LB-2, LB-9, LB-10 (fix round 4 Dec 2026): a refused request is told in plain words by the field's label on the form,
// never as the raw rule ("nextDue: Invalid string: must match pattern …"). One helper for every route of the Logbook.

const EXTRA_LABEL: Record<string, string> = {
  activityStart: 'Start', activityEnd: 'End', lateReason: 'Reason for the late entry', reason: 'Reason', productId: 'Product', batch: 'Batch',
  proof: 'Password', signature: 'Signature', contentHash: 'Record', from: 'From', until: 'Until', title: 'Title', equipmentId: 'Item',
  assignedTo: 'Assigned to', timeMinutes: 'Time spent', details: 'Details', voiceNotes: 'Voice note', voiceSignature: 'Voice note signature',
  fromDay: 'From', toDay: 'To', name: 'Name', partNumber: 'Part number', quantity: 'Quantity', lotSerial: 'Lot / serial',
};

const SIGN_AGAIN = 'Sign again: confirm your password in the sign window.';

/** A field key in words: its form label, else the key split into words ("serviceReportRef" → "Service report ref"). */
export function fieldLabel(key: string, labels: Record<string, string> = {}): string {
  return labels[key] ?? ENTRY_FIELD_LABEL[key] ?? EXTRA_LABEL[key] ?? key.replace(/([a-z])([A-Z])/g, (_m, a: string, b: string) => `${a} ${b.toLowerCase()}`).replace(/^\w/, (c) => c.toUpperCase());
}

function valueAt(raw: unknown, path: readonly PropertyKey[]): unknown {
  let v: unknown = raw;
  for (const p of path) {
    if (v === null || typeof v !== 'object') return undefined;
    v = (v as Record<PropertyKey, unknown>)[p];
  }
  return v;
}

/** Zod issues in plain words: "Fill Next due.", "Next due: give a real date.", "Fill Parts used, line 2, Quantity." */
export function plainIssues(issues: readonly z.ZodIssue[] = [], raw: unknown = undefined, labels: Record<string, string> = {}): string[] {
  if (!issues.length) return ['Some information is missing or not valid.'];
  return [...new Set(issues.map((i) => {
    const path = i.path.filter((p) => typeof p === 'string' || typeof p === 'number');
    const keys = path.filter((p): p is string => typeof p === 'string');
    const top = keys[0];
    if (!top) return 'Some information is missing or not valid.';
    if (top === 'proof' || top === 'signature' || top === 'voiceSignature' || top === 'contentHash') return SIGN_AGAIN;
    const leaf = keys.at(-1)!;
    const line = path.find((p) => typeof p === 'number');
    const label = keys.length > 1 && typeof line === 'number' ? `${fieldLabel(top, labels)}, line ${line + 1}, ${fieldLabel(leaf, labels)}` : fieldLabel(leaf, labels);
    const v = valueAt(raw, path);
    const empty = v === undefined || v === null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
    if (empty) return `Fill ${label}.`;
    if (i.code === 'too_big') return `${label}: too long or too large.`;
    if (/(At|Start|End|Day|Due)$|^(from|until|nextDue|activityStart|activityEnd)$/.test(leaf)) return `${label}: give a real date${/(Day|Due)$/.test(leaf) ? '' : ' and time'}.`;
    return `${label}: not valid.`;
  }))];
}

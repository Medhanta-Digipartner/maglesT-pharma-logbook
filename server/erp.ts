import type { Sql } from './db.js';
import { isCut } from './batches.js';
import { ConnectionOff } from './master.js';

// D-108 (pull, don't type): the ERP Connector publishes the ERP's maintenance orders in report.erp_pm_order_v1. With its
// link on (ERP_DATABASE_URL) the Logbook shows a machine's open ERP orders on its Work orders tab, matched on the item's
// ERP equipment number (master data's erp_code), and an engineer raises the work order from one with everything pulled
// from the ERP (source_ref 'erp:<order>', one work order per ERP order). Only the plant's own ERP (system 'erp'): the
// view's other rows are sample data of an SAP sandbox. The Connector sends the work order's completion back to the ERP
// from work_order_v1 (erp_order). Nothing is written to the ERP from here. Link off: nothing shown.

export interface ErpPmOrder {
  orderNumber: string;
  orderType: string;
  equipmentNumber: string;
  description: string;
  plannedStart: string | null;   // YYYY-MM-DD
  plannedEnd: string | null;     // YYYY-MM-DD
  priority: string | null;
  status: string;
  notificationNumber: string | null;
  maintenancePlan: string | null;
  activityType: string | null;
  systemLabel: string;
  simulated: boolean;
}
export interface Erp {
  /** The open maintenance orders of these ERP equipment numbers, earliest planned first. */
  openFor(equipmentNumbers: string[]): Promise<ErpPmOrder[]>;
  /** One order (any status), or undefined. */
  one(orderNumber: string): Promise<ErpPmOrder | undefined>;
}

export const ERP_OFF = 'Connection to the ERP is off: its maintenance orders are not shown. Try again later or ask your administrator.';
export class ErpOff extends ConnectionOff {
  constructor() { super(); this.message = ERP_OFF; }
}

/** An ERP equipment number as compared: trimmed, upper case, without SAP's leading zeros ("000000010000104" = "10000104"). */
export const erpNumber = (v: string | null | undefined) => (v ?? '').trim().toUpperCase().replace(/^0+(?=.)/, '');
/** Closed in the ERP: technically complete (TECO), closed (CLSD), marked for deletion (DLFL), or the same in words. */
export const erpOrderOpen = (status: string) => !/^(teco|clsd|dlfl|completed|closed|deleted|technically completed)$/i.test(status.trim());
/** An ERP order number as the Logbook keeps it (source_ref check: letters, digits, _ and -). */
export const erpOrderRef = (order: string) => (/^[0-9A-Za-z_-]{1,40}$/.test(order) ? `erp:${order}` : null);
/** SAP's order types: PM02 is preventive; the rest (corrective, refurbishment, inspection, ...) are "other" here. A
 * breakdown is never raised from the ERP: a breakdown is the Logbook's own entry (and goes to the ERP as a notification). */
export const erpKind = (o: Pick<ErpPmOrder, 'orderType' | 'maintenancePlan'>) => (o.orderType.toUpperCase() === 'PM02' || o.maintenancePlan ? 'preventive' : 'other');

const day = (v: unknown) => (v === null || v === undefined ? null : String(v));
const text = (v: unknown) => (v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim());

export function sqlErp(q: Sql, schema = 'report'): Erp {
  const view = q(`${schema}.erp_pm_order_v1`);
  const read = async <T>(f: () => Promise<T>) => { try { return await f(); } catch (e) { if (isCut(e)) throw new ErpOff(); throw e; } };
  const cols = q`order_number, order_type, equipment_number, description, planned_start::text, planned_end::text, priority, status,
    notification_number, maintenance_plan, activity_type, system_label, simulated`;
  const map = (r: Record<string, unknown>): ErpPmOrder => ({
    orderNumber: String(r.order_number), orderType: String(r.order_type ?? ''), equipmentNumber: String(r.equipment_number ?? ''),
    description: String(r.description ?? ''), plannedStart: day(r.planned_start), plannedEnd: day(r.planned_end), priority: text(r.priority),
    status: String(r.status ?? ''), notificationNumber: text(r.notification_number), maintenancePlan: text(r.maintenance_plan),
    activityType: text(r.activity_type), systemLabel: String(r.system_label ?? 'ERP'), simulated: r.simulated === true,
  });
  // The plant's own ERP only (system 'erp'), never the SAP sandbox's sample rows.
  return {
    openFor: (numbers) => read(async () => {
      const want = [...new Set(numbers.map(erpNumber).filter(Boolean))];
      if (!want.length) return [];
      const rows = await q<Record<string, unknown>[]>`
        select ${cols} from ${view}
        where system = 'erp' and upper(regexp_replace(trim(equipment_number), '^0+(?=.)', '')) = any(${want}::text[])
        order by planned_start nulls last, order_number limit 200`;
      return rows.map(map).filter((o) => erpOrderOpen(o.status));
    }),
    one: (order) => read(async () => {
      const [r] = await q<Record<string, unknown>[]>`select ${cols} from ${view} where system = 'erp' and order_number = ${order} limit 1`;
      return r ? map(r) : undefined;
    }),
  };
}

/** What the raised work order says is to be done (pulled from the ERP). */
export function erpDescription(o: ErpPmOrder): string {
  const planned = o.plannedStart && o.plannedEnd && o.plannedStart !== o.plannedEnd ? `${o.plannedStart} to ${o.plannedEnd}` : o.plannedStart ?? o.plannedEnd;
  return [
    `${o.systemLabel} maintenance order ${o.orderNumber} (type ${o.orderType}${o.activityType ? `, activity ${o.activityType}` : ''}), equipment ${o.equipmentNumber}.`,
    planned ? `Planned in the ERP: ${planned}.` : '',
    o.maintenancePlan ? `Maintenance plan ${o.maintenancePlan}.` : '',
    o.notificationNumber ? `Notification ${o.notificationNumber}.` : '',
  ].filter(Boolean).join('\n');
}

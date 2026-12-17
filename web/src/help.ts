// Hover help (owner 17 Dec 2026): every help text of LEAD in one place, in very simple English for operators.
// Rules: one or two short sentences; say what it is and, where useful, what to do; no jargon (a term that must stay is
// explained). The screens keep their visible words short; these texts add the detail on hover, keyboard focus or tap.

// A number and its unit never break apart (non-breaking space, as on the rest of the screens).
const h = (n: number) => `${Math.round(n * 10) / 10}\u00a0h`;

/** The menu at the top. */
export const NAV_HELP = {
  home: 'The plant at a glance: what is due next, how much work was done on time, and the status of every item.',
  exceptions: 'Every missed limit, for example a cleaning done too late. Each one is closed here with a reason, or sent to DIVE.',
  equipment: 'All machines, instruments and rooms. Open one to see its status and to make entries.',
  breakdowns: 'Every breakdown with how long the machine was down, why it broke and how it was repaired.',
  workorders: 'Jobs for engineering: repairs, planned maintenance and calibration. Shows who does what, and by when.',
  machinedata: 'Connect machines and choose which values to collect for predictive maintenance.',
  masterdata: 'The items, products and rooms the Logbook works with. They come from master data, shared by all products.',
  settings: 'Which fields each logbook asks for and who must check the entries. A change needs a second person to approve it.',
  scan: 'Scan the item\'s QR label, or type its ID and press Enter, to open its logbook.',
} as const;

/** The three tiles at the top of Logbook analytics. */
export const KPI_HELP = {
  compliance: 'How much scheduled work (cleaning, maintenance, calibration, requalification) was done before its deadline and checked. Aim for 95% or more.',
  review: 'Work waiting for you: entries to verify, breakdowns to release, missed limits to decide. Select it to see the list.',
  abnormal: 'Problems found in batch records and live machine data, such as a reading out of limits or a failed check. Select a row to see what to do.',
} as const;

/** The Dues section of Logbook analytics. */
export const DUES_HELP = {
  section: 'Work that is due soon or already late, for every item. Select an item to open it.',
  cleaning: 'Items that must be cleaned soon, or whose clean status is about to run out.',
  pm: 'Preventive maintenance (planned servicing of a machine) that is due soon or late.',
  cal: 'Instruments and machines that need calibration soon, or are late. Calibration checks that a reading is correct.',
  rq: 'Items that must be requalified soon, or are late. Requalification is a planned test that the item still works as approved.',
  late: 'The deadline has passed. Do this first, and record why it was late.',
  soon: (share: number) => `More than ${share}% of the allowed time has passed. Plan it now, so it does not become late.`,
  bar: (share: number) => `An item shows in Dues once ${share}% of its allowed time has passed (amber). After 100% it is late (red).`,
  chip: {
    all: 'Show the dues of every item.',
    equipment: 'Show the dues of machines only.',
    instrument: 'Show the dues of instruments only, such as balances and pH meters.',
    area: 'Show the dues of rooms only.',
    system: 'Show the dues of engineering systems only, such as water or air handling systems.',
  } as Record<string, string>,
} as const;

/** The on-time card. */
export const ONTIME_HELP = {
  section: 'Out of all the scheduled work that fell due, how much was done before its deadline and checked.',
  gauge: 'The share of scheduled work done on time. Green is 95% or more, amber 85 to 94%, red below 85%.',
  onTime: 'Activities done before their deadline, and verified where a check is needed.',
  total: 'All scheduled activities whose deadline fell in this period.',
  result: 'On time divided by all that fell due, times 100.',
  missed: 'Activities done after their deadline, or not done yet. Each one is a missed limit in the Exception register.',
  kind: {
    cleaning: 'Cleanings done within their allowed time after use, or on their schedule.',
    pm: 'Preventive maintenance done by its due date.',
    calibration: 'Calibrations done by their due date.',
    requalification: 'Requalifications done by their due date.',
  },
} as const;

/** Status of the plant: the ring, its four tiles and the filter chips. */
export const PLANT_HELP = {
  section: 'Every active item now, sorted into four groups. Select a part of the ring or a tile to see which items are in it.',
  ring: 'The number in the middle is the share of items ready to use now. Each colour is one group; select it to see the items.',
  tiles: {
    cleaning: 'Items whose state depends on cleaning: clean and ready, needs cleaning, cleaning due or late.',
    lifecycle: 'Items with a breakdown, or with maintenance, calibration or requalification due or late.',
    change_over: 'Items being changed from one product or batch to the next.',
    in_use: 'Items in use now for a batch or an analysis, or under repair.',
  },
  scopes: {
    all: 'Show every item.',
    equipment: 'Show machines only.',
    system: 'Show engineering systems only, such as water or air handling systems.',
    instrument: 'Show instruments only, such as balances and pH meters.',
    operation: 'Show rooms that are cleaned after each use.',
    frequency: 'Show rooms that are cleaned on a fixed schedule, for example every 24 h.',
  },
} as const;

/** Status words of an item (display only: the stored state names do not change). `hours`: the item's allowed hours. */
export function stateHelp(state: string, hours?: { dirty?: number | null; clean?: number | null }): string {
  const dirty = hours?.dirty, clean = hours?.clean;
  switch (state) {
    case 'dirty': return `This item was used and must be cleaned before the next use${dirty ? `, within ${h(dirty)} after the use ended` : ''}.`;
    case 'dirty_expired': return `This item was used and not cleaned within ${dirty ? h(dirty) : 'the allowed time'}${dirty ? ', the allowed time' : ''}. Clean it and record why it was late.`;
    case 'clean_expired': return `It was cleaned but not used within ${clean ? h(clean) : 'the allowed time'}, so it no longer counts as clean. Clean it again before use.`;
    case 'clean': return `Cleaned, checked and ready to use${clean ? `. It stays clean for ${h(clean)} after cleaning` : ''}.`;
    case 'available': return 'Ready to use. Nothing is due.';
    case 'in_use': return 'Being used now for a batch or an analysis. End the use when the work is done.';
    case 'in_change_over': return 'Being changed over from one product or batch to the next. End the change over when it is done.';
    case 'out_of_service': return 'Broken down: do not use it. It can be used again once the repair is verified and released.';
    case 'cleaning_due': return 'Its scheduled cleaning is late. Clean it now and record why it was late.';
    case 'sterile_expired': return 'Its sterile status ran out (for example after the allowed time). Sterilise it again before use.';
    case 'pm_overdue': return 'Its preventive maintenance is late. Do not use it until engineering has done the maintenance.';
    case 'calibration_overdue': return 'Its calibration is late, so its readings cannot be trusted. Do not use it until it is calibrated.';
    case 'calibration_failed': return 'It failed its last calibration: its readings are wrong. Do not use it until it is repaired and calibrated.';
    case 'not_calibrated': return 'It has no valid calibration yet. Do not use it until it is calibrated.';
    case 'requalification_overdue': return 'Its requalification is late. Do not use it until it is requalified.';
    case 'requalification_needed': return 'A change or repair means it must be requalified before use.';
    case 'not_qualified': return 'It is not qualified for use yet. Do not use it until Qualification approves it.';
    case 'retired': return 'No longer active in master data. Nothing is due and no new entries are taken.';
    default: return '';
  }
}

/** The machine page. */
export const MACHINE_HELP = {
  hero: 'The item\'s status now. The lines under it say why, and until when.',
  card: {
    cleaning: 'Is the item clean, and how long until the next cleaning is due? The bar fills as the allowed time is used.',
    pm: 'Preventive maintenance: planned servicing on a schedule. The bar fills as the next due date comes closer.',
    requalification: 'Requalification: a planned test that the item still works as approved. The bar fills as the due date comes closer.',
    breakdowns: 'Breakdowns of this item this year, and the last one. A breakdown stays open until the repair is released.',
    calibration: 'Calibration checks that the item reads correctly. The bar fills as the next due date comes closer.',
  } as Record<string, string>,
  pill: {
    OK: 'All good: nothing is due yet.',
    'Due soon': 'More than 85% of the allowed time has passed. Plan it now.',
    Overdue: 'The due date has passed. Do it now and record why it was late.',
    'Not OK': 'This stops the item from being used. The line below says why.',
    'Not needed': 'This item has no schedule for this activity.',
    'No record': 'A schedule is set, but nothing has been recorded yet.',
    'Needs cleaning': 'Used and not cleaned yet. Clean it before the next use.',
    'In use': 'In use now. Clean it after the use, if cleaning applies.',
    Retired: 'Not active: nothing is due.',
    Open: 'A breakdown is open: the item must not be used until it is repaired and released.',
    'None open': 'No breakdown is open.',
  } as Record<string, string>,
  pillNotReleased: 'Repaired breakdowns still waiting for QA to release the item back to use.',
  tabs: {
    overview: 'The cleaning cycle, the latest entries and the machine\'s health in short.',
    log: 'Every entry for this item, newest first: who did it, and who checked it.',
    predictive: 'Forecasts from machine data and past breakdowns: what may fail or drift, and what to do before it does.',
    details: 'Cleaning limits, room, last batch, make and model, and the schedules from master data.',
    history: 'The full equipment history card: every use, cleaning, repair, move and review, also from other products.',
    reservations: 'Book the item for a batch or a time, so others know it is planned.',
    workorders: 'Engineering jobs for this item: repairs, planned maintenance and calibration.',
  } as Record<string, string>,
  cycleSection: 'Where the item is in its cleaning cycle now, and how much of the allowed time is left.',
  cycle: {
    clean: 'Clean, checked and released: ready to use.',
    use: 'In use for a batch. After the use it needs cleaning.',
    dirty: 'Used and waiting to be cleaned. Clean it within the allowed time.',
    cleaning: 'Being cleaned. Record the cleaning when it is done.',
    verify: 'Cleaning recorded. A senior person checks the entry and signs it.',
    released: 'Checked and released: the cycle starts again at Clean.',
  } as Record<string, string>,
  dirtyBar: (hours: number) => `After each use the item must be cleaned within ${h(hours)}. The bar shows how much of that time is used now.`,
  cleanBar: (hours: number) => `After cleaning the item stays clean for ${h(hours)}. If it is not used in that time, it must be cleaned again.`,
  machineHealth: 'A short view of predictive maintenance: wear trends from machine data and what to do next.',
  machineHealthPill: 'Good: no warning signs. Watch: a value is moving towards its limit. Act soon: plan the maintenance now.',
  calHealth: 'A short view of predictive calibration: how far the readings drift, and when they may go out of tolerance.',
  calHealthPill: 'Good: readings are steady. Check: they may go out of tolerance before the next calibration. Alert: act now.',
  latest: 'The last few entries for this item. Select "See everything" for the full list.',
  details: 'Cleaning limits, the last batch, the room and the QR label of this item.',
  schedules: 'How often each activity falls due for this item, from master data.',
  predictiveMaintenance: 'Forecasts from machine data, the Logbook\'s breakdown history and the Historian: what may fail, and by when to act.',
  predictiveCalibration: 'How fast the readings drift from the true value, and when they may go outside the allowed tolerance.',
} as const;

/** One recommendation on the Predictive tab. */
export const REC_HELP = {
  what: 'The job to do to prevent the failure, and anything else to check.',
  byWhen: 'Do it by this date to stay ahead of the expected failure.',
  why: 'What the data shows: the trend or the past breakdowns this advice is based on.',
  ifIgnored: 'What is likely to happen if nothing is done.',
  confidence: 'How sure the forecast is. High: lots of clear data. Low: little data, so treat it as an early hint.',
  level: {
    high: 'High confidence: the data clearly shows this trend.',
    medium: 'Medium confidence: the trend is likely, but there is not much data yet.',
    low: 'Low confidence: very little data. Treat it as an early hint and check the machine.',
  } as Record<string, string>,
  priority: {
    urgent: 'Urgent: act now, a failure may be very close.',
    high: 'High priority: plan this soon.',
    medium: 'Medium priority: plan it with the next maintenance.',
    low: 'Low priority: keep an eye on it.',
  } as Record<string, string>,
  source: {
    'LEAD logbook history': 'Based on this machine\'s past breakdowns recorded in the Logbook.',
    'LEAD machine data': 'Based on live values collected from the machine by LEAD.',
    'LEAD calibration': 'Based on this item\'s past calibration results.',
    Historian: 'Based on the Historian, which records the machine\'s live values every minute.',
  } as Record<string, string>,
} as const;

/** The Predictive calibration facts. */
export const CAL_HELP: Record<string, string> = {
  Tolerance: 'How far the reading may be from the true value and still pass.',
  Drift: 'How much the reading moves away from the true value each month, worked out from past calibrations.',
  'Expected error today': 'How far off the reading probably is today, and how much of the tolerance that uses.',
  'Predicted out of tolerance': 'The day the reading may go outside the tolerance if the drift goes on. Red: before the next calibration.',
  'Next calibration due': 'The date the next calibration is due.',
  'Interval now': 'How often the item is calibrated now, from master data.',
};

/** The "What happened" timeline. */
export const TIMELINE_HELP = {
  filter: 'Show only one kind of entry. The number is how many there are.',
  recorded: 'The person who did the work recorded it and signed it.',
  verified: 'A senior person checked the entry and signed it.',
  waiting: 'Waiting for a senior person to check the entry and sign it.',
  released: 'QA released the repaired item back to use.',
  waitingRelease: 'Repaired and checked; waiting for QA to release it back to use.',
  inProgress: 'Started and not finished yet. End it when the work is done.',
  corrected: 'This entry was changed after it was saved. The old versions are kept: select History to see them.',
  late: 'Recorded later than the work was done. The reason is in the details.',
  invalid: 'A signature is no longer valid, for example because the entry changed after it was signed.',
  correct: 'Fix a mistake in this entry. You give a reason; the old version is kept.',
  history: 'See every version of this entry and why it was changed.',
  endUse: 'Finish this use now. The item then needs cleaning, if cleaning applies.',
  verify: 'Check this entry and sign it as correct.',
  details: 'Every field, signature and voice note of this entry.',
} as const;

/** The Exception register. */
export const EXC_HELP = {
  waiting: 'Missed limits still waiting for a decision. Each one must be closed here or sent to DIVE.',
  decided: 'Missed limits decided in the last 90 days, with who decided and why.',
  type: {
    all: 'Show every type.',
    cln: 'Cleanings done too late, or clean status that ran out.',
    pm: 'Preventive maintenance done after its due date.',
    cal: 'Calibrations done after their due date.',
    req: 'Requalifications done after their due date.',
    other: 'Other missed limits.',
  } as Record<string, string>,
  closeHere: 'Close it here with a reason and your e-signature, when it did not affect product quality.',
  sendToDive: 'Open a deviation in DIVE, the deviations app, for an investigation. Use this when product quality may be affected.',
} as const;

/** What a missed limit's label means (the register shows the plain label; the stored one stays). */
export function limitHelp(label: string): string {
  if (/^dirty hold/i.test(label)) return 'The item was used and not cleaned within its allowed time.';
  if (/^clean hold/i.test(label)) return 'The item was cleaned but not used in time, so its clean status ran out before use.';
  if (/scheduled cleaning/i.test(label)) return 'A room\'s scheduled cleaning was not done on time.';
  if (/calibrat/i.test(label)) return 'The calibration was not done by its due date.';
  if (/requalif/i.test(label)) return 'The requalification was not done by its due date.';
  if (/maintenance|\bPM\b/i.test(label)) return 'The preventive maintenance was not done by its due date.';
  return 'This activity ran past its deadline.';
}

/** Breakdowns and Work orders lists. */
export const BREAKDOWN_HELP = {
  head: {
    Machine: 'The machine that broke down, and its room.',
    Occurred: 'When the breakdown happened.',
    'Repaired / QA released': 'When the repair ended, and when QA released the machine back to use.',
    Downtime: 'How long the machine could not be used: from the breakdown to the QA release.',
    'Failure type': 'The kind of failure, such as electrical or mechanical.',
    'What happened': 'What the operator saw.',
    'Root cause': 'Why it broke, found by engineering.',
    'Work done': 'What engineering did to repair it.',
    'Parts used': 'Spare parts used in the repair.',
    'Done by': 'Who did the repair.',
    WO: 'The work order for this repair, if one was raised.',
    Status: 'Where the breakdown is now: repair, check, QA release.',
    Failures: 'How many breakdowns in the period.',
    MTTR: 'Mean time to repair: the average downtime per breakdown. Lower is better.',
    MTBF: 'Mean time between failures: the average running time between breakdowns. Higher is better.',
    Category: 'The kind of failure.',
  } as Record<string, string>,
  status: {
    open: 'The repair is not finished yet. The machine must not be used.',
    awaiting_verification: 'Repaired. A senior person must check the repair entry and sign it.',
    awaiting_release: 'Repaired and checked. QA must release the machine before it is used again.',
    released: 'Repaired and released by QA. The machine can be used.',
  } as Record<string, string>,
} as const;

export const WO_HELP = {
  head: {
    Number: 'The work order number.',
    Item: 'The machine, instrument or room the job is for.',
    Kind: 'The kind of job: breakdown repair, preventive maintenance, calibration or other.',
    Title: 'A short name for the job.',
    Status: 'Where the job is now: open, in progress, done or closed.',
    'Assigned to': 'The person who will do the job.',
    Raised: 'When the job was raised, and by whom.',
    'Target date': 'The date the job should be done by.',
    Closed: 'When the job was closed after checking.',
  } as Record<string, string>,
  status: {
    open: 'Raised and not started yet.',
    in_progress: 'Someone is working on it.',
    done: 'The work is done and waits to be checked and closed.',
    closed: 'Checked and closed. Nothing more to do.',
  } as Record<string, string>,
  overdue: 'The target date has passed and the job is not done.',
} as const;

/** The phone screen (/entries). */
export const ENTRIES_HELP = {
  scan: 'Point the camera at the QR label on the item to open it. No label? Search below instead.',
} as const;

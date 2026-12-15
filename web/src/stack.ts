// Phones (≤ 640 px): every table with a heading row stacks as cards (styles.css "Stacked tables"); each cell shows its
// column's heading, carried here as data-label. One observer for the whole app, so every table, today's and later
// ones, gets it without each screen knowing. A cell spanning several columns (an empty-list line) has no label.
export function labelCells(root: ParentNode = document) {
  for (const table of Array.from(root.querySelectorAll('table'))) {
    const heads = Array.from(table.querySelectorAll(':scope > thead > tr:first-child > th')).map((th) => th.textContent?.trim() ?? '');
    if (heads.length === 0) continue;
    for (const tr of Array.from(table.querySelectorAll(':scope > tbody > tr'))) {
      let col = 0;
      for (const cell of Array.from(tr.children)) {
        const span = (cell as HTMLTableCellElement).colSpan || 1;
        const label = span > 1 ? '' : heads[col] ?? '';
        if (cell.getAttribute('data-label') !== label) cell.setAttribute('data-label', label);
        col += span;
      }
    }
  }
}

export function stackTablesOnPhones() {
  let queued = false;
  const run = () => { queued = false; labelCells(); };
  // Only child-list changes are watched (not attributes), so setting the labels does not wake the observer again.
  new MutationObserver(() => { if (!queued) { queued = true; requestAnimationFrame(run); } })
    .observe(document.body, { childList: true, subtree: true, characterData: true });
  run();
}

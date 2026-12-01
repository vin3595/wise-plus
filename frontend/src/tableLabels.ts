/** Phones show table rows as cards: each cell gets its column's heading as a label (data-label), read from the table's
 *  own header row. Runs on any table that appears or changes, so no page has to do anything. */
function label(table: HTMLTableElement) {
  const head = table.tHead?.rows[0];
  if (!head || head.cells.length < 2) return;       // label/amount lists without headings stay as they are
  table.classList.add("stack-sm");
  const names: string[] = [];
  for (const th of Array.from(head.cells)) for (let i = 0; i < (th.colSpan || 1); i++) names.push((th.textContent || "").trim());
  for (const body of Array.from(table.tBodies).concat(table.tFoot ? [table.tFoot as unknown as HTMLTableSectionElement] : [])) {
    for (const row of Array.from(body.rows)) {
      let col = 0;
      for (const cell of Array.from(row.cells)) {
        const name = cell.colSpan > 1 && row.cells.length === 1 ? "" : names[col] || "";
        if (cell.getAttribute("data-label") !== name) cell.setAttribute("data-label", name);
        col += cell.colSpan || 1;
      }
    }
  }
}

/** Tile numbers (sales, cash, dues…) shrink step by step until they fit their tile, however long the amount. */
function fit(el: HTMLElement) {
  el.style.fontSize = "";
  if (!el.clientWidth) return;
  let size = parseFloat(getComputedStyle(el).fontSize);
  for (let i = 0; i < 12 && el.scrollWidth > el.clientWidth + 1 && size > 12; i++) {
    size *= 0.92;
    el.style.setProperty("font-size", `${size}px`, "important");
  }
}

export function startTableLabels() {
  if (typeof window === "undefined" || typeof MutationObserver === "undefined") return;
  let queued = false;
  const phone = window.matchMedia("(max-width: 759px)");     // only phones show rows as cards
  const run = () => {
    queued = false;
    if (phone.matches) document.querySelectorAll<HTMLTableElement>("table.table").forEach(label);
    document.querySelectorAll<HTMLElement>(".stat > strong, .today > div > strong, .kpis > div > strong").forEach(fit);
  };
  window.addEventListener("resize", () => kick());
  phone.addEventListener?.("change", () => kick());
  const kick = () => { if (!queued) { queued = true; requestAnimationFrame(run); } };
  new MutationObserver(kick).observe(document.body, { childList: true, subtree: true, characterData: true });
  kick();
}

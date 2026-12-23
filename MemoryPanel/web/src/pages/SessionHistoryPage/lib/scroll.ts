/** The two places where the page moves something into view. */

interface Box {
  getBoundingClientRect(): { left: number; right: number; top: number };
}

/**
 * Brings the head of a session into view after the user selected it in the
 * list. In one column the head stands under the list, so it goes to the top. In
 * two columns the page moves only when the head is above the view. A session
 * from the URL never moves the page. Only the content area scrolls: a browser
 * scroll into view moves the fixed parts of the app shell too.
 */
export function createReveal(oneColumn: () => boolean) {
  let asked = false;
  return {
    /** The user selected a session in the list. */
    ask() {
      asked = true;
    },
    /** The head of the selected session is on the page. */
    shown(area: (Box & { scrollTop: number }) | null, head: Box | null) {
      if (!asked || !area || !head) return;
      asked = false;
      const gap = head.getBoundingClientRect().top - area.getBoundingClientRect().top;
      if (oneColumn() || gap < 0) area.scrollTop += gap;
    },
  };
}

/**
 * Scrolls the tab row, and only the row, until the tab is inside it. A tab that
 * is wider than the row shows its start.
 */
export function keepTabInRow(row: Box & { scrollLeft: number }, tab: Box) {
  const outer = row.getBoundingClientRect();
  const inner = tab.getBoundingClientRect();
  const before = inner.left - outer.left;
  const past = inner.right - outer.right;
  if (before < 0) row.scrollLeft += before;
  else if (past > 0) row.scrollLeft += Math.min(past, before);
}

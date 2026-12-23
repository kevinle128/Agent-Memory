import { useCallback, useRef } from 'react';

/**
 * Keeps a late answer out of a page that shows something else by then. `shown` names what the page shows, for example
 * the team and the tab. The returned function starts a request for `asked`. It answers null when `asked` is not shown,
 * as for a call that a dialog of an earlier view makes. Else it answers a test that tells whether the answer of this
 * request is still wanted: it is the latest request, and the page still shows the same.
 */
export function useLatestRequest(shown: string): (asked: string) => (() => boolean) | null {
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const latest = useRef(0);
  return useCallback((asked: string) => {
    if (asked !== shownRef.current) return null;
    const mine = ++latest.current;
    return () => mine === latest.current && asked === shownRef.current;
  }, []);
}

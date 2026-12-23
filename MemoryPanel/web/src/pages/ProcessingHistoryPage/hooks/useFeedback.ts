/**
 * Ratings of the records that a tab shows. Loads the ratings of the given
 * target ids and keeps them in sync after the user rates a record.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { tea } from '@/lib/tea-bridge';
import {
  processingHistoryApi,
  type FeedbackEntry,
  type FeedbackRating,
  type FeedbackTargetType,
} from '@/lib/api/processing-history';
import { useErrorText } from '../components/shared';

export function useFeedback(teamId: string | null, targetType: FeedbackTargetType, targetIds: string[]) {
  const errorText = useErrorText();
  const [entries, setEntries] = useState<FeedbackEntry[]>([]);
  const [userId, setUserId] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  // A stable key, so a new array with the same ids does not load again.
  const idsKey = targetIds.join('\u0000');

  useEffect(() => {
    if (!teamId || !idsKey) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    const ids = idsKey.split('\u0000');
    processingHistoryApi
      .feedbackList(
        teamId,
        ids.map((id) => ({ target_type: targetType, target_id: id })),
      )
      .then((res) => {
        if (cancelled) return;
        setEntries(res.items);
        setUserId(res.user_id);
      })
      .catch((err) => {
        if (!cancelled) tea.notify.error(errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, [teamId, targetType, idsKey, errorText]);

  const byTarget = useMemo(() => {
    const map = new Map<string, FeedbackEntry[]>();
    for (const e of entries) map.set(e.target_id, [...(map.get(e.target_id) ?? []), e]);
    return map;
  }, [entries]);

  const set = useCallback(
    async (targetId: string, rating: FeedbackRating | null, note: string) => {
      if (!teamId) return;
      setBusyId(targetId);
      try {
        const res = await processingHistoryApi.feedbackSet({ teamId, targetType, targetId, rating, note });
        // The server answer names the user; the list may not have loaded yet.
        const me = res.entry?.user_id ?? userId;
        setEntries((prev) => {
          const rest = prev.filter((e) => !(e.target_id === targetId && e.user_id === me));
          return res.entry ? [...rest, res.entry] : rest;
        });
        if (res.entry) setUserId(res.entry.user_id);
      } catch (err) {
        tea.notify.error(errorText(err));
      } finally {
        setBusyId(null);
      }
    },
    [teamId, targetType, userId, errorText],
  );

  const of = useCallback((targetId: string) => byTarget.get(targetId) ?? [], [byTarget]);
  return { of, set, userId, busyId };
}

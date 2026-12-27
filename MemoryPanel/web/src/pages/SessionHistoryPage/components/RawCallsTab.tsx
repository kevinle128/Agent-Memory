/** What was sent to the model and what came back, for one session, read from Langfuse. */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from 'tea-component';
import { sessionHistoryApi, type RawCall, type SessionKey } from '../../../lib/api/session-history';
import {
  callKey,
  clockTime,
  createRawCallsStore,
  prettyText,
  seconds,
  type RawCallsState,
} from '../lib/raw-calls';
import { useErrorText } from '../../ProcessingHistoryPage/components/shared';

export function RawCallsView(props: {
  state: RawCallsState;
  onMore: () => void;
  onOpen: (call: RawCall) => void;
}) {
  const { t } = useTranslation();
  const { rows, cursor, loaded, loading, error, details } = props.state;
  const retry = (onClick: () => void) => (
    <Button type="link" onClick={onClick}>
      {t('sessionHistory.raw.retry')}
    </Button>
  );
  const tokens = (n: number | null) =>
    n === null || n === undefined ? '—' : n.toLocaleString('en-US');

  return (
    <>
      <p className="_sh-mut">{t('sessionHistory.raw.desc')}</p>
      {rows.map((call) => {
        const part = details[callKey(call)];
        const took = seconds(call.started_at, call.ended_at);
        return (
          <details
            key={callKey(call)}
            className="_sh-raw"
            onToggle={(e) => {
              if (e.currentTarget.open) props.onOpen(call);
            }}
          >
            <summary>
              <b>{[clockTime(call.started_at), call.model].filter(Boolean).join(' · ')}</b>
              <span className="_sh-mut">
                {t('sessionHistory.raw.tokens', {
                  input: tokens(call.input_tokens),
                  output: tokens(call.output_tokens),
                })}
              </span>
              {took && (
                <span className="_sh-mut">
                  {t('sessionHistory.raw.seconds', { seconds: took })}
                </span>
              )}
            </summary>
            <div className="_sh-raw-io">
              {part?.data ? (
                <>
                  {part.data.cut && <p className="_sh-mut">{t('sessionHistory.raw.cut')}</p>}
                  <h4>{t('sessionHistory.raw.request')}</h4>
                  <pre>{prettyText(part.data.request)}</pre>
                  <h4>{t('sessionHistory.raw.response')}</h4>
                  <pre>{prettyText(part.data.response)}</pre>
                </>
              ) : part?.error ? (
                <div className="_sh-error">
                  {part.error} {retry(() => props.onOpen(call))}
                </div>
              ) : (
                <p className="_sh-mut _sh-none">{t('sessionHistory.loading')}</p>
              )}
            </div>
          </details>
        );
      })}
      {error && (
        <div className="_sh-error">
          {error} {retry(props.onMore)}
        </div>
      )}
      {loading && <p className="_sh-mut _sh-none">{t('sessionHistory.loading')}</p>}
      {loaded && !loading && !error && !cursor && !rows.length && (
        <p className="_sh-mut _sh-none">{t('sessionHistory.raw.none')}</p>
      )}
      {cursor && !loading && !error && (
        <Button onClick={props.onMore}>{t('sessionHistory.loadMore')}</Button>
      )}
    </>
  );
}

/** The list is read when the tab opens. The page gives one component to each session. */
export function RawCallsTab({ teamId, sessionKey }: { teamId: string; sessionKey: SessionKey }) {
  const errorText = useErrorText();
  const [store] = useState(() =>
    createRawCallsStore(
      {
        list: (cursor) => sessionHistoryApi.rawCalls(teamId, sessionKey, cursor),
        read: (call) => sessionHistoryApi.rawCall(teamId, sessionKey, call),
      },
      errorText,
    ),
  );
  const state = useSyncExternalStore(store.subscribe, store.getState);
  useEffect(() => {
    void store.load();
  }, [store]);
  return (
    <RawCallsView
      state={state}
      onMore={() => void store.load()}
      onOpen={(call) => void store.open(call)}
    />
  );
}

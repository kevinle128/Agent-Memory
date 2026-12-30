/**
 * The one result row of the page, for a memory, a skill result and a used
 * memory: title, place, result tag, steps, links and rating.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from 'tea-component';
import { StatusTag, type StatusTheme } from '../../../components/StatusTag';
import type { ResultItem, ResultKind, Tone } from '../lib/results';
import type { FeedbackRating } from '../../../lib/api/processing-history';

export const TONE_THEME: Record<Tone, StatusTheme> = { ok: 'success', bad: 'error', wait: 'warning', '': 'default' };

export const KIND_KEY: Record<ResultKind, string> = {
  mem: 'sessionHistory.kind.mem',
  skill: 'sessionHistory.kind.skill',
  use: 'sessionHistory.kind.use',
};

/** What the rows of a tab need from the page. */
export interface RowContext {
  open: { has: (id: string) => boolean };
  toggle: (item: ResultItem) => void;
  myRating: (item: ResultItem) => FeedbackRating | null;
  ratingBusy: (item: ResultItem) => boolean;
  rate: (item: ResultItem, rating: FeedbackRating | null) => void;
  /** Links to other pages; empty when this user cannot open them. */
  links: (item: ResultItem) => Array<{ label: string; onClick: () => void }>;
  /** Opens the chat at a message; absent when this user cannot open it. */
  openMessage?: (messageId: string) => void;
  /** Content above the steps, for example a proposed change. */
  body: (item: ResultItem) => ReactNode;
}

export function ResultRow({ item, rows, showKind }: { item: ResultItem; rows: RowContext; showKind?: boolean }) {
  const { t } = useTranslation();
  const open = rows.open.has(item.id);
  const mine = open ? rows.myRating(item) : null;
  const links = open ? rows.links(item) : [];
  const busy = rows.ratingBusy(item);

  const rateButton = (rating: FeedbackRating, label: string) => (
    <Button
      type={mine === rating ? 'primary' : 'weak'}
      aria-pressed={mine === rating}
      // Not `disabled`: the browser would move the keyboard focus to the page.
      aria-disabled={busy || undefined}
      className={busy ? 'is-disabled' : undefined}
      // A second click removes the rating.
      onClick={() => {
        if (!busy) rows.rate(item, mine === rating ? null : rating);
      }}
    >
      {label}
    </Button>
  );

  return (
    <div className="_sh-it">
      <button type="button" className="_sh-ih" aria-expanded={open} onClick={() => rows.toggle(item)}>
        <span className="_sh-arrow" aria-hidden="true">
          ›
        </span>
        <span className="_sh-itext">
          {showKind && <span className={`_sh-kind _sh-kind--${item.kind}`}>{t(KIND_KEY[item.kind])}</span>} <b>{item.title}</b>
          {item.place && <span className="_sh-mut _sh-small _sh-block">{item.place}</span>}
          {item.answers && (
            <span className="_sh-answers">
              {item.answers.map((a) => (
                <span key={a.question}>
                  <span className="_sh-mut _sh-small">{a.question}</span>
                  <StatusTag label={a.answer} theme={TONE_THEME[a.tone]} />
                </span>
              ))}
            </span>
          )}
        </span>
        {!item.answers && <StatusTag label={item.tag} theme={TONE_THEME[item.tone]} />}
      </button>
      {open && (
        <div className="_sh-ib">
          {rows.body(item)}
          {item.steps.length > 0 && (
            <ol className="_sh-steps">
              {item.steps.map((step, i) => (
                <li key={i} className={`_sh-step _sh-step--${step.state}`}>
                  <b>{step.name}</b>
                  {step.text}
                </li>
              ))}
            </ol>
          )}
          {item.evidence && item.evidence.length > 0 && (
            <>
              <p className="_sh-sub">{t('sessionHistory.judgement.evidence')}</p>
              <ul className="_sh-ev">
                {item.evidence.map(({ key, messageId }, i) => {
                  const label = t('sessionHistory.judgement.item', { key });
                  const open = rows.openMessage;
                  return (
                    <li key={i}>
                      {open && messageId ? (
                        <Button type="link" onClick={() => open(messageId)}>
                          {label} ↗
                        </Button>
                      ) : (
                        label
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {item.judgedBy && (
            <>
              <p className="_sh-sub">{item.judgedBy.label}</p>
              <p className="_sh-small">{item.judgedBy.text}</p>
            </>
          )}
          {links.length > 0 && (
            <div className="_sh-links">
              {links.map((link) => (
                <Button key={link.label} type="link" onClick={link.onClick}>
                  {link.label} ↗
                </Button>
              ))}
            </div>
          )}
          {item.rating && (
            <div className="_sh-rate">
              <span>{t('sessionHistory.rate.question')}</span>
              {rateButton('up', `👍 ${t('sessionHistory.rate.up')}`)}
              {rateButton('down', `👎 ${t('sessionHistory.rate.down')}`)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ResultList(props: { items: ResultItem[]; rows: RowContext; empty: string; showKind?: boolean }) {
  if (!props.items.length) return <p className="_sh-mut _sh-none">{props.empty}</p>;
  return (
    <div>
      {props.items.map((item, i) => (
        // One recall request can find the same memory twice, so the place in the list is part of the key.
        <ResultRow key={`${item.id}#${i}`} item={item} rows={props.rows} showKind={props.showKind} />
      ))}
    </div>
  );
}

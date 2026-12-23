/** A proposed skill change inside its result row: why, what changes and the decision. */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Input } from 'tea-component';
import type { SkillProposal } from '../../../lib/api/skill-api';
import { formatSaigon } from '../../SkillsPage/lib/skill-scope';

export function ProposalBody(props: {
  proposal: SkillProposal;
  /** The difference to the skill; loading it is the job of the page. */
  diff: ReactNode;
  busy: boolean;
  decidedBy: string;
  onDecide: (decision: 'approve' | 'reject', reason: string) => void;
}) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  const p = props.proposal;
  const decidable = p.status === 'pending' || p.status === 'stale';

  return (
    <div>
      <p>{p.change_reason || '—'}</p>
      {p.change_summary?.length > 0 && (
        <ul>
          {p.change_summary.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
      {props.diff}
      {!!p.decided_at_ms && (
        <div className="_sh-say">
          <small>{t('sessionHistory.proposal.decided', { name: props.decidedBy, time: formatSaigon(p.decided_at_ms) })}</small>
          {p.decision_reason || t('sessionHistory.proposal.noReason')}
        </div>
      )}
      {decidable && (
        <div className="_sh-rate">
          {p.status === 'pending' && (
            <Button type="primary" loading={props.busy} onClick={() => props.onDecide('approve', reason)}>
              {t('skillScope.proposals.approve')}
            </Button>
          )}
          <Input
            value={reason}
            maxLength={1000}
            onChange={(v) => setReason(v)}
            placeholder={t('sessionHistory.proposal.reason')}
            aria-label={t('sessionHistory.proposal.reason')}
          />
          <Button disabled={props.busy} onClick={() => props.onDecide('reject', reason)}>
            {t('sessionHistory.proposal.reject')}
          </Button>
        </div>
      )}
    </div>
  );
}

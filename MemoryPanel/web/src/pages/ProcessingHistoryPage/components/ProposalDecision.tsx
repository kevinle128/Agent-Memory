/** The decision of an open skill suggestion. One that is decided in the Skill Hub offers no decision here. */
import { useTranslation } from 'react-i18next';
import { Button } from 'tea-component';
import type { SkillProposal } from '@/lib/api/skill-api';

export function ProposalDecision(props: {
  proposal: SkillProposal;
  reason: string;
  busy: boolean;
  onReason: (reason: string) => void;
  onDecide: (decision: 'approve' | 'reject') => void;
}) {
  const { t } = useTranslation();
  const { status, decide_in_skill_hub } = props.proposal;

  if (decide_in_skill_hub) {
    // Nobody has to decide a stale one, and only the owner could.
    return status === 'pending' ? (
      <div className="_ph-decide">
        <div>{t('history.skills.decideInHub')}</div>
        <div className="_ph-mut">
          <small>{t('history.skills.decideInHubNote')}</small>
        </div>
      </div>
    ) : null;
  }
  if (status !== 'pending' && status !== 'stale') return null;
  return (
    <div className="_ph-decide">
      <textarea
        className="_ph-textarea"
        rows={2}
        maxLength={1000}
        placeholder={t('history.skills.reasonPlaceholder')}
        value={props.reason}
        onChange={(e) => props.onReason(e.target.value)}
      />
      <div className="_ph-feedback-row">
        {status === 'pending' && (
          <Button type="primary" loading={props.busy} onClick={() => props.onDecide('approve')}>
            {t('skillScope.proposals.approve')}
          </Button>
        )}
        <Button disabled={props.busy} onClick={() => props.onDecide('reject')}>
          {t('history.skills.rejectWithReason')}
        </Button>
      </div>
    </div>
  );
}

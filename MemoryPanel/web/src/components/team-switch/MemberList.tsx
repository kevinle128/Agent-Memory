/** The members of a team, to choose some of them: search, count, "clear all" and one row for each. */
import { useTranslation } from 'react-i18next';
import type { TeamMember } from '../../lib/api/types';
import type { SwitchDraft } from './switch-draft';
import './member-list.css';

export function MemberList({ draft, visible, disabled, actions }: {
  draft: SwitchDraft;
  visible: TeamMember[];
  disabled: boolean;
  actions: { setSearch: (search: string) => void; toggleUser: (userId: string, selected: boolean) => void; clearUsers: () => void };
}) {
  const { t } = useTranslation();
  return <div className="_me-people"><header><input type="search" value={draft.search} disabled={disabled} onChange={(e) => actions.setSearch(e.target.value)} placeholder={t('teamSwitch.search')} /><span className="_me-small">{t('teamSwitch.count', { selected: draft.selected.length, total: draft.members.length })}</span><button type="button" disabled={disabled} onClick={() => actions.clearUsers()}>{t('teamSwitch.clear')}</button></header><ul>{visible.map((member) => <li key={member.user_id}><label><input type="checkbox" checked={draft.selected.includes(member.user_id)} disabled={disabled} onChange={(e) => actions.toggleUser(member.user_id, e.target.checked)} />{member.username ?? member.user_id}<span className="_me-mut">{member.user_id}</span></label></li>)}</ul></div>;
}

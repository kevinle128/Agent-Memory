/** Approve or reject one skill change proposal. A rejection needs a reason. */

interface DecisionParams {
  team_id: string;
  user_id: string;
  proposal_id: string;
  agent_id?: string;
  reason?: string;
}

export async function decideProposal(
  api: {
    approve: (params: DecisionParams) => Promise<{ skill: { version: number } }>;
    reject: (params: DecisionParams) => Promise<unknown>;
  },
  input: {
    teamId: string;
    userId: string;
    proposal: { proposal_id: string; owner_agent_id: string };
    decision: 'approve' | 'reject';
    reason: string;
  },
): Promise<{ status: 'reason_required' } | { status: 'approved'; version: number } | { status: 'rejected' }> {
  const reason = input.reason.trim();
  if (input.decision === 'reject' && !reason) return { status: 'reason_required' };
  const params: DecisionParams = {
    team_id: input.teamId,
    user_id: input.userId,
    proposal_id: input.proposal.proposal_id,
    agent_id: input.proposal.owner_agent_id,
    reason: reason || undefined,
  };
  if (input.decision === 'approve') {
    return { status: 'approved', version: (await api.approve(params)).skill.version };
  }
  await api.reject(params);
  return { status: 'rejected' };
}

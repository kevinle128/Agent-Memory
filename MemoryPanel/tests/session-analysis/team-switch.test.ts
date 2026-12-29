/** The switch of the team while it saves: it keeps the focus, looks disabled and sends nothing more. */
import { createElement } from '../../web/node_modules/react';
import { renderToStaticMarkup } from '../../web/node_modules/react-dom/server';
import { Switch } from '../../web/node_modules/tea-component';
import { describe, expect, it, vi } from 'vitest';
import type { TeamSkillAnalysis } from '../../web/src/lib/api/team-skill-analysis';
import { createSessionAnalysisStore } from '../../web/src/pages/SessionAnalysisPage/lib/store';
import { TeamSwitch } from '../../web/src/pages/SessionAnalysisPage/TeamSwitch';

type SwitchProps = { onChange: (on: boolean) => void };

/** The markup of the switch, and the props that the Tea switch got. */
function render(props: Parameters<typeof TeamSwitch>[0]) {
  const tea = Switch as unknown as { render: (props: SwitchProps, ref: unknown) => unknown };
  const real = tea.render;
  let got: SwitchProps | undefined;
  tea.render = (given, ref) => {
    got = given;
    return real(given, ref);
  };
  const html = renderToStaticMarkup(createElement(TeamSwitch, props));
  tea.render = real;
  return { html, use: (on: boolean) => got!.onChange(on) };
}

const row: TeamSkillAnalysis = {
  enabled: false,
  on_since: null,
  version: null,
  server_enabled: true,
  sessions: null,
  models: {},
};
const view = { on: false, unusable: false, saving: false, label: 'Turn on for this team', onToggle: () => {} };

describe('the switch of the team', () => {
  it('stays focusable and looks disabled while it saves', () => {
    const { html } = render({ ...view, saving: true });
    expect(html).not.toMatch(/ disabled=/);
    expect(html).toContain('is-disabled');
    // The value is the stored one until the answer is here.
    expect(html).not.toMatch(/ checked=/);
  });

  it('is disabled where it cannot be used at all, and not while it can', () => {
    expect(render({ ...view, unusable: true }).html).toMatch(/ disabled=/);
    const { html } = render(view);
    expect(html).not.toMatch(/ disabled=/);
    expect(html).not.toContain('is-disabled');
  });

  it('sends nothing for a second use while the first one saves', async () => {
    const save = vi.fn(() => new Promise<TeamSkillAnalysis>(() => {}));
    const store = createSessionAnalysisStore({ get: async () => row, save });
    await store.load('A');
    const { use } = render({ ...view, onToggle: (on) => void store.toggle(on) });
    use(true);
    use(true);
    expect(store.getState().saving).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
  });
});

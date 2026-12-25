import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Hono } from 'hono';
import { FetchKernelHttpAdapter } from '../../src/panel/kernel/adapters/fetch-kernel-http-adapter.js';
import { buildToolList } from '../../src/panel/mcp/registry.js';
import { createPanelFixture, type PanelFixture } from '../extensions/support/panel-fixture.js';
import { callTool, createMcpHarness, type McpHarness } from './support/meta-fixture.js';

const T = Date.parse('2026-12-09T04:00:00.000Z');
const TIME = '2026-12-09T04:00:00.000Z';
/** The key of the instance in the test fixture: the system key, which is not the caller's. */
const SYSTEM_KEY = 'test-gateway-key-not-real';

interface FakeTurn {
  turn_id: string;
  stream_id: string;
  ended_at: number;
  task_id: string | null;
  recorded: boolean;
  items: Array<Record<string, unknown>>;
}
type Answer = { code: number; message?: string; data?: unknown };
interface CoreCall {
  route: string;
  body: Record<string, any>;
  headers: Record<string, string>;
}

const turn = (turn_id: string, items: Array<Record<string, unknown>>, o: Partial<FakeTurn> = {}): FakeTurn => ({
  turn_id, stream_id: 'st', ended_at: T, task_id: 'task-1', recorded: true, items, ...o,
});
const say = (text: string) => ({ id: 's1.0', type: 'user_message', ts: T, text });

/** `history-session` of Core over a list of turns: newest first, `from` included, `next` the key of the next older turn. */
function sessionAnswer(turns: FakeTurn[], body: Record<string, any>): Answer {
  const key = (t: { ended_at: number; stream_id: string; turn_id: string }) => `${String(t.ended_at).padStart(15, '0')}|${t.stream_id}|${t.turn_id}`;
  const order = [...turns].sort((a, b) => key(b).localeCompare(key(a))).filter((t) => !body.from || key(t) <= key(body.from));
  const limit = typeof body.limit === 'number' ? body.limit : 5;
  const next = order[limit];
  return {
    code: 0,
    data: {
      user_id: 'ben', username: 'name-ben', turns: order.slice(0, limit),
      next: next ? { ended_at: next.ended_at, stream_id: next.stream_id, turn_id: next.turn_id } : null,
    },
  };
}

let h: McpHarness;
let key: string;
beforeEach(async () => {
  h = await createMcpHarness();
  key = h.world.addUser('ann');
  h.world.addTeam('A', 'Alpha', 'ann');
});
afterEach(() => {
  vi.unstubAllGlobals();
  h.cleanup();
});

/** Puts the real transport in front of a fake Core, so its headers and log lines are the real ones. */
function core(answer: (route: string, body: Record<string, any>) => Answer): CoreCall[] {
  const calls: CoreCall[] = [];
  h.fixture.deps.kernelHttp = new FetchKernelHttpAdapter(h.fixture.deps.logger);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    const body = JSON.parse(String(init.body)) as Record<string, any>;
    calls.push({ route, body, headers: init.headers as Record<string, string> });
    const a = answer(route, body);
    return new Response(JSON.stringify({ message: 'ok', request_id: 'r', data: null, ...a }), { status: a.code === 0 ? 200 : a.code });
  }));
  return calls;
}
const coreWith = (turns: () => FakeTurn[]) => core((_route, body) => sessionAnswer(turns(), body));

const read = (args: Record<string, unknown> = {}) => callTool(h.app, key, 'session_read', { session_id: 's', ...args });
const search = (args: Record<string, unknown> = {}) => callTool(h.app, key, 'session_search', args);

const MORE = /\nmore: call session_read with the same session_id(?:, turn)?(?:, item)? and cursor "([^"]+)"$/;
const BAD = 'Invalid argument cursor: it is not a cursor of this tool and session. Call again without it.';
/** The handle that the overview prints for a turn. */
function handleIn(text: string, turnId: string): string {
  const m = new RegExp(`=== turn ${turnId}, .*, turn "([^"]+)"`).exec(text);
  expect(m, text.slice(0, 500)).toBeTruthy();
  return m![1]!;
}
/** The handle of a turn, from the first page of the overview. */
const handleOf = async (turnId: string) => handleIn((await read()).text, turnId);
const decoded = (value: string) => JSON.parse(Buffer.from(value, 'base64url').toString()) as Record<string, unknown>;
/** A cursor or handle of the tool with some fields replaced, as a caller that edits one would send it. */
const edited = (cursor: string, fields: Record<string, unknown>) =>
  Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(cursor, 'base64url').toString()), ...fields })).toString('base64url');
/** One page: its session text and the cursor of the next one. */
function split(text: string): { body: string; cursor: string | undefined } {
  const m = MORE.exec(text);
  return m ? { body: text.slice(0, m.index), cursor: m[1] } : { body: text, cursor: undefined };
}

describe('who asks Core', () => {
  it.each([
    ['session_search', { session_id: 'abc' }, '/v1/devices/history-sessions'],
    ['session_read', { session_id: 'abc' }, '/v1/devices/history-session'],
  ])('%s names the user of the key, whatever the arguments hold, and signs with the system key', async (tool, args, route) => {
    const calls = core((r, body) => (r.endsWith('history-session') ? sessionAnswer([turn('t1', [say('x')])], body) : { code: 0, data: { sessions: [], next: null } }));
    const res = await callTool(h.app, key, tool, { ...args, acting_user_id: 'intruder', user_id: 'intruder' });
    expect(res.isError, res.text).toBe(false);
    expect(calls.map((c) => c.route)).toEqual([route]);
    expect(calls[0]!.body.acting_user_id).toBe('ann');
    expect(JSON.stringify(calls[0]!.body)).not.toContain('intruder');
    expect(calls[0]!.headers['x-tdai-user-key']).toBe(SYSTEM_KEY);
    expect(JSON.stringify(calls[0]!.headers)).not.toContain(key);
  });
});

describe('session_search', () => {
  const row = { session_id: 'f24ab28b-1', user_id: 'ben', username: 'name-ben', tool: 'claude', team_ids: ['A'], task_ids: ['task-1'], first_at: T, last_at: T + 60_000, turns: 3 };
  const next = { as_of: T + 90_000, last_at: T + 60_000, user_id: 'ben', session_id: 'f24ab28b-1' };

  it('passes the filters on, gives one row for each session and a cursor for the next page', async () => {
    const calls = core(() => ({ code: 0, data: { sessions: [row], next } }));
    const res = await search({ session_id: 'f24ab28b', user: 'name-ben', task_id: 'task-1', team_id: 'A', limit: 1 });
    expect(res.isError, res.text).toBe(false);
    expect(calls[0]!.body).toEqual({ session_id_contains: 'f24ab28b', user: 'name-ben', task_id: 'task-1', team_id: 'A', limit: 1, acting_user_id: 'ann' });
    const out = res.json();
    expect(out.sessions).toEqual([{ session_id: 'f24ab28b-1', username: 'name-ben', tool: 'claude', task_ids: ['task-1'], team_ids: ['A'], start: TIME, end: '2026-12-09T04:01:00.000Z', turns: 3 }]);
    // The cursor holds the position only, and the tool says to send the filters again.
    await search({ cursor: out.cursor, session_id: 'f24ab28b' });
    expect(calls[1]!.body).toEqual({ session_id_contains: 'f24ab28b', after: next, acting_user_id: 'ann' });
    expect(JSON.stringify(buildToolList())).toContain('It holds the position only: send the other arguments again.');
  });

  it('gives no cursor on the last page', async () => {
    core(() => ({ code: 0, data: { sessions: [], next: null } }));
    expect((await search()).json()).toEqual({ sessions: [] });
  });

  it('refuses a foreign team and an unknown team with the text of the other tools, before it asks Core', async () => {
    h.world.addUser('other');
    h.world.addTeam('B', 'Beta', 'other');
    const calls = core(() => ({ code: 0, data: { sessions: [], next: null } }));
    for (const team_id of ['B', 'nope']) {
      expect((await search({ team_id })).text).toBe(`No readable team with id ${team_id}.`);
      expect((await read({ team_id })).text).toBe(`No readable team with id ${team_id}.`);
    }
    expect(calls).toEqual([]);
  });

  it.each([
    ['a negative as_of', { as_of: -1 }],
    ['a fraction as as_of', { as_of: T + 90_000.5 }],
    ['a negative last_at', { last_at: -1 }],
    ['a fraction as last_at', { last_at: T + 0.5 }],
    ['a last_at after as_of', { last_at: T + 90_001 }],
    ['a number too large to be exact', { as_of: 1e300 }],
  ])('refuses a cursor with %s and does not ask Core', async (_name, fields) => {
    const calls = core(() => ({ code: 0, data: { sessions: [row], next } }));
    const { cursor } = (await search()).json();
    const res = await search({ cursor: edited(cursor, fields) });
    expect(res).toMatchObject({ isError: true, text: BAD });
    expect(calls).toHaveLength(1);
  });

  it.each([
    [{ limit: 51 }, /limit/],
    [{ limit: '3' }, /limit/],
    [{ user: 7 }, /user/],
    [{ session_id: 'x'.repeat(257) }, /session_id/],
    [{ cursor: 'not-a-cursor' }, /cursor/],
  ])('names the bad argument %j and does not ask Core', async (args, name) => {
    const calls = core(() => ({ code: 0, data: { sessions: [], next: null } }));
    const res = await search(args);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(name);
    expect(calls).toEqual([]);
  });
});

describe('what Core refuses', () => {
  it('a 404 of a read is the not-readable text', async () => {
    core(() => ({ code: 404, message: 'not_found: no readable session with this id' }));
    const res = await read();
    expect(res).toMatchObject({ isError: true, text: 'No readable session with id s.' });
  });

  it.each([[403], [500]])('a %i gives the general error and a log line without the body', async (code) => {
    core(() => ({ code, message: 'forbidden: acting_user_id is for system admins', data: { secret: 'sentinel-core-data' } }));
    for (const res of [await read({ session_id: 'sentinel-session' }), await search({ session_id: 'sentinel-session' })]) {
      expect(res).toMatchObject({ isError: true, text: 'Agent-Memory could not answer this call.' });
    }
    expect(h.fixture.logs.filter((l) => l.msg === 'mcp tool failed')).toHaveLength(2);
    expect(JSON.stringify(h.fixture.logs)).not.toContain('sentinel');
  });

  it('a 404 of a search is an outage, not an empty list', async () => {
    core(() => ({ code: 404, message: 'not_found: capture is not enabled' }));
    expect((await search()).text).toBe('Agent-Memory could not answer this call.');
  });

  it('two owners of one id: the error names both, and `user` goes to Core', async () => {
    const calls = core((_r, body) => (body.user
      ? sessionAnswer([turn('t1', [say('x')])], body)
      : { code: 409, message: 'ambiguous_session: more than one person', data: { owners: [{ user_id: 'ben', username: 'name-ben' }, { user_id: 'cat', username: 'name-cat' }] } }));
    const res = await read();
    expect(res.isError).toBe(true);
    for (const word of ['name-ben', 'ben', 'name-cat', 'cat', 'user']) expect(res.text).toContain(word);
    expect((await read({ user: 'name-ben' })).isError).toBe(false);
    expect(calls[1]!.body.user).toBe('name-ben');
  });
});

describe('the text of a turn', () => {
  const header = `=== turn t1, ${TIME}, task task-1\n`;
  const at = `[${TIME}]`;

  it.each([
    ['a user message', say('hello'), `${at} user_message, item s1.0\nhello`],
    ['an assistant message without an id, with no mark', { type: 'assistant_message', ts: T, text: 'sure' }, `${at} assistant_message\nsure`],
    ['reasoning', { type: 'reasoning', ts: T, text: 'think' }, `${at} reasoning\nthink`],
    ['a system message', { type: 'system_message', ts: T, text: 'rules' }, `${at} system_message\nrules`],
    ['a tool call with result and error', { type: 'tool_call', ts: T, name: 'Bash', status: 'failed', args: { command: 'ls' }, result: 'out\nput', error: 'boom' }, `${at} tool_call Bash (failed)\nargs: {"command":"ls"}\nresult:\nout\nput\nerror:\nboom`],
    ['a tool call with no result', { type: 'tool_call', ts: T, name: 'Read', status: 'pending', args: {} }, `${at} tool_call Read (pending)\nargs: {}\nno result was recorded`],
    ['an error', { type: 'error', ts: T, status: 529, text: 'overloaded' }, `${at} error 529\noverloaded`],
    ['an item of another type', { type: 'image', ts: T, url: 'u' }, `${at} image\n{"type":"image","ts":${T},"url":"u"}`],
    ['an item with an empty id, with no mark', { id: '', type: 'user_message', ts: T, text: 'hi' }, `${at} user_message\nhi`],
  ])('shows %s', async (_name, item, expected) => {
    coreWith(() => [turn('t1', [item])]);
    expect((await read({ turn: await handleOf('t1') })).text).toBe(`${header}${expected}\n\n`);
  });

  it.each([
    ['a user message', { type: 'user_message', text: 'hello' }, 'user_message', 'hello'],
    ['an assistant message', { type: 'assistant_message', text: 'sure' }, 'assistant_message', 'sure'],
    ['reasoning', { type: 'reasoning', text: 'think' }, 'reasoning', 'think'],
    ['a system message', { type: 'system_message', text: 'rules' }, 'system_message', 'rules'],
    ['a failed tool call', { type: 'tool_call', name: 'Bash', status: 'failed', args: {}, result: 'out', error: 'boom' }, 'tool_call Bash (failed)', 'args: {}\nresult:\nout\nerror:\nboom'],
    ['an error', { type: 'error', status: 529, text: 'overloaded' }, 'error 529', 'overloaded'],
    ['an item of another type', { type: 'image' }, 'image', `{"id":"s3.1","type":"image","ts":${T}}`],
  ])('ends the head line of %s with its id', async (_name, fields, head, body) => {
    coreWith(() => [turn('t1', [{ id: 's3.1', ...fields, ts: T }])]);
    expect((await read({ turn: await handleOf('t1') })).text).toBe(`${header}${at} ${head}, item s3.1\n${body}\n\n`);
  });

  it.each([
    ['a turn that was not recorded', { recorded: false }, '(the content of this turn was not recorded)'],
    ['a turn with no items now', {}, '(no content is stored for this turn now)'],
  ])('says so for %s', async (_name, o, line) => {
    coreWith(() => [turn('t1', [], o)]);
    const handle = await handleOf('t1');
    expect((await read()).text).toBe(`=== turn t1, ${TIME}, task task-1, turn "${handle}"\n${line}\n\n`);
    expect((await read({ turn: handle })).text).toBe(`${header}${line}\n\n`);
  });

  it('shows the newest turn first and the items of a turn in their order', async () => {
    coreWith(() => [turn('t1', [say('first'), say('second')], { task_id: null }), turn('t2', [say('third')], { ended_at: T + 1000 })]);
    const { text } = await read();
    expect(text.indexOf('third')).toBeLessThan(text.indexOf('first'));
    expect(text.indexOf('first')).toBeLessThan(text.indexOf('second'));
    expect(text).toContain('task none');
  });
});

/** Every page of a session, followed to the end. */
async function pages(args: Record<string, unknown> = {}): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const res = await read(cursor ? { ...args, cursor } : args);
    expect(res.isError, res.text).toBe(false);
    const page = split(res.text);
    expect(res.text.length).toBeLessThanOrEqual(40_000);
    out.push(page.body);
    cursor = page.cursor;
  } while (cursor && out.length < 50);
  return out;
}

describe('pages of session_read', () => {
  // An emoji is two code units; the odd number of letters before them puts every second cut inside a pair.
  const long = `a${'😀'.repeat(50_000)}z`;
  const full = (id: string, text: string, ended = TIME) => `=== turn ${id}, ${ended}, task task-1\n[${TIME}] user_message, item s1.0\n${text}\n\n`;

  it('join to the full text of a turn of 100,000 characters, with no pair split', async () => {
    const calls = coreWith(() => [turn('t0', [say('older')], { ended_at: T - 1000 }), turn('t1', [say(long)])]);
    const handle = await handleOf('t1');
    const all = await pages({ turn: handle });
    // The view of one turn ends at its end, though Core names an older turn.
    expect(calls.at(-1)!.body).toMatchObject({ limit: 1, user: 'ben', acting_user_id: 'ann', from: { ended_at: T, stream_id: 'st', turn_id: 't1' } });
    expect(all.length).toBeGreaterThan(2);
    for (const page of all) {
      expect(page).not.toMatch(/[\uD800-\uDBFF]$/);
      expect(page).not.toMatch(/^[\uDC00-\uDFFF]/);
    }
    expect(all.join('')).toBe(full('t1', long));
  });

  it('go past the turns that one Core call gives', async () => {
    const turns = Array.from({ length: 25 }, (_, i) => turn(`t${String(i).padStart(2, '0')}`, [say(`q${i}`)], { ended_at: T + i * 1000 }));
    const calls = coreWith(() => turns);
    const all = (await pages()).join('');
    expect([...all.matchAll(/=== turn (t\d\d),/g)].map((m) => m[1])).toEqual(turns.map((t) => t.turn_id).reverse());
    expect(calls.length).toBe(2);
    // The next page is asked for the owner of the first one.
    expect(calls[1]!.body.user).toBe('ben');
  });

  /** A session of an older turn and a newer long one, with the first page of the newer turn read. */
  async function halfRead() {
    const state = { turns: [turn('old', [say('the older turn')]), turn('new', [say(long)], { ended_at: T + 1000 })] };
    coreWith(() => state.turns);
    const handle = await handleOf('new');
    const first = split((await read({ turn: handle })).text);
    expect(first.cursor).toBeTruthy();
    const next = async (cursor = first.cursor!) => read({ turn: handle, cursor });
    return { state, first, handle, next };
  }
  const newTime = '2026-12-09T04:00:01.000Z';

  it('go on at the position when the turn is the same, also after it moved between the files', async () => {
    const { first, next } = await halfRead();
    const rest = split((await next()).text);
    expect((first.body + rest.body).startsWith(full('new', long, newTime).slice(0, 60_000))).toBe(true);
    expect(rest.body).not.toContain('=== turn new');
  });

  it('show a rebuilt turn again from its start, and say so', async () => {
    const { state, next } = await halfRead();
    state.turns = [state.turns[0]!, turn('new', [say(`changed ${long}`)], { ended_at: T + 1000 })];
    const rest = split((await next()).text);
    expect(rest.body.startsWith(`(this turn changed since the last page and is shown again)\n=== turn new, ${newTime}, task task-1\n[${TIME}] user_message, item s1.0\nchanged a`)).toBe(true);
  });

  it('say that a turn is not there, and show no other turn', async () => {
    const { state, next } = await halfRead();
    state.turns = [state.turns[0]!];
    const res = await next();
    expect(res.text).toMatch(/^\(this turn is not at this place now.*\)\n$/);
    expect(res.text).not.toContain('the older turn');
  });

  const newText = full('new', long, newTime);
  const insideAPair = () => {
    const at = newText.indexOf('\u{1F600}') + 1;
    expect(newText.charCodeAt(at)).toBeGreaterThanOrEqual(0xdc00);
    return at;
  };

  it.each([
    ['a negative position', () => ({ position: -1 })],
    ['a fraction as position', () => ({ position: 100.5 })],
    ['a position past the end of the text', () => ({ position: newText.length + 1 })],
    ['a position at the end of the text', () => ({ position: newText.length })],
    ['a position inside a surrogate pair', () => ({ position: insideAPair() })],
    ['a position in a turn that names no text', () => ({ hash: '' })],
    ['a hash that is none', () => ({ hash: 'abc' })],
    ['a negative end time', () => ({ ended_at: -1 })],
    ['a fraction as end time', () => ({ ended_at: T + 1000.5 })],
  ])('refuse a cursor with %s, with no page', async (_name, fields) => {
    const { first, next } = await halfRead();
    expect(await next(edited(first.cursor!, fields()))).toMatchObject({ isError: true, text: BAD });
  });

  it('show a turn that was rebuilt shorter than the position again, not as a bad cursor', async () => {
    const { state, next } = await halfRead();
    state.turns = [state.turns[0]!, turn('new', [say('short')], { ended_at: T + 1000 })];
    const res = await next();
    expect(res.isError, res.text).toBe(false);
    expect(res.text).toBe(`(this turn changed since the last page and is shown again)\n${full('new', 'short', newTime)}`);
  });

  it('say in one line that a turn of the overview is not there, and go on with the next older one', async () => {
    const state = { turns: Array.from({ length: 22 }, (_, i) => turn(`t${String(i).padStart(2, '0')}`, [say(`q${i}`)], { ended_at: T + i * 1000 })) };
    coreWith(() => state.turns);
    const { cursor } = split((await read()).text);
    state.turns = state.turns.filter((t) => t.turn_id !== 't01');
    const [line, ...others] = (await read({ cursor })).text.split('\n');
    expect(line).toMatch(/^\(turn t01 is not at this place now.*\)$/);
    expect(others[0]).toMatch(/^=== turn t00, /);
  });

  it('start the next whole turn from a cursor with position 0 and no hash', async () => {
    // One Core call gives 20 turns, so the cursor after them names the 21st with nothing of it read.
    const turns = Array.from({ length: 21 }, (_, i) => turn(`t${String(i).padStart(2, '0')}`, [say(`q${i}`)], { ended_at: T + i * 1000 }));
    coreWith(() => turns);
    const first = split((await read()).text);
    expect(decoded(first.cursor!)).toMatchObject({ view: 'overview', turn_id: 't00', position: 0, hash: '' });
    const rest = await read({ cursor: first.cursor });
    expect(rest.isError, rest.text).toBe(false);
    expect(rest.text).toBe(`=== turn t00, ${TIME}, task task-1, turn "${handleIn(rest.text, 't00')}"\n[${TIME}] user_message\nq0\n\n`);
  });

  it('start a turn from a cursor with position 0 and a hash, when the page before was already full', async () => {
    // The overview of the two newer turns is exactly the room of a page: nine messages under the limit and one that fills it.
    const times = [0, 1000, 2000].map((d) => new Date(T + d).toISOString());
    const messages = Array.from({ length: 9 }, (_, i) => say(`${i}`.repeat(3_900)));
    const state = { fill: 'f' };
    coreWith(() => [turn('old', [say('the older turn')]), turn('new', [...messages, say(state.fill)], { ended_at: T + 1000 })]);
    const before = split((await read()).text).body.indexOf('=== turn old');
    state.fill = 'f'.repeat(1 + 38_500 - before);
    const first = split((await read()).text);
    expect(first.body).toHaveLength(38_500);
    expect(first.body).not.toContain('=== turn old');
    expect(decoded(first.cursor!)).toMatchObject({ turn_id: 'old', position: 0, hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await read({ cursor: first.cursor })).text).toContain(`[${times[0]}] user_message\nthe older turn`);
  });

  it.each([
    ['that cannot be decoded', () => 'nonsense'],
    ['of another session', (cursor: string) => cursor],
  ])('answer a cursor %s with an error, not an empty page', async (_name, bad) => {
    const { first } = await halfRead();
    const res = await read({ session_id: 'other', cursor: bad(first.cursor!) });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/cursor/);
  });
});

describe('the overview of a session', () => {
  const at = `[${TIME}]`;
  const block = (handle: string, ...lines: string[]) => `=== turn t1, ${TIME}, task task-1, turn "${handle}"\n${lines.join('\n')}\n\n`;
  const call = (o: Record<string, unknown>) => ({ id: 's2.0', type: 'tool_call', ts: T, name: 'Bash', status: 'ok', args: { command: 'ls' }, ...o });
  const argsText = JSON.stringify({ command: 'x'.repeat(500) });
  const errorText = `first line\nsecond ${'e'.repeat(300)}`;
  const image = { id: 's3.0', type: 'image', ts: T, url: 'u' };

  it.each([
    ['a user message', [say('hello')], [`${at} user_message`, 'hello']],
    ['an assistant message of 4,000 characters, whole', [{ id: 's1.1', type: 'assistant_message', ts: T, text: 'a'.repeat(4_000) }], [`${at} assistant_message`, 'a'.repeat(4_000)]],
    ['the start of a longer message, its size and how to open it', [say('u'.repeat(4_100))], [`${at} user_message`, 'u'.repeat(4_000), '(4,000 of 4,100 characters; open item s1.0)']],
    ['a cut before a surrogate pair', [say(`${'u'.repeat(3_999)}😀tail`)], [`${at} user_message`, 'u'.repeat(3_999), '(3,999 of 4,005 characters; open item s1.0)']],
    ['a tool call as one line', [call({ result: 'r'.repeat(1_234) })], [`${at} tool_call Bash (ok), item s2.0, args: {"command":"ls"}, result 1,234 characters`]],
    ['a tool call with no result', [call({ status: 'pending' })], [`${at} tool_call Bash (pending), item s2.0, args: {"command":"ls"}`]],
    ['the start of long arguments and of a long error, on one line', [call({ status: 'failed', args: { command: 'x'.repeat(500) }, error: errorText })],
      [`${at} tool_call Bash (failed), item s2.0, args (first 200 of 514 characters): ${argsText.slice(0, 200)}, error (first 200 of 318 characters): ${errorText.slice(0, 200).replace('\n', ' ')}`]],
    ['an error', [{ id: 's4.0', type: 'error', ts: T, status: 529, text: 'overloaded' }], [`${at} error 529`, 'overloaded']],
    ['a long error, with the rule of a message', [{ id: 's4.0', type: 'error', ts: T, status: 529, text: 'o'.repeat(4_001) }], [`${at} error 529`, 'o'.repeat(4_000), '(4,000 of 4,001 characters; open item s4.0)']],
    ['the count and size of reasoning and system text at the end', [
      { id: 's5.0', type: 'reasoning', ts: T, text: 'r'.repeat(1_000) },
      { id: 's5.1', type: 'system_message', ts: T, text: 'rules' },
      say('hello'),
      { id: 's5.2', type: 'reasoning', ts: T, text: 'rr' },
    ], [`${at} user_message`, 'hello', '(reasoning: 2, 1,002 characters; system_message: 1, 5 characters; open the turn to read them)']],
    ['an item of another type by its id and size', [image], [`${at} image, item s3.0, ${JSON.stringify(image).length} characters`]],
  ])('shows %s', async (_name, items, lines) => {
    coreWith(() => [turn('t1', items)]);
    const { text } = await read();
    expect(text).toBe(block(handleIn(text, 't1'), ...lines));
  });

  it('shows an item that has no id whole, so that it stays readable', async () => {
    const long = 'w'.repeat(5_000);
    coreWith(() => [turn('t1', [
      { type: 'user_message', ts: T, text: long },
      { type: 'tool_call', ts: T, name: 'Bash', status: 'ok', args: {}, result: long },
      { type: 'reasoning', ts: T, text: 'why' },
      { type: 'image', ts: T, url: 'u' },
    ])]);
    const { text } = await read();
    expect(text).toBe(block(handleIn(text, 't1'), `${at} user_message`, long, `${at} tool_call Bash (ok)`, 'args: {}', 'result:', long, `${at} reasoning`, 'why', `${at} image`, `{"type":"image","ts":${T},"url":"u"}`));
  });

  it('of 50 long tool calls is small, and every id in it opens the whole item', async () => {
    const calls = Array.from({ length: 50 }, (_, i) => call({ id: `s2.${i}`, args: { command: `${i}-`.padEnd(5_000, 'a') }, result: `${i}=`.padEnd(5_000, 'r') }));
    coreWith(() => [turn('t1', calls)]);
    const { text } = await read();
    console.info(`overview of 50 calls of 5,000 characters: ${text.length} characters`);
    expect(text.length).toBeLessThan(20_000);
    expect(text).not.toContain('more: call session_read');
    const handle = handleIn(text, 't1');
    const ids = [...text.matchAll(/, item (s2\.\d+),/g)].map((m) => m[1]!);
    expect(ids).toEqual(calls.map((c) => c.id));
    for (const [i, id] of ids.entries()) {
      const res = await read({ turn: handle, item: id });
      // The size in the overview is that of the stored field, which the opened item holds whole.
      expect(res.text).toBe(`${at} tool_call Bash (ok)\nargs: ${JSON.stringify(calls[i]!.args)}\nresult:\n${String((calls[i] as Record<string, unknown>).result)}`);
    }
    expect(text).toContain('result 5,000 characters');
  });

  it('of the measured session shape is one page', async () => {
    /** `total` characters in `count` parts. */
    const parts = (total: number, count: number) => Array.from({ length: count }, (_, i) => Math.floor(total / count) + (i < total % count ? 1 : 0));
    const texts = (type: string, total: number, count: number) => parts(total, count).map((n, i) => ({ id: `${type}.${i}`, type, ts: T, text: 't'.repeat(n) }));
    const args = parts(63_041, 50);
    const results = parts(152_776, 50);
    const items = [
      ...args.map((n, i) => ({ id: `c.${i}`, type: 'tool_call', ts: T, name: 'Bash', status: 'ok', args: 'a'.repeat(n - 2), result: 'r'.repeat(results[i]!) })),
      ...texts('system_message', 27_219, 17),
      ...texts('reasoning', 17_517, 36),
      ...texts('assistant_message', 7_546, 15),
      ...texts('user_message', 539, 5),
    ];
    coreWith(() => Array.from({ length: 5 }, (_, t) => turn(`t${t}`, items.filter((_i, n) => n % 5 === t), { ended_at: T + t })));
    const { text } = await read();
    console.info(`overview of the measured session shape: ${text.length} characters`);
    expect(text).not.toContain('more: call session_read');
    expect([...text.matchAll(/=== turn t\d,/g)]).toHaveLength(5);
    expect([...text.matchAll(/ tool_call Bash /g)]).toHaveLength(50);
  });

  it('pages of many turns join to the overview text of those turns', async () => {
    const turns = Array.from({ length: 30 }, (_, i) => turn(`t${String(i).padStart(2, '0')}`, [say(`😀${i} `.repeat(600))], { ended_at: T + i * 1000 }));
    coreWith(() => turns);
    const all = await pages();
    expect(all.length).toBeGreaterThan(2);
    const joined = all.join('');
    const expected = [...turns].reverse().map((t) =>
      `=== turn ${t.turn_id}, ${new Date(t.ended_at).toISOString()}, task task-1, turn "${handleIn(joined, t.turn_id)}"\n[${TIME}] user_message\n${String(t.items[0]!.text)}\n\n`);
    expect(joined).toBe(expected.join(''));
  });
});

describe('opening a turn and an item', () => {
  const long = `a${'😀'.repeat(50_000)}z`;
  const items = [say('hello'), { id: 's2.0', type: 'tool_call', ts: T, name: 'Bash', status: 'ok', args: {}, result: long }];
  const state = () => ({ turns: [turn('old', [say('the older turn')], { ended_at: T - 1000 }), turn('t1', items)] });
  const BAD_TURN = 'Invalid argument turn: it is not a turn of this session. Read the session without turn to get one.';

  it('joins the pages of one item of 100,000 characters to its stored text', async () => {
    const s = state();
    const calls = coreWith(() => s.turns);
    const handle = await handleOf('t1');
    const first = await read({ turn: handle, item: 's2.0' });
    expect(first.text).toContain('with the same session_id, turn, item and cursor');
    const out: string[] = [];
    let cursor: string | undefined;
    do {
      const res = await read({ turn: handle, item: 's2.0', ...(cursor ? { cursor } : {}) });
      const m = /\nmore: call session_read with the same session_id, turn, item and cursor "([^"]+)"$/.exec(res.text);
      out.push(m ? res.text.slice(0, m.index) : res.text);
      cursor = m?.[1];
    } while (cursor && out.length < 10);
    expect(out.length).toBeGreaterThan(2);
    expect(out.join('')).toBe(`[${TIME}] tool_call Bash (ok)\nargs: {}\nresult:\n${long}`);
    expect(calls.at(-1)!.body).toEqual({ session_id: 's', user: 'ben', from: { ended_at: T, stream_id: 'st', turn_id: 't1' }, limit: 1, acting_user_id: 'ann' });
  });

  it('opens each id that the whole turn prints', async () => {
    const at = `[${TIME}]`;
    const mixed = [
      { id: 's1.0', type: 'user_message', ts: T, text: 'hello' },
      { id: 's1.1', type: 'reasoning', ts: T, text: 'think' },
      { id: 's1.2', type: 'tool_call', ts: T, name: 'Bash', status: 'ok', args: {}, result: 'out' },
      { id: 's1.3', type: 'error', ts: T, status: 529, text: 'overloaded' },
    ];
    coreWith(() => [turn('t1', mixed)]);
    const handle = await handleOf('t1');
    const ids = [...(await read({ turn: handle })).text.matchAll(/, item (\S+)$/gm)].map((m) => m[1]);
    expect(ids).toEqual(mixed.map((item) => item.id));
    const opened: string[] = [];
    for (const item of ids) opened.push((await read({ turn: handle, item })).text);
    expect(opened).toEqual([
      `${at} user_message\nhello`,
      `${at} reasoning\nthink`,
      `${at} tool_call Bash (ok)\nargs: {}\nresult:\nout`,
      `${at} error 529\noverloaded`,
    ]);
  });

  it('refuses an item without turn, and an item that the turn does not hold', async () => {
    const calls = coreWith(() => state().turns);
    expect(await read({ item: 's2.0' })).toMatchObject({ isError: true, text: 'Invalid argument item: give it together with turn.' });
    expect(calls).toEqual([]);
    expect(await read({ turn: await handleOf('t1'), item: 's9.9' })).toMatchObject({ isError: true, text: 'Invalid argument item: turn t1 holds no item s9.9.' });
  });

  it.each([
    ['of another session', (h: string) => edited(h, { session_id: 'other' })],
    ['that cannot be decoded', () => 'nonsense'],
    ['with a negative end time', (h: string) => edited(h, { ended_at: -1 })],
    ['with no turn id', (h: string) => edited(h, { turn_id: 7 })],
  ])('refuses a handle %s and does not ask Core', async (_name, bad) => {
    const calls = coreWith(() => state().turns);
    const handle = await handleOf('t1');
    expect(await read({ turn: bad(handle) })).toMatchObject({ isError: true, text: BAD_TURN });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['whose end time was changed', { ended_at: T + 1 }],
    ['of a turn that is gone, when Core gives an older one', { turn_id: 't0z' }],
    ['of another stream', { stream_id: 'su' }],
    ['of another person than the one Core answers with', { user_id: 'cat' }],
    ['of a turn older than all', { ended_at: 1 }],
  ])('shows no turn for a handle %s', async (_name, fields) => {
    coreWith(() => state().turns);
    const handle = edited(await handleOf('t1'), fields);
    for (const args of [{ turn: handle }, { turn: handle, item: 's2.0' }]) {
      const res = await read(args);
      expect(res.text).toMatch(/^\(this turn is not at this place now.*\)\n$/);
    }
  });

  it.each([[404, 'No readable session with id s.'], [409, 'More than one person']])('answers a %i for a turn as for the overview', async (code, text) => {
    coreWith(() => state().turns);
    const handle = await handleOf('t1');
    const calls = core(() => ({ code, message: 'no', data: { owners: [] } }));
    for (const args of [{ turn: handle }, { turn: handle, item: 's2.0' }]) expect((await read(args)).text).toContain(text);
    expect(calls.map((c) => c.body.acting_user_id)).toEqual(['ann', 'ann']);
  });

  it('refuses a cursor of another view, turn or item, of the old form, or edited', async () => {
    coreWith(() => [turn('t0', [say(long)], { ended_at: T - 1000 }), turn('t1', [say(long.slice(0, 101)), ...items])]);
    const handle = await handleOf('t1');
    const other = await handleOf('t0');
    const cursorOf = async (args: Record<string, unknown>) => /cursor "([^"]+)"$/.exec((await read(args)).text)![1]!;
    const ofTurn = await cursorOf({ turn: handle });
    const ofItem = await cursorOf({ turn: handle, item: 's2.0' });
    const ofOther = await cursorOf({ turn: other });
    const old = edited(ofTurn, { view: undefined });
    const overview = edited(ofTurn, { view: 'overview' });
    for (const args of [
      { cursor: ofTurn },
      { cursor: ofItem },
      { turn: handle, cursor: overview },
      { turn: handle, cursor: ofItem },
      { turn: handle, item: 's2.0', cursor: ofTurn },
      { turn: handle, item: 's1.0', cursor: ofItem },
      { turn: handle, cursor: ofOther },
      { turn: handle, cursor: old },
      { cursor: edited(overview, { view: undefined }) },
      { turn: handle, cursor: edited(ofTurn, { user_id: 'cat' }) },
      { turn: handle, cursor: edited(ofTurn, { ended_at: T - 1 }) },
      { turn: handle, cursor: edited(ofTurn, { hash: '', position: 0 }) },
    ]) {
      expect(await read(args), JSON.stringify(decoded(args.cursor))).toMatchObject({ isError: true, text: BAD });
    }
  });
});

describe('the log of a session call', () => {
  it('holds no argument, text or key', async () => {
    core((r, body) => (r.endsWith('history-session') ? sessionAnswer([turn('t1', [say('sentinel-text')])], body) : { code: 0, data: { sessions: [], next: null } }));
    await read({ session_id: 'sentinel-session', user: 'sentinel-user' });
    await search({ session_id: 'sentinel-part', task_id: 'sentinel-task' });
    const logs = JSON.stringify(h.fixture.logs);
    expect(h.fixture.logs.filter((l) => l.msg === 'mcp tool call')).toHaveLength(2);
    for (const secret of ['sentinel', key, SYSTEM_KEY]) expect(logs).not.toContain(secret);
  });
});

const CORE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../MemoryCore');

// The Panel job of CI installs MemoryPanel only, so this runs where MemoryCore is installed too.
describe.skipIf(!existsSync(join(CORE_DIR, 'node_modules/.bin/tsx')))('over HTTP with a real Core', () => {
  let work: string;
  let server: ChildProcess;
  let panel: PanelFixture;
  let app: Hono;
  let base: string;
  let identity: { port: number; userId: string };
  const people: Record<string, { userId: string; userKey: string; deviceKey: string }> = {};

  async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'mcp-core-'));
    server = spawn(process.execPath, ['--import', 'tsx', 'src/device-capture/e2e-server.ts', work], { cwd: CORE_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    await new Promise<void>((ready, fail) => {
      const see = (chunk: Buffer) => {
        out += chunk.toString();
        if (out.includes('e2e core on')) ready();
      };
      server.stdout!.on('data', see);
      server.stderr!.on('data', see);
      server.on('exit', (code) => fail(new Error(`Core ended with ${code}: ${out.slice(-2000)}`)));
    });
    identity = JSON.parse(readFileSync(join(work, 'core.json'), 'utf8'));
    base = `http://127.0.0.1:${identity.port}`;
    for (const [username, role] of [['root', 'system_admin'], ['boss', 'admin'], ['mate', 'member'], ['out', 'member']]) {
      people[username!] = (await post('/_e2e/person', { username, role })).body;
    }
    // The user that the harness starts with has one session on task 0 and one with no task; `mate` works on task 0, `out` on task 1.
    for (const [userId, sessionId, turnId, task] of [
      [identity.userId, 'on-task-session', 'w1', 0],
      [identity.userId, 'free-session', 'w2', undefined],
      [people.mate!.userId, 'mate-session', 'm1', 0],
      [people.out!.userId, 'out-session', 'o1', 1],
    ] as const) {
      await post('/_e2e/turn', { userId, sessionId, turnId, task, prompt: `prompt of ${sessionId}`, answer: `answer of ${sessionId}` });
    }

    const instances = join(work, 'instances.json');
    writeFileSync(instances, JSON.stringify({ instances: [{ id: 'default', name: 'E2E', gateway_endpoint: base, api_key: 'e2e-gateway-token' }] }));
    panel = await createPanelFixture({ METADATA_INSTANCES_CONFIG: instances, PANEL_EXTENSIONS_SYSTEM_USER_KEY: people.root!.userKey });
    const { buildPanelApp } = await import('../../src/panel/http/app.js');
    app = buildPanelApp(panel.deps);
  }, 60_000);

  afterAll(async () => {
    if (server && server.exitCode === null) {
      const ended = new Promise((r) => server.once('exit', r));
      server.kill('SIGTERM');
      await ended;
    }
    panel?.cleanup();
    vi.unstubAllEnvs();
    if (work) rmSync(work, { recursive: true, force: true });
  });

  const ids = async (userKey: string) => {
    const res = await callTool(app, userKey, 'session_search');
    expect(res.isError, res.text).toBe(false);
    return (res.json().sessions as Array<{ session_id: string }>).map((s) => s.session_id).sort();
  };
  const textOf = (userKey: string, session_id: string) => callTool(app, userKey, 'session_read', { session_id });

  it('a person on the same task opens an item of the shared turn, and no turn of another task with a given handle', async () => {
    const add = (turnId: string, task: number | undefined, prompt: string) =>
      post('/_e2e/turn', { userId: identity.userId, sessionId: 'on-task-session', turnId, task, prompt, answer: 'ok' });
    // A second shared turn with a prompt that is long enough to get an item id in the overview, then a newer turn with no task.
    const shared = `shared words ${'s'.repeat(5_000)}`;
    await add('w3', 0, shared);
    await add('w4', undefined, 'words of no task');
    const boss = (await textOf(people.boss!.userKey, 'on-task-session')).text;
    const handles = { shared: handleIn(boss, 'w3'), private: handleIn(boss, 'w4') };
    const mate = (args: Record<string, unknown>) => callTool(app, people.mate!.userKey, 'session_read', { session_id: 'on-task-session', ...args });

    const overview = (await mate({})).text;
    expect(overview).not.toContain('words of no task');
    const id = /open item (\S+)\)/.exec(overview)![1]!;
    expect((await mate({ turn: handles.shared, item: id })).text).toMatch(new RegExp(`user_message\\n${shared}$`));

    for (const args of [{ turn: handles.private }, { turn: handles.private, item: id }]) {
      const res = await mate(args);
      expect(res.text).toMatch(/^\(this turn is not at this place now.*\)\n$/);
    }
  });

  it('a team admin with no turn reads the sessions of the whole team', async () => {
    expect(await ids(people.boss!.userKey)).toEqual(['free-session', 'mate-session', 'on-task-session', 'out-session']);
    const res = await textOf(people.boss!.userKey, 'free-session');
    expect(res.isError, res.text).toBe(false);
    expect(res.text).toContain('prompt of free-session');
    expect(res.text).toContain('answer of free-session');
  });

  it('a person on the same task reads that session and no other of that person', async () => {
    expect(await ids(people.mate!.userKey)).toEqual(['mate-session', 'on-task-session']);
    expect((await textOf(people.mate!.userKey, 'on-task-session')).text).toContain('prompt of on-task-session');
    expect((await textOf(people.mate!.userKey, 'free-session')).text).toBe('No readable session with id free-session.');
  });

  it('an outsider of the task gets no row, and the same text as for an id that does not exist', async () => {
    expect(await ids(people.out!.userKey)).toEqual(['out-session']);
    expect((await textOf(people.out!.userKey, 'on-task-session')).text).toBe('No readable session with id on-task-session.');
    expect((await textOf(people.out!.userKey, 'no-such-session')).text).toBe('No readable session with id no-such-session.');
  });

  it('a caller with a key of the kind device reads by the same rule, though Core refuses that key', async () => {
    const headers = { authorization: 'Bearer e2e-gateway-token', 'x-tdai-service-id': 'default', 'x-tdai-user-key': people.mate!.deviceKey };
    expect((await post('/v1/devices/history-sessions', {}, headers)).status).toBe(403);
    expect(await ids(people.mate!.deviceKey)).toEqual(['mate-session', 'on-task-session']);
    expect((await textOf(people.mate!.deviceKey, 'free-session')).text).toBe('No readable session with id free-session.');
    expect((await textOf(people.boss!.deviceKey, 'free-session')).text).toContain('prompt of free-session');
  });
});

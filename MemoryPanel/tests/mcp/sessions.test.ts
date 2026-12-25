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

const MORE = /\nmore: call session_read with the same session_id and cursor "([^"]+)"$/;
const BAD = 'Invalid argument cursor: it is not a cursor of this tool and session. Call again without it.';
/** A cursor of the tool with some fields replaced, as a caller that edits one would send it. */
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
    ['a user message', say('hello'), `${at} user_message\nhello`],
    ['an assistant message', { type: 'assistant_message', ts: T, text: 'sure' }, `${at} assistant_message\nsure`],
    ['reasoning', { type: 'reasoning', ts: T, text: 'think' }, `${at} reasoning\nthink`],
    ['a system message', { type: 'system_message', ts: T, text: 'rules' }, `${at} system_message\nrules`],
    ['a tool call with result and error', { type: 'tool_call', ts: T, name: 'Bash', status: 'failed', args: { command: 'ls' }, result: 'out\nput', error: 'boom' }, `${at} tool_call Bash (failed)\nargs: {"command":"ls"}\nresult:\nout\nput\nerror:\nboom`],
    ['a tool call with no result', { type: 'tool_call', ts: T, name: 'Read', status: 'pending', args: {} }, `${at} tool_call Read (pending)\nargs: {}\nno result was recorded`],
    ['an error', { type: 'error', ts: T, status: 529, text: 'overloaded' }, `${at} error 529\noverloaded`],
    ['an item of another type', { type: 'image', ts: T, url: 'u' }, `${at} image\n{"type":"image","ts":${T},"url":"u"}`],
  ])('shows %s', async (_name, item, expected) => {
    coreWith(() => [turn('t1', [item])]);
    expect((await read()).text).toBe(`${header}${expected}\n\n`);
  });

  it.each([
    ['a turn that was not recorded', { recorded: false }, '(the content of this turn was not recorded)'],
    ['a turn with no items now', {}, '(no content is stored for this turn now)'],
  ])('says so for %s', async (_name, o, line) => {
    coreWith(() => [turn('t1', [], o)]);
    expect((await read()).text).toBe(`${header}${line}\n\n`);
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
  const full = (id: string, text: string, ended = TIME) => `=== turn ${id}, ${ended}, task task-1\n[${TIME}] user_message\n${text}\n\n`;

  it('join to the full text of a turn of 100,000 characters, with no pair split', async () => {
    coreWith(() => [turn('t1', [say(long)])]);
    const all = await pages();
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

  /** A session of an older turn and a newer long one, with the first page read. */
  async function halfRead() {
    const state = { turns: [turn('old', [say('the older turn')]), turn('new', [say(long)], { ended_at: T + 1000 })] };
    coreWith(() => state.turns);
    const first = split((await read()).text);
    expect(first.cursor).toBeTruthy();
    return { state, first };
  }
  const newTime = '2026-12-09T04:00:01.000Z';

  it('go on at the position when the turn is the same, also after it moved between the files', async () => {
    const { first } = await halfRead();
    const rest = split((await read({ cursor: first.cursor })).text);
    expect((first.body + rest.body).startsWith(full('new', long, newTime).slice(0, 60_000))).toBe(true);
    expect(rest.body).not.toContain('=== turn new');
  });

  it('show a rebuilt turn again from its start, and say so', async () => {
    const { state, first } = await halfRead();
    state.turns = [state.turns[0]!, turn('new', [say(`changed ${long}`)], { ended_at: T + 1000 })];
    const rest = split((await read({ cursor: first.cursor })).text);
    expect(rest.body.startsWith(`(this turn changed since the last page and is shown again)\n=== turn new, ${newTime}, task task-1\n[${TIME}] user_message\nchanged a`)).toBe(true);
  });

  it('say in one line that a turn is not there, and go on with the next older one', async () => {
    const { state, first } = await halfRead();
    state.turns = [state.turns[0]!];
    const rest = (await read({ cursor: first.cursor })).text;
    const [line, ...others] = rest.split('\n');
    expect(line).toMatch(/^\(turn new is not at this place now.*\)$/);
    expect(others.join('\n')).toBe(full('old', 'the older turn'));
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
    const { first } = await halfRead();
    expect(await read({ cursor: edited(first.cursor!, fields()) })).toMatchObject({ isError: true, text: BAD });
  });

  it('show a turn that was rebuilt shorter than the position again, not as a bad cursor', async () => {
    const { state, first } = await halfRead();
    state.turns = [state.turns[0]!, turn('new', [say('short')], { ended_at: T + 1000 })];
    const res = await read({ cursor: first.cursor });
    expect(res.isError, res.text).toBe(false);
    expect(res.text).toBe(`(this turn changed since the last page and is shown again)\n${full('new', 'short', newTime)}${full('old', 'the older turn')}`);
  });

  it('start the next whole turn from a cursor with position 0 and no hash', async () => {
    // One Core call gives 20 turns, so the cursor after them names the 21st with nothing of it read.
    const turns = Array.from({ length: 21 }, (_, i) => turn(`t${String(i).padStart(2, '0')}`, [say(`q${i}`)], { ended_at: T + i * 1000 }));
    coreWith(() => turns);
    const first = split((await read()).text);
    expect(JSON.parse(Buffer.from(first.cursor!, 'base64url').toString())).toMatchObject({ turn_id: 't00', position: 0, hash: '' });
    const rest = await read({ cursor: first.cursor });
    expect(rest.isError, rest.text).toBe(false);
    expect(rest.text).toBe(full('t00', 'q0'));
  });

  it('start a turn from a cursor with position 0 and a hash, when the page before was already full', async () => {
    // The text of the newer turn is exactly the room of a page, so nothing of the older one fits after it.
    const fits = 'a'.repeat(38_500 - full('new', '', newTime).length);
    coreWith(() => [turn('old', [say('the older turn')]), turn('new', [say(fits)], { ended_at: T + 1000 })]);
    const first = split((await read()).text);
    expect(first.body).toBe(full('new', fits, newTime));
    expect(JSON.parse(Buffer.from(first.cursor!, 'base64url').toString())).toMatchObject({ turn_id: 'old', position: 0, hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await read({ cursor: first.cursor })).text).toBe(full('old', 'the older turn'));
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

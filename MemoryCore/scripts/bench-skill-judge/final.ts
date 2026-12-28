/**
 * The final case set: the team cases as they are, and the own cases that the first sort puts first. It writes the
 * packets of both into one folder, the case file, and the manifest that freezes them with the prompt.
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeError, type Candidate } from "./inventory.js";
import { buildPackets, PROMPT_FILE, sha256, type Manifest } from "./packet.js";
import type { OwnRow } from "./own-packets.js";
import type { OwnCandidate } from "./shortlist.js";
import type { Kind, SortLabel } from "./sort.js";

const MOST = 40;
/** The kinds that the test set holds too few of come first. */
const KIND_ORDER: Kind[] = ["abandoned", "not_applied", "unknown", "completed"];
const RARE_KINDS: Kind[] = ["abandoned", "not_applied"];
const ENOUGH = 8;
/** At most this many cases of one skill and of one session; a kind with too few cases can take up to the second number. */
const LIMIT = 3;
const LIMIT_RARE = 5;

export interface Choice {
  id: string;
  skill: string;
  session: string;
  kind: Kind;
  hard: boolean;
}

export function selectOwn(team: { skill: string; session: string; likely_kind: Kind }[], own: readonly Choice[], most = MOST) {
  const skills = new Map<string, number>();
  const sessions = new Map<string, number>();
  const kinds = new Map<Kind, number>();
  const count = <K>(map: Map<K, number>, key: K) => map.set(key, (map.get(key) ?? 0) + 1);
  for (const c of team) {
    count(skills, c.skill);
    count(sessions, c.session);
    count(kinds, c.likely_kind);
  }
  const picks: { id: string; overLimit: boolean }[] = [];
  const take = (c: Choice, limit: number) => {
    if (team.length + picks.length >= most || picks.some((p) => p.id === c.id)) return;
    const used = Math.max(skills.get(c.skill) ?? 0, sessions.get(c.session) ?? 0);
    if (used >= limit) return;
    picks.push({ id: c.id, overLimit: used >= LIMIT });
    count(skills, c.skill);
    count(sessions, c.session);
    count(kinds, c.kind);
  };
  for (const kind of KIND_ORDER) {
    const of = own.filter((c) => c.kind === kind).sort((a, b) => Number(b.hard) - Number(a.hard) || a.id.localeCompare(b.id));
    for (const c of of) take(c, LIMIT);
    if (RARE_KINDS.includes(kind)) for (const c of of) if ((kinds.get(kind) ?? 0) < ENOUGH) take(c, LIMIT_RARE);
  }
  return picks;
}

type TeamCase = Candidate & { case: string; likely_kind: Kind; hard: boolean };

const readJson = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;
const writeJson = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

export function buildFinal(o: { team: string; tasks: string; teamCases: string; teamManifest: string; own: string; out: string; casesOut: string; freeze: string }) {
  const team = readJson<TeamCase[]>(o.teamCases);
  const rows = readJson<OwnRow[]>(join(o.own, "rows.json"));
  const { labels } = readJson<{ labels: Record<string, SortLabel> }>(join(o.own, "sort.json"));
  const candidates = new Map(readJson<OwnCandidate[]>(join(o.own, "candidates.json")).map((c) => [c.id, c]));
  const choices: Choice[] = rows.flatMap((row) => {
    const label = labels[row.id];
    return label ? [{ id: row.id, skill: row.skill, session: candidates.get(row.window)!.session, kind: label.kind, hard: label.hard }] : [];
  });
  const picks = selectOwn(team, choices);

  rmSync(o.out, { recursive: true, force: true });
  buildPackets({ data: o.team, tasks: o.tasks, rows: team, ids: team.map((c) => c.id), out: o.out });
  const built = readJson<Manifest>(join(o.out, "manifest.json")).packets;
  const before = readJson<Manifest>(o.teamManifest).packets;
  const changed = team.filter((c) => built[c.id] !== before[c.id]).map((c) => c.case);
  if (changed.length) throw new SafeError(`the packets of ${changed.join(", ")} are not those of the accepted manifest`);

  const packets = { ...built };
  const ownCases = picks.map((pick, i) => {
    const row = rows.find((r) => r.id === pick.id)!;
    const label = labels[pick.id]!;
    const candidate = candidates.get(row.window)!;
    cpSync(join(o.own, "packets", pick.id), join(o.out, pick.id), { recursive: true });
    packets[pick.id] = sha256(readFileSync(join(o.out, pick.id, "packet.txt")));
    const { window, ...use } = row;
    return {
      case: `case-${String(team.length + i + 1).padStart(2, "0")}`,
      ...use,
      likely_kind: label.kind,
      hard: label.hard,
      hard_reason: label.reason,
      problem_step_seen: label.step,
      source: "own",
      window,
      signal: candidate.signals,
      overLimit: pick.overLimit,
    };
  });
  const cases = [...team.map((c) => ({ ...c, source: "team" })), ...ownCases];
  mkdirSync(join(o.casesOut, ".."), { recursive: true });
  writeJson(o.casesOut, cases);
  const prompt = sha256(readFileSync(PROMPT_FILE));
  const caseSet = sha256(JSON.stringify(packets));
  writeJson(join(o.out, "manifest.json"), { prompt, caseSet, packets } satisfies Manifest);
  writeJson(o.freeze, { prompt, cases: sha256(readFileSync(o.casesOut)), caseSet, packets });

  const system = readFileSync(PROMPT_FILE, "utf8").length;
  const chars = cases.map((c) => system + readFileSync(join(o.out, c.id, "packet.txt"), "utf8").length);
  const sum = (f: (n: number) => number) => chars.reduce((total, n) => total + f(n), 0);
  const kinds: Record<string, Record<string, number>> = {};
  for (const c of cases) (kinds[c.likely_kind] ??= { team: 0, own: 0 })[c.source]!++;
  return {
    cases: cases.length,
    team: team.length,
    own: ownCases.length,
    kinds,
    under8: KIND_ORDER.filter((k) => cases.filter((c) => c.likely_kind === k).length < ENOUGH),
    overLimit: ownCases.filter((c) => c.overLimit).map((c) => c.case),
    sorted: choices.length,
    chars: { total: sum((n) => n), max: Math.max(...chars) },
    // Both key models: the input by the measured ratio of the dev runs plus their overhead, and the bound of the runner.
    estimate: 2 * sum((n) => Math.ceil(n * 0.55) + 1600 + 1500),
    bound: 2 * sum((n) => Math.ceil(n / 2) + 2500 + 4096),
    teamPacketsUnchanged: existsSync(o.teamManifest) && changed.length === 0,
  };
}

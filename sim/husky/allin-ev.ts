// ============================================================
// All-in EV adjusted results for Husky Hold'em Bench games (research analysis).
//
// usage: npx tsx sim/husky/allin-ev.ts [--json OUT] RUN_DIR...
//
// Reads each run's engine game logs (engine/output/game_log_*.json, which carry
// every player's hole cards) and seat dirs (seat*-<bot>/output/gameid.log). For
// every hand where chips stopped going in before the river while at most one
// player still in the hand had chips behind (so no decision was left), and two
// or more players reached showdown, Oski's actual result is replaced by its
// expected result: for each pot (main and side pots, built from every player's
// total contribution), Oski's equity among the players eligible for it, given
// all their hole cards and the board at that moment, times the pot, minus
// Oski's contribution. Equity is exact for flop and turn all-ins and a seeded
// 20,000-runout Monte Carlo preflop.
//
// Prints per game: hands, net bb/100, all-in EV adjusted bb/100, adjusted hands.
// Caveat: a bust ends Oski's game, and the adjustment does not replay the hands
// that would have followed.
// ============================================================

import * as fs from 'fs';
import * as path from 'path';
import { evaluateHand } from '../../src/core/equity/hand-eval';
import { cardToId } from '../../src/core/cfr/card-utils';
import { Rank, Suit } from '../../src/types/poker';

const BB = 10;
const PREFLOP_SAMPLES = 20000;

function cardId(s: string): number {
  const t = s.trim();
  const r = (t.length === 3 ? 'T' : t[0].toUpperCase()) as Rank;
  return cardToId({ rank: r, suit: t[t.length - 1].toLowerCase() as Suit });
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PotShare { amount: number; eligible: string[] }

/** Main and side pots from total contributions; `live` are the players still in. */
export function buildPots(contrib: Record<string, number>, live: string[]): PotShare[] {
  const levels = [...new Set(live.map(p => contrib[p] ?? 0))].filter(x => x > 0).sort((a, b) => a - b);
  const pots: PotShare[] = [];
  let prev = 0;
  for (const L of levels) {
    let amount = 0;
    for (const v of Object.values(contrib)) amount += Math.max(0, Math.min(v, L) - Math.min(v, prev));
    const eligible = live.filter(p => (contrib[p] ?? 0) >= L);
    if (amount > 0) pots.push({ amount, eligible });
    prev = L;
  }
  // Chips above the top live level (a folded player who put in more) go to the top pot.
  let extra = 0;
  for (const v of Object.values(contrib)) extra += Math.max(0, v - prev);
  if (extra > 0 && pots.length) pots[pots.length - 1].amount += extra;
  return pots;
}

/**
 * Expected chips `hero` collects from `pots`, given every live player's hole
 * cards and the known board. Exact enumeration when 2 or fewer cards are to
 * come, otherwise `samples` seeded random runouts.
 */
export function expectedWinnings(
  hero: string, hands: Record<string, number[]>, board: number[], pots: PotShare[], seed: number, samples = PREFLOP_SAMPLES,
): number {
  const live = Object.keys(hands);
  const dead = new Set<number>([...board, ...live.flatMap(p => hands[p])]);
  const deck = [...Array(52).keys()].filter(c => !dead.has(c));
  const need = 5 - board.length;
  let total = 0, weight = 0;
  const score = (runout: number[]) => {
    const b = [...board, ...runout];
    const rank: Record<string, number> = {};
    for (const p of live) rank[p] = evaluateHand([...hands[p], ...b]);
    let got = 0;
    for (const pot of pots) {
      if (!pot.eligible.includes(hero)) continue;
      const best = Math.max(...pot.eligible.map(p => rank[p]));
      const winners = pot.eligible.filter(p => rank[p] === best);
      if (winners.includes(hero)) got += pot.amount / winners.length;
    }
    total += got; weight++;
  };
  if (need === 0) score([]);
  else if (need === 1) for (const a of deck) score([a]);
  else if (need === 2) for (let i = 0; i < deck.length; i++) for (let j = i + 1; j < deck.length; j++) score([deck[i], deck[j]]);
  else {
    const rnd = mulberry32(seed);
    const d = deck.slice();
    for (let t = 0; t < samples; t++) {
      for (let k = 0; k < need; k++) {
        const j = k + Math.floor(rnd() * (d.length - k));
        [d[k], d[j]] = [d[j], d[k]];
      }
      score(d.slice(0, need));
    }
  }
  return total / Math.max(1, weight);
}

interface EngineAction { player: number; action: string; amount: number }
interface EngineLog {
  rounds: Record<string, { bets?: Record<string, number>; action_sequence?: EngineAction[] }>;
  finalBoard?: string[];
  playerHands?: Record<string, string[]>;
  playerMoney?: { thisGameDelta?: Record<string, number> };
}

export interface HandAdjustment {
  hand: number; street: number; actual: number; expected: number; players: number;
}

/**
 * The all-in adjustment for one engine hand log, or null when the hand does
 * not qualify. `oskiPid` is the client id (the engine's own ids are one lower).
 */
export function adjustHand(log: EngineLog, oskiPid: string, handNo: number): HandAdjustment | null {
  const delta = log.playerMoney?.thisGameDelta ?? {};
  const eidOf = (pid: string) => String(Number(pid) - 1);
  const oski = eidOf(oskiPid);
  if (delta[oskiPid] === undefined) return null;
  const contrib: Record<string, number> = {};
  const folded = new Set<string>();
  const allin = new Set<string>();
  let lastChipStreet = -1;
  let allinAtLast = new Set<string>();
  const streets = Object.keys(log.rounds).map(Number).sort((a, b) => a - b);
  for (const s of streets) {
    const r = log.rounds[String(s)];
    for (const [p, v] of Object.entries(r.bets ?? {})) contrib[p] = (contrib[p] ?? 0) + Number(v);
    for (const a of r.action_sequence ?? []) {
      const p = String(a.player);
      if (a.action === 'FOLD') { folded.add(p); continue; }
      if (a.action === 'ALL IN' || a.action === 'ALL_IN') allin.add(p);
      if ((a.amount ?? 0) > 0) {
        lastChipStreet = s;
        allinAtLast = new Set(allin);
      }
    }
  }
  const live = Object.keys(contrib).filter(p => !folded.has(p) && contrib[p] > 0);
  if (!live.includes(oski) || live.length < 2 || allin.size === 0) return null;
  if (lastChipStreet < 0 || lastChipStreet >= 3) return null;
  // When the last chips went in, every player who reached showdown but one was
  // already all-in, so no betting decision remained among them.
  if (live.filter(p => !allinAtLast.has(p)).length > 1) return null;
  const hands: Record<string, number[]> = {};
  for (const p of live) {
    const h = log.playerHands?.[p];
    if (!h || h.length !== 2) return null;
    hands[p] = h.map(cardId);
  }
  const boardLen = lastChipStreet === 0 ? 0 : lastChipStreet + 2;
  const board = (log.finalBoard ?? []).slice(0, boardLen).map(cardId);
  if (board.length !== boardLen) return null;
  const pots = buildPots(contrib, live);
  const ev = expectedWinnings(oski, hands, board, pots, handNo * 7919 + 17) - (contrib[oski] ?? 0);
  return { hand: handNo, street: lastChipStreet, actual: delta[oskiPid], expected: ev, players: live.length };
}

export interface GameAdjustment {
  run: string; hands: number; net: number; adjustedNet: number; bb100: number; adjustedBb100: number;
  allins: HandAdjustment[];
}

export function adjustGame(runDir: string): GameAdjustment | null {
  const seat = fs.readdirSync(runDir).find(d => /^seat\d+-oski$/.test(d));
  if (!seat) return null;
  const oskiPid = fs.readFileSync(path.join(runDir, seat, 'output', 'gameid.log'), 'utf8').trim().split(/\s+/).pop()!;
  const out = path.join(runDir, 'engine', 'output');
  let hands = 0, net = 0, adj = 0;
  const allins: HandAdjustment[] = [];
  for (const f of fs.readdirSync(out)) {
    const m = /^game_log_(\d+)_/.exec(f);
    if (!m) continue;
    const log = JSON.parse(fs.readFileSync(path.join(out, f), 'utf8')) as EngineLog;
    const d = log.playerMoney?.thisGameDelta;
    if (!d) continue;
    hands++;
    const mine = d[oskiPid] ?? 0;
    net += mine;
    const a = adjustHand(log, oskiPid, Number(m[1]));
    if (a) { allins.push(a); adj += a.expected - a.actual; }
  }
  if (!hands) return null;
  const bb100 = (x: number) => Math.round((x / BB / hands) * 100 * 100) / 100;
  return { run: path.basename(runDir), hands, net, adjustedNet: net + adj, bb100: bb100(net), adjustedBb100: bb100(net + adj), allins };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let jsonOut: string | null = null;
  const dirs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') jsonOut = args[++i];
    else dirs.push(args[i]);
  }
  const games: GameAdjustment[] = [];
  for (const d of dirs) {
    const g = adjustGame(d);
    if (!g) { console.log(`${path.basename(d)}: no oski seat or no logs`); continue; }
    games.push(g);
    console.log(`${g.run}: hands ${g.hands}  net ${g.bb100} bb/100  all-in EV adjusted ${g.adjustedBb100} bb/100  (${g.allins.length} all-in hands adjusted, ${Math.round(g.adjustedNet - g.net)} chips)`);
  }
  if (games.length) {
    const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
    console.log(`mean over ${games.length} games: net ${mean(games.map(g => g.bb100)).toFixed(2)}, adjusted ${mean(games.map(g => g.adjustedBb100)).toFixed(2)} bb/100`);
  }
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(games, null, 1));
}

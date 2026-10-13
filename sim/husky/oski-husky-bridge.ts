// ============================================================
// Oski bridge for a local Husky Hold'em Bench table (research evaluation only).
//
// Reads one HuskyRequest per line on stdin ({"id": n, ...}, see convert.ts),
// asks DecisionEngine for a move (one engine per hand), and writes
// {"id": n, "action": "fold|check|call|raise|allin", "to"?: n, "reasoning": "..."}
// per line on stdout. Logs go to stderr. {"id": n, "ping": true} answers "pong".
// ============================================================

import '../fake-idb';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { recordPreflop } from '../../src/core/exploit/preflop-reads';
import { recordPostflop } from '../../src/core/exploit/fold-reads';
import { DecisionEngine } from '../../src/core/engine';
import { HuskyRequest, toGameState, toReply } from './convert';

const engines = new Map<number, DecisionEngine>();
function engineFor(handId: number): DecisionEngine {
  let e = engines.get(handId);
  if (!e) {
    e = new DecisionEngine();
    // No opponent tracking: play the engine's equilibrium-style defaults.
    (e as unknown as { tracker: { loadStats: () => Promise<void> } }).tracker.loadStats = async () => {};
    engines.set(handId, e);
    if (engines.size > 50) engines.delete(engines.keys().next().value as number);
  }
  return e;
}
// ---- Preflop re-raise reads (src/core/exploit/preflop-reads.ts) ----
// Every finished hand's preflop actions feed the reads. The complete history
// comes from the seat's own hand_end records in $OSKI_RUN_DIR/oski-decisions.jsonl
// (public actions only: the seat observes every broadcast). A hand without a
// hand_end record falls back to the last history this bridge was sent for it,
// which stops at hero's last decision.
const LOG = process.env.OSKI_RUN_DIR ? path.join(process.env.OSKI_RUN_DIR, 'oski-decisions.jsonl') : null;
let logOffset = 0;
let logRest = '';
const recorded = new Set<number>();
const lastSeen = new Map<number, HuskyRequest>();
let lastBB = 10;

function recordHand(handId: number, seats: string[], history: HuskyRequest['history'], bb: number): void {
  if (recorded.has(handId)) return;
  recorded.add(handId);
  lastSeen.delete(handId);
  recordPreflop(seats, history.filter(a => a.street === 0).map(a => ({ player: a.player, type: a.type, to: a.to })), bb);
  recordPostflop(history.filter(a => a.street > 0).map(a => ({ street: a.street, player: a.player, type: a.type, to: a.to })));
}

function ingestFinishedHands(current: number): void {
  if (LOG) {
    try {
      const size = fs.statSync(LOG).size;
      if (size > logOffset) {
        const fd = fs.openSync(LOG, 'r');
        const buf = Buffer.alloc(size - logOffset);
        fs.readSync(fd, buf, 0, buf.length, logOffset);
        fs.closeSync(fd);
        logOffset = size;
        const lines = (logRest + buf.toString('utf8')).split('\n');
        logRest = lines.pop() ?? '';
        for (const l of lines) {
          if (!l.includes('"hand_end"')) continue;
          try {
            const r = JSON.parse(l) as { type: string; hand: number; seats: string[]; history: HuskyRequest['history'] };
            if (r.type === 'hand_end' && Array.isArray(r.history)) recordHand(r.hand, r.seats ?? [], r.history, lastBB);
          } catch { /* partial or foreign line */ }
        }
      }
    } catch { /* no log yet */ }
  }
  for (const [h, req] of lastSeen) {
    if (h < current) recordHand(h, req.seats, req.history, req.bigBlind);
  }
}

console.log = (...a: unknown[]) => process.stderr.write(a.map(String).join(' ') + '\n');

async function handle(line: string): Promise<string> {
  const req = JSON.parse(line) as HuskyRequest & { ping?: boolean };
  if (req.ping) return JSON.stringify({ id: req.id, pong: true });
  try {
    lastBB = req.bigBlind || lastBB;
    ingestFinishedHands(req.handId);
    lastSeen.set(req.handId, req);
    const state = toGameState(req);
    const d = await engineFor(req.handId).decide(state);
    return JSON.stringify({ id: req.id, ...toReply(d, state) });
  } catch (e) {
    const facing = req.currentBet > (req.streetBets?.[req.hero] ?? 0);
    return JSON.stringify({ id: req.id, action: facing ? 'fold' : 'check', reasoning: `bridge error: ${String(e)}`, error: true });
  }
}

// Answer in order: decisions are sequential for one seat.
let chain = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  chain = chain.then(async () => { process.stdout.write((await handle(line)) + '\n'); });
});

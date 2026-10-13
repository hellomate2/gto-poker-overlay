// ============================================================
// Oski bridge for a local Husky Hold'em Bench table (research evaluation only).
//
// Reads one HuskyRequest per line on stdin ({"id": n, ...}, see convert.ts),
// asks DecisionEngine for a move (one engine per hand), and writes
// {"id": n, "action": "fold|check|call|raise|allin", "to"?: n, "reasoning": "..."}
// per line on stdout. Logs go to stderr. {"id": n, "ping": true} answers "pong".
// ============================================================

import '../fake-idb';
import * as readline from 'readline';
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
console.log = (...a: unknown[]) => process.stderr.write(a.map(String).join(' ') + '\n');

async function handle(line: string): Promise<string> {
  const req = JSON.parse(line) as HuskyRequest & { ping?: boolean };
  if (req.ping) return JSON.stringify({ id: req.id, pong: true });
  try {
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

// ============================================================
// Husky Hold'em Bench request -> engine GameState (research evaluation only).
//
// The Python SimplePlayer (outside this repo) turns the bench's RoundStateClient
// snapshots into one HuskyRequest per decision. Bench conventions:
//   - seats: dealt players in table (connection) order; the SB is the seat the
//     bench's "dealer button" points at, the BB is the next one, so the real
//     button (last to act postflop) is the seat before the SB.
//   - stacks: start-of-hand chips; committed: chips put in this hand so far
//     (blinds included); streetBets: chips put in on the current street.
//   - history: per-street actions with `to` = the player's street total after
//     the action and `paid` = chips added by it. Blinds are not in history.
// Engine conventions (sim/ring.ts): Player.stack is chips behind, currentBet is
// this street's commitment, raise/bet amounts are raise-to, call amounts are
// chips paid, minRaise is a raise-to amount.
// ============================================================

import { Action, ActionType, Card, GameState, Player, Position, Rank, Street, Suit } from '../../src/types/poker';

export const STREETS: Street[] = ['preflop', 'flop', 'turn', 'river'];

export type HuskyActionType = 'fold' | 'check' | 'call' | 'raise' | 'allin';

export interface HuskyHistoryAction {
  street: number;        // 0 preflop .. 3 river
  player: string;
  type: HuskyActionType;
  to: number;            // player's street total after the action
  paid: number;          // chips added by the action
}

export interface HuskyRequest {
  id?: number;
  handId: number;
  hero: string;
  hole: string[];        // e.g. ["As", "Td"]
  board: string[];
  bigBlind: number;
  smallBlind: number;
  seats: string[];       // dealt players, table order
  sb: string;
  bb: string;
  stacks: Record<string, number>;
  committed: Record<string, number>;
  streetBets: Record<string, number>;
  street: number;
  currentBet: number;
  history: HuskyHistoryAction[];
}

export function parseCard(s: string): Card {
  const t = s.trim();
  const r = t.length === 3 ? 'T' : t[0].toUpperCase();   // "10h" -> T
  return { rank: r as Rank, suit: t[t.length - 1].toLowerCase() as Suit };
}

/** Positions for seats listed starting at the SB (same table templates as sim/ring.ts). */
export function positionsFromSB(n: number): Position[] {
  const t: Record<number, Position[]> = {
    2: ['SB', 'BB'],
    3: ['SB', 'BB', 'BTN'],
    4: ['SB', 'BB', 'CO', 'BTN'],
    5: ['SB', 'BB', 'UTG', 'CO', 'BTN'],
    6: ['SB', 'BB', 'UTG', 'MP', 'CO', 'BTN'],
  };
  const p = t[n];
  if (!p) throw new Error(`unsupported table size ${n}`);
  return p;
}

export function toGameState(req: HuskyRequest): GameState {
  const n = req.seats.length;
  const sbIdx = req.seats.indexOf(req.sb);
  if (sbIdx < 0) throw new Error(`SB ${req.sb} not among dealt seats`);
  const pos = positionsFromSB(n);
  // Heads-up the SB is the dealer; otherwise the button sits just before the SB.
  const dealerIdx = n === 2 ? sbIdx : (sbIdx - 1 + n) % n;

  const bb = req.bigBlind, sb = req.smallBlind;
  const actionHistory: Record<Street, Action[]> = { preflop: [], flop: [], turn: [], river: [] };
  const folded = new Set<string>();
  let minInc = bb;
  let streetIdx = -1;
  let level = 0;
  for (const a of req.history) {
    if (a.street !== streetIdx) {
      streetIdx = a.street;
      level = a.street === 0 ? bb : 0;
      minInc = bb;
    }
    const st = STREETS[Math.min(Math.max(a.street, 0), 3)];
    let type: ActionType;
    let amount: number | undefined;
    if (a.type === 'fold') { type = 'fold'; folded.add(a.player); }
    else if (a.type === 'check' || (a.type === 'call' && a.paid <= 0)) type = 'check';
    else if (a.type === 'call' || a.to <= level) { type = 'call'; amount = a.paid; }
    else {
      // raise / all-in above the live bet: a raise-to target
      type = st !== 'preflop' && level === 0 ? 'bet' : 'raise';
      amount = a.to;
      if (a.to - level >= minInc) minInc = a.to - level;
      level = a.to;
    }
    actionHistory[st].push(amount !== undefined ? { type, amount, playerName: a.player } : { type, playerName: a.player });
  }
  // Current street's minimum raise increment (history may end on an earlier street).
  if (streetIdx !== req.street) minInc = bb;

  const players: (Player & { folded: boolean })[] = req.seats.map((id, i) => {
    const committed = req.committed[id] ?? 0;
    return {
      name: id,
      stack: Math.max(0, (req.stacks[id] ?? 0) - committed),
      position: pos[(i - sbIdx + n) % n],
      isDealer: i === dealerIdx,
      isSittingOut: false,
      seatIndex: i,
      isHero: id === req.hero,
      currentBet: req.streetBets[id] ?? 0,
      hasActed: false,
      folded: folded.has(id),
    };
  });
  const heroIdx = req.seats.indexOf(req.hero);
  if (heroIdx < 0) throw new Error(`hero ${req.hero} not among dealt seats`);
  const hole = req.hole.map(parseCard);
  const pot = req.seats.reduce((s, id) => s + (req.committed[id] ?? 0), 0);

  return {
    tableId: 'husky', handNumber: req.handId, street: STREETS[Math.min(req.street, 3)], pot, sidePots: [],
    heroCards: [hole[0], hole[1]], communityCards: req.board.map(parseCard),
    players, heroIndex: heroIdx, dealerIndex: dealerIdx, activePlayerIndex: heroIdx,
    currentBet: req.currentBet, minRaise: req.currentBet + minInc,
    bigBlind: bb, smallBlind: sb, actionHistory, isOurTurn: true, timestamp: Date.now(),
  };
}

export interface HuskyReply { action: HuskyActionType; to?: number; reasoning?: string }

/** Engine decision -> bench-level intent. `to` is a street raise-to total. */
export function toReply(
  d: { action: ActionType; amount?: number; reasoning?: string },
  state: GameState,
): HuskyReply {
  const hero = state.players[state.heroIndex];
  const toCall = Math.max(0, state.currentBet - hero.currentBet);
  const maxTo = hero.currentBet + hero.stack;
  const reasoning = d.reasoning;
  if (d.action === 'fold') return { action: toCall > 0 ? 'fold' : 'check', reasoning };
  if (d.action === 'check') return { action: toCall > 0 ? 'fold' : 'check', reasoning };
  if (d.action === 'call') return { action: toCall > 0 ? 'call' : 'check', reasoning };
  const to = d.action === 'allin' || d.amount === undefined || !isFinite(d.amount) ? maxTo : Math.round(d.amount);
  if (to >= maxTo) return { action: 'allin', to: maxTo, reasoning };
  if (to <= state.currentBet) return { action: toCall > 0 ? 'call' : 'check', reasoning };
  return { action: 'raise', to, reasoning };
}

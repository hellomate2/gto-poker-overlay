import { afterEach, describe, expect, it } from 'vitest';
import '../sim/fake-idb';
import { HuskyRequest, toGameState } from '../sim/husky/convert';
import { getGTOAdvice } from '../src/core/ranges/gto-advisor';
import { DecisionEngine } from '../src/core/engine';
import { resetEngineFlags, setEngineFlags } from '../src/core/engine-flags';
import {
  aggressorRangeShare, getPreflopRead, recordPreflop, reraiseRate, resetPreflopReads, POP_RERAISE_RATE,
} from '../src/core/exploit/preflop-reads';

afterEach(() => { resetEngineFlags(); resetPreflopReads(); });

// Prereg1 g01 hand 10 (Husky bench, 1,000bb stacks): hero (seat a, MP) put
// 5,486 of 10,007 chips into a raise war with TT, then faced an all-in with
// 4,194 more to call into a 20,678 pot (a 17% price) and folded.
const hand10: HuskyRequest = {
  handId: 10, hero: 'a', hole: ['Td', 'Tc'], board: [], bigBlind: 10, smallBlind: 5,
  seats: ['a', 'b', 'c', 'd', 'e', 'f'], sb: 'e', bb: 'f',
  stacks: { a: 10007, b: 9980, c: 10000, d: 10000, e: 7300, f: 10000 },
  committed: { a: 5486, b: 0, c: 0, d: 0, e: 7300, f: 3824 },
  streetBets: { a: 5486, b: 0, c: 0, d: 0, e: 7300, f: 3824 },
  street: 0, currentBet: 7300,
  history: [
    { street: 0, player: 'b', type: 'fold', to: 0, paid: 0 },
    { street: 0, player: 'c', type: 'fold', to: 0, paid: 0 },
    { street: 0, player: 'd', type: 'fold', to: 0, paid: 0 },
    { street: 0, player: 'a', type: 'raise', to: 26, paid: 26 },
    { street: 0, player: 'e', type: 'raise', to: 30, paid: 25 },
    { street: 0, player: 'f', type: 'raise', to: 70, paid: 60 },
    { street: 0, player: 'a', type: 'raise', to: 158, paid: 132 },
    { street: 0, player: 'e', type: 'raise', to: 184, paid: 154 },
    { street: 0, player: 'a', type: 'raise', to: 320, paid: 162 },
    { street: 0, player: 'f', type: 'call', to: 424, paid: 354 },
    { street: 0, player: 'e', type: 'raise', to: 504, paid: 320 },
    { street: 0, player: 'a', type: 'raise', to: 1158, paid: 838 },
    { street: 0, player: 'f', type: 'call', to: 1158, paid: 734 },
    { street: 0, player: 'e', type: 'raise', to: 1662, paid: 1158 },
    { street: 0, player: 'a', type: 'raise', to: 5486, paid: 4328 },
    { street: 0, player: 'f', type: 'call', to: 3824, paid: 2666 },
    { street: 0, player: 'e', type: 'allin', to: 7300, paid: 5638 },
  ],
};

/** Fresh 1,000bb spot: seat e opens, hero (f, BTN... here BB) 3-bets, e jams. */
function freshJam(hole: [string, string]): HuskyRequest {
  return {
    handId: 3, hero: 'f', hole, board: [], bigBlind: 10, smallBlind: 5,
    seats: ['a', 'b', 'c', 'd', 'e', 'f'], sb: 'e', bb: 'f',
    stacks: { a: 10000, b: 10000, c: 10000, d: 10000, e: 10000, f: 10000 },
    committed: { a: 0, b: 0, c: 0, d: 0, e: 10000, f: 90 },
    streetBets: { a: 0, b: 0, c: 0, d: 0, e: 10000, f: 90 },
    street: 0, currentBet: 10000,
    history: [
      { street: 0, player: 'a', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'b', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'c', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'd', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'e', type: 'raise', to: 30, paid: 25 },
      { street: 0, player: 'f', type: 'raise', to: 90, paid: 80 },
      { street: 0, player: 'e', type: 'allin', to: 10000, paid: 9970 },
    ],
  };
}

/** Hero (a) faces a 5-bet to 1,500 from seat e at 1,000bb: no chart covers it. */
function fiveBet(hole: [string, string]): HuskyRequest {
  return {
    handId: 4, hero: 'a', hole, board: [], bigBlind: 10, smallBlind: 5,
    seats: ['a', 'b', 'c', 'd', 'e', 'f'], sb: 'e', bb: 'f',
    stacks: { a: 10000, b: 10000, c: 10000, d: 10000, e: 10000, f: 10000 },
    committed: { a: 600, b: 0, c: 0, d: 0, e: 1500, f: 10 },
    streetBets: { a: 600, b: 0, c: 0, d: 0, e: 1500, f: 10 },
    street: 0, currentBet: 1500,
    history: [
      { street: 0, player: 'b', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'c', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'd', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'a', type: 'raise', to: 25, paid: 25 },
      { street: 0, player: 'e', type: 'raise', to: 100, paid: 95 },
      { street: 0, player: 'f', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'a', type: 'raise', to: 600, paid: 575 },
      { street: 0, player: 'e', type: 'raise', to: 1500, paid: 1400 },
    ],
  };
}

/** Make `name` look like a player who re-raised `rr` of `opps` raises it faced. */
function feedReads(name: string, opps: number, rr: number): void {
  for (let i = 0; i < opps; i++) {
    recordPreflop(['x', name], [
      { player: 'x', type: 'raise', to: 25 },
      { player: name, type: i < rr ? 'raise' : 'fold', to: i < rr ? 80 : 0 },
    ], 10);
  }
}

const advice = (r: HuskyRequest) => getGTOAdvice(toGameState(r))!;

describe('preflop-reads', () => {
  it('counts re-raise opportunities and re-raises, and shrinks toward the population rate', () => {
    recordPreflop(['p', 'q', 'r'], [
      { player: 'p', type: 'raise', to: 25 },
      { player: 'q', type: 'raise', to: 80 },
      { player: 'r', type: 'fold', to: 0 },
      { player: 'p', type: 'allin', to: 10000 },
      { player: 'q', type: 'allin', to: 4000 },   // all-in call for less: not a raise
    ], 10);
    expect(getPreflopRead('p')).toMatchObject({ hands: 1, opps: 1, reraises: 1, jams: 1 });
    expect(getPreflopRead('q')).toMatchObject({ hands: 1, opps: 2, reraises: 1, jams: 1 });
    expect(getPreflopRead('r')).toMatchObject({ hands: 1, opps: 1, reraises: 0, jams: 0 });
    expect(reraiseRate('nobody')).toBe(POP_RERAISE_RATE);
  });

  it('widens the range of a frequent re-raiser and narrows a passive one', () => {
    feedReads('maniac', 100, 50);
    feedReads('nit', 100, 1);
    expect(aggressorRangeShare('maniac', 4, false)).toBeGreaterThan(5 * aggressorRangeShare('unknown', 4, false));
    expect(aggressorRangeShare('nit', 2, false)).toBeLessThan(aggressorRangeShare('unknown', 2, false));
  });
});

describe('DEEP_PREFLOP: deep jams priced by pot odds', () => {
  it('flag off: folds TT getting 4.9:1 after putting in 55% of its stack (the recorded hand)', () => {
    expect(advice(hand10).actions[0].action).toBe('Fold');
  });

  it('flag on: calls that spot', () => {
    setEngineFlags({ DEEP_PREFLOP: true });
    const a = advice(hand10);
    expect(a.actions[0].action).not.toBe('Fold');
    expect(a.scenario).toContain('odds:');
  });

  it('flag on, unknown jammer, nothing sunk: AA calls, T9s and KJo fold', () => {
    setEngineFlags({ DEEP_PREFLOP: true });
    expect(advice(freshJam(['Ah', 'Ad'])).actions[0].action).not.toBe('Fold');
    expect(advice(freshJam(['9d', 'Td'])).actions[0].action).toBe('Fold');
    expect(advice(freshJam(['Kh', 'Jc'])).actions[0].action).toBe('Fold');
  });

  it('flag on: AQo folds to an unknown jammer but calls one who re-raises half the time', () => {
    setEngineFlags({ DEEP_PREFLOP: true });
    expect(advice(freshJam(['Ah', 'Qc'])).actions[0].action).toBe('Fold');
    feedReads('e', 100, 50);
    expect(advice(freshJam(['Ah', 'Qc'])).actions[0].action).not.toBe('Fold');
  });

  it('engine: the called jam survives the soundness gate', async () => {
    setEngineFlags({ DEEP_PREFLOP: true, BLUEPRINT: false });
    const d = await new DecisionEngine().decide(toGameState(hand10));
    expect(['call', 'allin']).toContain(d.action);
  });
});

describe('DEEP_PREFLOP: raise wars outside the charts', () => {
  it('flag off: re-raises TT into a 1,000bb 5-bet (equity vs a random hand)', async () => {
    setEngineFlags({ BLUEPRINT: false });
    const d = await new DecisionEngine().decide(toGameState(fiveBet(['Td', 'Tc'])));
    expect(d.action).toBe('raise');
  });

  it('flag on: does not re-raise TT into an unknown 5-bettor, but does against a maniac', async () => {
    setEngineFlags({ DEEP_PREFLOP: true, BLUEPRINT: false });
    const unknown = await new DecisionEngine().decide(toGameState(fiveBet(['Td', 'Tc'])));
    expect(['fold', 'call']).toContain(unknown.action);
    expect(unknown.reasoning).toContain('deep 5-bet spot');
    feedReads('e', 100, 50);
    const maniac = await new DecisionEngine().decide(toGameState(fiveBet(['Td', 'Tc'])));
    expect(['raise', 'allin']).toContain(maniac.action);
  });

  it('flag on: a 1,000bb 4-bet where the 100bb chart says all-in goes to the deep path (prereg1 g04 hand 115, 88)', async () => {
    setEngineFlags({ DEEP_PREFLOP: true, BLUEPRINT: false });
    // CO (d) opens, hero BTN (e... here seat a is BTN) 3-bets, CO 4-bets.
    const r: HuskyRequest = {
      handId: 115, hero: 'a', hole: ['8h', '8s'], board: [], bigBlind: 10, smallBlind: 5,
      seats: ['a', 'b', 'c', 'd', 'e', 'f'], sb: 'b', bb: 'c',
      stacks: { a: 11184, b: 10000, c: 10000, d: 10000, e: 10000, f: 10000 },
      committed: { a: 60, b: 5, c: 10, d: 0, e: 0, f: 184 },
      streetBets: { a: 60, b: 5, c: 10, d: 0, e: 0, f: 184 },
      street: 0, currentBet: 184,
      history: [
        { street: 0, player: 'd', type: 'fold', to: 0, paid: 0 },
        { street: 0, player: 'e', type: 'fold', to: 0, paid: 0 },
        { street: 0, player: 'f', type: 'raise', to: 20, paid: 20 },
        { street: 0, player: 'a', type: 'raise', to: 60, paid: 60 },
        { street: 0, player: 'b', type: 'fold', to: 0, paid: 0 },
        { street: 0, player: 'c', type: 'fold', to: 0, paid: 0 },
        { street: 0, player: 'f', type: 'raise', to: 184, paid: 164 },
      ],
    };
    const off = getGTOAdvice(toGameState(r))!;
    const d = await new DecisionEngine().decide(toGameState(r));
    if (off.actions.some(a => /all/i.test(a.action))) expect(d.reasoning).toContain('deep');
    expect(d.action).not.toBe('allin');
  });

  it('flag on: AA still re-raises an unknown 5-bettor', async () => {
    setEngineFlags({ DEEP_PREFLOP: true, BLUEPRINT: false });
    const d = await new DecisionEngine().decide(toGameState(fiveBet(['Ad', 'Ac'])));
    expect(['raise', 'allin']).toContain(d.action);
  });
});

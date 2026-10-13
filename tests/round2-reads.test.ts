import { afterEach, describe, expect, it } from 'vitest';
import '../sim/fake-idb';
import { HuskyRequest, toGameState } from '../sim/husky/convert';
import { DecisionEngine } from '../src/core/engine';
import { resetEngineFlags, setEngineFlags } from '../src/core/engine-flags';
import { getPreflopRead, recordPreflop, resetPreflopReads, warRangeShare, warRates } from '../src/core/exploit/preflop-reads';
import { playerRangeShare } from '../src/core/ranges/gto-advisor';
import { recordPostflop, resetFoldReads, trustedAggressionRate } from '../src/core/exploit/fold-reads';
import { cardToId } from '../src/core/cfr/card-utils';
import { BotDecision, Rank, Suit } from '../src/types/poker';

afterEach(() => { resetEngineFlags(); resetPreflopReads(); resetFoldReads(); });

const id = (s: string) => cardToId({ rank: s[0] as Rank, suit: s[1] as Suit });

/** A raise war: x opens, `name` 3-bets, x 4-bets, `name` raises again (or folds). */
function war(name: string, n: number, again: number): void {
  for (let i = 0; i < n; i++) {
    recordPreflop(['x', name], [
      { player: 'x', type: 'raise', to: 25 },
      { player: name, type: 'raise', to: 80 },
      { player: 'x', type: 'raise', to: 200 },
      { player: name, type: i < again ? 'raise' : 'fold', to: i < again ? 500 : 0 },
    ], 10);
  }
}

describe('WAR_READS range model', () => {
  it('splits re-raise decisions into first re-raises and raise-war re-raises', () => {
    war('p', 1, 1);
    const r = getPreflopRead('p')!;
    expect([r.firstOpps, r.firstRaises, r.warOpps, r.warRaises]).toEqual([1, 1, 1, 1]);
    const x = getPreflopRead('x')!;
    expect([x.openOpps, x.opens, x.warOpps, x.warRaises]).toEqual([1, 1, 1, 1]);
  });

  it('keeps the range wide for a player who always raises again, narrows it for one who rarely does', () => {
    war('always', 100, 100);
    war('rarely', 100, 10);
    expect(warRates('always').war).toBeGreaterThan(0.9);
    const a2 = warRangeShare('always', 2, 2, false), a1 = warRangeShare('always', 2, 1, false);
    expect(a2 / a1).toBeGreaterThan(0.9);
    expect(warRangeShare('rarely', 2, 2, false)).toBeLessThan(0.3 * warRangeShare('rarely', 2, 1, false));
  });

  it('playerRangeShare follows the flag', () => {
    war('always', 100, 100);
    const s = toGameState({
      handId: 1, hero: 'h', hole: ['Td', 'Tc'], board: [], bigBlind: 10, smallBlind: 5,
      seats: ['h', 'always', 'c'], sb: 'c', bb: 'h',
      stacks: { h: 10000, always: 10000, c: 10000 }, committed: { h: 200, always: 500, c: 5 },
      streetBets: { h: 200, always: 500, c: 5 }, street: 0, currentBet: 500,
      history: [
        { street: 0, player: 'always', type: 'raise', to: 80, paid: 80 },
        { street: 0, player: 'c', type: 'fold', to: 0, paid: 0 },
        { street: 0, player: 'h', type: 'raise', to: 200, paid: 190 },
        { street: 0, player: 'always', type: 'raise', to: 500, paid: 420 },
      ],
    });
    const off = playerRangeShare(s, 'always', false, 3);
    setEngineFlags({ WAR_READS: true });
    const on = playerRangeShare(s, 'always', false, 3);
    // The player opened and raised again: under WAR_READS its width is its open
    // width times its raise-again rate, not the level model's re-raise width.
    expect(on).toBeCloseTo(warRangeShare('always', 1, 2, false), 10);
    expect(on).not.toBeCloseTo(off, 3);
  });
});

/** `name` faced `n` flop bets and raised `raises` of them; had `betOpps` chances to bet and bet `bets`. */
function feedPost(name: string, n: number, raises: number, betOpps: number, bets: number): void {
  for (let i = 0; i < n; i++) {
    recordPostflop([
      { street: 1, player: 'x', type: 'raise', to: 30 },
      { street: 1, player: name, type: i < raises ? 'raise' : 'call', to: i < raises ? 90 : 30 },
    ]);
  }
  for (let i = 0; i < betOpps; i++) {
    recordPostflop([{ street: 1, player: name, type: i < bets ? 'raise' : 'check', to: i < bets ? 20 : 0 }]);
  }
}

// sixmax1-g12 hand 925 shape: hero K8s on 8c8s9d bet, villain raised, hero
// raised, villain raised again; hero to act facing the third raise.
function raiseWar(): HuskyRequest {
  return {
    handId: 925, hero: 'h', hole: ['Kd', '8d'], board: ['8c', '8s', '9d'], bigBlind: 10, smallBlind: 5,
    seats: ['h', 'v', 'c'], sb: 'h', bb: 'v',
    stacks: { h: 34108, v: 30000, c: 10000 },
    committed: { h: 21 + 200, v: 21 + 600, c: 0 },
    streetBets: { h: 200, v: 600 }, street: 1, currentBet: 600,
    history: [
      { street: 0, player: 'c', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'h', type: 'raise', to: 21, paid: 16 },
      { street: 0, player: 'v', type: 'call', to: 21, paid: 11 },
      { street: 1, player: 'h', type: 'raise', to: 32, paid: 32 },
      { street: 1, player: 'v', type: 'raise', to: 80, paid: 80 },
      { street: 1, player: 'h', type: 'raise', to: 200, paid: 168 },
      { street: 1, player: 'v', type: 'raise', to: 600, paid: 520 },
    ],
  };
}

const dec = (action: BotDecision['action']): BotDecision => ({
  action, amount: action === 'raise' ? 1800 : undefined, confidence: 1, reasoning: 'base',
  mixedStrategy: { fold: 0, check: 0, call: 0, bets: [] },
});
const run = (eng: DecisionEngine, d: BotDecision, r: HuskyRequest) => {
  const s = toGameState(r);
  return (eng as unknown as { postflopReadsDefense: (d: BotDecision, s: unknown, h: [number, number], b: number[]) => BotDecision })
    .postflopReadsDefense(d, s, [id(r.hole[0]), id(r.hole[1])], r.board.map(id));
};

describe('POSTFLOP_READS', () => {
  it('needs a trusted read', () => {
    feedPost('v', 5, 0, 0, 0);
    expect(trustedAggressionRate('v', true)).toBeUndefined();
  });

  it('stops re-raising trips with a weak kicker into a player who almost never raises', () => {
    setEngineFlags({ POSTFLOP_READS: true });
    feedPost('v', 200, 1, 0, 0);
    const out = run(new DecisionEngine(), dec('raise'), raiseWar());
    expect(['call', 'fold']).toContain(out.action);
    expect(out.reasoning).toContain('[reads:');
  });

  it('keeps the raise against a player who raises half its hands', () => {
    setEngineFlags({ POSTFLOP_READS: true });
    feedPost('v', 200, 100, 0, 0);
    expect(run(new DecisionEngine(), dec('raise'), raiseWar()).action).toBe('raise');
  });

  it('turns a fold into a call against a player who bets most of its hands', async () => {
    setEngineFlags({ POSTFLOP_READS: true });
    feedPost('v', 0, 0, 100, 90);
    // river, hero checked, villain bet half pot; hero has second pair
    const r: HuskyRequest = {
      handId: 9, hero: 'h', hole: ['Qd', 'Jc'], board: ['As', 'Jd', '7h', '4c', '2s'], bigBlind: 10, smallBlind: 5,
      seats: ['h', 'v'], sb: 'h', bb: 'v', stacks: { h: 10000, v: 10000 },
      committed: { h: 100, v: 150 }, streetBets: { h: 0, v: 50 }, street: 3, currentBet: 50,
      history: [
        { street: 0, player: 'h', type: 'raise', to: 25, paid: 20 },
        { street: 0, player: 'v', type: 'call', to: 25, paid: 15 },
        { street: 3, player: 'h', type: 'check', to: 0, paid: 0 },
        { street: 3, player: 'v', type: 'raise', to: 50, paid: 50 },
      ],
    };
    expect(run(new DecisionEngine(), dec('fold'), r).action).toBe('call');
  });

  it('flag off: the full engine never tags a reads decision', async () => {
    setEngineFlags({ BLUEPRINT: false });
    feedPost('v', 200, 1, 0, 0);
    const d = await new DecisionEngine().decide(toGameState(raiseWar()));
    expect(d.reasoning).not.toContain('[reads:');
  });
});

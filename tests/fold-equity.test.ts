import { afterEach, describe, expect, it } from 'vitest';
import '../sim/fake-idb';
import { HuskyRequest, toGameState } from '../sim/husky/convert';
import { DecisionEngine } from '../src/core/engine';
import { resetEngineFlags, setEngineFlags } from '../src/core/engine-flags';
import {
  foldToBetRate, getFoldRead, recordPostflop, resetFoldReads, trustedFoldRate, FOLD_PRIOR,
} from '../src/core/exploit/fold-reads';

afterEach(() => { resetEngineFlags(); resetFoldReads(); });

/** `name` faced `n` flop bets from x and folded `folds` of them. */
function feed(name: string, n: number, folds: number): void {
  for (let i = 0; i < n; i++) {
    recordPostflop([
      { street: 1, player: 'x', type: 'raise', to: 30 },
      { street: 1, player: name, type: i < folds ? 'fold' : 'call', to: i < folds ? 0 : 30 },
    ]);
  }
}

// Single-raised pot, flop, hero (a, the preflop caller in the BB) first to act
// against one live villain (f), 1,000bb deep.
function flop(hole: [string, string], board: string[]): HuskyRequest {
  return {
    handId: 5, hero: 'a', hole, board, bigBlind: 10, smallBlind: 5,
    seats: ['f', 'z', 'a', 'b', 'c', 'd'], sb: 'z', bb: 'a',
    stacks: { a: 10000, b: 10000, c: 10000, d: 10000, f: 10000, z: 10000 },
    committed: { a: 25, b: 0, c: 0, d: 0, f: 25, z: 5 },
    streetBets: { a: 0, b: 0, c: 0, d: 0, f: 0, z: 0 },
    street: 1, currentBet: 0,
    history: [
      { street: 0, player: 'b', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'c', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'd', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'f', type: 'raise', to: 25, paid: 25 },
      { street: 0, player: 'z', type: 'fold', to: 0, paid: 0 },
      { street: 0, player: 'a', type: 'call', to: 25, paid: 15 },
    ],
  };
}

describe('fold-reads', () => {
  it('counts only decisions facing a bet, per street', () => {
    recordPostflop([
      { street: 1, player: 'p', type: 'check', to: 0 },
      { street: 1, player: 'q', type: 'raise', to: 20 },
      { street: 1, player: 'p', type: 'call', to: 20 },
      { street: 2, player: 'p', type: 'check', to: 0 },
      { street: 2, player: 'q', type: 'raise', to: 50 },
      { street: 2, player: 'p', type: 'raise', to: 150 },
      { street: 2, player: 'q', type: 'fold', to: 0 },
    ]);
    expect(getFoldRead('p')).toMatchObject({ opps: 2, folds: 0 });
    expect(getFoldRead('q')).toMatchObject({ opps: 1, folds: 1 });
    expect(foldToBetRate('nobody')).toBe(FOLD_PRIOR);
  });

  it('trusts a read only after 15 bets faced', () => {
    feed('v', 14, 14);
    expect(trustedFoldRate('v')).toBeUndefined();
    feed('v', 1, 1);
    expect(trustedFoldRate('v')).toBeCloseTo(0.8, 6);
  });
});

describe('FOLD_EQUITY', () => {
  const air: [string, string] = ['7c', '2d'];
  const board = ['Ah', 'Ks', '9d'];

  it('without reads, or with the flag off, the spot plays as before (no fold-equity bet)', async () => {
    setEngineFlags({ BLUEPRINT: false, FOLD_EQUITY: true });
    const noReads = await new DecisionEngine().decide(toGameState(flop(air, board)));
    expect(noReads.reasoning).not.toContain('fold-equity');
    resetEngineFlags();
    setEngineFlags({ BLUEPRINT: false });
    feed('f', 40, 39);
    const off = await new DecisionEngine().decide(toGameState(flop(air, board)));
    expect(off.reasoning).not.toContain('fold-equity');
  });

  it('bets 1/3 pot with air into a player who folds to almost every bet', async () => {
    setEngineFlags({ BLUEPRINT: false, FOLD_EQUITY: true });
    feed('f', 40, 39);
    const d = await new DecisionEngine().decide(toGameState(flop(air, board)));
    expect(['bet', 'raise']).toContain(d.action);
    expect(d.amount).toBe(18); // pot 55 (blinds 5 + 25 + 25), a third rounded
  });

  it('does not bluff a player who calls most bets', async () => {
    setEngineFlags({ BLUEPRINT: false, FOLD_EQUITY: true });
    feed('f', 40, 8);
    const d = await new DecisionEngine().decide(toGameState(flop(air, board)));
    expect(d.reasoning).not.toContain('fold-equity');
  });
});

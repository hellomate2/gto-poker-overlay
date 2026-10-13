import { describe, expect, it } from 'vitest';
import { HuskyRequest, positionsFromSB, toGameState, toReply } from '../sim/husky/convert';

// Six dealt seats in table order; the bench's SB is seat "c", so the button is "b".
const base: HuskyRequest = {
  handId: 7,
  hero: 'f',
  hole: ['As', 'Kd'],
  board: [],
  bigBlind: 10,
  smallBlind: 5,
  seats: ['a', 'b', 'c', 'd', 'e', 'f'],
  sb: 'c',
  bb: 'd',
  stacks: { a: 10000, b: 10000, c: 10000, d: 10000, e: 10000, f: 9000 },
  committed: { a: 0, b: 0, c: 5, d: 10, e: 30, f: 0 },
  streetBets: { a: 0, b: 0, c: 5, d: 10, e: 30, f: 0 },
  street: 0,
  currentBet: 30,
  history: [{ street: 0, player: 'e', type: 'raise', to: 30, paid: 30 }],
};

describe('husky -> GameState', () => {
  it('maps seats to positions relative to the SB and puts the button before it', () => {
    const s = toGameState(base);
    expect(positionsFromSB(6)).toEqual(['SB', 'BB', 'UTG', 'MP', 'CO', 'BTN']);
    expect(s.players.map(p => p.position)).toEqual(['CO', 'BTN', 'SB', 'BB', 'UTG', 'MP']);
    expect(s.dealerIndex).toBe(1);
    expect(s.players[1].isDealer).toBe(true);
    expect(s.heroIndex).toBe(5);
    expect(s.heroCards).toEqual([{ rank: 'A', suit: 's' }, { rank: 'K', suit: 'd' }]);
  });

  it('uses chips behind for stacks, street commitments for currentBet, and raise-to min raise', () => {
    const s = toGameState(base);
    expect(s.players[4].stack).toBe(9970);
    expect(s.players[4].currentBet).toBe(30);
    expect(s.players[5].stack).toBe(9000);
    expect(s.pot).toBe(45);
    expect(s.currentBet).toBe(30);
    expect(s.minRaise).toBe(50);                       // 30 + (30 - 10)
    expect(s.actionHistory.preflop).toEqual([{ type: 'raise', amount: 30, playerName: 'e' }]);
  });

  it('labels opening postflop wagers as bets, zero-chip calls as checks, and records folds', () => {
    const s = toGameState({
      ...base,
      street: 1,
      board: ['Qh', 'Jc', '2d'],
      committed: { a: 0, b: 0, c: 30, d: 30, e: 30, f: 30 },
      streetBets: { c: 0, d: 20, e: 0, f: 0 },
      currentBet: 20,
      history: [
        { street: 0, player: 'a', type: 'fold', to: 0, paid: 0 },
        { street: 0, player: 'b', type: 'fold', to: 0, paid: 0 },
        { street: 0, player: 'e', type: 'raise', to: 30, paid: 30 },
        { street: 0, player: 'f', type: 'call', to: 30, paid: 30 },
        { street: 0, player: 'c', type: 'call', to: 30, paid: 25 },
        { street: 0, player: 'd', type: 'call', to: 30, paid: 20 },
        { street: 1, player: 'c', type: 'call', to: 0, paid: 0 },
        { street: 1, player: 'd', type: 'raise', to: 20, paid: 20 },
      ],
    });
    expect(s.street).toBe('flop');
    expect(s.actionHistory.flop).toEqual([
      { type: 'check', playerName: 'c' },
      { type: 'bet', amount: 20, playerName: 'd' },
    ]);
    expect(s.actionHistory.preflop[0]).toEqual({ type: 'fold', playerName: 'a' });
    expect((s.players[0] as unknown as { folded: boolean }).folded).toBe(true);
    expect(s.minRaise).toBe(40);
    expect(s.pot).toBe(120);
  });

  it('makes the SB the dealer heads-up', () => {
    const s = toGameState({ ...base, seats: ['c', 'd'], hero: 'd', history: [] });
    expect(s.players.map(p => p.position)).toEqual(['SB', 'BB']);
    expect(s.dealerIndex).toBe(0);
  });
});

describe('engine decision -> husky reply', () => {
  const s = toGameState(base);
  it('never folds for free and turns sub-bet raises into calls', () => {
    expect(toReply({ action: 'fold' }, toGameState({ ...base, hero: 'e' })).action).toBe('check');
    expect(toReply({ action: 'raise', amount: 20 }, s)).toMatchObject({ action: 'call' });
  });
  it('returns raise-to totals and caps at all-in', () => {
    expect(toReply({ action: 'raise', amount: 95 }, s)).toMatchObject({ action: 'raise', to: 95 });
    expect(toReply({ action: 'raise', amount: 20000 }, s)).toMatchObject({ action: 'allin', to: 9000 });
    expect(toReply({ action: 'allin' }, s)).toMatchObject({ action: 'allin', to: 9000 });
  });
});

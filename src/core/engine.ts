import {
  GameState, BotDecision, BotSettings, DEFAULT_SETTINGS,
  ActionType, StrategyDistribution, Street, Card,
} from '../types/poker';
import { cardToId, handGroupName, rankIndex } from './cfr/card-utils';
import { quickEquity } from './equity/monte-carlo';
import { equityVsRange } from './equity/range-equity';
import { evaluateHand, HAND_CATEGORY } from './equity/hand-eval';
import { villainContinuingRange } from './postflop-strategy';
import { RFI_RANGES, THREE_BET_RANGES, getHandFrequency } from './ranges/preflop';
import { getGTOAdvice, DEEP_JAM_CALL, equityVsTopShare, preflopRaiseLevel, playerRangeShare } from './ranges/gto-advisor';
import { trustedFoldRate, trustedAggressionRate } from './exploit/fold-reads';
import { evaluateSoundness } from './soundness';
import { leadBetProbability } from './cbet';
import { OpponentTracker } from './exploit/tracker';
import { PlayerProfiler } from './exploit/profiler';
import { ExploitAdjuster } from './exploit/adjuster';
import { resampleAdjusted } from './exploit/resample';
import { predictPostflop } from './ml/policy';
import { buildNetSpot } from './ml/serve-spot';
import { ENGINE_FLAGS as F } from './engine-flags';
import {
  liveVillainIndexes, estimateVillainRanges, heroRangeFor, preflopRangeFor,
  sampleRangeCombos, comboIndex, namesMatch,
} from './ranges/range-tracker';
import { WeightedRange, VillainRange } from './ranges/weighted-range';
import { equityVsRanges, uniformRange, anyTwoCardsRange } from './equity/multiway-equity';
import {
  defendVsAggression, balancedAggressorRange, leadPolicyRange, PostflopStreet,
} from './defense';
import { solveSubgame, subgameEligibility, pickSubgameAction } from './solver/subgame';
import { BlueprintBridge } from './blueprint/engine-bridge';
// Live postflop paths: the real-time range-vs-range subgame solver
// (SUBGAME_SOLVER flag, heads-up turn/river), then the distilled net (heads-up)
// or the range-aware heuristic (multiway). See engine-flags.ts for the toggles.

/** Player-name key: case-insensitive, without a PokerNow " @ id" suffix. */
function normName(x: string): string {
  return x.toLowerCase().replace(/\s*@\s*\S+$/, '').trim();
}

/**
 * Per-decision notes from the path that produced the decision, read by the
 * soundness gate and the exploit step. Reset at the start of every decide().
 */
interface DecisionMeta {
  /** 'defense' (defense.ts), 'subgame' (solver/subgame.ts) or 'blueprint' (blueprint/engine-bridge.ts). */
  source?: 'defense' | 'subgame' | 'blueprint' | 'deep-preflop' | 'postflop-reads';
  /** The action that path chose (later layers may change decision.action). */
  action?: ActionType;
  /** Hero equity vs the villain range that path used (with bluffs). */
  rangeEq?: number;
}

// ============================================================
// GTO Decision Engine
// Based on solver heuristics: board texture sizing, geometric
// bets, SPR awareness, proper value/bluff ratios, position play
// ============================================================

type BoardTexture = 'dry' | 'semi_wet' | 'wet' | 'very_wet' | 'monotone' | 'paired_dry' | 'paired_wet';

// The range a villain is assumed to be putting a LOT of money in with preflop
// (a 3-bet/4-bet/jam): value-leaning, ~top 20%. Used by the soundness gate to
// measure whether hero has the equity to call off a big preflop bet. Deliberately
// not razor-precise — the solved charts handle the exact preflop decision; this is
// the backstop that stops weak hands stacking off on any non-chart path.
/** Facing a bet, the equity vs villain's betting range at which the net path
 *  raises instead of calling (see decidePostflopNet). */
const NET_RAISE_MIN_EQ = 0.60;

const PREFLOP_VALUE_RANGE = new Set<string>([
  'AA', 'KK', 'QQ', 'JJ', 'TT', '99', '88', '77', '66', '55',
  'AKs', 'AQs', 'AJs', 'ATs', 'A9s', 'A8s', 'A7s', 'A6s', 'A5s', 'A4s', 'A3s', 'A2s',
  'AKo', 'AQo', 'AJo', 'ATo', 'A9o',
  'KQs', 'KJs', 'KTs', 'K9s', 'KQo', 'KJo', 'KTo',
  'QJs', 'QTs', 'Q9s', 'QJo', 'QTo',
  'JTs', 'J9s', 'JTo',
  'T9s', 'T8s', '98s', '87s', '76s', '65s', '54s',
]);

interface BoardAnalysis {
  texture: BoardTexture;
  isMonotone: boolean;
  isTwoTone: boolean;
  isRainbow: boolean;
  isPaired: boolean;
  isConnected: boolean;
  highCard: number; // 0-12 (2=0, A=12)
  hasAce: boolean;
  numBroadway: number; // T,J,Q,K,A count
  flushDrawPossible: boolean;
  straightDrawPossible: boolean;
}

export class DecisionEngine {
  private tracker: OpponentTracker;
  private profiler: PlayerProfiler;
  private adjuster: ExploitAdjuster;
  private settings: BotSettings;
  private meta: DecisionMeta = {};
  /** Tracker ranges for the state being decided (computed once per decision). */
  private vrCache: { state: GameState; key: string; vr: VillainRange[] } | null = null;
  /** Heads-up blueprint (BLUEPRINT flag); assets load on first use. */
  readonly blueprint = new BlueprintBridge();

  constructor(settings: BotSettings = DEFAULT_SETTINGS) {
    this.settings = settings;
    this.tracker = new OpponentTracker();
    this.profiler = new PlayerProfiler(this.tracker);
    this.adjuster = new ExploitAdjuster({ exploitWeight: settings.exploitWeight });
    if (F.BLUEPRINT) this.blueprint.preload();
  }

  async initialize(playerNames: string[]): Promise<void> {
    await this.tracker.loadStats(playerNames);
    console.log('[GTO Bot] Engine initialized with player data');
  }

  async decide(state: GameState): Promise<BotDecision> {
    if (!state.heroCards || !state.isOurTurn) {
      return this.defaultDecision('check');
    }

    // SAFETY: it's postflop but the board failed to scrape (fewer than 3 cards).
    // We cannot evaluate the hand, and we must NOT fall through to preflop logic
    // (that produced the "SB Open RFI raise" on a turn board). Take a safe action:
    // check if we can, else fold — never risk chips on an unreadable board.
    if (state.street !== 'preflop' && state.communityCards.length < 3) {
      const heroBet = state.players[state.heroIndex]?.currentBet || 0;
      const facingBet = state.currentBet > heroBet;
      console.warn(`[GTO Bot] Postflop (${state.street}) but board unreadable (${state.communityCards.length} cards) — safe ${facingBet ? 'fold' : 'check'}`);
      return this.defaultDecision(facingBet ? 'fold' : 'check');
    }

    // BLUEPRINT: heads-up decisions from the trained blueprint's average
    // strategy (blueprint/engine-bridge.ts). It returns null whenever it cannot
    // answer exactly (multiway, stack depth, assets missing, unmapped history),
    // and the normal path below plays. A blueprint decision skips the exploit,
    // sanity and soundness layers (they would distort the equilibrium mix) and
    // goes straight to the legal-sizing clamp.
    if (F.BLUEPRINT) {
      const bpd = await this.blueprint.decide(state);
      if (bpd) {
        this.meta = { source: 'blueprint', action: bpd.action };
        const legal = this.legalizeDecision(bpd, state);
        console.log(`[GTO Bot] => ${legal.action}${legal.amount ? ' $' + legal.amount : ''} | ${legal.reasoning}`);
        return legal;
      }
    }

    const heroCardIds: [number, number] = [
      cardToId(state.heroCards[0]),
      cardToId(state.heroCards[1]),
    ];
    const boardIds = state.communityCards.map(c => cardToId(c));
    this.meta = {};
    this.vrCache = null;
    const handName = handGroupName(heroCardIds[0], heroCardIds[1]);

    console.log(`[GTO Bot] Deciding for ${handName} on ${state.street} (pot: ${state.pot})`);

    await this.tracker.loadStats(state.players.map(p => p.name));

    const equity = quickEquity(heroCardIds, boardIds);
    console.log(`[GTO Bot] Equity: ${(equity * 100).toFixed(1)}%`);

    let decision: BotDecision;

    if (state.street === 'preflop') {
      // Prefer the solved GTO ranges (6-max, heads-up, push/fold Nash): sample a
      // single action weighted by the equilibrium frequencies so the bot mixes
      // exactly like a solver. Fall back to the heuristic when no chart covers
      // the spot.
      decision = (F.DEEP_PREFLOP ? this.deepRaiseWar(state, heroCardIds) : null)
        ?? this.decidePreflopFromGTO(state) ?? this.decidePreflop(state, heroCardIds, equity);
      // DEEP_PREFLOP: a deep jam call/fold priced by pot odds (gto-advisor
      // deepJamCallDecision) already did its own pricing; the soundness gate's
      // premium-only stack-off rule must not undo it.
      if (F.DEEP_PREFLOP && decision.reasoning.includes('[odds:') && !this.meta.source) {
        this.meta = { source: 'deep-preflop', action: decision.action };
      }
    } else {
      decision = this.decidePostflop(state, heroCardIds, equity);
    }

    // Apply exploit adjustments postflop only; preflop stays pure GTO so the
    // sampled equilibrium action isn't overridden.
    const villain = state.street !== 'preflop' ? this.identifyVillain(state) : null;
    // A confident read that villain bets light (maniac/LAG) justifies calling
    // wider than the price floor would otherwise allow — the soundness gate
    // defers to it so it doesn't clip profitable bluff-catches.
    let trustExploitRead = false;
    // A subgame solve already plays against the tracked villain range, which
    // encodes the read; the profile adjuster would double-count it.
    if (villain && this.meta.source !== 'subgame') {
      const villainProfile = this.profiler.profile(villain);
      // Only deviate from the (proven-strong) GTO baseline once we have a SOLID
      // read. Simulation showed that exploiting on a thin sample is net -EV: the
      // profiler's type is noisy under ~50 hands and the adjustment costs more
      // than it gains. confidence = min(1, hands/100), so 0.5 ≈ 50+ hands.
      if (villainProfile.confidence >= 0.5) {
        console.log(`[GTO Bot] Villain ${villain}: ${villainProfile.type} (${(villainProfile.confidence * 100).toFixed(0)}%)`);
        const base = decision.mixedStrategy;
        const adjusted = this.adjuster.adjust(base, villainProfile, state);
        decision.mixedStrategy = adjusted;
        // Keep the action the policy already sampled unless the adjuster moved
        // mass away from it; then draw from the adjusted distribution (maximal
        // coupling, see exploit/resample.ts). The old argmax re-pick made every
        // mixed spot deterministic once a read existed.
        const heroBetNow = state.players[state.heroIndex]?.currentBet || 0;
        const r = resampleAdjusted({
          action: decision.action, amount: decision.amount, base, adjusted,
          facingBet: state.currentBet > heroBetNow,
        });
        if (r.changed) {
          decision.reasoning += ` [exploit ${decision.action}->${r.action} vs ${villainProfile.type}]`;
          decision.action = r.action;
          decision.amount = r.amount === Infinity
            ? (state.players[state.heroIndex]?.stack || 0)
            : r.amount !== undefined ? Math.round(r.amount) : undefined;
        }
        trustExploitRead = villainProfile.type === 'maniac' || villainProfile.type === 'lag';
      }
    }

    if (F.FOLD_EQUITY && state.street !== 'preflop') decision = this.foldEquityBet(decision, state, equity);
    if (F.POSTFLOP_READS && state.street !== 'preflop') decision = this.postflopReadsDefense(decision, state, heroCardIds, boardIds);

    // Sanity checks
    decision = this.sanityCheck(decision, state, equity);

    // SOUNDNESS GATE — the final "would a good player actually do this?" law.
    // Vetoes punts (calling/stacking off without the equity to justify the price)
    // on EVERY path, grounded in equity vs the realistic range. See soundness.ts.
    decision = this.applySoundnessGate(decision, state, equity, trustExploitRead);

    // Legalize sizing: never bet/raise more than you actually have.
    decision = this.legalizeDecision(decision, state);

    console.log(`[GTO Bot] => ${decision.action}${decision.amount ? ' $' + decision.amount : ''} | ${decision.reasoning}`);
    return decision;
  }

  /**
   * Clamp every bet/raise amount to what the hero can actually put in. A raise
   * "to" amount can never exceed hero stack + chips already in front; if it
   * would, the action becomes an all-in for exactly that maximum. Also clamps
   * the amounts inside mixedStrategy (the executor samples those). No-ops when
   * the stack can't be read, so a bad read can't freeze the bot at zero.
   */
  /**
   * Round a chip amount to the table's granularity. Whole-chip games (BB is an
   * integer >= 1) round to integers; decimal-stake games ($0.25/$0.50) round to
   * cents so a 2.5bb open stays $1.25 instead of collapsing to $1.
   */
  private roundToStake(amount: number, bb: number): number {
    if (Number.isInteger(bb) && bb >= 1) return Math.round(amount);
    return Math.round(amount * 100) / 100;
  }

  /** Nearest "nice" step (1/2/5 x 10^k) to x — e.g. niceStep(5)=5, niceStep(25)=20. */
  private niceStep(x: number): number {
    if (x <= 0) return 1;
    const exp = Math.floor(Math.log10(x));
    const base = Math.pow(10, exp);
    const f = x / base; // 1..10
    const m = f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10;
    return m * base;
  }

  /**
   * Round a bet/raise to a natural-looking increment (a quarter of the big blind,
   * snapped to a nice 1/2/5 step) so the bot bets 165 or 400, not 166 or 402.
   * Keeps the result at or above `minAmt` (the legal minimum when facing a bet).
   */
  private prettyBet(amount: number, bb: number, minAmt: number = 0): number {
    if (amount <= 0) return 0;
    const step = this.niceStep(bb / 4);
    let r = this.roundToStake(Math.round(amount / step) * step, bb);
    if (minAmt > 0 && r < minAmt) r = this.roundToStake(Math.ceil(minAmt / step) * step, bb);
    return r;
  }

  private legalizeDecision(decision: BotDecision, state: GameState): BotDecision {
    const hero = state.players[state.heroIndex];
    const heroStack = hero?.stack || 0;
    if (heroStack <= 0) return decision; // unknown stack — don't clamp to zero

    const heroBet = hero.currentBet || 0;
    const maxTo = heroStack + heroBet; // total chips committed if all-in
    const bb = state.bigBlind || 1;

    // Facing a bet: you cannot "bet", only raise/call/fold, and a raise must be
    // to at least the minimum (roughly double the bet). This prevents the bot
    // from trying to "bet 402" into a 300 lead — illegal; it must raise to >=600.
    const toCall = Math.max(0, (state.currentBet || 0) - heroBet);
    const facingBet = toCall > 0;
    const minRaiseTo = facingBet
      ? Math.max(state.minRaise || 0, (state.currentBet || 0) * 2)
      : 0;
    if (facingBet && decision.action === 'bet') decision.action = 'raise';

    // Bets at or above the all-in amount become Infinity so the executor clicks
    // the dedicated All-In button. Raises are floored at the legal minimum.
    const clampBet = (amt: number): number => {
      if (amt === Infinity) return Infinity;
      const floored = facingBet ? Math.max(amt, minRaiseTo) : amt;
      const pretty = this.prettyBet(floored, bb, facingBet ? minRaiseTo : 0);
      return pretty >= maxTo ? Infinity : pretty;
    };

    if ((decision.action === 'raise' || decision.action === 'bet') && decision.amount) {
      let amt = decision.amount;
      if (facingBet) amt = Math.max(amt, minRaiseTo); // never below the min raise
      const pretty = this.prettyBet(amt, bb, facingBet ? minRaiseTo : 0);
      if (pretty >= maxTo) {
        decision.action = 'allin';
        decision.amount = maxTo;
        decision.reasoning += ' (all-in: capped to stack)';
      } else {
        decision.amount = pretty; // natural increment (e.g. 165, not 166)
      }
    } else if (decision.action === 'allin') {
      decision.amount = maxTo;
    }

    if (decision.mixedStrategy?.bets) {
      decision.mixedStrategy.bets = decision.mixedStrategy.bets.map(b => ({
        probability: b.probability,
        amount: clampBet(b.amount),
      }));
    }

    return decision;
  }

  async processCompletedHand(state: GameState): Promise<void> {
    await this.tracker.processHand(state);
  }

  getPlayerProfiles() { return this.profiler.profileAll(); }
  getPlayerDisplayStats(name: string) { return this.tracker.computeDisplayStats(name); }

  // ============================================================
  // Board Texture Analysis
  // ============================================================

  private analyzeBoard(cards: Card[]): BoardAnalysis {
    if (cards.length === 0) {
      return {
        texture: 'dry', isMonotone: false, isTwoTone: false, isRainbow: true,
        isPaired: false, isConnected: false, highCard: 0, hasAce: false,
        numBroadway: 0, flushDrawPossible: false, straightDrawPossible: false,
      };
    }

    const suits = cards.map(c => c.suit);
    const ranks = cards.map(c => rankIndex(c.rank)); // 0=2, 12=A
    const rankSet = new Set(ranks);

    // Suit analysis
    const suitCounts: Record<string, number> = {};
    suits.forEach(s => { suitCounts[s] = (suitCounts[s] || 0) + 1; });
    const maxSuit = Math.max(...Object.values(suitCounts));
    const isMonotone = maxSuit >= 3;
    const isTwoTone = maxSuit === 2 && cards.length >= 3;
    const isRainbow = maxSuit === 1 || (cards.length === 3 && Object.keys(suitCounts).length === 3);

    // Pair analysis
    const isPaired = rankSet.size < cards.length;

    // Connectivity — count gaps between sorted ranks
    const sorted = [...ranks].sort((a, b) => a - b);
    let gaps = 0;
    let connected = 0;
    for (let i = 1; i < sorted.length; i++) {
      const diff = sorted[i] - sorted[i - 1];
      if (diff === 0) continue; // pair
      if (diff === 1) connected++;
      else if (diff === 2) gaps++;
      else gaps += 2;
    }
    const isConnected = connected >= 2;

    // High card analysis
    const highCard = Math.max(...ranks);
    const hasAce = ranks.includes(12);
    const numBroadway = ranks.filter(r => r >= 8).length; // T=8, J=9, Q=10, K=11, A=12

    // Draw possibilities
    const flushDrawPossible = isTwoTone || isMonotone;
    const straightDrawPossible = isConnected || gaps <= 1;

    // Classify texture
    let texture: BoardTexture;
    if (isMonotone) {
      texture = 'monotone';
    } else if (isPaired && !isConnected) {
      texture = 'paired_dry';
    } else if (isPaired && isConnected) {
      texture = 'paired_wet';
    } else if (isConnected && flushDrawPossible) {
      texture = 'very_wet';
    } else if (isConnected || flushDrawPossible) {
      texture = 'wet' ;
    } else if (gaps <= 1 || isTwoTone) {
      texture = 'semi_wet';
    } else {
      texture = 'dry';
    }

    return {
      texture, isMonotone, isTwoTone, isRainbow, isPaired, isConnected,
      highCard, hasAce, numBroadway, flushDrawPossible, straightDrawPossible,
    };
  }

  // ============================================================
  // GTO Bet Sizing by Board Texture
  // ============================================================

  private getGTOBetSize(board: BoardAnalysis, pot: number, street: Street, bb: number = 1): { size: number; frequency: number } {
    // GTO sizing heuristics: board texture determines SIZE (as a pot fraction),
    // range/nut advantage determines FREQUENCY. Rounding is stake-aware so small
    // decimal pots (e.g. $1.50 * 0.33) don't collapse to 0.
    const sz = (frac: number) => this.roundToStake(pot * frac, bb);
    switch (board.texture) {
      case 'dry':
        if (board.hasAce) return { size: sz(0.33), frequency: 0.75 };
        return { size: sz(0.33), frequency: 0.65 };
      case 'paired_dry':
        return { size: sz(0.25), frequency: 0.72 };
      case 'paired_wet':
        return { size: sz(0.50), frequency: 0.50 };
      case 'semi_wet':
        return { size: sz(0.50), frequency: 0.55 };
      case 'wet':
        return { size: sz(0.67), frequency: 0.48 };
      case 'very_wet':
        return { size: sz(0.75), frequency: 0.35 };
      case 'monotone':
        return { size: sz(0.33), frequency: 0.38 };
      default:
        return { size: sz(0.50), frequency: 0.50 };
    }
  }

  /**
   * Bet/raise size (chips), varied like a competent player. Texture sets the base
   * (dry/range boards small ~33%, wet/dynamic big ~67-75%); the RIVER is polarized
   * — value (two pair+) and bluffs bet big, thin one-pair bets stay small. This
   * replaces the distilled size head, which was degenerate (~0.66 pot everywhere).
   */
  private chooseBetSize(board: BoardAnalysis, pot: number, street: Street, bb: number, heroCat: number): number {
    // Heads-up sizing: ranges are wide, so bets run bigger than 6-max. Vary by
    // TEXTURE (dynamic boards bigger, to charge draws), and POLARIZE the river
    // (value + bluffs big, thin one-pair small). Bigger on average than the old
    // flat 0.66, with real spread — replaces the degenerate size head (~0.66 flat).
    let frac: number;
    switch (board.texture) {
      case 'dry': case 'paired_dry': frac = 0.60; break;  // static / range board
      case 'monotone': frac = 0.55; break;
      case 'semi_wet': frac = 0.66; break;
      case 'wet': frac = 0.75; break;
      case 'very_wet': case 'paired_wet': frac = 0.85; break;
      default: frac = 0.66;
    }
    if (street === 'river') {
      if (heroCat >= HAND_CATEGORY.TWO_PAIR) frac = 0.90;       // value — bet big / overbet-ish
      else if (heroCat === HAND_CATEGORY.PAIR) frac = 0.50;     // thin / showdown — small
      else frac = 0.80;                                          // bluff — polar, like value
    }
    return Math.max(bb, this.roundToStake(pot * frac, bb));
  }

  // ============================================================
  // Geometric Bet Sizing
  // ============================================================

  private geometricBetSize(pot: number, stack: number, streetsRemaining: number): number {
    if (streetsRemaining <= 0) return Math.round(pot * 0.67);
    const growthFactor = (pot + 2 * stack) / pot;
    const betFraction = 0.5 * (Math.pow(growthFactor, 1 / streetsRemaining) - 1);
    // Cap between 25% and 150% pot
    const capped = Math.max(0.25, Math.min(1.5, betFraction));
    return Math.round(pot * capped);
  }

  private streetsRemaining(street: Street): number {
    switch (street) {
      case 'flop': return 3;
      case 'turn': return 2;
      case 'river': return 1;
      default: return 3;
    }
  }

  // ============================================================
  // SPR (Stack-to-Pot Ratio)
  // ============================================================

  private getSPR(state: GameState): number {
    const heroStack = state.players[state.heroIndex]?.stack || 100;
    return state.pot > 0 ? heroStack / state.pot : 10;
  }

  // ============================================================
  // Postflop GTO Decision
  // ============================================================

  /**
   * Postflop decision (LIVE).
   *
   * Uses the transparent range-aware heuristic (decidePostflopRanged). The
   * previous implementation called the depth-limited CFR solver, which judged
   * hands vs an effectively random/abstract opponent and therefore value-bet
   * hands that were crushed by villain's real continuing range (e.g. two pair on
   * a three-flush board). decidePostflopRanged measures hero's equity vs a
   * concrete continuing range and applies explicit anti-blunder guards.
   *
   * `equity` (vs random) is no longer used for the live decision; it stays in
   * the signature for logging/compatibility with the caller and sanityCheck.
   */
  private decidePostflop(state: GameState, heroCards: [number, number], _equityVsRandom: number): BotDecision {
    // Real-time subgame solve for heads-up turn/river spots (falls back below).
    if (F.SUBGAME_SOLVER) {
      const solved = this.decidePostflopSubgame(state, heroCards);
      if (solved) return solved;
    }
    // Heads-up only: the distilled net was trained on heads-up PokerBench spots.
    // For multiway pots (or any net error) fall back to the range-aware heuristic.
    // FIX_LIVE_VILLAINS: count only villains still in the hand (base counted every
    // seated player, so a heads-up flop at a 6-max table never reached the net).
    const activeVillains = this.liveVillains(state).length;
    if (activeVillains !== 1) {
      return this.decidePostflopRanged(state, heroCards);
    }
    try {
      const netDecision = this.decidePostflopNet(state, heroCards, _equityVsRandom);
      if (netDecision) return netDecision;
    } catch (e) {
      console.warn('[GTO Bot] postflop net failed, using ranged fallback', e);
    }
    return this.decidePostflopRanged(state, heroCards);
  }

  /**
   * Distilled neural-net postflop decision.
   *
   * Builds a normalized `Spot` from GameState with buildNetSpot, which uses the
   * same feature definitions as ml/prep.ts (pinned by
   * tests/ml-serve-parity.test.ts), runs predictPostflop (masked to legal
   * actions), then:
   *   - returns the argmax action,
   *   - for bet/raise, sizes via the existing board-texture sizing
   *     (getGTOBetSize) — the net only decides the action class, not the size,
   *   - sets mixedStrategy from the net's masked probabilities so the overlay
   *     and executor reflect the equilibrium distribution.
   * legalizeDecision (called later) caps any size to the hero's stack.
   * Returns null if the spot can't be built (e.g. fewer than 3 board cards).
   */
  private decidePostflopNet(state: GameState, heroCards: [number, number], equityVsRandom = 0.5): BotDecision | null {
    const board = state.communityCards;
    if (board.length < 3) return null;
    const street = state.street;
    if (street !== 'flop' && street !== 'turn' && street !== 'river') return null;

    const hero = state.players[state.heroIndex];
    const heroBet = hero?.currentBet || 0;
    const toCall = Math.max(0, state.currentBet - heroBet);
    const facingBet = toCall > 0;
    // One pot for sizing, pot odds and the net's features. A pot that does not
    // read as positive falls back to 1 chip so fractions stay finite. (This used
    // to be Math.max(1, pot), which on decimal stakes, where the pot is under 1,
    // priced bets and pot odds against a 1-chip pot.)
    const pot = state.pot > 0 ? state.pot : 1;
    const isIP = this.isInPosition(state);

    // Sizing first: the net's offeredSizeFrac feature is the bet / raise-to the
    // engine would actually make here (prep.ts: the offered 'Bet X' / 'Raise X').
    // Sizing is by board texture + street + hand strength (chooseBetSize): the
    // learned size head was degenerate (~0.66 pot for every spot).
    const boardAnalysis = this.analyzeBoard(board);
    const bb = state.bigBlind || 20;
    const heroCat = Math.floor(
      evaluateHand([heroCards[0], heroCards[1], ...board.map(c => cardToId(c))]) / 1_000_000,
    );
    const betSize = this.chooseBetSize(boardAnalysis, pot, street, bb, heroCat);
    const raiseSize = Math.max(this.roundToStake(state.currentBet * 2.5, bb), state.currentBet + betSize);

    // Build the net's Spot with the SAME feature definitions ml/prep.ts used at
    // training time (see src/core/ml/serve-spot.ts and
    // tests/ml-serve-parity.test.ts).
    const spot = buildNetSpot(state, {
      heroCards, isIP,
      threeBetPot: this.isThreeBetPot(state),
      betTo: betSize, raiseTo: raiseSize,
      liveVillains: this.liveVillains(state).map(i => ({
        stack: state.players[i]?.stack || 0,
        currentBet: state.players[i]?.currentBet || 0,
      })),
      pot,
    });
    if (!spot) return null;
    const isPreflopAggressor = !!spot.isPreflopAggressor;

    const pred = predictPostflop(spot);
    const probs = pred.probs;
    const action = pred.action;

    const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
    const betProb = probs.bet + probs.raise;

    // Safety guard over the net: never bet/raise a hand that cannot beat a flush
    // into a monotone / 4-flush board where hero holds no flush. The net is
    // solver-trained, but this hard rule prevents the catastrophic
    // value-bet-into-an-obvious-flush blunder even if the net is wrong here.
    const dangerousFlushBoard = this.isDangerousFlushBoard(heroCards, board);
    let finalAction = action;
    if ((action === 'bet' || action === 'raise') && dangerousFlushBoard && heroCat < HAND_CATEGORY.FLUSH) {
      finalAction = facingBet ? 'call' : 'check';
    }
    const flushGuarded = finalAction !== action;

    // DEFENSE: facing a bet, the whole fold/call/raise decision comes from the
    // defense module. Both the net's argmax and this anti-punt floor over-folded
    // (the floor priced calls against a range with no bluffs), see defense.ts.
    if (facingBet && F.DEFENSE) {
      const d = this.defenseFacingBet(state, heroCards);
      if (d.action === 'raise' && dangerousFlushBoard && heroCat < HAND_CATEGORY.FLUSH) {
        d.action = 'call';
        d.amount = undefined;
        d.mixedStrategy = { fold: 0, check: 0, call: 1, bets: [] };
        d.reasoning += ' (raise->call: behind range on flush board)';
        this.meta.action = 'call';
      }
      return d;
    }

    // ----------------------------------------------------------------
    // HARD POT-ODDS FLOOR facing a bet — the "don't punt" guard.
    //
    // The distilled net is ~84% accurate, so ~1 in 6 spots it is wrong — and
    // facing a bet a wrong CALL is catastrophic (it called river all-ins with
    // king-high, and called OOP with no draw). A human never does that: facing a
    // bet you continue only with the EQUITY to beat the pot odds. So we measure
    // hero's equity vs villain's plausible betting/continuing range and, if it is
    // below the pot odds, FOLD — overriding the net. equityVsRange runs the board
    // out, so a real draw's equity counts (a flush draw with the odds still
    // calls); pure air with no equity folds. This makes the basic turn/river
    // decision (call / fold / jam) correct ~always, instead of punting.
    let raiseDowngraded = false;
    let raiseUpgraded = false;
    if (facingBet && finalAction !== 'fold') {
      const boardIds = board.map(c => cardToId(c));
      let eqR: number;
      const tracked = F.RANGE_TRACKER ? this.trackedRanges(state, heroCards) : [];
      if (tracked.length === 1) {
        // RANGE_TRACKER: villain's preflop line narrowed by their actions.
        eqR = equityVsRange(heroCards, boardIds, sampleRangeCombos(tracked[0].range, 120), 1500).equity;
      } else {
        const range = villainContinuingRange(heroCards, boardIds, { aggression: true, multiway: false });
        // Cap the combo count for speed: equityVsRange ENUMERATES every runout per
        // combo postflop, so an evenly-strided subsample (spread across the range's
        // flush/pair/straight/draw groups, not head-truncated) keeps the estimate
        // representative while bounding the flop cost.
        let evalRange = range;
        if (range.length > 120) {
          const stride = Math.ceil(range.length / 120);
          evalRange = range.filter((_, i) => i % stride === 0);
        }
        eqR = evalRange.length ? equityVsRange(heroCards, boardIds, evalRange, 1500).equity : 0.5;
      }
      const potOdds = toCall / (pot + toCall);
      if (eqR < potOdds + 0.02) {
        return {
          action: 'fold', amount: undefined, confidence: 1 - eqR,
          reasoning: `fold ${toCall} (${pct(eqR)} vs range < ${pct(potOdds)} pot odds) [anti-punt]`,
          mixedStrategy: { fold: 1, check: 0, call: 0, bets: [] },
        };
      }
      // Raise or call, once hero continues: equity vs villain's betting range
      // decides it. Below NET_RAISE_MIN_EQ a net raise becomes a call (don't turn
      // a marginal call into a -EV raise/bluff-raise). At or above it a net call
      // becomes a value raise, when a raise is offered and the board is not a
      // flush board.
      //
      // The upgrade half exists because of the train/serve parity fix
      // (serve-spot.ts). Before it, the net saw offeredSizeFrac = toCall/pot (a
      // raise looked 2-3x cheaper than in training) and canRaise always true, and
      // it raised more: in the heads-up tag-field sims on tuning seeds 7, 13 and
      // 29 (sim/match.ts, 3000 deals each), of the 334 facing-bet spots with
      // eqR >= 0.60, a raise offered and no flush board, the net's argmax was
      // raise in 254 (76%) with the old features and 162 (49%) with the
      // parity-correct ones. The old net's extra raises were what won against
      // the tag field, so the parity fix alone lost there. Tuned on seeds 7, 13
      // and 29 only, never on the evaluation seeds 1 and 202: A = swarm/next,
      // A - B vs the tag field was -1.52, +7.15, +14.46 bb/100 for the parity fix
      // alone and -20.62, -12.32, -4.33 with this upgrade (negative = B better).
      // The PokerBench holdout does not back this as GTO: of its 354 facing-bet
      // rows with eqR >= 0.60 and a raise offered, the solver raises 55% and the
      // net's argmax 50%. It is an exploit of opponents who call too wide.
      if (finalAction === 'raise' && eqR < NET_RAISE_MIN_EQ) {
        finalAction = 'call'; raiseDowngraded = true;
      } else if (finalAction === 'call' && spot.canRaise && !dangerousFlushBoard && eqR >= NET_RAISE_MIN_EQ) {
        finalAction = 'raise'; raiseUpgraded = true;
      }
    }

    // ----------------------------------------------------------------
    // LEAD / C-BET POLICY (replaces trusting the net's bet-vs-check).
    //
    // The net is reliable FACING A BET, but the "first to act, bet or check"
    // lead decision is rare in its training data (~6%) and it extrapolates badly
    // — keying on isPreflopAggressor with INVERTED polarity (it CHECKED as the
    // aggressor = no c-bet, and DONKED as the caller = led air OOP). That is the
    // visible leak: leading into the raiser with nothing, never c-betting. So
    // when NOT facing a bet we ignore the net's bet/check and apply a sound,
    // standard policy: who raised preflop + made-hand strength + equity vs range
    // + texture. See cbet.ts. Facing a bet, the net (+ pot-odds floor) is kept.
    // ----------------------------------------------------------------
    if (!facingBet) {
      // Who took the preflop initiative? Prefer the recorded preflop aggressor;
      // if no preflop raise was scraped, fall back to position (the IP player is
      // the aggressor far more often heads-up). This drives c-bet vs check-to-the-
      // raiser. Uses the cheap equity-vs-random already computed (no Monte Carlo).
      const pfHasRaise = (state.actionHistory.preflop || []).some(a => a.type === 'raise' || a.type === 'allin');
      const isAggressor = pfHasRaise ? isPreflopAggressor : isIP;
      const veryWetOrMono = boardAnalysis.texture === 'very_wet' || boardAnalysis.isMonotone;
      const pBet = leadBetProbability({
        isAggressor, isIP, heroCat, equity: equityVsRandom,
        street: street as 'flop' | 'turn' | 'river', veryWetOrMono, dangerousFlush: dangerousFlushBoard,
      });
      const role = isAggressor ? 'c-bet' : 'lead';
      if (Math.random() < pBet) {
        return {
          action: 'bet', amount: betSize, confidence: equityVsRandom,
          reasoning: `${role} ${betSize} (${boardAnalysis.texture}, ${pct(equityVsRandom)} eq, p${pct(pBet)}) [lead-policy]`,
          mixedStrategy: { fold: 0, check: 1 - pBet, call: 0, bets: [{ amount: betSize, probability: pBet }] },
        };
      }
      return {
        action: 'check', amount: undefined, confidence: 1 - equityVsRandom,
        reasoning: `check (${isAggressor ? 'no c-bet' : 'check to raiser'}, ${boardAnalysis.texture}, p${pct(pBet)}) [lead-policy]`,
        // Same distribution as the bet branch: the check was sampled from it, and
        // the exploit step needs the true mix to adjust (exploit/resample.ts).
        mixedStrategy: { fold: 0, check: 1 - pBet, call: 0, bets: pBet > 0 ? [{ amount: betSize, probability: pBet }] : [] },
      };
    }

    const cbetNudged = false;     // c-bet handled by the lead policy above (facingBet only past here)
    const CBET_FREQ = 0;          // retained for the unused reasoning branch below
    // A guard downgraded the net's action (flush board, or raise->call without
    // the equity to raise): the distribution must not keep the raise mass, or the
    // exploit step would hand the raise back.
    const guarded = flushGuarded || raiseDowngraded;
    const sizeForBets = finalAction === 'raise' || facingBet ? raiseSize : betSize;
    let mixedStrategy: StrategyDistribution;
    if (cbetNudged) {
      // Reflect the c-bet in the distribution so the executor actually bets:
      // bet at CBET_FREQ with a small checking tail for balance. Size comes from
      // board-texture sizing (betSize); legalizeDecision caps it to stack.
      mixedStrategy = {
        fold: 0,
        check: 1 - CBET_FREQ,
        call: 0,
        bets: [{ amount: betSize, probability: CBET_FREQ }],
      };
    } else if (guarded) {
      mixedStrategy = {
        fold: probs.fold,
        check: finalAction === 'check' ? probs.check + betProb : probs.check,
        call: finalAction === 'call' ? probs.call + betProb : probs.call,
        bets: [],
      };
    } else if (raiseUpgraded) {
      mixedStrategy = {
        fold: probs.fold,
        check: probs.check,
        call: 0,
        bets: [{ amount: raiseSize, probability: probs.call + betProb }],
      };
    } else {
      mixedStrategy = {
        fold: probs.fold,
        check: probs.check,
        call: probs.call,
        bets: betProb > 0 ? [{ amount: sizeForBets, probability: betProb }] : [],
      };
    }

    const reasoning = cbetNudged
      ? `net check->c-bet IP (cat${heroCat}, ${boardAnalysis.texture}, ${pct(CBET_FREQ)} freq) [cbet-nudge]`
      : flushGuarded
      ? `net ${action}->${finalAction} (behind range on flush board)`
      : raiseDowngraded
      ? `net ${action}->${finalAction} (no equity to raise)`
      : raiseUpgraded
      ? `net ${action}->${finalAction} (value raise)`
      : `net ${action} (f${pct(probs.fold)} k${pct(probs.check)} ` +
        `c${pct(probs.call)} b${pct(probs.bet)} r${pct(probs.raise)})`;

    switch (finalAction) {
      case 'fold':
        return { action: 'fold', amount: undefined, confidence: probs.fold, reasoning, mixedStrategy };
      case 'check':
        return { action: 'check', amount: undefined, confidence: probs.check, reasoning, mixedStrategy };
      case 'call':
        return { action: 'call', amount: undefined, confidence: probs.call, reasoning, mixedStrategy };
      case 'bet':
        return { action: 'bet', amount: betSize, confidence: cbetNudged ? CBET_FREQ : probs.bet, reasoning, mixedStrategy };
      case 'raise':
        return { action: 'raise', amount: raiseSize, confidence: probs.raise, reasoning, mixedStrategy };
      default:
        return null;
    }
  }

  /** True when the preflop action contains a 3-bet+ (>=2 raises). Used as a net feature. */
  private isThreeBetPot(state: GameState): boolean {
    let raises = 0;
    for (const a of state.actionHistory.preflop || []) {
      if (a.type === 'raise' || a.type === 'allin') raises++;
    }
    return raises >= 2;
  }

  // ============================================================
  // Range-aware postflop heuristic (the anti-blunder fix)
  // ============================================================

  /**
   * Live postflop decision based on hero equity vs villain's CONTINUING RANGE.
   *
   * Formulas used (all standard, commented inline):
   *   - pot odds to call: toCall / (pot + toCall)   == B / (P + 2B)
   *   - optimal bluff fraction alpha: bet / (bet + pot)
   *   - board-texture sizing: dry -> small (~33% pot), wet -> bigger (~66-75%)
   *
   * Anti-blunder guards:
   *   - never VALUE bet/raise when eqR < 0.55
   *   - on a monotone / 4-flush board where hero does NOT hold the flush, do not
   *     value-bet non-nut hands (check/call only)
   *   - on a paired board, downgrade two-pair-type hands (don't treat as nuts)
   *   - sizes are always fractions of pot; legalizeDecision caps to stack
   */
  private decidePostflopRanged(state: GameState, heroCards: [number, number]): BotDecision {
    const hero = state.players[state.heroIndex];
    const heroBet = hero?.currentBet || 0;
    const toCall = Math.max(0, state.currentBet - heroBet);
    const facingBet = toCall > 0;
    const pot = state.pot;
    const bb = state.bigBlind || 20;
    const board = this.analyzeBoard(state.communityCards);
    const boardIds = state.communityCards.map(c => cardToId(c));

    // DEFENSE: facing a bet, fold/call/raise comes from defense.ts instead of
    // rangedFacingBet's pot-odds heuristic.
    if (facingBet && F.DEFENSE) return this.defenseFacingBet(state, heroCards);

    // --- Context for the continuing-range model ---
    const activeVillains = this.equityVillains(state).length;
    const multiway = activeVillains > 1;
    const aggression = facingBet; // someone has bet/raised into us this street

    // --- Equity vs the concrete continuing range (THE FIX) ---
    // eqR is hero's pot share (compared with pot odds). eqStrength is what the
    // heads-up-tuned value thresholds see: equal to eqR heads-up, and the
    // per-opponent equivalent eqR^(1/N) when MULTIWAY_EQUITY measures true
    // N-way equity.
    let eqR: number;
    let eqStrength: number;
    let rangeSize: number;
    if (!F.RANGE_TRACKER && !(multiway && F.MULTIWAY_EQUITY)) {
      const range = villainContinuingRange(heroCards, boardIds, { aggression, multiway });
      eqR = equityVsRange(heroCards, boardIds, range, 3000).equity;
      eqStrength = eqR;
      rangeSize = range.length;
    } else {
      const e = this.equityVsLiveVillains(state, heroCards, boardIds, aggression, 3000);
      eqR = e.equity;
      eqStrength = e.strength;
      rangeSize = e.combos;
    }

    // --- Hero's made-hand category and board-danger flags ---
    const heroCat = boardIds.length >= 3
      ? Math.floor(evaluateHand([heroCards[0], heroCards[1], ...boardIds]) / 1_000_000)
      : HAND_CATEGORY.HIGH_CARD;
    // Dangerous flush board: monotone (3+) or 4-flush and hero has no flush.
    const dangerousFlushBoard = this.isDangerousFlushBoard(heroCards, state.communityCards);
    // Paired board: two-pair-type hands are downgraded (could be counterfeited /
    // beaten by trips/boats), so don't treat them as premium value.
    const pairedBoard = board.isPaired;
    const twoPairType = heroCat === HAND_CATEGORY.TWO_PAIR;

    console.log(
      `[GTO Bot] Ranged: eqR=${(eqR * 100).toFixed(0)}% cat=${heroCat} ` +
      `combos=${rangeSize} flushBoard=${dangerousFlushBoard} paired=${pairedBoard} ` +
      `facing=${facingBet ? toCall : 'no'}`,
    );

    // Is hero "obviously dominated by the board"? Used to suppress value raises.
    const dominatedByBoard = dangerousFlushBoard || (pairedBoard && twoPairType);

    if (facingBet) {
      return this.rangedFacingBet(state, eqR, toCall, board, dominatedByBoard, heroCat, eqStrength);
    }
    return this.rangedFirstToAct(state, eqR, board, pot, bb, dangerousFlushBoard, heroCat, eqStrength);
  }

  /** FACING A BET: pot-odds call, value raise only when very strong & not dominated. */
  private rangedFacingBet(
    state: GameState,
    eqR: number,
    toCall: number,
    board: BoardAnalysis,
    dominatedByBoard: boolean,
    heroCat: number,
    eqStrength: number = eqR,
  ): BotDecision {
    const pot = state.pot;
    const bb = state.bigBlind || 1;
    // pot odds: toCall / (pot + toCall) == B / (P + 2B)
    const callThreshold = toCall / (pot + toCall);
    const buffer = 0.02; // small cushion so marginal calls aren't -EV after rake/variance
    const pct = (x: number) => `${(x * 100).toFixed(0)}%`;

    // VALUE RAISE: only with high equity vs range AND not dominated by the board.
    if (eqStrength >= 0.70 && !dominatedByBoard) {
      const raiseTo = this.roundToStake(state.currentBet * 2.5, bb);
      const raiseFreq = eqStrength >= 0.82 ? 0.8 : 0.6;
      const mixedStrategy = { fold: 0, check: 0, call: 1 - raiseFreq, bets: [{ amount: raiseTo, probability: raiseFreq }] };
      // Sample from the mix: the executor and sim play `action`, not the mix.
      if (Math.random() < raiseFreq) {
        return {
          action: 'raise', amount: raiseTo, confidence: eqR,
          reasoning: `value raise to ${raiseTo} (${pct(eqR)} vs range, ${pct(raiseFreq)} freq)`,
          mixedStrategy,
        };
      }
      return {
        action: 'call', confidence: eqR,
        reasoning: `call (slowplay, ${pct(eqR)} vs range, raise freq ${pct(raiseFreq)})`,
        mixedStrategy,
      };
    }

    // BLUFF RAISE (low frequency): low equity but good blockers/draws (use top-pair-
    // or-worse on non-paired boards as a proxy for "has some equity/blockers").
    if (
      eqR < callThreshold && eqR > 0.20 && state.street !== 'river' &&
      heroCat <= HAND_CATEGORY.PAIR && !dominatedByBoard
    ) {
      // Bluff at a low frequency only.
      const raiseTo = this.roundToStake(state.currentBet * 2.5, bb);
      const bluffFreq = 0.10;
      const mixedStrategy = { fold: 1 - bluffFreq, check: 0, call: 0, bets: [{ amount: raiseTo, probability: bluffFreq }] };
      // Sample from the mix (this branch used to raise 100% of the time while the
      // mix claimed 10%). eqR is below the price here, so the alternative is a fold.
      if (Math.random() < bluffFreq) {
        return {
          action: 'raise', amount: raiseTo, confidence: eqR,
          reasoning: `bluff raise to ${raiseTo} (${pct(eqR)} vs range, blockers/draw, ${pct(bluffFreq)} freq)`,
          mixedStrategy,
        };
      }
      return {
        action: 'fold', confidence: 1 - eqR,
        reasoning: `fold (${pct(eqR)} vs range < ${pct(callThreshold)} pot odds, no bluff raise this time)`,
        mixedStrategy,
      };
    }

    // CALL: equity beats pot odds (+ buffer).
    if (eqR >= callThreshold + buffer) {
      return {
        action: 'call', confidence: eqR,
        reasoning: `call ${toCall} (${pct(eqR)} vs range > ${pct(callThreshold)} odds)`,
        mixedStrategy: { fold: 0, check: 0, call: 1, bets: [] },
      };
    }

    // Otherwise FOLD.
    return {
      action: 'fold', confidence: 1 - eqR,
      reasoning: `fold (${pct(eqR)} vs range < ${pct(callThreshold)} pot odds)`,
      mixedStrategy: { fold: 1, check: 0, call: 0, bets: [] },
    };
  }

  /** CHECKED TO / FIRST TO ACT: value-bet, check medium, or bluff with equity. */
  private rangedFirstToAct(
    state: GameState,
    eqR: number,
    board: BoardAnalysis,
    pot: number,
    bb: number,
    dangerousFlushBoard: boolean,
    heroCat: number,
    eqStrength: number = eqR,
  ): BotDecision {
    const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
    const check = (reason: string): BotDecision =>
      this.defaultDecision('check', reason);

    // Board-texture bet sizing: dry -> ~33% pot, wet/monotone -> ~66-75% pot.
    const wet = board.texture === 'wet' || board.texture === 'very_wet' ||
      board.texture === 'semi_wet' || board.isMonotone;
    const sizeFrac = wet ? 0.66 : 0.33;
    const betSize = Math.max(bb, this.roundToStake(pot * sizeFrac, bb));
    const sizeLabel = wet ? '2/3' : '1/3';

    // ANTI-BLUNDER: on a dangerous flush board without the flush, never value-bet
    // a non-nut made hand. Just check (and call later vs pot odds).
    if (dangerousFlushBoard && heroCat < HAND_CATEGORY.FLUSH) {
      return check(`check (behind range on flush board, ${pct(eqR)} vs range)`);
    }

    // VALUE BET: eqR >= ~0.62 vs range. The hard floor of 0.55 is enforced too,
    // so we never "value bet" a sub-coinflip-vs-range hand.
    if (eqStrength >= 0.62 && eqStrength >= 0.55) {
      return {
        action: 'bet', amount: betSize, confidence: eqR,
        reasoning: `value bet ${sizeLabel} (${pct(eqR)} vs range)`,
        mixedStrategy: { fold: 0, check: 0.1, call: 0, bets: [{ amount: betSize, probability: 0.9 }] },
      };
    }

    // BLUFF: with hands that have equity to improve (draws), at frequency
    // alpha = bet / (bet + pot). Never bluff a medium MADE hand into danger.
    const alpha = betSize / (betSize + pot); // optimal bluff fraction
    const hasDrawEquity = eqStrength >= 0.30 && eqStrength < 0.55 && heroCat <= HAND_CATEGORY.PAIR;
    if (hasDrawEquity && state.street !== 'river' && !dangerousFlushBoard) {
      if (Math.random() < alpha) {
        return {
          action: 'bet', amount: betSize, confidence: eqR,
          reasoning: `semi-bluff ${sizeLabel} (${pct(eqR)} vs range, draw, alpha=${pct(alpha)})`,
          mixedStrategy: { fold: 0, check: 1 - alpha, call: 0, bets: [{ amount: betSize, probability: alpha }] },
        };
      }
      // Same distribution as the semi-bluff branch, so the exploit step adjusts
      // the real mix (exploit/resample.ts).
      return {
        ...check(`check draw (${pct(eqR)} vs range, alpha=${pct(alpha)})`),
        mixedStrategy: { fold: 0, check: 1 - alpha, call: 0, bets: [{ amount: betSize, probability: alpha }] },
      };
    }

    // Everything else (medium made hands, no draw): check / pot control.
    return check(`check (${pct(eqR)} vs range, medium/no value)`);
  }

  /**
   * Does hero hold a card of the suit that makes a flush on the board?
   * True when the board has 3+ of one suit and hero holds at least one of that
   * suit (4-flush board) or two of that suit (3-flush board), i.e. hero actually
   * has a made flush. Used to decide whether the flush board is "dangerous".
   */
  private heroHoldsRelevantFlush(heroCards: [number, number], community: Card[]): boolean {
    const suitCount = [0, 0, 0, 0];
    for (const c of community) suitCount[cardToId(c) % 4]++;
    const flushSuit = suitCount.findIndex(n => n >= 3);
    if (flushSuit < 0) return false;
    const heroSuited = heroCards.filter(c => c % 4 === flushSuit).length;
    const onBoard = suitCount[flushSuit];
    // 5-card flush needs hero contributions: board 3 -> need 2; board 4 -> need 1.
    if (onBoard >= 5) return true; // flush plays off the board (very rare here)
    if (onBoard === 4) return heroSuited >= 1;
    return heroSuited >= 2; // onBoard === 3
  }

  /** True when any single suit has exactly 4 cards on the board (4-flush). */
  private isFourFlushBoard(community: Card[]): boolean {
    const suitCount = [0, 0, 0, 0];
    for (const c of community) suitCount[cardToId(c) % 4]++;
    return suitCount.some(n => n >= 4);
  }

  /**
   * Monotone (3-suited flop) or 4-flush board on which hero holds NO flush.
   * Value-betting a non-flush made hand here is the classic dominated blunder:
   * the hand looks strong vs a random holding but is crushed by villain's
   * flush-heavy continuing range. Used to suppress value bets/raises in the
   * ranged path, the net path, AND the equity-vs-random sanity override so none
   * of them re-introduce the blunder.
   */
  private isDangerousFlushBoard(heroCards: [number, number], community: Card[]): boolean {
    const board = this.analyzeBoard(community);
    return (
      (board.isMonotone || this.isFourFlushBoard(community)) &&
      !this.heroHoldsRelevantFlush(heroCards, community)
    );
  }

  /**
   * Legacy equity-vs-random heuristic. Kept for reference/fallback but NO LONGER
   * called on the live path (decidePostflopRanged replaces it). It judged hands
   * vs a random opponent, which is exactly the blunder this change fixes.
   */
  private decidePostflopHeuristic(state: GameState, heroCards: [number, number], equity: number): BotDecision {
    const hero = state.players[state.heroIndex];
    const heroBet = hero?.currentBet || 0;
    const toCall = state.currentBet - heroBet;
    const facingBet = toCall > 0;
    const spr = this.getSPR(state);
    const board = this.analyzeBoard(state.communityCards);
    const streets = this.streetsRemaining(state.street);
    const isIP = this.isInPosition(state);

    console.log(`[GTO Bot] Board: ${board.texture} | SPR: ${spr.toFixed(1)} | IP: ${isIP} | Facing: ${facingBet ? toCall : 'nothing'}`);

    if (!facingBet) {
      return this.decidePostflopNobet(state, equity, board, spr, streets, isIP);
    } else {
      return this.decidePostflopFacingBet(state, equity, board, spr, toCall);
    }
  }

  private decidePostflopNobet(
    state: GameState, equity: number, board: BoardAnalysis,
    spr: number, streets: number, isIP: boolean,
  ): BotDecision {
    const pot = state.pot;
    const hero = state.players[state.heroIndex];
    const { size: textureBet, frequency: textureFreq } = this.getGTOBetSize(board, pot, state.street);
    const geoBet = this.geometricBetSize(pot, hero?.stack || 100, streets);
    const bb = state.bigBlind || 20;

    // Choose bet size: use texture-based for flop, geometric for later streets
    const betSize = Math.max(bb, state.street === 'flop' ? textureBet : geoBet);

    // GTO value/bluff ratio by street:
    // Flop: ~34% value, 66% bluffs. Turn: ~49% value. River: ~67% value.
    const valueThreshold = state.street === 'flop' ? 0.55 : state.street === 'turn' ? 0.60 : 0.65;
    const bluffThreshold = state.street === 'flop' ? 0.30 : state.street === 'turn' ? 0.35 : 0.40;

    // Low SPR = commit more easily
    const sprBoost = spr < 3 ? 0.10 : spr < 6 ? 0.05 : 0;

    if (equity >= valueThreshold - sprBoost) {
      // Value hand — bet at texture-appropriate frequency
      const betFreq = Math.min(0.95, textureFreq + (equity - valueThreshold) * 2);
      if (Math.random() < betFreq) {
        return {
          action: 'bet', amount: betSize, confidence: equity,
          reasoning: `Value bet ${betSize} (${board.texture}, ${(equity * 100).toFixed(0)}% eq)`,
          mixedStrategy: { fold: 0, check: 1 - betFreq, call: 0, bets: [{ amount: betSize, probability: betFreq }] },
        };
      }
      return this.defaultDecision('check', `Check strong for deception (${(equity * 100).toFixed(0)}% eq)`);
    }

    if (equity >= bluffThreshold && equity < valueThreshold - sprBoost) {
      // Medium strength — mostly check, pot control
      const checkFreq = 0.75;
      if (Math.random() > checkFreq) {
        const smallBet = Math.max(bb, this.roundToStake(pot * 0.33, bb));
        return {
          action: 'bet', amount: smallBet, confidence: equity,
          reasoning: `Thin bet ${smallBet} (${(equity * 100).toFixed(0)}% eq)`,
          mixedStrategy: { fold: 0, check: checkFreq, call: 0, bets: [{ amount: smallBet, probability: 1 - checkFreq }] },
        };
      }
      return this.defaultDecision('check', `Check medium (${(equity * 100).toFixed(0)}% eq)`);
    }

    // Weak hand — check, but sometimes bluff if we have blockers/equity
    if (equity > 0.20 && state.street !== 'river') {
      // Semi-bluff with some equity on non-river
      const bluffFreq = textureFreq * 0.3; // bluff at ~30% of normal frequency
      if (Math.random() < bluffFreq) {
        return {
          action: 'bet', amount: betSize, confidence: equity,
          reasoning: `Semi-bluff ${betSize} (${board.texture}, ${(equity * 100).toFixed(0)}% eq)`,
          mixedStrategy: { fold: 0, check: 1 - bluffFreq, call: 0, bets: [{ amount: betSize, probability: bluffFreq }] },
        };
      }
    }

    return this.defaultDecision('check', `Check weak (${(equity * 100).toFixed(0)}% eq)`);
  }

  private decidePostflopFacingBet(
    state: GameState, equity: number, board: BoardAnalysis,
    spr: number, toCall: number,
  ): BotDecision {
    const pot = state.pot;
    const bb = state.bigBlind || 1;
    const potOdds = toCall / (pot + toCall);
    const mdf = pot / (pot + toCall); // minimum defense frequency

    console.log(`[GTO Bot] Pot odds: ${(potOdds * 100).toFixed(0)}% | MDF: ${(mdf * 100).toFixed(0)}%`);

    // SPR adjustments — low SPR means we're more committed
    const commitThreshold = spr < 2 ? 0.35 : spr < 4 ? 0.42 : 0.50;

    if (equity >= 0.70) {
      // Strong hand facing bet — raise for value
      const raiseSize = this.roundToStake(state.currentBet * 2.5, bb);
      const raiseFreq = equity > 0.80 ? 0.75 : 0.55;
      if (Math.random() < raiseFreq) {
        return {
          action: 'raise', amount: raiseSize, confidence: equity,
          reasoning: `Raise ${raiseSize} for value (${(equity * 100).toFixed(0)}% eq)`,
          mixedStrategy: { fold: 0, check: 0, call: 1 - raiseFreq, bets: [{ amount: raiseSize, probability: raiseFreq }] },
        };
      }
      return {
        action: 'call', confidence: equity,
        reasoning: `Slow-play call (${(equity * 100).toFixed(0)}% eq)`,
        mixedStrategy: { fold: 0, check: 0, call: 1, bets: [] },
      };
    }

    if (equity > potOdds + 0.05) {
      // Enough equity to call profitably
      return {
        action: 'call', confidence: equity,
        reasoning: `Call ${toCall} (${(equity * 100).toFixed(0)}% eq > ${(potOdds * 100).toFixed(0)}% odds)`,
        mixedStrategy: { fold: 0, check: 0, call: 1, bets: [] },
      };
    }

    if (equity > potOdds - 0.03) {
      // Borderline — randomize based on MDF
      if (Math.random() < 0.50) {
        return {
          action: 'call', confidence: equity,
          reasoning: `Borderline call ${toCall} (${(equity * 100).toFixed(0)}% eq, randomized)`,
          mixedStrategy: { fold: 0.5, check: 0, call: 0.5, bets: [] },
        };
      }
    }

    // Check if we have enough equity to semi-bluff raise
    if (equity > 0.25 && equity < 0.45 && state.street !== 'river' && Math.random() < 0.12) {
      const raiseSize = this.roundToStake(state.currentBet * 2.5, bb);
      return {
        action: 'raise', amount: raiseSize, confidence: equity,
        reasoning: `Check-raise bluff ${raiseSize} (${(equity * 100).toFixed(0)}% eq draw)`,
        mixedStrategy: { fold: 0.3, check: 0, call: 0.58, bets: [{ amount: raiseSize, probability: 0.12 }] },
      };
    }

    return this.defaultDecision('fold', `Fold (${(equity * 100).toFixed(0)}% eq < ${(potOdds * 100).toFixed(0)}% odds)`);
  }

  // ============================================================
  // Preflop Decision (fixed SB bug)
  // ============================================================

  /**
   * Build a preflop decision from the solved GTO ranges, sampling one action in
   * proportion to its equilibrium frequency (true mixed-strategy play). Returns
   * null when no chart covers the spot, so the caller can fall back to the
   * heuristic. The returned mixedStrategy is one-hot on the sampled action so
   * the executor clicks exactly what we sampled; the full distribution is shown
   * separately by the GTO overlay panel.
   */
  private decidePreflopFromGTO(state: GameState): BotDecision | null {
    const advice = getGTOAdvice(state);
    if (!advice || advice.actions.length === 0) return null;
    const total = advice.actions.reduce((s, a) => s + a.frequency, 0);
    if (total <= 0) return null;

    // Weighted sample over the equilibrium frequencies.
    let r = Math.random() * total;
    let chosen = advice.actions[0];
    for (const a of advice.actions) {
      r -= a.frequency;
      if (r <= 0) { chosen = a; break; }
    }

    const hero = state.players[state.heroIndex];
    const bb = state.bigBlind || 20;
    const facingRaise = state.currentBet > bb;
    const facing3bet = this.isFacing3Bet(state);
    const label = chosen.action;
    const freq = chosen.frequency / 100;
    const reasoning = `${advice.scenario}: ${advice.hand} ${label} (${Math.round(chosen.frequency)}% GTO)`;

    // Effective stack (counting committed chips) — decides whether an "all-in"
    // from the chart is a real jam (short) or must be sized down (deep).
    const heroTotal = hero.stack + (hero.currentBet || 0);
    const villTotals = this.liveVillains(state)
      .map(i => state.players[i])
      .map(p => p.stack + (p.currentBet || 0));
    const effStackBB = Math.min(heroTotal, villTotals.length ? Math.max(...villTotals) : heroTotal) / bb;

    if (/fold/i.test(label)) {
      return { action: 'fold', confidence: freq, reasoning,
        mixedStrategy: { fold: 1, check: 0, call: 0, bets: [] } };
    }
    if (/call/i.test(label)) {
      return { action: 'call', confidence: freq, reasoning,
        mixedStrategy: { fold: 0, check: 0, call: 1, bets: [] } };
    }
    if (/all[- ]?in/i.test(label)) {
      // Jamming all-in preflop is only correct SHORT (push/fold, <=25bb). Deep,
      // the solved charts still carry polarized "all-in" cells (incl. bluffs like
      // A3o) that would shove 50bb+ — a punt. When deep, do NOT jam: fall through
      // to a SIZED 3-bet/4-bet below (the chart's all-in becomes a normal raise).
      if (effStackBB <= 25) {
        return { action: 'allin', amount: hero.stack, confidence: freq, reasoning,
          mixedStrategy: { fold: 0, check: 0, call: 0, bets: [{ amount: Infinity, probability: 1 }] } };
      }
      // deep: fall through to sized raise (treated as a 3-bet/4-bet).
    }

    // Raise / 3-bet / 4-bet: size by tier, capped to the hero's stack. Rounding is
    // stake-aware (cents for $0.25/$0.50 games, whole chips otherwise).
    let size: number;
    if (facing3bet) size = this.roundToStake(state.currentBet * 2.3, bb);
    else if (facingRaise) size = this.roundToStake(state.currentBet * 3, bb);
    else size = this.roundToStake(bb * 2.5, bb);
    size = Math.min(size, hero.stack + (hero.currentBet || 0));

    // Safety: a first-in OPEN at a deep stack must never become an all-in. If the
    // computed size approaches the stack (e.g. from a misread blind), clamp it to
    // a small fraction so a bad read can't turn a 2.5bb open into a shove.
    const effBB = hero.stack / Math.max(bb, 1);
    if (!facingRaise && effBB > 20) {
      size = Math.min(size, this.roundToStake(hero.stack * 0.1, bb));
    }

    return { action: 'raise', amount: size, confidence: freq, reasoning,
      mixedStrategy: { fold: 0, check: 0, call: 0, bets: [{ amount: size, probability: 1 }] } };
  }

  private decidePreflop(state: GameState, heroCards: [number, number], equity: number): BotDecision {
    const hero = state.players[state.heroIndex];
    const position = hero.position;
    const heroBet = hero.currentBet || 0;
    const toCall = state.currentBet - heroBet;
    const facingRaise = state.currentBet > state.bigBlind;
    const facingThreeBet = this.isFacing3Bet(state);
    const bb = state.bigBlind || 20;

    // SB ALWAYS has to act — can NEVER check preflop
    const canCheckForFree = position === 'BB' && !facingRaise;

    if (!facingRaise) {
      // Unopened pot
      const range = RFI_RANGES[position] || RFI_RANGES['CO'];
      const freq = getHandFrequency(range, heroCards[0], heroCards[1]);

      if (freq > 0 && Math.random() < freq) {
        const raiseSize = position === 'SB' ? bb * 3 : bb * 2.5;
        return {
          action: 'raise', amount: raiseSize, confidence: freq,
          reasoning: `RFI ${position} (${(freq * 100).toFixed(0)}%)`,
          mixedStrategy: { fold: 0, check: 0, call: 0, bets: [{ amount: raiseSize, probability: 1 }] },
        };
      }

      if (canCheckForFree) {
        return this.defaultDecision('check', `BB check`);
      }

      if (position === 'SB') {
        // SB not in raise range — complete with decent equity, fold trash
        if (equity >= 0.38) {
          return {
            action: 'call', confidence: equity,
            reasoning: `SB complete (${(equity * 100).toFixed(0)}% eq)`,
            mixedStrategy: { fold: 0, check: 0, call: 1, bets: [] },
          };
        }
        return this.defaultDecision('fold', `SB fold (${(equity * 100).toFixed(0)}% eq)`);
      }

      return this.defaultDecision('fold', `Fold ${position}`);
    }

    if (F.DEEP_PREFLOP) {
      const deep = this.decidePreflopDeep(state, heroCards);
      if (deep) return deep;
    }

    // Facing a raise (this is the fallback when no GTO chart covers the spot).
    // Reraises are gated on EQUITY, not a random frequency, so trash like K6o can
    // never 3-bet/4-bet. The raise SIZE relative to the blind tells us whether
    // this is a single open (~2-3.5bb) or a 3-bet+ (>=5bb) even when the action
    // history wasn't parsed reliably — so we stay tight against big reraises.
    const raiseMult = state.currentBet / Math.max(bb, 1);
    const bigReraise = facingThreeBet || raiseMult >= 5;
    const potOdds = toCall / (state.pot + toCall);

    // Value reraise only with genuinely strong hands.
    const reraiseThreshold = bigReraise ? 0.60 : 0.55;
    if (equity >= reraiseThreshold) {
      const size = bigReraise ? state.currentBet * 2.3 : state.currentBet * 3;
      return {
        action: 'raise', amount: size, confidence: equity,
        reasoning: `${bigReraise ? '4' : '3'}-bet (${(equity * 100).toFixed(0)}% eq vs raise)`,
        mixedStrategy: { fold: 0, check: 0, call: 0.2, bets: [{ amount: size, probability: 0.8 }] },
      };
    }

    // Otherwise call when equity clears the pot odds with a cushion; else fold.
    const callFloor = bigReraise ? 0.42 : 0.40;
    if (equity >= callFloor && equity > potOdds + 0.03) {
      return {
        action: 'call', confidence: equity,
        reasoning: `call ${toCall} (${(equity * 100).toFixed(0)}% eq > ${(potOdds * 100).toFixed(0)}% odds)`,
        mixedStrategy: { fold: 0, check: 0, call: 1, bets: [] },
      };
    }

    return this.defaultDecision('fold', `fold vs raise (${(equity * 100).toFixed(0)}% eq < odds)`);
  }

  /**
   * FOLD_EQUITY: turn a postflop check (no bet to call) into a 1/3-pot bet when
   * the live villains' observed fold-to-bet rates make it profitable on fold
   * equity alone. P(all fold) is the product of their trusted rates; the bet b
   * into pot P breaks even as a pure bluff at b / (P + b), and the rule wants
   * 0.10 more than that. Hands with showdown value bet only if winning the pot
   * now beats checking down: P(all fold) * P - (1 - P(all fold)) * b (every call
   * assumed to beat hero) >= eq^n * P, with eq hero's equity vs one random hand
   * and n the number of live villains; strong hands (eq >= 0.7) bet anyway.
   */
  private foldEquityBet(decision: BotDecision, state: GameState, equity: number): BotDecision {
    if (decision.action !== 'check') return decision;
    const hero = state.players[state.heroIndex];
    if ((state.currentBet || 0) > (hero.currentBet || 0)) return decision;
    const live = this.liveVillains(state);
    if (live.length === 0 || live.some(i => (state.players[i].stack || 0) <= 0)) return decision;
    let pFold = 1;
    for (const i of live) {
      const r = trustedFoldRate(state.players[i].name);
      if (r === undefined) return decision;
      pFold *= r;
    }
    const bb = state.bigBlind || 1;
    const pot = state.pot || 0;
    if (pot <= 0) return decision;
    const b = Math.max(bb, this.roundToStake(pot / 3, bb));
    if (b >= hero.stack) return decision;
    const price = b / (pot + b);
    if (pFold < price + 0.10) return decision;
    const eqShowdown = Math.pow(equity, live.length);
    const betEV = pFold * pot - (1 - pFold) * b;
    if (equity < 0.7 && betEV < eqShowdown * pot) return decision;
    this.meta = {};
    return {
      action: 'bet', amount: b, confidence: pFold,
      reasoning: `${decision.reasoning} [fold-equity bet ${b}: P(all fold) ${Math.round(pFold * 100)}% vs price ${Math.round(price * 100)}%]`,
      mixedStrategy: { fold: 0, check: 0, call: 0, bets: [{ amount: b, probability: 1 }] },
    };
  }

  /**
   * POSTFLOP_READS: heads-up, facing a postflop bet or raise from a villain with
   * a trusted read of how often it bets (when it can) or raises (facing a bet).
   * Its range is taken as the top s of combos by made-hand strength on this
   * board, s = that rate, halved for every further bet or raise it made on this
   * street. With hero's equity e against that range and price p:
   *   - a raise needs e >= 0.6, else it becomes a call (e >= p) or a fold;
   *   - a call needs e >= p, else fold;
   *   - a fold becomes a call when e >= p + 0.10.
   * A passive player who raises hero's bet twice holds the top sliver of its
   * range, and a player who bets most of its hands bets weak ones too.
   */
  private postflopReadsDefense(decision: BotDecision, state: GameState, heroCards: [number, number], board: number[]): BotDecision {
    const hero = state.players[state.heroIndex];
    const toCall = Math.max(0, (state.currentBet || 0) - (hero.currentBet || 0));
    if (toCall <= 0 || board.length < 3) return decision;
    const live = this.liveVillains(state);
    if (live.length !== 1) return decision;
    const v = state.players[live[0]];
    if (!['fold', 'call', 'raise', 'bet', 'allin'].includes(decision.action)) return decision;
    const acts = state.actionHistory[state.street] || [];
    const isAgg = (t: string) => t === 'bet' || t === 'raise' || t === 'allin';
    const heroAggressive = acts.some(a => isAgg(a.type) && a.playerName === hero.name);
    const villainAgg = acts.filter(a => isAgg(a.type) && a.playerName === v.name).length;
    if (villainAgg === 0) return decision;
    const rate = trustedAggressionRate(v.name, heroAggressive);
    if (rate === undefined) return decision;
    const share = Math.min(0.6, Math.max(0.01, rate * Math.pow(0.5, villainAgg - 1)));

    const dead = new Set<number>([...heroCards, ...board]);
    const combos: { c: [number, number]; s: number }[] = [];
    for (let a = 0; a < 52; a++) {
      if (dead.has(a)) continue;
      for (let b = a + 1; b < 52; b++) {
        if (dead.has(b)) continue;
        combos.push({ c: [a, b], s: evaluateHand([a, b, ...board]) });
      }
    }
    combos.sort((x, y) => y.s - x.s);
    const n = Math.max(1, Math.round(share * combos.length));
    const cut = combos[n - 1].s;
    const range = combos.filter(x => x.s >= cut).map(x => x.c);
    const eq = equityVsRange(heroCards, board, range, 1500).equity;
    const pot = state.pot || 0;
    const price = toCall / (pot + toCall);
    const tag = ` [reads: ${Math.round(eq * 100)}% vs top ${(share * 100).toFixed(1)}%, price ${Math.round(price * 100)}%]`;
    const mk = (action: ActionType): BotDecision => {
      this.meta = { source: 'postflop-reads', action, rangeEq: eq };
      return {
        action, confidence: eq, reasoning: decision.reasoning + tag + ` ${decision.action}->${action}`,
        mixedStrategy: action === 'fold' ? { fold: 1, check: 0, call: 0, bets: [] } : { fold: 0, check: 0, call: 1, bets: [] },
      };
    };
    if (decision.action === 'fold') return eq >= price + 0.10 ? mk('call') : decision;
    if (decision.action === 'call') return eq >= price ? decision : mk('fold');
    if (eq >= 0.6) return decision;
    return mk(eq >= price ? 'call' : 'fold');
  }

  /**
   * DEEP_PREFLOP routing: the 6-max charts stop at the 4-bet (every later raise
   * maps onto the same vs-4bet chart) and their all-in cells are 100bb jams,
   * which the chart path turns into another 2.3x raise when deep. So facing a
   * 5-bet or more, or when the chart's answer is a deep "all-in" re-raise, the
   * deep path decides instead. A real jam (the bettor is all-in) stays with the
   * advisor's jam call/fold, which is priced by pot odds under this flag.
   */
  private deepRaiseWar(state: GameState, heroCards: [number, number]): BotDecision | null {
    const hero = state.players[state.heroIndex];
    if ((state.currentBet || 0) <= (hero.currentBet || 0)) return null;
    const live = this.liveVillains(state);
    const facingJam = live.some(i => {
      const p = state.players[i];
      return (p.currentBet || 0) >= state.currentBet && (p.stack || 0) <= 0;
    });
    if (facingJam) return null;
    const { level } = preflopRaiseLevel(state);
    if (level >= 4) return this.decidePreflopDeep(state, heroCards);
    if (level >= 2) {
      const advice = getGTOAdvice(state);
      const jamCell = advice?.actions.some(a => /all[- ]?in/i.test(a.action) && a.frequency > 0);
      if (jamCell && !/all-in/i.test(advice!.scenario)) return this.decidePreflopDeep(state, heroCards);
    }
    return null;
  }

  /**
   * DEEP_PREFLOP: facing a 3-bet or more that no chart covers, with more than
   * 25bb behind. Equity is measured against the last raiser's range (top s of
   * combos, s from exploit/preflop-reads.ts: the population prior narrows with
   * every raise, an observed re-raise rate widens it) and against anyone who
   * called that raise (twice as wide), multiplied as in the jam model.
   *   - eq >= 0.55: re-raise 2.3x, or jam when that raise would put 40%+ of
   *     hero's chips in (a raise that big leaves no fold equity worth keeping).
   *   - calling would commit 40%+ of hero's chips: call iff eq pays the price
   *     (pot odds, sunk chips included), since the rest goes in on most flops.
   *   - otherwise call iff eq >= price + 0.10 and eq >= 0.30 (out of position
   *     deep, equity is not fully realised); else fold.
   * Returns null outside its scope (no raise yet, a single open, or <= 25bb).
   */
  private decidePreflopDeep(state: GameState, heroCards: [number, number]): BotDecision | null {
    const hero = state.players[state.heroIndex];
    const bb = state.bigBlind || 1;
    const heroBet = hero.currentBet || 0;
    const toCall = Math.max(0, state.currentBet - heroBet);
    if (toCall <= 0) return null;
    const acts = state.actionHistory.preflop || [];
    const { level } = preflopRaiseLevel(state);
    if (level < 2) return null;
    const heroTotal = hero.stack + heroBet;
    const live = this.liveVillains(state);
    const villTotals = live.map(i => state.players[i].stack + (state.players[i].currentBet || 0));
    const effBB = Math.min(heroTotal, villTotals.length ? Math.max(...villTotals) : 0) / bb;
    if (effBB <= 25) return null;

    let raiser: string | null = null;
    let raiserAt = -1;
    acts.forEach((a, k) => {
      if (a.type === 'raise' || a.type === 'allin' || a.type === 'bet') { raiser = a.playerName ?? null; raiserAt = k; }
    });
    const share = playerRangeShare(state, raiser, false, level);
    let eq = equityVsTopShare(heroCards[0], heroCards[1], share);
    const callers = new Set<string>();
    for (let k = raiserAt + 1; k < acts.length; k++) {
      const a = acts[k];
      if (a.type === 'call' && a.playerName && a.playerName !== hero.name) callers.add(a.playerName);
    }
    for (const c of callers) eq *= equityVsTopShare(heroCards[0], heroCards[1], Math.min(0.6, 2 * playerRangeShare(state, c, false, level)));

    const pot = state.pot || 0;
    const price = toCall / (pot + toCall);
    const tag = `vs top ${(share * 100).toFixed(1)}%${callers.size ? ` +${callers.size} caller` : ''}`;
    const mk = (action: ActionType, amount: number | undefined, why: string): BotDecision => {
      this.meta = { source: 'deep-preflop', action, rangeEq: eq };
      return {
        action, amount, confidence: eq,
        reasoning: `deep ${level + 1}-bet spot: ${why} (${Math.round(eq * 100)}% eq ${tag}, price ${Math.round(price * 100)}%)`,
        mixedStrategy: action === 'fold' ? { fold: 1, check: 0, call: 0, bets: [] }
          : action === 'call' ? { fold: 0, check: 0, call: 1, bets: [] }
          : { fold: 0, check: 0, call: 0, bets: [{ amount: amount ?? Infinity, probability: 1 }] },
      };
    };

    if (eq >= 0.55 && hero.stack > toCall) {
      const to = this.roundToStake(state.currentBet * 2.3, bb);
      if (to - heroBet >= 0.4 * heroTotal || to >= heroTotal) return mk('allin', heroTotal, 'jam');
      return mk('raise', to, 're-raise');
    }
    const commitAfterCall = (heroBet + toCall) / Math.max(1, heroTotal);
    if (commitAfterCall >= 0.4 || toCall >= hero.stack) {
      return eq >= price ? mk('call', undefined, 'committed call') : mk('fold', undefined, 'fold');
    }
    if (eq >= price + 0.10 && eq >= 0.30) return mk('call', undefined, 'call');
    // Implied odds: a pocket pair or suited hand calling at most 5% of the
    // effective stack (set mining at 20:1 or better behind).
    const pairOrSuited = (heroCards[0] >> 2) === (heroCards[1] >> 2) || (heroCards[0] & 3) === (heroCards[1] & 3);
    if (pairOrSuited && toCall * 20 <= effBB * bb - heroBet && eq >= 0.2) return mk('call', undefined, 'implied-odds call');
    return mk('fold', undefined, 'fold');
  }

  // ============================================================
  // Sanity Checks
  // ============================================================

  private sanityCheck(decision: BotDecision, state: GameState, equity: number): BotDecision {
    const heroBet = state.players[state.heroIndex]?.currentBet || 0;
    const toCall = state.currentBet - heroBet;
    const facingBet = toCall > 0;

    // Never fold when check is free
    if (decision.action === 'fold' && !facingBet) {
      decision.action = 'check';
      decision.reasoning += ' [free check]';
    }

    // Never check with 80%+ equity — always bet. EXCEPT on a monotone / 4-flush
    // board where hero holds no flush: `equity` here is computed vs a RANDOM
    // hand, which overrates non-flush made hands that are actually crushed by
    // villain's flush-heavy continuing range. Betting there is exactly the
    // dominated-hand blunder the range-aware path deliberately avoids, so this
    // noisy override must not re-introduce it. (Without this guard the borderline
    // ~80%-vs-random hand flips check->bet whenever the Monte-Carlo estimate
    // happens to land above the threshold.)
    const heroCards: [number, number] | null = state.heroCards
      ? [cardToId(state.heroCards[0]), cardToId(state.heroCards[1])]
      : null;
    const boardIds = state.communityCards.map(c => cardToId(c));
    const postflop = boardIds.length >= 3 && !!heroCards;
    const flushBoardBlunder = heroCards
      ? this.isDangerousFlushBoard(heroCards, state.communityCards)
      : false;

    // These two overrides used to fire on `equity` measured vs a RANDOM hand,
    // which is range-blind and overrates made hands that are crushed by villain's
    // actual continuing range (e.g. 2nd pair is ~65% vs random but far behind a
    // betting range). That turned sound checks into -EV bets and sound folds into
    // -EV calls. Postflop we now CONFIRM with equity vs the concrete continuing
    // range (the same model decidePostflopRanged uses) before overriding, so the
    // safety net only fires when the hand is genuinely ahead — not just ahead of
    // a random holding. Preflop (no board) keeps the original vs-random behavior.
    const activeVillains = this.equityVillains(state).length;
    // MULTIWAY_EQUITY: with N live villains the thresholds below (tuned heads-up)
    // compare against N-way equity: vs N random hands for the 0.80 / 0.65 hand
    // strength gates, and 0.72^N for the range confirmation.
    const multiwayEq = F.MULTIWAY_EQUITY && activeVillains > 1;
    if (multiwayEq && heroCards) {
      equity = equityVsRanges(heroCards, boardIds, Array(activeVillains).fill(anyTwoCardsRange()), {
        iterations: 2000, seed: 1,
      }).equity;
    }
    let eqRCache: number | null = null;
    const eqRange = (): number => {
      if (eqRCache !== null) return eqRCache;
      if (!postflop || !heroCards) return (eqRCache = equity);
      if (F.RANGE_TRACKER || multiwayEq) {
        eqRCache = this.equityVsLiveVillains(state, heroCards, boardIds, facingBet, 2000).equity;
        return eqRCache;
      }
      const range = villainContinuingRange(heroCards, boardIds, { aggression: facingBet, multiway: activeVillains > 1 });
      eqRCache = range.length > 0 ? equityVsRange(heroCards, boardIds, range, 2000).equity : equity;
      return eqRCache;
    };
    const strongBar = multiwayEq ? Math.pow(0.72, activeVillains) : 0.72;

    // Never check a hand that is genuinely strong — but confirm vs the continuing
    // range postflop so we don't force-bet a range-blind 80%-vs-random hand.
    if (decision.action === 'check' && !facingBet && equity >= (multiwayEq ? Math.pow(0.80, activeVillains) : 0.80) && !flushBoardBlunder) {
      const strongVsRange = postflop ? eqRange() >= strongBar : true;
      if (strongVsRange) {
        const betSize = Math.max(state.bigBlind, Math.round(state.pot * 0.67));
        decision.action = 'bet';
        decision.amount = betSize;
        decision.reasoning = `Must bet ${betSize} (${(equity * 100).toFixed(0)}% eq) [sanity]`;
        decision.mixedStrategy = { fold: 0, check: 0.05, call: 0, bets: [{ amount: betSize, probability: 0.95 }] };
      }
    }

    // Never fold a genuinely strong hand — but postflop, only refuse the fold when
    // calling is actually +EV vs the continuing range (beats the pot odds). This
    // stops the bot from turning a correct fold into a -EV "too strong to fold"
    // call with a hand that only looks strong vs a random holding.
    const deepPriced = (F.DEEP_PREFLOP && this.meta.source === 'deep-preflop' && !postflop) ||
      (F.POSTFLOP_READS && this.meta.source === 'postflop-reads');
    if (decision.action === 'fold' && !deepPriced && equity >= (multiwayEq ? Math.pow(0.65, activeVillains) : 0.65)) {
      const potOdds = facingBet ? toCall / (state.pot + toCall) : 0;
      // Preflop: only un-fold CHEAP spots. A big preflop call is a stack-off, and
      // equity-vs-RANDOM (99 is ~72% vs random) cannot justify calling a jam vs a
      // tight jamming range — un-folding there is the deep call-off punt (77 calling
      // a 100bb shove "because it's strong"). Postflop: un-fold only when calling
      // actually beats the price vs the realistic continuing range.
      const heroStack = state.players[state.heroIndex]?.stack || 0;
      const callCommit = heroStack > 0 ? toCall / heroStack : 1;
      const callIsPlus = postflop ? eqRange() > potOdds + 0.02 : callCommit < 0.25;
      if (callIsPlus) {
        decision.action = 'call';
        decision.reasoning += ' [too strong to fold]';
      }
    }

    return decision;
  }

  /**
   * The SOUNDNESS GATE (see soundness.ts). Computes equity vs a REALISTIC range
   * plus the commitment metrics, then lets soundness.ts veto any punt. Inspects
   * every chip-committing action — calls, deep call-offs, and aggressive stack-offs
   * (betting/jamming air) — and overrides to a safer action (check or fold). Runs on
   * every path, so the chart, the net, and the heuristic fallbacks all inherit it.
   */
  private applySoundnessGate(decision: BotDecision, state: GameState, equity: number, trustExploitRead = false): BotDecision {
    const hero = state.players[state.heroIndex];
    if (!hero || !state.heroCards || state.heroCards.length < 2) return decision;
    // Inspect every chip-committing action: bad CALLS / deep CALL-OFFS (rules 1-2)
    // AND aggressive STACK-OFFS where the bot bets/jams air (rule 3).
    if (!['call', 'allin', 'bet', 'raise'].includes(decision.action)) return decision;
    if (F.DEEP_PREFLOP && this.meta.source === 'deep-preflop' && state.street === 'preflop') return decision;

    const heroCards: [number, number] = [cardToId(state.heroCards[0]), cardToId(state.heroCards[1])];
    const boardIds = state.communityCards.map(c => cardToId(c));
    const postflop = boardIds.length >= 3;
    const street = state.street as 'preflop' | 'flop' | 'turn' | 'river';

    const bb = state.bigBlind || 1;
    const heroBet = hero.currentBet || 0;
    const toCall = Math.max(0, (state.currentBet || 0) - heroBet);
    const facingBet = toCall > 0;
    const pot = state.pot || 0;
    const potOdds = facingBet ? toCall / (pot + toCall) : 0;
    const stack = hero.stack || 0;
    // Fraction of the stack at risk: an all-in risks it all; a call risks toCall;
    // a bet/raise risks the additional chips it puts in (amount-to minus what's
    // already in front).
    let commit: number;
    if (decision.action === 'allin') {
      commit = 1;
    } else if (decision.action === 'call') {
      commit = stack > 0 ? Math.min(1, toCall / stack) : 0;
    } else {
      const additional = Math.max(0, (decision.amount || 0) - heroBet);
      commit = stack > 0 ? Math.min(1, additional / stack) : 0;
    }

    // Committed-aware effective stack in bb (matches heroEffectiveStackBB).
    // FIX_LIVE_VILLAINS: folded seats' stacks no longer count.
    const heroTotal = stack + heroBet;
    const oppTotals = this.liveVillains(state)
      .map(idx => state.players[idx])
      .map(p => (p.stack || 0) + (p.currentBet || 0));
    const effStackBB = Math.min(heroTotal, oppTotals.length ? Math.max(...oppTotals) : heroTotal) / bb;

    const isPremium = DEEP_JAM_CALL.has(handGroupName(heroCards[0], heroCards[1]));

    // A call (or bet) chosen by defense.ts or the subgame solver was priced
    // against a villain range WITH bluffs. RULE 1's usual yardstick (the
    // bluff-free continuing range) would re-create the over-folding, so the gate
    // uses that path's own equity and the defended RULE 1 (big commits only).
    const m = this.meta;
    const fromRangePath = !!m.source && m.action === decision.action && m.rangeEq !== undefined &&
      !decision.reasoning.includes('[too strong to fold]') && !decision.reasoning.includes('[sanity]');
    const rangeDefended = fromRangePath && decision.action === 'call';

    // Hero equity vs a realistic range (not vs random).
    let eqVsRange: number;
    if (fromRangePath) {
      eqVsRange = m.rangeEq as number;
    } else if (postflop) {
      const activeVillains = this.equityVillains(state).length;
      if (F.RANGE_TRACKER || (F.MULTIWAY_EQUITY && activeVillains > 1)) {
        eqVsRange = this.equityVsLiveVillains(state, heroCards, boardIds, facingBet, 2000).equity;
      } else {
        const range = villainContinuingRange(heroCards, boardIds, { aggression: facingBet, multiway: activeVillains > 1 });
        eqVsRange = range.length > 0 ? equityVsRange(heroCards, boardIds, range, 2000).equity : equity;
      }
    } else if (facingBet && commit >= 0.25) {
      // Big preflop bet: measure vs an assumed value/stack-off range.
      const combos = this.preflopValueCombos(heroCards);
      eqVsRange = combos.length > 0 ? equityVsRange(heroCards, [], combos, 1500).equity : equity;
    } else {
      eqVsRange = equity; // cheap preflop spots keep the chart's action
    }

    const result = evaluateSoundness({
      action: decision.action, street, facingBet, potOdds, commit, effStackBB, isPremium, eqVsRange, trustExploitRead,
      rangeDefended,
    });
    if (result.override && (result.action === 'fold' || result.action === 'check')) {
      console.log(`[GTO Bot] SOUNDNESS veto: ${result.reason}`);
      const safe = result.action;
      return {
        action: safe,
        confidence: decision.confidence,
        reasoning: `${decision.reasoning} | ${result.reason}`,
        mixedStrategy: safe === 'check'
          ? { fold: 0, check: 1, call: 0, bets: [] }
          : { fold: 1, check: 0, call: 0, bets: [] },
      };
    }
    return decision;
  }

  /** Expand PREFLOP_VALUE_RANGE into concrete combos, excluding hero's cards. */
  private preflopValueCombos(dead: [number, number]): [number, number][] {
    const blocked = new Set<number>(dead);
    const out: [number, number][] = [];
    for (let a = 0; a < 52; a++) {
      if (blocked.has(a)) continue;
      for (let b = a + 1; b < 52; b++) {
        if (blocked.has(b)) continue;
        if (PREFLOP_VALUE_RANGE.has(handGroupName(a, b))) out.push([a, b]);
      }
    }
    return out;
  }

  // ============================================================
  // Live villains, tracked ranges, multiway equity
  // ============================================================

  /**
   * Indexes of the villains the engine treats as opponents. FIX_LIVE_VILLAINS:
   * only players still in the hand (range-tracker liveVillainIndexes: folded on
   * any street and sitting-out seats excluded). Off: every seated non-hero
   * player, which is what swarm/base did.
   */
  private liveVillains(state: GameState): number[] {
    if (F.FIX_LIVE_VILLAINS) return liveVillainIndexes(state);
    const out: number[] = [];
    state.players.forEach((p, i) => { if (i !== state.heroIndex && !p.isSittingOut) out.push(i); });
    return out;
  }

  /** Villains the equity code measures against: always the live list under MULTIWAY_EQUITY. */
  private equityVillains(state: GameState): number[] {
    return F.MULTIWAY_EQUITY ? liveVillainIndexes(state) : this.liveVillains(state);
  }

  /** Index of the dealer seat (dealer flag first, then state.dealerIndex). */
  private dealerSeat(state: GameState): number {
    const d = state.players.findIndex(p => p.isDealer);
    return d >= 0 ? d : state.dealerIndex;
  }

  /**
   * True when hero acts after every listed villain postflop. Postflop order runs
   * clockwise from the seat after the dealer, so the dealer acts last; the
   * players array is in seat order (scraper and sim/ring.ts alike).
   */
  private heroActsAfter(state: GameState, villains: number[]): boolean {
    const n = state.players.length;
    const d = this.dealerSeat(state);
    const order = (i: number) => (i - d - 1 + 2 * n) % n;
    const h = order(state.heroIndex);
    return villains.every(v => h > order(v));
  }

  /**
   * Range-tracker ranges for the live villains (normalized against hero cards
   * and board), computed once per decision. Only villains with a non-empty
   * range are returned.
   */
  private trackedRanges(state: GameState, heroCards: [number, number]): VillainRange[] {
    const key = `${heroCards[0]},${heroCards[1]}`;
    if (this.vrCache && this.vrCache.state === state && this.vrCache.key === key) return this.vrCache.vr;
    let vr: VillainRange[] = [];
    try {
      vr = estimateVillainRanges(state, heroCards).filter(v => v.range.combos.length > 0);
    } catch (e) {
      console.warn('[GTO Bot] range tracker failed, using the static ranges', e);
    }
    this.vrCache = { state, key, vr };
    return vr;
  }

  /**
   * Hero equity against the live villains under the current flags.
   *   RANGE_TRACKER    ranges from the tracker, else villainContinuingRange.
   *   MULTIWAY_EQUITY  2+ villains: one N-way pot-share computation over every
   *                    range at once. Without it, multiway falls back to the
   *                    weakest of the per-villain heads-up equities (tracker) or
   *                    the old single "multiway" continuing range (static).
   * `strength` is the per-opponent equivalent equity^(1/N) for the N-way case
   * (the scale the heads-up-tuned thresholds expect); equal to `equity` otherwise.
   */
  private equityVsLiveVillains(
    state: GameState, heroCards: [number, number], boardIds: number[], aggression: boolean, iterations: number,
  ): { equity: number; strength: number; combos: number; villains: number } {
    // MULTIWAY_EQUITY needs the players actually in the hand, so it always uses
    // the live list (a folded seat counted as a villain would cost hero a full
    // share of equity).
    const live = this.equityVillains(state);
    const n = Math.max(1, live.length);
    const multiway = n > 1;
    let ranges: WeightedRange[] = [];
    if (F.RANGE_TRACKER) {
      ranges = this.trackedRanges(state, heroCards).map(v => v.range);
    }
    if (ranges.length === 0) {
      if (multiway && F.MULTIWAY_EQUITY) {
        // Static ranges per villain: the betting (bluff-free) range only for a
        // villain who bet or raised this street, the passive range for the rest.
        // Giving every villain the betting range made hero fold almost
        // everything multiway (sim: fold-to-flop-bet 91% vs 60% at base).
        const aggressors = new Set(
          (state.actionHistory[state.street] || [])
            .filter(a => a.type === 'bet' || a.type === 'raise' || a.type === 'allin')
            .map(a => normName(a.playerName)),
        );
        const agg = uniformRange(villainContinuingRange(heroCards, boardIds, { aggression: true, multiway: false }));
        const pas = uniformRange(villainContinuingRange(heroCards, boardIds, { aggression: false, multiway: false }));
        ranges = live.map(i => (aggression && aggressors.has(normName(state.players[i].name)) ? agg : pas));
      } else {
        const range = villainContinuingRange(heroCards, boardIds, { aggression, multiway });
        const eq = range.length > 0 ? equityVsRange(heroCards, boardIds, range, iterations).equity : 0.5;
        return { equity: eq, strength: eq, combos: range.length, villains: n };
      }
    }
    const combos = ranges.reduce((s, r) => s + r.combos.length, 0);
    if (ranges.length > 1 && F.MULTIWAY_EQUITY) {
      try {
        const eq = equityVsRanges(heroCards, boardIds, ranges, { iterations: 4000, seed: 1 }).equity;
        return { equity: eq, strength: Math.pow(eq, 1 / ranges.length), combos, villains: ranges.length };
      } catch (e) {
        console.warn('[GTO Bot] multiway equity failed', e);
      }
    }
    // Heads-up (or multiway without MULTIWAY_EQUITY): heads-up equity vs each
    // tracked range, keep the weakest.
    let eq = 1;
    for (const r of ranges) {
      const sample = sampleRangeCombos(r, 150);
      eq = Math.min(eq, sample.length ? equityVsRange(heroCards, boardIds, sample, iterations).equity : 0.5);
    }
    return { equity: eq, strength: eq, combos, villains: ranges.length };
  }

  // ============================================================
  // DEFENSE: facing a bet or raise postflop (defense.ts)
  // ============================================================

  /**
   * Fold / call / raise facing aggression via defendVsAggression: continue when
   * equity vs villain's range (which contains bluffs) clears the pot odds, or
   * when hero's hand sits inside the minimum-defense share of its own range.
   * Reference implementation: sim/defense-shim.ts. Records the defense equity
   * in this.meta for the soundness gate.
   */
  private defenseFacingBet(state: GameState, heroCards: [number, number]): BotDecision {
    const street = state.street as PostflopStreet;
    const board = state.communityCards.map(c => cardToId(c));
    const hero = state.players[state.heroIndex];
    const heroBet = hero?.currentBet || 0;
    const toCall = Math.max(0, state.currentBet - heroBet);
    const pot = Math.max(1, state.pot);
    // Villain's whole street commitment over the pot it went into:
    // a raise to R over hero's b with P before the bet gives R / (P + b).
    const villainStreet = state.currentBet;
    const sizeFrac = villainStreet / Math.max(1, pot - villainStreet);
    const facingRaise = heroBet > 0;
    const live = this.liveVillains(state);
    const multiway = live.length > 1;

    // Villain range: the bettor's tracked range (RANGE_TRACKER), else the static
    // value range plus a balanced bluff block for this size.
    let villainRange: WeightedRange | null = null;
    if (F.RANGE_TRACKER) {
      const tracked = this.trackedRanges(state, heroCards);
      const acts = state.actionHistory[state.street] || [];
      let bettor: string | null = null;
      for (const a of acts) {
        if ((a.type === 'bet' || a.type === 'raise' || a.type === 'allin') && a.playerName !== hero?.name) bettor = a.playerName;
      }
      const hit = bettor
        ? tracked.find(v => normName(state.players[v.playerIndex]?.name || '') === normName(bettor as string))
        : undefined;
      const pick = hit ?? (tracked.length === 1 ? tracked[0] : undefined);
      if (pick && pick.range.combos.length >= 5) villainRange = pick.range;
    }
    if (!villainRange) {
      const value = villainContinuingRange([board[0], board[1]], board, { aggression: true, multiway: false });
      villainRange = balancedAggressorRange(value, board, street, sizeFrac);
    }

    // Hero range for the MDF rule: the lead policy's bet (hero bet and got
    // raised) or check (hero checked, villain bet) range. With RANGE_TRACKER the
    // combos are weighted by hero's preflop line. Multiway: MDF is a heads-up
    // rule, so hero range is dropped and the decision is pure pot odds.
    let heroRange: WeightedRange | null = null;
    if (!multiway) {
      const pfRaise = (state.actionHistory.preflop || []).filter(a => a.type === 'raise' || a.type === 'allin');
      const isIP = this.isInPosition(state);
      const isAggressor = pfRaise.length ? pfRaise[pfRaise.length - 1].playerName === hero?.name : isIP;
      const tex = this.analyzeBoard(state.communityCards);
      let preflopWeight: ((c: [number, number]) => number) | undefined;
      if (F.RANGE_TRACKER) {
        try {
          const pf = preflopRangeFor(state, state.heroIndex);
          const w = new Float64Array(1326);
          for (let i = 0; i < pf.combos.length; i++) {
            const k = comboIndex(pf.combos[i][0], pf.combos[i][1]);
            if (k >= 0) w[k] += pf.weights[i];
          }
          preflopWeight = c => w[comboIndex(c[0], c[1])] || 0;
        } catch {
          preflopWeight = undefined;
        }
      }
      heroRange = leadPolicyRange(board, street, {
        isAggressor, isIP, veryWetOrMono: tex.texture === 'very_wet' || tex.isMonotone,
        line: facingRaise ? 'bet' : 'check',
      }, preflopWeight);
      if (heroRange.combos.length === 0) heroRange = null;
    }

    const d = defendVsAggression({
      heroCards, board, heroRange, villainRange, pot, toCall, street,
      villainActionSizeFrac: sizeFrac, facingRaise, heroStack: hero?.stack,
    });
    this.meta = { source: 'defense', action: d.action, rangeEq: d.equity };
    if (d.action === 'fold') {
      return { action: 'fold', confidence: 1 - d.equity, reasoning: d.reasoning, mixedStrategy: { fold: 1, check: 0, call: 0, bets: [] } };
    }
    if (d.action === 'raise') {
      const bb = state.bigBlind || 1;
      const raiseTo = this.roundToStake(state.currentBet * 2.5, bb);
      return { action: 'raise', amount: raiseTo, confidence: d.equity, reasoning: d.reasoning, mixedStrategy: { fold: 0, check: 0, call: 0, bets: [{ amount: raiseTo, probability: 1 }] } };
    }
    return { action: 'call', confidence: d.equity, reasoning: d.reasoning, mixedStrategy: { fold: 0, check: 0, call: 1, bets: [] } };
  }

  // ============================================================
  // SUBGAME_SOLVER: heads-up turn/river real-time solve (solver/subgame.ts)
  // ============================================================

  /**
   * Solve the current heads-up turn/river spot range-vs-range and sample hero's
   * action from the solved mix. Returns null (caller falls back to the net /
   * ranged path) when the spot is not eligible, the solve throws, or it did not
   * get under 2% pot exploitability within the budget.
   */
  private decidePostflopSubgame(state: GameState, heroCards: [number, number]): BotDecision | null {
    if (state.street !== 'turn' && state.street !== 'river') return null;
    const live = liveVillainIndexes(state); // the solver needs the true live count
    if (live.length !== 1) return null;
    const vIdx = live[0];
    const hero = state.players[state.heroIndex];
    const villain = state.players[vIdx];
    if (!hero || !villain) return null;
    const board = state.communityCards.map(c => cardToId(c));
    try {
      // Villain range normalized against the board only: the solver plays it
      // against hero's whole range, so hero's own cards must stay in (they are
      // zero-weighted per pair inside the solver). Passing two board cards as
      // the "hero" argument keeps them.
      const vr = estimateVillainRanges(state, [board[0], board[1]]).find(v => v.playerIndex === vIdx);
      if (!vr) return null;
      const villainRange = vr.range;
      const heroRange = heroRangeFor(state);

      const heroBet = hero.currentBet || 0;
      const toCall = Math.max(0, state.currentBet - heroBet);
      // The solve is only as good as the tracked ranges. When the log has no
      // preflop action, or does not show the wager hero is facing, the tracker
      // could not narrow villain's range (it would solve against a wide,
      // bluff-heavy range and bluff-raise air), so use the default path.
      const hist = state.actionHistory;
      if (!hist.preflop || hist.preflop.length === 0) return null;
      if (toCall > 0) {
        const streetLog = hist[state.street] || [];
        const villainAggressed = streetLog.some(a =>
          (a.type === 'bet' || a.type === 'raise' || a.type === 'allin') && namesMatch(a.playerName, villain.name));
        if (!villainAggressed) return null;
      }
      let pot = state.pot;
      if (pot <= toCall) pot = state.pot + state.players.reduce((s, p) => s + (p.currentBet || 0), 0);
      const effectiveStack = Math.min(hero.stack, villain.stack + toCall);
      const elig = subgameEligibility({
        street: state.street, opponentsInHand: 1,
        heroCombos: heroRange.combos.length, villainCombos: villainRange.combos.length,
        pot, toCall, effectiveStack,
      });
      if (!elig.ok) return null;

      let priorAggressions = 0;
      for (const a of state.actionHistory[state.street] || []) {
        if (a.type === 'bet' || a.type === 'raise' || a.type === 'allin') priorAggressions++;
      }
      if (toCall > 0) priorAggressions = Math.max(1, priorAggressions);
      else priorAggressions = 0;

      const heroIsIP = state.players.length > 2
        ? this.heroActsAfter(state, [vIdx])
        : this.isInPosition(state);
      const r = solveSubgame({
        heroCards, board, heroRange, villainRange, pot, toCall, effectiveStack, heroIsIP,
        street: state.street, heroStreetCommitted: heroBet, priorAggressions, budgetMs: 1500, seed: 1,
      });
      if (!(r.exploitability <= 2)) return null;

      const pick = pickSubgameAction(r, Math.random());
      // Hero equity vs the villain range the solve used (exact on turn/river),
      // for the soundness gate.
      let rangeEq: number | undefined;
      try {
        rangeEq = equityVsRanges(heroCards, board, [villainRange], { seed: 1 }).equity;
      } catch {
        rangeEq = undefined;
      }
      this.meta = { source: 'subgame', action: pick.action, rangeEq };
      return {
        action: pick.action,
        amount: pick.amount,
        mixedStrategy: r.distribution,
        confidence: pick.probability,
        reasoning: `subgame ${pick.label} (${r.iterations} it, ${r.exploitability.toFixed(2)}% expl, ${r.ms}ms) [subgame]`,
      };
    } catch (e) {
      console.warn('[GTO Bot] subgame solve failed, using the default path', e);
      return null;
    }
  }

  // ============================================================
  // Helpers
  // ============================================================

  /**
   * Postflop position: the player on the BUTTON (dealer) acts last and is
   * therefore IN POSITION. Heads-up, the SB *is* the button, so position must be
   * read from the dealer flag — not from blind labels. (The old code treated the
   * HU button/SB as out of position, which is backwards and fed the solver model
   * the wrong position every hand.)
   */
  private isInPosition(state: GameState): boolean {
    const hero = state.players[state.heroIndex];
    // FIX_LIVE_VILLAINS: at a full table the dealer may have folded; hero is in
    // position when it acts after every villain still in the hand.
    if (F.FIX_LIVE_VILLAINS && state.players.length > 2) {
      const live = this.liveVillains(state);
      if (live.length > 0) return this.heroActsAfter(state, live);
    }
    if (state.players.some(p => p.isDealer)) return !!hero.isDealer;
    // Fallback when no dealer flag is scraped: the dealer seat acts last.
    return state.heroIndex === state.dealerIndex;
  }

  private defaultDecision(action: ActionType, reasoning: string = ''): BotDecision {
    return {
      action, confidence: 0.5,
      reasoning: reasoning || `Default ${action}`,
      mixedStrategy: {
        fold: action === 'fold' ? 1 : 0,
        check: action === 'check' ? 1 : 0,
        call: action === 'call' ? 1 : 0,
        bets: [],
      },
    };
  }

  private identifyVillain(state: GameState): string | null {
    const actions = state.actionHistory[state.street] || [];
    for (let i = actions.length - 1; i >= 0; i--) {
      if (actions[i].playerName !== state.players[state.heroIndex]?.name) {
        return actions[i].playerName;
      }
    }
    const live = this.liveVillains(state);
    return live.length ? state.players[live[0]].name : null;
  }

  private isFacing3Bet(state: GameState): boolean {
    let raises = 0;
    for (const a of state.actionHistory.preflop) {
      if (a.type === 'raise' || a.type === 'allin') raises++;
    }
    return raises >= 2;
  }

  private getApplicable3BetRange(state: GameState) {
    const hero = state.players[state.heroIndex];
    const opener = state.actionHistory.preflop.find(a => a.type === 'raise');
    if (!opener) return null;
    const openerPlayer = state.players.find(p => p.name === opener.playerName);
    if (!openerPlayer) return null;
    const key = `${hero.position}_vs_${openerPlayer.position}`;
    return THREE_BET_RANGES[key] || THREE_BET_RANGES['BB_vs_BTN'];
  }

  updateSettings(settings: Partial<BotSettings>): void {
    this.settings = { ...this.settings, ...settings };
    if (settings.exploitWeight !== undefined) {
      this.adjuster.updateConfig({ exploitWeight: settings.exploitWeight });
    }
  }
}

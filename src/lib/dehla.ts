export type Suit = "S" | "H" | "D" | "C";
export type Card = { suit: Suit; rank: string; v: number; id: string };
export type Play = { player: number; card: Card };
export type Phase = "idle" | "remaining-deal" | "play" | "reveal" | "hand-over";
export type PlayerCount = 2 | 4;
export type Score = { hands: [number, number]; kots: [number, number] };
export type SeatInfo = {
  id?: string;
  name?: string;
  bot?: boolean;
  permanentBot?: boolean;
};
export type RoomSettings = {
  playerCount: PlayerCount;
  hostId: string | null;
};

export type Game = {
  phase: Phase;
  handId: number;
  hands: Card[][];
  deckRest: Card[];
  openingCards: Card[];
  trump: Suit | null;
  dealer: number;
  turn: number;
  plays: Play[];
  pile: Card[];
  streakTeam: number | null;
  streakCount: number;
  captured: [Card[], Card[]];
  tricksWon: [number, number];
  trickNo: number;
  revealWinner: number | null;
  log: string[];
  sweepToast: string | null;
  sweeping: boolean;
  result: { team: number; tens: [number, number]; kot: boolean } | null;
  score: Score;
};

export const SUITS: Suit[] = ["S", "H", "D", "C"];
export const SUIT_ICON: Record<Suit, string> = {
  S: "\u2660",
  H: "\u2665",
  D: "\u2666",
  C: "\u2663",
};
export const SUIT_NAME: Record<Suit, string> = {
  S: "Spades",
  H: "Hearts",
  D: "Diamonds",
  C: "Clubs",
};
export const isRed = (s: Suit) => s === "H" || s === "D";

const RANKS: Array<[string, number]> = [
  ["2", 2],
  ["3", 3],
  ["4", 4],
  ["5", 5],
  ["6", 6],
  ["7", 7],
  ["8", 8],
  ["9", 9],
  ["10", 10],
  ["J", 11],
  ["Q", 12],
  ["K", 13],
  ["A", 14],
];

export const PLAYERS = ["South", "West", "North", "East"] as const;
export const LOCAL_PLAYERS = ["You", "Bot Left", "Partner", "Bot Right"] as const;
export const TEAM_NAME = ["Team 1", "Team 2"] as const;
export const LOCAL_TEAM_NAME = ["You & Partner", "Bots"] as const;
export const DEFAULT_ROOM_SETTINGS: RoomSettings = { playerCount: 2, hostId: null };
export const HUMAN_SEAT_ORDER: Record<PlayerCount, readonly number[]> = {
  2: [0, 2],
  4: [0, 2, 1, 3],
};

export const teamOf = (p: number) => p % 2;

export function createScore(): Score {
  return { hands: [0, 0], kots: [0, 0] };
}

export function cloneScore(score: Score = createScore()): Score {
  return {
    hands: [score.hands[0] ?? 0, score.hands[1] ?? 0],
    kots: [score.kots[0] ?? 0, score.kots[1] ?? 0],
  };
}

export function addHandScore(score: Score, team: number, kot: boolean): Score {
  const next = cloneScore(score);
  const safeTeam = team === 1 ? 1 : 0;
  next.hands[safeTeam] += 1;
  if (kot) next.kots[safeTeam] += 1;
  return next;
}

export function normalizePlayerCount(value: unknown): PlayerCount {
  return Number(value) === 4 ? 4 : 2;
}

export function humanSeatOrder(playerCount: PlayerCount): readonly number[] {
  return HUMAN_SEAT_ORDER[playerCount];
}

export function emptyGame(
  dealer = 3,
  score: Score = createScore(),
  log: string[] = ['Press "Deal Hand" to start.'],
  handId = 0,
): Game {
  return {
    phase: "idle",
    handId,
    hands: [[], [], [], []],
    deckRest: [],
    openingCards: [],
    trump: null,
    dealer,
    turn: (dealer + 1) % 4,
    plays: [],
    pile: [],
    streakTeam: null,
    streakCount: 0,
    captured: [[], []],
    tricksWon: [0, 0],
    trickNo: 0,
    revealWinner: null,
    log,
    sweepToast: null,
    sweeping: false,
    result: null,
    score: cloneScore(score),
  };
}

export function newDeck(): Card[] {
  const deck: Card[] = [];
  for (const suit of SUITS) {
    for (const [rank, v] of RANKS) {
      deck.push({ suit, rank, v, id: `${rank}${suit}` });
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = deck[i]!;
    deck[i] = deck[j]!;
    deck[j] = tmp;
  }
  return deck;
}

export function sortHand(hand: Card[]): Card[] {
  const order: Record<Suit, number> = { S: 0, H: 1, C: 2, D: 3 };
  return [...hand].sort((a, b) =>
    order[a.suit] !== order[b.suit] ? order[a.suit] - order[b.suit] : b.v - a.v,
  );
}

export function legalCards(hand: Card[], leadSuit: Suit | null): Card[] {
  if (!leadSuit) return hand;
  const follow = hand.filter((c) => c.suit === leadSuit);
  return follow.length ? follow : hand;
}

export function trickWinner(plays: Play[], trump: Suit | null): number {
  const lead = plays[0]!.card.suit;
  const trumps = trump ? plays.filter((p) => p.card.suit === trump) : [];
  const pool = trumps.length ? trumps : plays.filter((p) => p.card.suit === lead);
  return pool.reduce((best, p) => (p.card.v > best.card.v ? p : best), pool[0]!).player;
}

/** Simple bot: win cheaply when it can, otherwise dump the lowest card. */
export function botChoose(hand: Card[], plays: Play[], trump: Suit | null, me: number): Card {
  const leadSuit = plays.length ? plays[0]!.card.suit : null;
  const options = legalCards(hand, leadSuit);
  const low = (cs: Card[]) => cs.reduce((a, b) => (b.v < a!.v ? b : a), cs[0]!)!;
  const high = (cs: Card[]) => cs.reduce((a, b) => (b.v > a!.v ? b : a), cs[0]!)!;

  if (!plays.length) {
    const nonTrump = options.filter((c) => c.suit !== trump);
    const aces = nonTrump.filter((c) => c.v === 14);
    if (aces.length) return aces[0]!;
    return high(nonTrump.length ? nonTrump : options);
  }

  if (trump === null && leadSuit !== null && !hand.some((c) => c.suit === leadSuit)) {
    return high(options);
  }

  const currentWinner = trickWinner(plays, trump);
  const partnerWinning = teamOf(currentWinner) === teamOf(me);
  const winning = options.filter(
    (c) => trickWinner([...plays, { player: me, card: c }], trump) === me,
  );
  const hasTen = plays.some((p) => p.card.v === 10);

  if (partnerWinning && !winning.length) return low(options);
  if (winning.length) {
    if (partnerWinning && !hasTen) return low(options);
    return low(winning);
  }
  return low(options);
}

export function countTens(cards: Card[]): Card[] {
  return cards.filter((c) => c.v === 10);
}

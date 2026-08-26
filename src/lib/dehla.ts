export type Suit = "S" | "H" | "D" | "C";
export type Card = { suit: Suit; rank: string; v: number; id: string };

export const SUITS: Suit[] = ["S", "H", "D", "C"];
export const SUIT_ICON: Record<Suit, string> = { S: "♠", H: "♥", D: "♦", C: "♣" };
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

export const PLAYERS = ["You", "Bot Left", "Partner", "Bot Right"] as const;
export const teamOf = (p: number) => p % 2; // 0 = You+Partner, 1 = Bots
export const TEAM_NAME = ["You & Partner", "Bots"] as const;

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

export type Play = { player: number; card: Card };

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

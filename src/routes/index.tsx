import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  botChoose,
  countTens,
  legalCards,
  newDeck,
  PLAYERS,
  sortHand,
  SUIT_ICON,
  SUIT_NAME,
  TEAM_NAME,
  teamOf,
  trickWinner,
  isRed,
  type Card,
  type Play,
  type Suit,
} from "@/lib/dehla";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Dehla Pakad — Collect the Tens Card Game" },
      {
        name: "description",
        content:
          "Play Dehla Pakad online against bots: discover trump during play, win two tricks in a row to sweep the pile, and capture the tens.",
      },
      { property: "og:title", content: "Dehla Pakad — Collect the Tens" },
      {
        property: "og:description",
        content:
          "A four-player Dehla Pakad table with Method 1 trump discovery, pile sweeps and kots. Play a hand against three bots.",
      },
    ],
  }),
  component: DehlaPakad,
});

/* ---------------- types ---------------- */

type Phase = "idle" | "remaining-deal" | "play" | "reveal" | "hand-over";

type Game = {
  phase: Phase;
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
};

const REVEAL_MS = 2000;

const emptyGame = (dealer = 3): Game => ({
  phase: "idle",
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
  log: ["Press “Deal Hand” to start."],
  sweepToast: null,
  sweeping: false,
  result: null,
});

const POS = ["pos-bottom", "pos-left", "pos-top", "pos-right"] as const;

/* ---------------- component ---------------- */

function DehlaPakad() {
  const [g, setG] = useState<Game>(() => emptyGame());
  const [score, setScore] = useState({ hands: [0, 0], kots: [0, 0] });
  const [rulesOpen, setRulesOpen] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);

  const push = (log: string[], line: string) => [...log, line].slice(-40);

  /* ------- dealing ------- */
  const deal = useCallback(() => {
    const deck = newDeck();
    const dealer = (g.dealer + 1) % 4;
    const first = (dealer + 1) % 4;
    const hands: Card[][] = [[], [], [], []];
    for (let i = 0; i < 20; i++) hands[i % 4]!.push(deck[i]!);
    const base = emptyGame(dealer);
    setG({
      ...base,
      phase: "play",
      hands: hands.map(sortHand),
      deckRest: deck.slice(20),
      turn: first,
      log: push(
        [],
        `Dealt 5 cards each. ${PLAYERS[first]} leads without trump until someone cannot follow suit.`,
      ),
    });
  }, [g.dealer]);

  /* Complete the deal after trump has been discovered. */
  useEffect(() => {
    if (g.phase !== "remaining-deal") return;
    const t = setTimeout(() => {
      setG((p) => {
        if (p.phase !== "remaining-deal") return p;
        const hands = p.hands.map((hand) => [...hand]);
        p.deckRest.forEach((card, i) => hands[i % 4]!.push(card));
        return {
          ...p,
          phase: "play",
          hands: hands.map(sortHand),
          deckRest: [],
          openingCards: [],
          log: push(p.log, "Dealer dealt the remaining 8 cards to each player. Play continues."),
        };
      });
    }, 900);
    return () => clearTimeout(t);
  }, [g.phase]);

  /* ------- playing a card ------- */
  const playCard = useCallback((player: number, card: Card) => {
    setG((p) => {
      if (p.phase !== "play" || p.turn !== player) return p;
      const leadSuit = p.plays.length ? p.plays[0]!.card.suit : null;
      const hasLeadSuit = leadSuit !== null && p.hands[player]!.some((c) => c.suit === leadSuit);
      const setsTrump =
        p.trump === null &&
        p.deckRest.length > 0 &&
        leadSuit !== null &&
        !hasLeadSuit &&
        card.suit !== leadSuit;
      const nextTrump = setsTrump ? card.suit : p.trump;
      const hands = p.hands.map((h, i) => (i === player ? h.filter((c) => c.id !== card.id) : h));
      const plays = [...p.plays, { player, card }];
      const playerName = player === 0 ? "<you>You</you>" : PLAYERS[player];
      let log = push(p.log, `${playerName} played ${card.rank}${SUIT_ICON[card.suit]}`);
      if (setsTrump && leadSuit !== null) {
        log = push(
          log,
          `${playerName} could not follow ${SUIT_NAME[leadSuit]} ${SUIT_ICON[leadSuit]}, so ${SUIT_NAME[card.suit]} ${SUIT_ICON[card.suit]} became trump.`,
        );
      }
      if (plays.length === 4) {
        return {
          ...p,
          hands,
          plays,
          log,
          trump: nextTrump,
          phase: "reveal",
          revealWinner: trickWinner(plays, nextTrump),
        };
      }
      return { ...p, hands, plays, log, trump: nextTrump, turn: (player + 1) % 4 };
    });
  }, []);

  /* ------- bot turns ------- */
  useEffect(() => {
    if (g.phase !== "play" || g.turn === 0) return;
    const t = setTimeout(() => {
      const hand = g.hands[g.turn]!;
      if (!hand.length) return;
      playCard(g.turn, botChoose(hand, g.plays, g.trump, g.turn));
    }, 750);
    return () => clearTimeout(t);
  }, [g.phase, g.turn, g.plays, g.hands, g.trump, playCard]);

  /* ------- reveal the completed trick for 2s, then collect ------- */
  useEffect(() => {
    if (g.phase !== "reveal") return;
    const t = setTimeout(() => {
      setG((p) => {
        const winner = p.revealWinner ?? trickWinner(p.plays, p.trump);
        const team = teamOf(winner);
        const trickCards = p.plays.map((x) => x.card);
        const openingCards =
          p.deckRest.length > 0 ? [...p.openingCards, ...trickCards] : p.openingCards;
        let streakTeam = p.streakTeam;
        let streakCount = p.streakCount;
        if (streakTeam === team) streakCount += 1;
        else {
          streakTeam = team;
          streakCount = 1;
        }
        let pile = [...p.pile, ...trickCards];
        const captured: [Card[], Card[]] = [[...p.captured[0]], [...p.captured[1]]];
        let log = push(p.log, `<b>${PLAYERS[winner]}</b> won trick ${p.trickNo + 1}.`);
        let sweepToast: string | null = null;
        let sweeping = false;
        const pileTens = countTens(pile).length;
        if (streakCount >= 2 && pileTens > 0) {
          const tens = pileTens;
          captured[team]!.push(...pile);
          sweepToast = `${TEAM_NAME[team]} swept ${pile.length} cards${tens ? ` · ${tens} ten${tens > 1 ? "s" : ""}` : ""}`;
          sweeping = true;
          log = push(log, `<b>${TEAM_NAME[team]}</b> swept the pile (${pile.length} cards).`);
          pile = [];
        }
        const tricksWon: [number, number] = [...p.tricksWon] as [number, number];
        tricksWon[team] = (tricksWon[team] ?? 0) + 1;
        const trickNo = p.trickNo + 1;
        let trump = p.trump;
        if (p.deckRest.length > 0 && trump === null && trickNo === 5 && openingCards.length > 0) {
          const drawn = openingCards[Math.floor(Math.random() * openingCards.length)]!;
          trump = drawn.suit;
          log = push(
            log,
            `Everyone followed suit through the first five tricks. ${drawn.rank}${SUIT_ICON[drawn.suit]} was drawn from the played tricks, so ${SUIT_NAME[drawn.suit]} ${SUIT_ICON[drawn.suit]} became trump.`,
          );
        }
        const shouldCompleteDeal = p.deckRest.length > 0 && trump !== null;
        const kot = streakCount >= 7;
        if (kot) log = push(log, `<b>KOT!</b> ${TEAM_NAME[team]} took 7 tricks in a row.`);

        const tens: [number, number] = [
          countTens(captured[0]!).length,
          countTens(captured[1]!).length,
        ];
        const over = trickNo === 13 || tens[0] >= 3 || tens[1] >= 3;
        if (over) {
          const winTeam: 0 | 1 =
            tens[0] === tens[1]
              ? tricksWon[0]! >= tricksWon[1]!
                ? 0
                : 1
              : tens[0]! > tens[1]!
                ? 0
                : 1;
          return {
            ...p,
            phase: "hand-over",
            hands: p.hands,
            plays: [],
            pile,
            openingCards,
            captured,
            tricksWon,
            trickNo,
            trump,
            streakTeam,
            streakCount,
            revealWinner: null,
            sweepToast,
            sweeping,
            log: push(
              log,
              `Hand over — <b>${TEAM_NAME[winTeam]}</b> collected ${tens[winTeam]!} tens.`,
            ),
            result: { team: winTeam, tens, kot },
          };
        }

        return {
          ...p,
          phase: shouldCompleteDeal ? "remaining-deal" : "play",
          plays: [],
          pile,
          openingCards,
          captured,
          tricksWon,
          trickNo,
          trump,
          streakTeam,
          streakCount,
          turn: winner,
          revealWinner: null,
          sweepToast,
          sweeping,
          log,
        };
      });
    }, REVEAL_MS);
    return () => clearTimeout(t);
  }, [g.phase, g.plays, g.trump, g.revealWinner]);

  /* ------- score once a hand finishes ------- */
  useEffect(() => {
    if (g.phase !== "hand-over" || !g.result) return;
    const { team, kot } = g.result;
    setScore((s) => ({
      hands: s.hands.map((n, i) => (i === team ? n + 1 : n)),
      kots: s.kots.map((n, i) => (i === team && kot ? n + 1 : n)),
    }));
  }, [g.phase, g.result]);

  /* ------- clear transient toast / sweep animation ------- */
  useEffect(() => {
    if (!g.sweepToast) return;
    const t = setTimeout(() => setG((p) => ({ ...p, sweepToast: null, sweeping: false })), 1400);
    return () => clearTimeout(t);
  }, [g.sweepToast]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [g.log]);

  /* ------- derived ------- */
  const leadSuit = g.plays.length ? g.plays[0]!.card.suit : null;
  const openingDeal = g.deckRest.length > 0;
  const youCanFollow = leadSuit !== null && g.hands[0]!.some((c) => c.suit === leadSuit);
  const yourLegal = g.phase === "play" && g.turn === 0 ? legalCards(g.hands[0]!, leadSuit) : [];
  const legalIds = new Set(yourLegal.map((c) => c.id));
  const isPlaying = g.phase === "remaining-deal" || g.phase === "play" || g.phase === "reveal";

  const hint = (() => {
    if (g.phase === "idle") return "Deal five cards to begin";
    if (g.phase === "remaining-deal") return "Trump selected — dealer is completing the deal…";
    if (g.phase === "reveal") return null;
    if (g.phase === "play" && openingDeal && g.trump !== null)
      return "Trump is set — finish this trick, then the dealer completes the deal";
    if (g.phase === "play" && openingDeal && g.turn === 0) {
      if (!leadSuit) return "Lead any card — trump is not set yet";
      if (youCanFollow) return `Your turn — follow ${SUIT_NAME[leadSuit]} ${SUIT_ICON[leadSuit]}`;
      return `You cannot follow ${SUIT_NAME[leadSuit]} — the suit you play becomes trump`;
    }
    if (g.phase === "play" && g.turn === 0)
      return leadSuit
        ? `Your turn — follow ${SUIT_NAME[leadSuit]} ${SUIT_ICON[leadSuit]} if you can`
        : "Your turn — lead any card";
    return null;
  })();

  return (
    <div className="dp-body">
      <div className="app">
        <header className="topbar">
          <h1 className="brand">
            Dehla Pakad <small>collect the tens</small>
          </h1>

          <div className="scoreboard">
            <div className="score-chip">
              <div className="team">You &amp; Partner</div>
              <div className="num">{score.hands[0]}</div>
              <div className="sub">hands</div>
            </div>
            <div className="score-chip">
              <div className="team">Bots</div>
              <div className="num">{score.hands[1]}</div>
              <div className="sub">hands</div>
            </div>
            <div className="score-chip">
              <div className="team">Kots</div>
              <div className="num">
                {score.kots[0]}–{score.kots[1]}
              </div>
              <div className="sub">7 in a row</div>
            </div>
          </div>

          <div className="topbtns">
            <button className="btn ghost" onClick={() => setRulesOpen(true)}>
              Rules
            </button>
            <button className="btn" onClick={deal} disabled={isPlaying}>
              Deal Hand
            </button>
          </div>
        </header>

        <div className="tablewrap">
          <div className="dp-table">
            <Seat className="top" name="Partner" index={2} g={g} vertical={false} />
            <Seat className="left" name="Bot Left" index={1} g={g} vertical />
            <Seat className="right" name="Bot Right" index={3} g={g} vertical />

            <div className="center">
              <div className={`trump-badge ${g.trump ? "" : "empty"}`}>
                {g.trump ? (
                  <>
                    <span
                      className="suit-icon"
                      style={{ color: isRed(g.trump) ? "var(--red-suit)" : "var(--cream)" }}
                    >
                      {SUIT_ICON[g.trump]}
                    </span>
                    Trump · {SUIT_NAME[g.trump]}
                  </>
                ) : (
                  "Trump not set yet"
                )}
              </div>

              <div className="trick-slots">
                {g.plays.map((p) => (
                  <CardFace
                    key={p.card.id}
                    card={p.card}
                    className={`trickcard fresh ${POS[p.player]} ${
                      g.phase === "reveal" && g.revealWinner === p.player ? "winner" : ""
                    }`}
                  />
                ))}
              </div>

              <div className="reveal-note">
                {g.phase === "reveal" && g.revealWinner !== null
                  ? `${PLAYERS[g.revealWinner]} takes it…`
                  : ""}
              </div>

              <div className="pile-panel">
                {g.sweepToast && <div className="sweep-toast">{g.sweepToast}</div>}
                <div className={`pile-visual ${g.sweeping ? "pile-sweep" : ""}`}>
                  <div className="layer" style={{ top: 4, left: 0 }} />
                  <div className="layer" style={{ top: 2, left: 2 }} />
                  <div className="layer" style={{ top: 0, left: 4 }} />
                  <div className="pile-badge">{g.pile.length}</div>
                </div>
                <div className="pile-info">
                  <div className="pile-headline">
                    <span className="lock">✦</span>
                    {g.pile.length ? `${g.pile.length} cards on the pile` : "Pile empty"}
                  </div>
                  <div className="pile-sub">
                    {countTens(g.pile).length
                      ? `${countTens(g.pile).length} ten(s) waiting — win 2 in a row to sweep`
                      : "No tens on the pile — nothing to sweep yet"}
                  </div>
                  <div className="streak-track">
                    {g.streakTeam !== null && g.streakCount > 0 && (
                      <span className="who">{TEAM_NAME[g.streakTeam]}</span>
                    )}
                    {Array.from({ length: 7 }).map((_, i) => (
                      <span key={i} className={`pip ${i < g.streakCount ? "filled" : ""}`} />
                    ))}
                  </div>
                  <div className="pile-sub">
                    Tens · you {countTens(g.captured[0]!).length} — bots{" "}
                    {countTens(g.captured[1]!).length}
                  </div>
                </div>
              </div>
            </div>

            <div className="seat bottom">
              {hint && <div className="hint">{hint}</div>}
              <div className={`seat-label ${g.turn === 0 && isPlaying ? "turn" : ""}`}>
                <span className="dot" />
                You
                {g.dealer === 0 && <span className="dealer-tag">DEALER</span>}
              </div>
              <div className="hand-you">
                {g.hands[0]!.map((c) => {
                  const playable = g.phase === "play" && g.turn === 0 && legalIds.has(c.id);
                  return (
                    <CardFace
                      key={c.id}
                      card={c}
                      className={playable ? "" : "illegal"}
                      {...(playable ? { onClick: () => playCard(0, c) } : {})}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        <footer className="footer">
          <div className="log" ref={logRef}>
            {g.log.map((line, i) => (
              <div
                key={i}
                dangerouslySetInnerHTML={{
                  __html: line
                    .replace(/<you>/g, '<span class="you">')
                    .replace(/<\/you>/g, "</span>"),
                }}
              />
            ))}
          </div>
        </footer>
      </div>

      {g.phase === "hand-over" && g.result && (
        <div className="overlay">
          <div className="banner">
            <h2>{g.result.team === 0 ? "You & Partner win the hand" : "Bots win the hand"}</h2>
            <p>
              Tens collected — you {g.result.tens[0]} · bots {g.result.tens[1]}
            </p>
            {g.result.kot && <p>Kot scored: 7 tricks in a row!</p>}
            <div className="btnrow">
              <button className="btn" onClick={deal}>
                Deal next hand
              </button>
            </div>
          </div>
        </div>
      )}

      {rulesOpen && (
        <div className="rules-modal" onClick={() => setRulesOpen(false)}>
          <div className="rules-box" onClick={(e) => e.stopPropagation()}>
            <h2>How to play</h2>
            <h3>Teams</h3>
            <p>You and Partner (across) play against the two bots.</p>
            <h3>Trump</h3>
            <ul>
              <li>Five cards are dealt first and play begins without trump.</li>
              <li>If a player cannot follow the led suit, the suit they play becomes trump.</li>
              <li>
                That same trick is judged with the new trump, so a later player can win by playing a
                higher trump.
              </li>
              <li>
                If everyone follows suit through all five tricks, a random card from those played
                tricks decides trump.
              </li>
              <li>After the trump-setting trick, the dealer deals the remaining cards.</li>
            </ul>
            <h3>Tricks &amp; the pile</h3>
            <ul>
              <li>
                Follow the led suit if you can; highest trump wins, else highest of the suit led.
              </li>
              <li>
                Every trick goes onto the pile. Winning two tricks in a row sweeps the pile — but
                only if there is at least one ten in it.
              </li>
              <li>
                The completed trick stays face-up for two seconds so you can see the last card
                played.
              </li>
              <li>Seven tricks in a row is a Kot.</li>
            </ul>
            <h3>Winning</h3>
            <p>The team that captures the most tens (dehla) wins the hand.</p>
            <div className="btnrow">
              <button className="btn" onClick={() => setRulesOpen(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------- small pieces ---------------- */

function CardFace({
  card,
  className = "",
  onClick,
}: {
  card: Card;
  className?: string;
  onClick?: () => void;
}) {
  return (
    <div
      className={`card ${isRed(card.suit) ? "red" : "black"} ${onClick ? "" : "static"} ${className}`}
      onClick={onClick}
      role={onClick ? "button" : undefined}
      aria-label={`${card.rank} of ${SUIT_NAME[card.suit]}`}
    >
      <span className="corner">
        {card.rank}
        {SUIT_ICON[card.suit]}
      </span>
      <span className="mid">{SUIT_ICON[card.suit]}</span>
    </div>
  );
}

function Seat({
  className,
  name,
  index,
  g,
  vertical,
}: {
  className: string;
  name: string;
  index: number;
  g: Game;
  vertical: boolean;
}) {
  const active = g.turn === index && g.phase === "play";
  return (
    <div className={`seat ${className}`}>
      <div className={`seat-label ${active ? "turn" : ""}`}>
        <span className="dot" />
        {name}
        {g.dealer === index && <span className="dealer-tag">DEALER</span>}
      </div>
      <div className={`handrow ${vertical ? "vertical" : ""}`}>
        {g.hands[index]!.map((c) => (
          <div className="cardback" key={c.id} />
        ))}
      </div>
    </div>
  );
}

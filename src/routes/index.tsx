import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Copy, LogOut, Play as PlayIcon, Plus, UserPlus, Users } from "lucide-react";
import {
  addHandScore,
  botChoose,
  cloneScore,
  countTens,
  createScore,
  emptyGame,
  humanSeatOrder,
  legalCards,
  newDeck,
  LOCAL_PLAYERS,
  LOCAL_TEAM_NAME,
  PLAYERS,
  sortHand,
  SUIT_ICON,
  SUIT_NAME,
  teamOf,
  trickWinner,
  isRed,
  type Card,
  type Game,
  type PlayerCount,
  type RoomSettings,
  type SeatInfo,
  type Suit,
} from "@/lib/dehla";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Dehla Pakad - Collect the Tens Card Game" },
      {
        name: "description",
        content:
          "Play Dehla Pakad online with 2 or 4 players using a team code, discover trump during play, sweep the pile, and capture the tens.",
      },
      { property: "og:title", content: "Dehla Pakad - Collect the Tens" },
      {
        property: "og:description",
        content:
          "A multiplayer Dehla Pakad table with 2-player and 4-player team-code rooms, Method 1 trump discovery, pile sweeps, and kots.",
      },
    ],
  }),
  component: DehlaPakad,
});

const REVEAL_MS = 2000;
const POS = ["pos-bottom", "pos-left", "pos-top", "pos-right"] as const;

type ConnectionState = "connected" | "connecting" | "disconnected";
type PrivateHand = { handId: number; seat: number; hand: Card[] };

type ConnectOptions = {
  create?: boolean;
  playerCount?: PlayerCount;
};

const push = (log: string[], line: string) => [...log, line].slice(-40);
const genRoom = () => Math.random().toString(36).slice(2, 7).toUpperCase();
const makeClientId = () => Math.random().toString(36).slice(2);
const isFaceCard = (card: Card) => Boolean(card.rank && card.v > 0);
const normalizeSeats = (seats: SeatInfo[] = []) =>
  Array.from({ length: 4 }, (_, i) => seats[i] ?? {});

let audioContext: AudioContext | null = null;

const getAudioContext = () => {
  if (typeof window === "undefined") return null;
  audioContext ??= new AudioContext();
  return audioContext;
};

const unlockAudio = () => {
  const context = getAudioContext();
  if (context?.state === "suspended") void context.resume();
};

const playSound = (kind: "card" | "trick" | "sweep") => {
  const context = getAudioContext();
  if (!context || context.state !== "running") return;

  const now = context.currentTime;
  const master = context.createGain();
  master.connect(context.destination);
  master.gain.setValueAtTime(0.0001, now);
  master.gain.exponentialRampToValueAtTime(kind === "sweep" ? 0.12 : 0.08, now + 0.01);
  master.gain.exponentialRampToValueAtTime(0.0001, now + (kind === "sweep" ? 0.55 : 0.2));

  if (kind === "sweep") {
    const filter = context.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(500, now);
    filter.frequency.exponentialRampToValueAtTime(1800, now + 0.42);
    const oscillator = context.createOscillator();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(180, now);
    oscillator.frequency.exponentialRampToValueAtTime(620, now + 0.5);
    oscillator.connect(filter).connect(master);
    oscillator.start(now);
    oscillator.stop(now + 0.56);
    return;
  }

  const oscillator = context.createOscillator();
  oscillator.type = kind === "trick" ? "triangle" : "sine";
  oscillator.frequency.setValueAtTime(kind === "trick" ? 330 : 440, now);
  oscillator.frequency.exponentialRampToValueAtTime(kind === "trick" ? 495 : 330, now + 0.18);
  oscillator.connect(master);
  oscillator.start(now);
  oscillator.stop(now + 0.21);

  if (kind === "trick") {
    const second = context.createOscillator();
    second.type = "triangle";
    second.frequency.setValueAtTime(495, now + 0.1);
    second.connect(master);
    second.start(now + 0.1);
    second.stop(now + 0.3);
  }
};

function DehlaPakad() {
  const [g, setG] = useState<Game>(() => emptyGame());
  const [rulesOpen, setRulesOpen] = useState(false);
  const [playerCount, setPlayerCount] = useState<PlayerCount>(2);
  const [playerName, setPlayerName] = useState("Player");
  const [joinCode, setJoinCode] = useState("");
  const [roomCode, setRoomCode] = useState<string | null>(null);
  const [roomSettings, setRoomSettings] = useState<RoomSettings | null>(null);
  const [seats, setSeats] = useState<SeatInfo[]>([]);
  const [mySeat, setMySeat] = useState<number | null>(null);
  const [connState, setConnState] = useState<ConnectionState>("disconnected");
  const [reconAttempts, setReconAttempts] = useState(0);
  const [copied, setCopied] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const clientIdRef = useRef<string>(makeClientId());
  const privateHandRef = useRef<PrivateHand | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connectionTokenRef = useRef(0);
  const manualLeaveRef = useRef(false);
  const playerNameRef = useRef(playerName);
  const previousPlayCountRef = useRef<number | null>(null);
  const previousPhaseRef = useRef<Game["phase"] | null>(null);
  const previousSweepingRef = useRef(false);

  const multiplayer = roomCode !== null;
  const activeSettings = roomSettings ?? { playerCount, hostId: null };
  const viewerSeat = mySeat ?? 0;
  const bottomSeat = viewerSeat;
  const leftSeat = (viewerSeat + 1) % 4;
  const topSeat = (viewerSeat + 2) % 4;
  const rightSeat = (viewerSeat + 3) % 4;

  const requiredSeats = useMemo(
    () => [...humanSeatOrder(activeSettings.playerCount)],
    [activeSettings.playerCount],
  );
  const occupiedRequiredSeats = requiredSeats.filter((seat) => {
    const info = seats[seat];
    return Boolean(info?.id) || Boolean(info?.bot);
  }).length;
  const tableReady = !multiplayer || occupiedRequiredSeats >= activeSettings.playerCount;
  const isPlaying = g.phase === "remaining-deal" || g.phase === "play" || g.phase === "reveal";
  const canDeal = !isPlaying && (!multiplayer || (connState === "connected" && tableReady));

  const seatName = useCallback(
    (index: number) => getSeatDisplayName(index, seats, mySeat, multiplayer),
    [multiplayer, mySeat, seats],
  );
  const teamName = useCallback(
    (team: number) => getTeamDisplayName(team, seats, mySeat, multiplayer),
    [multiplayer, mySeat, seats],
  );

  useEffect(() => {
    try {
      const existing = sessionStorage.getItem("dehla:clientId");
      if (existing) clientIdRef.current = existing;
      sessionStorage.setItem("dehla:clientId", clientIdRef.current);

      const storedName = localStorage.getItem("dehla:playerName");
      if (storedName) setPlayerName(storedName);
    } catch (e) {
      // Storage can be blocked during SSR or private browsing; in-memory values still work.
    }
  }, []);

  useEffect(() => {
    playerNameRef.current = playerName.trim() || "Player";
    try {
      localStorage.setItem("dehla:playerName", playerNameRef.current);
    } catch (e) {
      // Ignore storage failures; the active WebSocket session still has the name.
    }
  }, [playerName]);

  useEffect(() => {
    const unlock = () => unlockAudio();
    window.addEventListener("pointerdown", unlock, { passive: true });
    window.addEventListener("keydown", unlock, { passive: true });
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, []);

  useEffect(() => {
    const previousPlayCount = previousPlayCountRef.current;
    const previousPhase = previousPhaseRef.current;
    if (previousPlayCount !== null && g.plays.length > previousPlayCount) playSound("card");
    if (previousPhase !== null && previousPhase !== "reveal" && g.phase === "reveal") {
      playSound("trick");
    }
    if (!previousSweepingRef.current && g.sweeping) playSound("sweep");
    previousPlayCountRef.current = g.plays.length;
    previousPhaseRef.current = g.phase;
    previousSweepingRef.current = g.sweeping;
  }, [g.phase, g.plays.length, g.sweeping]);

  const normalizeIncomingGame = useCallback((game: Game): Game => {
    const incoming = game as Partial<Game>;
    const fallback = emptyGame(incoming.dealer ?? 3);
    const merged = { ...fallback, ...incoming } as Game;
    merged.handId = incoming.handId ?? 0;
    merged.score = cloneScore(incoming.score ?? createScore());
    merged.hands = incoming.hands ?? fallback.hands;
    merged.captured = incoming.captured ?? fallback.captured;
    merged.tricksWon = incoming.tricksWon ?? fallback.tricksWon;
    merged.log = incoming.log ?? fallback.log;
    return merged;
  }, []);

  const mergePrivateHand = useCallback((publicState: Game, seat: number | null) => {
    const privateHand = privateHandRef.current;
    if (seat === null || !privateHand) return publicState;
    if (privateHand.seat !== seat || privateHand.handId !== publicState.handId) return publicState;

    return {
      ...publicState,
      hands: publicState.hands.map((hand, index) => (index === seat ? privateHand.hand : hand)),
    };
  }, []);

  const connectRoom = useCallback(
    (rawCode: string, options: ConnectOptions = {}) => {
      const code = rawCode.trim().toUpperCase();
      if (!code || typeof window === "undefined") return;

      connectionTokenRef.current += 1;
      const token = connectionTokenRef.current;
      manualLeaveRef.current = false;
      privateHandRef.current = null;
      setConnState("connecting");
      setRoomCode(code);
      setJoinCode(code);
      setCopied(false);

      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      wsRef.current?.close();

      const proto = window.location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${proto}://${window.location.host}/ws/${code}`);
      wsRef.current = ws;

      ws.addEventListener("open", () => {
        if (token !== connectionTokenRef.current) {
          ws.close();
          return;
        }
        setConnState("connected");
        setReconAttempts(0);
        const payload: {
          type: "join";
          name: string;
          clientId: string;
          playerCount?: PlayerCount;
        } = {
          type: "join",
          name: playerNameRef.current,
          clientId: clientIdRef.current,
        };
        if (options.create) payload.playerCount = options.playerCount ?? 2;
        ws.send(JSON.stringify(payload));
      });

      ws.addEventListener("message", (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data.type === "state") {
            const seatsArr = normalizeSeats(data.seats ?? []);
            const idx = seatsArr.findIndex((s) => s.id === clientIdRef.current && !s.bot);
            const settings = data.settings as RoomSettings | undefined;
            if (settings) {
              setRoomSettings(settings);
              setPlayerCount(settings.playerCount);
            }
            setSeats(seatsArr);
            setMySeat(idx === -1 ? null : idx);
            setG(
              mergePrivateHand(normalizeIncomingGame(data.state as Game), idx === -1 ? null : idx),
            );
          }

          if (data.type === "private") {
            const seat = Number(data.seat);
            const handId = Number(data.handId);
            const hand = data.hand as Card[];
            if (!Number.isInteger(seat) || !Number.isFinite(handId)) return;
            privateHandRef.current = { handId, seat, hand };
            setG((prev) => {
              if (prev.handId !== handId) return prev;
              return { ...prev, hands: prev.hands.map((h, i) => (i === seat ? hand : h)) };
            });
          }

          if (data.type === "error") {
            window.alert(data.message);
          }
        } catch (e) {
          console.error(e);
        }
      });

      ws.addEventListener("error", () => {
        if (token === connectionTokenRef.current) setConnState("disconnected");
      });

      ws.addEventListener("close", () => {
        if (token !== connectionTokenRef.current) return;
        wsRef.current = null;
        setConnState("disconnected");
        if (manualLeaveRef.current) return;

        setReconAttempts((current) => {
          const next = current + 1;
          if (next <= 5) {
            reconnectTimerRef.current = setTimeout(() => connectRoom(code), 1600 * next);
          } else {
            setRoomCode(null);
            setRoomSettings(null);
            setMySeat(null);
          }
          return next;
        });
      });
    },
    [mergePrivateHand, normalizeIncomingGame],
  );

  const updateTeamUrl = useCallback((code: string | null) => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    url.pathname = "/";
    if (code) url.searchParams.set("team", code);
    else url.searchParams.delete("team");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);

  const handleCreate = useCallback(() => {
    const code = genRoom();
    updateTeamUrl(code);
    connectRoom(code, { create: true, playerCount });
  }, [connectRoom, playerCount, updateTeamUrl]);

  const handleJoin = useCallback(
    (code: string) => {
      const normalized = code.trim().toUpperCase();
      if (!normalized) {
        window.alert("Please enter a team code to join.");
        return;
      }
      updateTeamUrl(normalized);
      connectRoom(normalized);
    },
    [connectRoom, updateTeamUrl],
  );

  const handleLeave = useCallback(() => {
    manualLeaveRef.current = true;
    connectionTokenRef.current += 1;
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    wsRef.current?.close();
    wsRef.current = null;
    privateHandRef.current = null;
    setRoomCode(null);
    setRoomSettings(null);
    setMySeat(null);
    setSeats([]);
    setConnState("disconnected");
    setReconAttempts(0);
    setG(emptyGame());
    updateTeamUrl(null);
  }, [updateTeamUrl]);

  const copyTeamCode = useCallback(() => {
    if (!roomCode || typeof navigator === "undefined") return;
    navigator.clipboard?.writeText(roomCode).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  }, [roomCode]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const searchCode = params.get("team") || params.get("room");
    const parts = window.location.pathname.split("/").filter(Boolean);
    const pathCode = parts[0] === "game" ? parts[1] : null;
    const code = (searchCode || pathCode || "").toUpperCase();
    if (code) setTimeout(() => handleJoin(code), 200);
  }, [handleJoin]);

  const deal = useCallback(() => {
    if (multiplayer) {
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "create-hand" }));
      }
      return;
    }

    const deck = newDeck();
    const dealer = (g.dealer + 1) % 4;
    const first = (dealer + 1) % 4;
    const hands: Card[][] = [[], [], [], []];
    for (let i = 0; i < 20; i++) hands[i % 4]!.push(deck[i]!);
    const base = emptyGame(dealer, g.score, [], g.handId + 1);
    setG({
      ...base,
      phase: "play",
      hands: hands.map(sortHand),
      deckRest: deck.slice(20),
      turn: first,
      log: push(
        [],
        `Dealt 5 cards each. ${LOCAL_PLAYERS[first]} leads without trump until someone cannot follow suit.`,
      ),
    });
  }, [g.dealer, g.handId, g.score, multiplayer]);

  useEffect(() => {
    if (g.phase !== "remaining-deal" || multiplayer) return;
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
  }, [g.phase, multiplayer]);

  const playCard = useCallback(
    (player: number, card: Card) => {
      if (multiplayer) {
        const ws = wsRef.current;
        if (ws?.readyState === WebSocket.OPEN && mySeat === player) {
          ws.send(JSON.stringify({ type: "play", seat: player, cardId: card.id }));
        }
        return;
      }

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
        const playerName = player === 0 ? "<you>You</you>" : LOCAL_PLAYERS[player];
        let log = push(p.log, `${playerName} played ${card.rank}${SUIT_ICON[card.suit]}.`);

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
    },
    [multiplayer, mySeat],
  );

  useEffect(() => {
    if (multiplayer || g.phase !== "play" || g.turn === 0) return;
    const t = setTimeout(() => {
      const hand = g.hands[g.turn]!;
      if (!hand.length) return;
      playCard(g.turn, botChoose(hand, g.plays, g.trump, g.turn));
    }, 750);
    return () => clearTimeout(t);
  }, [g.phase, g.turn, g.plays, g.hands, g.trump, multiplayer, playCard]);

  useEffect(() => {
    if (g.phase !== "reveal" || multiplayer) return;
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
        let log = push(p.log, `<b>${LOCAL_PLAYERS[winner]}</b> won trick ${p.trickNo + 1}.`);
        let sweepToast: string | null = null;
        let sweeping = false;
        const pileTens = countTens(pile).length;

        if (streakCount >= 2 && pileTens > 0) {
          captured[team]!.push(...pile);
          sweepToast = `${LOCAL_TEAM_NAME[team]} swept ${pile.length} cards${
            pileTens ? ` with ${pileTens} ten${pileTens > 1 ? "s" : ""}` : ""
          }`;
          sweeping = true;
          log = push(log, `<b>${LOCAL_TEAM_NAME[team]}</b> swept the pile (${pile.length} cards).`);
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
        if (kot) log = push(log, `<b>KOT!</b> ${LOCAL_TEAM_NAME[team]} took 7 tricks in a row.`);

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
              `Hand over. <b>${LOCAL_TEAM_NAME[winTeam]}</b> collected ${tens[winTeam]!} tens.`,
            ),
            result: { team: winTeam, tens, kot },
            score: addHandScore(p.score, winTeam, kot),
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
  }, [g.phase, g.plays, g.trump, g.revealWinner, multiplayer]);

  useEffect(() => {
    if (!g.sweepToast) return;
    const t = setTimeout(() => setG((p) => ({ ...p, sweepToast: null, sweeping: false })), 1400);
    return () => clearTimeout(t);
  }, [g.sweepToast]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [g.log]);

  const leadSuit = g.plays.length ? g.plays[0]!.card.suit : null;
  const openingDeal = g.deckRest.length > 0;
  const myHand = g.hands[viewerSeat] ?? [];
  const hasPrivateCards = !multiplayer || myHand.every(isFaceCard);
  const isMyTurn = g.phase === "play" && g.turn === viewerSeat;
  const youCanFollow =
    leadSuit !== null && hasPrivateCards && myHand.some((c) => c.suit === leadSuit);
  const yourLegal = isMyTurn && hasPrivateCards ? legalCards(myHand, leadSuit) : [];
  const legalIds = new Set(yourLegal.map((c) => c.id));
  const playersNeeded = Math.max(0, activeSettings.playerCount - occupiedRequiredSeats);

  const hint = (() => {
    if (multiplayer && connState === "connecting") return "Connecting to team code...";
    if (multiplayer && connState === "disconnected") return "Reconnecting to team code...";
    if (multiplayer && mySeat === null) return "Joining the table...";
    if (g.phase === "idle" && multiplayer && playersNeeded > 0) {
      return `Waiting for ${playersNeeded} more player${playersNeeded === 1 ? "" : "s"}.`;
    }
    if (g.phase === "idle") return multiplayer ? "Ready to deal." : "Deal five cards to begin.";
    if (g.phase === "remaining-deal") return "Trump selected. Dealer is completing the deal.";
    if (g.phase === "reveal") return null;
    if (g.phase === "play" && openingDeal && g.trump !== null) {
      return "Trump is set. Finish this trick, then the dealer completes the deal.";
    }
    if (g.phase === "play" && isMyTurn && openingDeal) {
      if (!leadSuit) return "Your turn. Lead any card before trump is set.";
      if (youCanFollow) return `Your turn. Follow ${SUIT_NAME[leadSuit]} ${SUIT_ICON[leadSuit]}.`;
      return `You cannot follow ${SUIT_NAME[leadSuit]}. The suit you play becomes trump.`;
    }
    if (g.phase === "play" && isMyTurn) {
      return leadSuit
        ? `Your turn. Follow ${SUIT_NAME[leadSuit]} ${SUIT_ICON[leadSuit]} if you can.`
        : "Your turn. Lead any card.";
    }
    if (g.phase === "play") return `${seatName(g.turn)} is up.`;
    return null;
  })();

  const positionForSeat = (seat: number) => POS[(seat - viewerSeat + 4) % 4]!;

  return (
    <div className="dp-body">
      <div className="app">
        <header className="topbar">
          <h1 className="brand">
            Dehla Pakad <small>collect the tens</small>
          </h1>

          <div className="scoreboard">
            <div className="score-chip">
              <div className="team">{teamName(0)}</div>
              <div className="num">{g.score.hands[0]}</div>
              <div className="sub">hands</div>
            </div>
            <div className="score-chip">
              <div className="team">{teamName(1)}</div>
              <div className="num">{g.score.hands[1]}</div>
              <div className="sub">hands</div>
            </div>
            <div className="score-chip">
              <div className="team">Kots</div>
              <div className="num">
                {g.score.kots[0]}-{g.score.kots[1]}
              </div>
              <div className="sub">7 in a row</div>
            </div>
          </div>

          <div className="topbtns">
            <button className="btn ghost icon-btn" onClick={() => setRulesOpen(true)}>
              <BookOpen size={16} />
              Rules
            </button>

            <input
              className="input name-input"
              value={playerName}
              onChange={(e) => setPlayerName(e.target.value)}
              placeholder="Your name"
              disabled={isPlaying || connState === "connecting"}
            />

            <div className="mode-toggle" aria-label="Players per team code">
              <button
                className={playerCount === 2 ? "active" : ""}
                onClick={() => setPlayerCount(2)}
                disabled={multiplayer || isPlaying}
                type="button"
              >
                <Users size={15} />
                2P
              </button>
              <button
                className={playerCount === 4 ? "active" : ""}
                onClick={() => setPlayerCount(4)}
                disabled={multiplayer || isPlaying}
                type="button"
              >
                <Users size={15} />
                4P
              </button>
            </div>

            <button
              className="btn icon-btn"
              onClick={handleCreate}
              disabled={isPlaying || connState === "connecting"}
            >
              <Plus size={16} />
              Create Code
            </button>

            <div className="join-group">
              <input
                className="input code-input"
                value={joinCode}
                placeholder="Team code"
                onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleJoin(joinCode);
                }}
                disabled={isPlaying || connState === "connecting"}
              />
              <button
                className="btn icon-btn"
                onClick={() => handleJoin(joinCode)}
                disabled={isPlaying || connState === "connecting"}
              >
                <UserPlus size={16} />
                Join
              </button>
            </div>

            <button className="btn icon-btn" onClick={deal} disabled={!canDeal}>
              <PlayIcon size={16} />
              Deal Hand
            </button>

            {roomCode ? (
              <div className="room-chip">
                <span>Team code</span>
                <strong>{roomCode}</strong>
                <button
                  className="chip-icon"
                  onClick={copyTeamCode}
                  aria-label="Copy team code"
                  type="button"
                >
                  <Copy size={14} />
                </button>
                <em>{copied ? "copied" : connState}</em>
                {connState === "disconnected" && reconAttempts > 0 ? (
                  <em>{reconAttempts}/5</em>
                ) : null}
                <button className="btn ghost icon-btn leave-btn" onClick={handleLeave}>
                  <LogOut size={15} />
                  Leave
                </button>
              </div>
            ) : null}
          </div>
        </header>

        <div className="tablewrap">
          <div className="dp-table">
            <Seat
              className="top"
              index={topSeat}
              g={g}
              vertical={false}
              seats={seats}
              mySeat={mySeat}
              multiplayer={multiplayer}
            />
            <Seat
              className="left"
              index={leftSeat}
              g={g}
              vertical
              seats={seats}
              mySeat={mySeat}
              multiplayer={multiplayer}
            />
            <Seat
              className="right"
              index={rightSeat}
              g={g}
              vertical
              seats={seats}
              mySeat={mySeat}
              multiplayer={multiplayer}
            />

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
                    Trump - {SUIT_NAME[g.trump]}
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
                    className={`trickcard fresh ${positionForSeat(p.player)} ${
                      g.phase === "reveal" && g.revealWinner === p.player ? "winner" : ""
                    }`}
                  />
                ))}
              </div>

              <div className="reveal-note">
                {g.phase === "reveal" && g.revealWinner !== null
                  ? `${seatName(g.revealWinner)} takes it...`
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
                    <span className="lock">*</span>
                    {g.pile.length ? `${g.pile.length} cards on the pile` : "Pile empty"}
                  </div>
                  <div className="pile-sub">
                    {countTens(g.pile).length
                      ? `${countTens(g.pile).length} ten(s) waiting - win 2 in a row to sweep`
                      : "No tens on the pile - nothing to sweep yet"}
                  </div>
                  <div className="streak-track">
                    {g.streakTeam !== null && g.streakCount > 0 && (
                      <span className="who">{teamName(g.streakTeam)}</span>
                    )}
                    {Array.from({ length: 7 }).map((_, i) => (
                      <span key={i} className={`pip ${i < g.streakCount ? "filled" : ""}`} />
                    ))}
                  </div>
                  <div className="pile-sub">
                    Tens - {teamName(0)} {countTens(g.captured[0]!).length} / {teamName(1)}{" "}
                    {countTens(g.captured[1]!).length}
                  </div>
                </div>
              </div>
            </div>

            <div className="seat bottom">
              {hint && <div className="hint">{hint}</div>}
              <SeatLabel
                index={bottomSeat}
                g={g}
                seats={seats}
                mySeat={mySeat}
                multiplayer={multiplayer}
              />
              <div className="hand-you">
                {myHand.length ? (
                  myHand.map((c, i) => {
                    const playable = isMyTurn && isFaceCard(c) && legalIds.has(c.id);
                    return isFaceCard(c) ? (
                      <CardFace
                        key={c.id}
                        card={c}
                        className={playable ? "" : "illegal"}
                        {...(playable ? { onClick: () => playCard(bottomSeat, c) } : {})}
                      />
                    ) : (
                      <div className="cardback own-hidden" key={c.id || `hidden-${i}`} />
                    );
                  })
                ) : (
                  <div className="empty-hand">No cards</div>
                )}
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
            <h2>{teamName(g.result.team)} win the hand</h2>
            <p>
              Tens collected - {teamName(0)} {g.result.tens[0]} / {teamName(1)} {g.result.tens[1]}
            </p>
            {g.result.kot && <p>Kot scored: 7 tricks in a row!</p>}
            <div className="btnrow">
              <button className="btn icon-btn" onClick={deal} disabled={!canDeal}>
                <PlayIcon size={16} />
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
            <p>
              Seats across from each other are partners. In a 2-player team-code room, both people
              sit across as partners and the side seats are computers. In a 4-player room, every
              seat is playable by a person.
            </p>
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
                Every trick goes onto the pile. Winning two tricks in a row sweeps the pile, but
                only if there is at least one ten in it.
              </li>
              <li>
                The completed trick stays face-up for two seconds so everyone can see the last card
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
  index,
  g,
  vertical,
  seats,
  mySeat,
  multiplayer,
}: {
  className: string;
  index: number;
  g: Game;
  vertical: boolean;
  seats: SeatInfo[];
  mySeat: number | null;
  multiplayer: boolean;
}) {
  return (
    <div className={`seat ${className}`}>
      <SeatLabel index={index} g={g} seats={seats} mySeat={mySeat} multiplayer={multiplayer} />
      <div className={`handrow ${vertical ? "vertical" : ""}`}>
        {(g.hands[index] ?? []).map((c, i) => (
          <div className="cardback" key={c.id || `back-${index}-${i}`} />
        ))}
      </div>
    </div>
  );
}

function SeatLabel({
  index,
  g,
  seats,
  mySeat,
  multiplayer,
}: {
  index: number;
  g: Game;
  seats: SeatInfo[];
  mySeat: number | null;
  multiplayer: boolean;
}) {
  const active = g.turn === index && g.phase === "play";
  const seatInfo = seats[index];
  const isBot = Boolean(seatInfo?.bot);
  const isYou = mySeat === index;
  const waiting = multiplayer && !seatInfo?.id && !isBot;

  return (
    <div className={`seat-label ${active ? "turn" : ""} ${waiting ? "waiting" : ""}`}>
      <span className="dot" />
      {getSeatDisplayName(index, seats, mySeat, multiplayer)}
      {isYou ? <span className="you-tag">you</span> : null}
      {isBot ? <span className="bot-tag">BOT</span> : null}
      {waiting ? <span className="waiting-tag">OPEN</span> : null}
      {g.dealer === index && <span className="dealer-tag">DEALER</span>}
    </div>
  );
}

function getSeatDisplayName(
  index: number,
  seats: SeatInfo[],
  mySeat: number | null,
  multiplayer: boolean,
) {
  const seatInfo = seats[index];
  if (mySeat === index) return "You";
  if (seatInfo?.name) return seatInfo.name;
  if (seatInfo?.bot) return seatInfo.permanentBot ? "Computer" : "Computer";
  if (multiplayer) return "Waiting";
  return LOCAL_PLAYERS[index] ?? PLAYERS[index] ?? `Seat ${index + 1}`;
}

function getTeamDisplayName(
  team: number,
  seats: SeatInfo[],
  mySeat: number | null,
  multiplayer: boolean,
) {
  const safeTeam = team === 1 ? 1 : 0;
  if (!multiplayer) return LOCAL_TEAM_NAME[safeTeam];

  const indexes = safeTeam === 0 ? [0, 2] : [1, 3];
  const names = indexes.map((index) => getSeatDisplayName(index, seats, mySeat, multiplayer));
  if (names.every((name) => name === "Computer")) return "Computers";
  return names.join(" & ");
}

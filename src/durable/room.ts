// Avoid importing @cloudflare/workers-types at build time (rolldown resolution issues).
// Provide a minimal local alias for the Durable Object state type so the file can bundle.
type DurableObjectState = any;
type WorkerWebSocket = WebSocket & { accept: () => void };
declare const WebSocketPair: {
  new (): { 0: WebSocket; 1: WorkerWebSocket };
};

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
  normalizePlayerCount,
  PLAYERS,
  sortHand,
  SUIT_ICON,
  SUIT_NAME,
  TEAM_NAME,
  teamOf,
  trickWinner,
  type Card,
  type Game,
  type PlayerCount,
  type RoomSettings,
  type SeatInfo,
} from "../lib/dehla";

const REVEAL_MS = 2000;
const REMAINING_DEAL_MS = 900;

export class Room {
  state: DurableObjectState;
  env: any;
  wsClients: Set<WebSocket> = new Set();
  clientSockets: Map<string, WebSocket> = new Map();
  socketToClientId: Map<WebSocket, string> = new Map();
  disconnectTimers: Map<number, ReturnType<typeof setTimeout>> = new Map();
  botTimers: Map<number, ReturnType<typeof setTimeout>> = new Map();
  revealTimer: ReturnType<typeof setTimeout> | null = null;
  remainingDealTimer: ReturnType<typeof setTimeout> | null = null;
  initialized = false;
  game: Game;
  seats: SeatInfo[] = [{}, {}, {}, {}];
  settings: RoomSettings = { playerCount: 2, hostId: null };

  constructor(state: DurableObjectState, env: any) {
    this.state = state;
    this.env = env;
    this.game = emptyGame(3, createScore(), ["Room created"]);
  }

  async fetch(request: Request) {
    await this.ensureLoaded();

    const url = new URL(request.url);
    if (url.pathname.startsWith("/ws/")) {
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();
      this.handleSocket(server).catch((e) => console.error(e));
      return new Response(null, { status: 101, webSocket: client } as any);
    }

    return new Response(
      JSON.stringify({ ok: true, room: this.state.id?.toString(), settings: this.settings }),
      { headers: { "content-type": "application/json" } },
    );
  }

  async ensureLoaded() {
    if (this.initialized) return;
    this.initialized = true;

    try {
      const storedGame = (await this.state.storage.get("game")) as Game | undefined;
      const storedSeats = (await this.state.storage.get("seats")) as SeatInfo[] | undefined;
      const storedSettings = (await this.state.storage.get("settings")) as RoomSettings | undefined;

      if (storedSettings) {
        this.settings = {
          playerCount: normalizePlayerCount(storedSettings.playerCount),
          hostId: storedSettings.hostId ?? null,
        };
      }
      if (storedGame) this.game = this.hydrateGame(storedGame);
      if (storedSeats) this.seats = this.normalizeSeatArray(storedSeats);
      this.normalizeSeatsForMode();
    } catch (e) {
      console.error("Failed to load persisted room state", e);
    }

    if (this.game.phase === "reveal") this.scheduleRevealResolution();
    if (this.game.phase === "remaining-deal") this.scheduleRemainingDeal();
    this.scheduleBotIfNeeded();
  }

  hydrateGame(game: Game): Game {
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
  }

  normalizeSeatArray(seats: SeatInfo[]): SeatInfo[] {
    return Array.from({ length: 4 }, (_, i) => seats[i] ?? {});
  }

  normalizeSeatsForMode() {
    const next = this.normalizeSeatArray(this.seats);

    if (this.settings.playerCount === 2) {
      for (const seat of [1, 3]) {
        next[seat] = {
          name: `Computer ${PLAYERS[seat]}`,
          bot: true,
          permanentBot: true,
        };
      }
      for (const seat of [0, 2]) {
        if (next[seat]?.permanentBot) next[seat] = {};
      }
    } else {
      for (let seat = 0; seat < 4; seat++) {
        const info = next[seat];
        if (info?.permanentBot && !info.id) next[seat] = {};
      }
    }

    this.seats = next;
  }

  broadcast(payload: unknown) {
    const msg = JSON.stringify(payload);
    for (const ws of this.wsClients) {
      try {
        ws.send(msg);
      } catch {}
    }
  }

  async sendStateToAll() {
    const publicState = this.sanitizeState(this.game);
    const pubMsg = JSON.stringify({
      type: "state",
      state: publicState,
      seats: this.seats,
      settings: this.settings,
    });

    for (const ws of this.wsClients) {
      try {
        ws.send(pubMsg);
      } catch (e) {
        console.error(e);
      }
    }

    for (let seat = 0; seat < this.seats.length; seat++) {
      const seatInfo = this.seats[seat];
      if (!seatInfo?.id || seatInfo.bot) continue;
      const sock = this.clientSockets.get(seatInfo.id);
      if (!sock) continue;
      try {
        sock.send(
          JSON.stringify({
            type: "private",
            handId: this.game.handId,
            seat,
            hand: this.game.hands[seat] ?? [],
          }),
        );
      } catch {}
    }

    await this.saveState();
  }

  async saveState() {
    try {
      await this.state.storage.put("game", this.game);
      await this.state.storage.put("seats", this.seats);
      await this.state.storage.put("settings", this.settings);
    } catch (e) {
      console.error("Failed to persist room state", e);
    }
  }

  sanitizeState(game: Game): Game {
    const hands = game.hands.map((hand, seat) =>
      hand.map((_card, index): Card => ({
        id: `hidden-${game.handId}-${seat}-${index}`,
        suit: "S",
        rank: "",
        v: 0,
      })),
    );
    return { ...game, hands };
  }

  pushLog(line: string) {
    this.game.log = [...this.game.log, line].slice(-40);
  }

  async handleSocket(ws: WebSocket) {
    await this.ensureLoaded();
    this.wsClients.add(ws);
    await this.sendStateToAll();

    ws.addEventListener("message", (ev) => {
      try {
        const data = JSON.parse(typeof ev.data === "string" ? ev.data : "{}");
        this.onMessage(ws, data).catch((e) => console.error(e));
      } catch (e) {
        console.error(e);
      }
    });

    ws.addEventListener("close", () => {
      this.wsClients.delete(ws);
      const clientId = this.socketToClientId.get(ws);
      if (!clientId) return;

      this.clientSockets.delete(clientId);
      this.socketToClientId.delete(ws);

      const seatIdx = this.seats.findIndex((s) => s.id === clientId);
      if (seatIdx === -1) return;

      const t = setTimeout(() => {
        const seat = this.seats[seatIdx];
        if (!seat || seat.permanentBot) return;
        seat.bot = true;
        this.pushLog(`${seat.name ?? PLAYERS[seatIdx]} left. A computer is playing that seat.`);
        void this.sendStateToAll();
        this.disconnectTimers.delete(seatIdx);
        this.scheduleBotIfNeeded();
      }, 30_000);

      this.disconnectTimers.set(seatIdx, t);
      this.pushLog(
        `${this.seats[seatIdx]?.name ?? PLAYERS[seatIdx]} disconnected. Holding the seat for 30s.`,
      );
      void this.sendStateToAll();
    });
  }

  async onMessage(ws: WebSocket, data: any) {
    const type = data?.type;

    if (type === "join") {
      await this.handleJoin(ws, data);
      return;
    }

    if (type === "create-hand") {
      await this.handleCreateHand(ws);
      return;
    }

    if (type === "play") {
      await this.handlePlay(ws, data);
    }
  }

  async handleJoin(ws: WebSocket, data: any) {
    const name = String(data.name || "Player").slice(0, 24);
    const clientId = String(data.clientId || Math.random());

    if (!this.settings.hostId) {
      this.settings = {
        playerCount: normalizePlayerCount(data.playerCount),
        hostId: clientId,
      };
      this.game = emptyGame(
        this.game.dealer,
        this.game.score,
        [`Team code created for ${this.settings.playerCount} players.`],
        this.game.handId,
      );
      this.normalizeSeatsForMode();
    }

    const existing = this.seats.findIndex((s) => s.id === clientId);
    if (existing !== -1) {
      const timer = this.disconnectTimers.get(existing);
      if (timer) {
        clearTimeout(timer);
        this.disconnectTimers.delete(existing);
      }
      const seat = this.seats[existing]!;
      seat.name = name;
      seat.bot = false;
      this.clientSockets.set(clientId, ws);
      this.socketToClientId.set(ws, clientId);
      this.pushLog(`${name} reconnected as ${PLAYERS[existing]}.`);
      await this.sendStateToAll();
      this.scheduleBotIfNeeded();
      return;
    }

    const seat = this.nextOpenHumanSeat();
    if (seat === -1) {
      this.sendError(
        ws,
        `Room full. This team code is set for ${this.settings.playerCount} players.`,
      );
      return;
    }

    const timer = this.disconnectTimers.get(seat);
    if (timer) {
      clearTimeout(timer);
      this.disconnectTimers.delete(seat);
    }

    this.seats[seat] = { id: clientId, name, bot: false };
    this.clientSockets.set(clientId, ws);
    this.socketToClientId.set(ws, clientId);
    this.pushLog(`${name} joined as ${PLAYERS[seat]}.`);
    await this.sendStateToAll();
    this.scheduleBotIfNeeded();
  }

  async handleCreateHand(ws: WebSocket) {
    if (this.game.phase !== "idle" && this.game.phase !== "hand-over") {
      this.sendError(ws, "A hand is already in progress.");
      return;
    }

    const missing = this.missingRequiredSeats();
    if (missing.length) {
      this.sendError(
        ws,
        `Waiting for ${missing.length} more player${missing.length === 1 ? "" : "s"}.`,
      );
      return;
    }

    this.clearRoundTimers();
    const deck = newDeck();
    const dealer = (this.game.dealer + 1) % 4;
    const first = (dealer + 1) % 4;
    const hands: Card[][] = [[], [], [], []];
    for (let i = 0; i < 20; i++) hands[i % 4]!.push(deck[i]!);

    this.game = {
      ...emptyGame(
        dealer,
        this.game.score,
        [
          `Dealt 5 cards each. ${this.seatDisplayName(
            first,
          )} leads without trump until someone cannot follow suit.`,
        ],
        (this.game.handId ?? 0) + 1,
      ),
      phase: "play",
      hands: hands.map(sortHand),
      deckRest: deck.slice(20),
      turn: first,
    };

    await this.sendStateToAll();
    this.scheduleBotIfNeeded();
  }

  async handlePlay(ws: WebSocket, data: any) {
    const seat = Number(data.seat);
    const cardId = String(data.cardId || "");
    if (!Number.isInteger(seat) || seat < 0 || seat > 3) {
      this.sendError(ws, "Invalid seat.");
      return;
    }

    const seatInfo = this.seats[seat];
    const clientId = this.socketToClientId.get(ws);
    const ownsSeat = Boolean(clientId && seatInfo?.id === clientId);
    if (!seatInfo?.bot && !ownsSeat) {
      this.sendError(ws, "You can only play your own seat.");
      return;
    }

    if (this.game.phase !== "play" || this.game.turn !== seat) {
      this.sendError(ws, "Not your turn.");
      return;
    }

    const hand = this.game.hands[seat] ?? [];
    const card = hand.find((c) => c.id === cardId);
    if (!card) {
      this.sendError(ws, "Card not in hand.");
      return;
    }

    const leadSuit = this.game.plays.length ? this.game.plays[0]!.card.suit : null;
    const legal = legalCards(hand, leadSuit);
    const legalIds = new Set(legal.map((c) => c.id));
    if (!legalIds.has(card.id)) {
      this.sendError(ws, "Illegal move: you must follow suit if possible.");
      return;
    }

    const hasLeadSuit = leadSuit !== null && hand.some((c) => c.suit === leadSuit);
    const setsTrump =
      this.game.trump === null &&
      this.game.deckRest.length > 0 &&
      leadSuit !== null &&
      !hasLeadSuit &&
      card.suit !== leadSuit;
    const nextTrump = setsTrump ? card.suit : this.game.trump;
    const hands = this.game.hands.map((h, i) =>
      i === seat ? h.filter((c) => c.id !== card.id) : h,
    );
    const plays = [...this.game.plays, { player: seat, card }];
    const playerName = this.seatDisplayName(seat);

    this.pushLog(`${playerName} played ${card.rank}${SUIT_ICON[card.suit]}.`);
    if (setsTrump && leadSuit !== null) {
      this.pushLog(
        `${playerName} could not follow ${SUIT_NAME[leadSuit]}, so ${SUIT_NAME[card.suit]} became trump.`,
      );
    }

    if (plays.length === 4) {
      this.game = {
        ...this.game,
        hands,
        plays,
        trump: nextTrump,
        phase: "reveal",
        revealWinner: trickWinner(plays, nextTrump),
      };
      await this.sendStateToAll();
      this.scheduleRevealResolution();
      return;
    }

    this.game = {
      ...this.game,
      hands,
      plays,
      trump: nextTrump,
      turn: (seat + 1) % 4,
    };
    await this.sendStateToAll();
    this.scheduleBotIfNeeded();
  }

  nextOpenHumanSeat() {
    for (const seat of humanSeatOrder(this.settings.playerCount)) {
      const info = this.seats[seat];
      if (!info?.id || (info.bot && !info.permanentBot)) return seat;
    }
    return -1;
  }

  missingRequiredSeats() {
    return humanSeatOrder(this.settings.playerCount).filter((seat) => {
      const info = this.seats[seat];
      return !info?.id && !info?.bot;
    });
  }

  clearRoundTimers() {
    if (this.revealTimer) clearTimeout(this.revealTimer);
    if (this.remainingDealTimer) clearTimeout(this.remainingDealTimer);
    this.revealTimer = null;
    this.remainingDealTimer = null;
    for (const timer of this.botTimers.values()) clearTimeout(timer);
    this.botTimers.clear();
  }

  scheduleRevealResolution() {
    if (this.revealTimer) return;
    this.revealTimer = setTimeout(() => {
      this.revealTimer = null;
      this.resolveTrick();
    }, REVEAL_MS);
  }

  scheduleRemainingDeal() {
    if (this.remainingDealTimer) return;
    this.remainingDealTimer = setTimeout(() => {
      this.remainingDealTimer = null;
      this.completeRemainingDeal();
    }, REMAINING_DEAL_MS);
  }

  scheduleBotIfNeeded() {
    if (this.game.phase !== "play") return;
    const turn = this.game.turn;
    const seat = this.seats[turn];
    if (!seat?.bot) return;
    if (this.botTimers.has(turn)) return;

    const t = setTimeout(
      () => {
        this.botTimers.delete(turn);
        this.botPlaySeat(turn);
      },
      700 + Math.floor(Math.random() * 600),
    );
    this.botTimers.set(turn, t);
  }

  botPlaySeat(seat: number) {
    if (this.game.phase !== "play" || this.game.turn !== seat) return;
    const hand = this.game.hands[seat];
    if (!hand?.length) return;

    const card = botChoose(hand, this.game.plays, this.game.trump, seat);
    this.onMessage({} as WebSocket, { type: "play", seat, cardId: card.id }).catch((e) =>
      console.error(e),
    );
  }

  completeRemainingDeal() {
    if (this.game.phase !== "remaining-deal") return;

    const hands = this.game.hands.map((hand) => [...hand]);
    this.game.deckRest.forEach((card, i) => hands[i % 4]!.push(card));
    this.game = {
      ...this.game,
      phase: "play",
      hands: hands.map(sortHand),
      deckRest: [],
      openingCards: [],
      log: [
        ...this.game.log,
        "Dealer dealt the remaining 8 cards to each player. Play continues.",
      ].slice(-40),
    };
    void this.sendStateToAll();
    this.scheduleBotIfNeeded();
  }

  resolveTrick() {
    if (this.game.phase !== "reveal" || this.game.plays.length !== 4) return;

    const p = this.game;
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
    let log = [...p.log, `${this.seatDisplayName(winner)} won trick ${p.trickNo + 1}.`].slice(-40);
    let sweepToast: string | null = null;
    let sweeping = false;
    const pileTens = countTens(pile).length;

    if (streakCount >= 2 && pileTens > 0) {
      captured[team]!.push(...pile);
      sweepToast = `${this.teamDisplayName(team)} swept ${pile.length} cards${
        pileTens ? ` with ${pileTens} ten${pileTens > 1 ? "s" : ""}` : ""
      }`;
      sweeping = true;
      log = [...log, `${this.teamDisplayName(team)} swept the pile (${pile.length} cards).`].slice(
        -40,
      );
      pile = [];
    }

    const tricksWon: [number, number] = [...p.tricksWon] as [number, number];
    tricksWon[team] = (tricksWon[team] ?? 0) + 1;
    const trickNo = p.trickNo + 1;
    let trump = p.trump;

    if (p.deckRest.length > 0 && trump === null && trickNo === 5 && openingCards.length > 0) {
      const drawn = openingCards[Math.floor(Math.random() * openingCards.length)]!;
      trump = drawn.suit;
      log = [
        ...log,
        `Everyone followed suit through the first five tricks. ${drawn.rank}${SUIT_ICON[drawn.suit]} was drawn from the played tricks, so ${SUIT_NAME[drawn.suit]} became trump.`,
      ].slice(-40);
    }

    const shouldCompleteDeal = p.deckRest.length > 0 && trump !== null;
    const kot = streakCount >= 7;
    if (kot)
      log = [...log, `KOT! ${this.teamDisplayName(team)} took 7 tricks in a row.`].slice(-40);

    const tens: [number, number] = [countTens(captured[0]!).length, countTens(captured[1]!).length];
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
      const score = addHandScore(p.score, winTeam, kot);
      this.game = {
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
        log: [
          ...log,
          `Hand over. ${this.teamDisplayName(winTeam)} collected ${tens[winTeam]!} tens.`,
        ].slice(-40),
        result: { team: winTeam, tens, kot },
        score,
      };
      void this.sendStateToAll();
      return;
    }

    this.game = {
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
    void this.sendStateToAll();

    if (shouldCompleteDeal) this.scheduleRemainingDeal();
    else this.scheduleBotIfNeeded();
  }

  seatDisplayName(seat: number) {
    const info = this.seats[seat];
    if (info?.name) return info.name;
    if (info?.bot) return `Computer ${PLAYERS[seat]}`;
    return PLAYERS[seat] ?? `Seat ${seat + 1}`;
  }

  teamDisplayName(team: number) {
    const indexes = team === 0 ? [0, 2] : [1, 3];
    const names = indexes.map((seat) => this.seatDisplayName(seat));
    if (names.every((name) => name.startsWith("Computer"))) return "Computers";
    return names.join(" & ") || TEAM_NAME[team === 1 ? 1 : 0];
  }

  sendError(ws: WebSocket, message: string) {
    try {
      ws.send(JSON.stringify({ type: "error", message }));
    } catch {}
  }
}

export default Room;

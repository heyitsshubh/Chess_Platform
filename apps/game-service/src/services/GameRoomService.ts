// ============================================================
// Game Room Service
//
// Manages the state of active games in Redis.
// Utilizes @chess/engine to validate moves on the backend.
//
// Every operation on a game runs under a per-game lock so a move,
// a resignation and a clock flag can't interleave across awaits.
// (In-process lock: fine for one game-service instance. Running
// several instances would need a Redis lock instead.)
// ============================================================
import { Redis } from "ioredis";
import {
  ChessGame,
  START_FEN,
  MoveGenerator,
  Move,
  PieceType,
  Color,
  getLSB,
} from "@chess/engine";
import {
  ActiveGame,
  GameEndReason,
  PlayerSession,
  TimeControl,
  Winner,
} from "../core/types";
import { PrismaClient } from "../generated/prisma";
import { logger } from "@chess/logger";

const GAME_TTL_SECONDS = 86400; // stale games expire after a day

export interface GameEnd {
  reason: GameEndReason;
  winner?: Winner; // undefined = draw
}

export interface MoveResult {
  valid: boolean;
  error?: string;
  game?: ActiveGame;
  ended?: GameEnd;
}

export class GameRoomService {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly redis: Redis,
    private readonly prisma: PrismaClient,
  ) {}

  private withLock<T>(gameId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(gameId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(gameId, tail);
    void tail.then(() => {
      if (this.locks.get(gameId) === tail) this.locks.delete(gameId);
    });
    return run;
  }

  // Parse time control (e.g. '3|0' -> 3 mins = 180,000 ms)
  private parseTimeControl(tc: TimeControl): number {
    const [mins] = tc.split("|");
    return parseInt(mins, 10) * 60 * 1000;
  }

  private sideToMove(game: ActiveGame): Color {
    return game.fen.split(" ")[1] === "b" ? Color.BLACK : Color.WHITE;
  }

  /** Milliseconds left for the side to move, counting the running clock. */
  timeLeftForSideToMove(game: ActiveGame, now = Date.now()): number {
    const base =
      this.sideToMove(game) === Color.WHITE ? game.whiteTime : game.blackTime;
    return base - (now - game.lastMoveTimestamp);
  }

  private async save(game: ActiveGame) {
    await this.redis.set(
      `game:${game.gameId}`,
      JSON.stringify(game),
      "EX",
      GAME_TTL_SECONDS,
    );
  }

  async createGame(
    gameId: string,
    p1: PlayerSession,
    p2: PlayerSession,
    tc: TimeControl,
  ): Promise<ActiveGame> {
    // Randomly assign colors (true = p1 is white)
    const isP1White = Math.random() > 0.5;
    const white = isP1White ? p1 : p2;
    const black = isP1White ? p2 : p1;

    const timeMs = this.parseTimeControl(tc);

    const activeGame: ActiveGame = {
      gameId,
      white,
      black,
      timeControl: tc,
      fen: START_FEN,
      whiteTime: timeMs,
      blackTime: timeMs,
      lastMoveTimestamp: Date.now(),
      status: "IN_PROGRESS",
    };

    await this.save(activeGame);

    await this.prisma.game.create({
      data: {
        id: gameId,
        whitePlayerId: white.userId,
        blackPlayerId: black.userId,
        timeControl: tc,
        status: "IN_PROGRESS",
      },
    });

    return activeGame;
  }

  async getGame(gameId: string): Promise<ActiveGame | null> {
    const data = await this.redis.get(`game:${gameId}`);
    return data ? JSON.parse(data) : null;
  }

  makeMove(
    gameId: string,
    userId: string,
    encodedMove: number,
  ): Promise<MoveResult> {
    return this.withLock(gameId, () =>
      this.makeMoveLocked(gameId, userId, encodedMove),
    );
  }

  private async makeMoveLocked(
    gameId: string,
    userId: string,
    encodedMove: number,
  ): Promise<MoveResult> {
    if (
      !Number.isInteger(encodedMove) ||
      encodedMove < 0 ||
      encodedMove > 0xffff
    ) {
      return { valid: false, error: "Malformed move" };
    }

    const game = await this.getGame(gameId);
    if (!game || game.status !== "IN_PROGRESS") {
      return { valid: false, error: "Game is not in progress" };
    }

    const chess = new ChessGame(game.fen);
    const sideToMove = chess.board.sideToMove;
    const expectedUserId =
      sideToMove === Color.WHITE ? game.white.userId : game.black.userId;
    if (userId !== expectedUserId) {
      return { valid: false, error: "Not your turn" };
    }

    // Clock: a player whose time ran out loses, even if they then move
    const now = Date.now();
    const remaining = this.timeLeftForSideToMove(game, now);
    if (remaining <= 0) {
      const ended = await this.flag(game, sideToMove);
      return { valid: false, error: "Time is up", game, ended };
    }

    // Match the client's from/to against the legal moves. Promotions have
    // four legal moves per from/to: honour the requested piece (default queen).
    const from = Move.getFrom(encodedMove);
    const to = Move.getTo(encodedMove);
    const candidates = chess
      .generateLegalMoves()
      .filter((m) => Move.getFrom(m) === from && Move.getTo(m) === to);

    let matchedMove: number | undefined;
    if (candidates.length > 0 && Move.isPromotion(candidates[0])) {
      const wanted = Move.isPromotion(encodedMove)
        ? Move.getPromotedPiece(encodedMove)
        : PieceType.QUEEN;
      matchedMove = candidates.find((m) => Move.getPromotedPiece(m) === wanted);
    } else {
      matchedMove = candidates[0];
    }

    if (matchedMove === undefined) {
      logger.warn(
        { gameId, userId, from, to, encodedMove },
        "Illegal move attempted",
      );
      return { valid: false, error: "Illegal move" };
    }

    if (sideToMove === Color.WHITE) game.whiteTime = remaining;
    else game.blackTime = remaining;
    game.lastMoveTimestamp = now;

    chess.makeMove(matchedMove);
    game.fen = chess.getFen();

    // Checkmate / stalemate
    let ended: GameEnd | undefined;
    if (chess.generateLegalMoves().length === 0) {
      const opp = chess.board.sideToMove;
      const kingSq = getLSB(chess.board.getPieceBitboard(opp, PieceType.KING));
      const inCheck = MoveGenerator.isSquareAttacked(
        chess.board,
        kingSq,
        opp ^ 1,
      );
      ended = inCheck
        ? {
            reason: "CHECKMATE",
            winner: sideToMove === Color.WHITE ? "WHITE" : "BLACK",
          }
        : { reason: "STALEMATE" };
    }

    if (ended) {
      await this.endGame(game, ended);
    } else {
      await this.save(game);
    }

    return { valid: true, game, ended };
  }

  /**
   * Ends the game on time if the side to move has run out.
   * Returns the end result, or the ms still left so the caller can re-arm its timer.
   */
  checkTimeout(
    gameId: string,
  ): Promise<{ ended?: GameEnd; remainingMs?: number }> {
    return this.withLock(gameId, async () => {
      const game = await this.getGame(gameId);
      if (!game || game.status !== "IN_PROGRESS") return {};
      const remaining = this.timeLeftForSideToMove(game);
      if (remaining > 0) return { remainingMs: remaining };
      const t0 = Date.now();
      const ended = await this.flag(game, this.sideToMove(game));
      logger.info(
        { gameId, overByMs: -remaining, endGameMs: Date.now() - t0 },
        "Player flagged",
      );
      return { ended };
    });
  }

  private async flag(game: ActiveGame, loser: Color): Promise<GameEnd> {
    if (loser === Color.WHITE) game.whiteTime = 0;
    else game.blackTime = 0;
    const ended: GameEnd = {
      reason: "TIMEOUT",
      winner: loser === Color.WHITE ? "BLACK" : "WHITE",
    };
    await this.endGame(game, ended);
    return ended;
  }

  /**
   * Resign (or abandon) a game. Only one of the two players may do this.
   * Returns the end result, or null if the user can't resign this game.
   */
  resign(
    gameId: string,
    userId: string,
    reason: "RESIGNATION" | "ABANDONED" = "RESIGNATION",
  ): Promise<GameEnd | null> {
    return this.withLock(gameId, async () => {
      const game = await this.getGame(gameId);
      if (!game || game.status !== "IN_PROGRESS") return null;

      let winner: Winner;
      if (game.white.userId === userId) winner = "BLACK";
      else if (game.black.userId === userId) winner = "WHITE";
      else {
        logger.warn({ gameId, userId }, "Non-participant tried to resign");
        return null;
      }

      const ended: GameEnd = { reason, winner };
      await this.endGame(game, ended);
      return ended;
    });
  }

  private async endGame(game: ActiveGame, ended: GameEnd) {
    game.status = "COMPLETED";
    await this.redis.del(`game:${game.gameId}`);

    const result =
      ended.winner === "WHITE"
        ? "WHITE_WINS"
        : ended.winner === "BLACK"
          ? "BLACK_WINS"
          : "DRAW";

    await this.prisma.game.update({
      where: { id: game.gameId },
      data: {
        status: "COMPLETED",
        pgn: game.fen, // simplified: final FEN instead of full PGN for now
        result,
        reason: ended.reason,
        endedAt: new Date(),
      },
    });
  }
}

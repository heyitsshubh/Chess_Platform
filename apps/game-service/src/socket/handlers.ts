// ============================================================
// Socket Event Handlers
//
// Wires up Socket.IO events to the Matchmaking and GameRoom services.
//
// Per-connection state lives in socket.data so it can be set on the
// opponent's socket too (e.g. when a match is made). Socket lookups by
// id assume a single game-service instance.
// ============================================================
import { Server, Socket } from "socket.io";
import { AuthenticatedSocket } from "./middleware";
import { MatchmakingService } from "../services/MatchmakingService";
import { GameEnd, GameRoomService } from "../services/GameRoomService";
import { ActiveGame, isTimeControl, TimeControl } from "../core/types";
import { logger } from "@chess/logger";

interface SocketData {
  activeGameId?: string;
  queuedTimeControl?: TimeControl;
}

const MAX_MATCH_ATTEMPTS = 5;
const CLOCK_GRACE_MS = 50;

// One flag-fall timer per active game
const clockTimers = new Map<string, NodeJS.Timeout>();

const room = (gameId: string) => `game:${gameId}`;
const dataOf = (s: Socket) => s.data as SocketData;

// Never leak socket ids to clients
function publicPlayer(p: ActiveGame["white"]) {
  return { userId: p.userId, username: p.username, elo: p.elo };
}

function stopClock(gameId: string) {
  const t = clockTimers.get(gameId);
  if (t) clearTimeout(t);
  clockTimers.delete(gameId);
}

function armClock(
  io: Server,
  gameRoomService: GameRoomService,
  gameId: string,
  ms: number,
) {
  stopClock(gameId);
  const timer = setTimeout(
    async () => {
      clockTimers.delete(gameId);
      try {
        const { ended, remainingMs } =
          await gameRoomService.checkTimeout(gameId);
        if (ended) finishGame(io, gameId, ended);
        else if (remainingMs !== undefined) {
          logger.debug({ gameId, remainingMs }, "Clock re-armed");
          armClock(io, gameRoomService, gameId, remainingMs);
        }
      } catch (err) {
        logger.error({ err, gameId }, "Clock check failed");
      }
    },
    Math.max(ms, 0) + CLOCK_GRACE_MS,
  );
  clockTimers.set(gameId, timer);
}

function finishGame(io: Server, gameId: string, ended: GameEnd) {
  stopClock(gameId);
  io.to(room(gameId)).emit("game:end", {
    reason: ended.reason,
    winner: ended.winner ?? "DRAW",
  });
  // Clear game state on both players' sockets and close the room
  for (const id of io.sockets.adapter.rooms.get(room(gameId)) ?? []) {
    const s = io.sockets.sockets.get(id);
    if (s && dataOf(s).activeGameId === gameId)
      dataOf(s).activeGameId = undefined;
  }
  io.in(room(gameId)).socketsLeave(room(gameId));
}

export function registerSocketHandlers(
  io: Server,
  socket: Socket,
  matchmakingService: MatchmakingService,
  gameRoomService: GameRoomService,
) {
  const user = (socket as AuthenticatedSocket).user;
  const data = dataOf(socket);

  // Wrap async handlers so a thrown error is logged, not an unhandled rejection
  const on = (event: string, handler: (...args: any[]) => Promise<void>) =>
    socket.on(event, (...args: any[]) => {
      handler(...args).catch((err) =>
        logger.error({ err, event, userId: user.sub }, "Socket handler failed"),
      );
    });

  on("matchmaking:join", async (timeControl: unknown) => {
    if (!isTimeControl(timeControl)) {
      socket.emit("matchmaking:error", "Invalid time control");
      return;
    }
    if (data.activeGameId) {
      socket.emit("matchmaking:error", "Already in a game");
      return;
    }
    data.queuedTimeControl = timeControl;

    for (let attempt = 0; attempt < MAX_MATCH_ATTEMPTS; attempt++) {
      const match = await matchmakingService.joinQueue({
        userId: user.sub,
        username: user.username,
        timeControl,
        socketId: socket.id,
      });
      if (!match) return; // queued; we'll be matched when someone joins

      // The popped opponent may have disconnected without leaving the queue
      const oppSocket = io.sockets.sockets.get(match.opponent.socketId);
      if (!oppSocket || dataOf(oppSocket).activeGameId) {
        logger.warn(
          { opponent: match.opponent.userId },
          "Skipping stale matchmaking entry",
        );
        continue;
      }

      const { gameId, opponent, selfElo } = match;
      const game = await gameRoomService.createGame(
        gameId,
        {
          userId: user.sub,
          username: user.username,
          socketId: socket.id,
          elo: selfElo,
        },
        opponent,
        timeControl,
      );

      for (const s of [socket, oppSocket]) {
        dataOf(s).queuedTimeControl = undefined;
        dataOf(s).activeGameId = gameId;
        s.join(room(gameId));
      }

      io.to(room(gameId)).emit("matchmaking:matched", {
        gameId,
        white: publicPlayer(game.white),
        black: publicPlayer(game.black),
        fen: game.fen,
        timeControl: game.timeControl,
        whiteTime: game.whiteTime,
        blackTime: game.blackTime,
      });

      armClock(io, gameRoomService, gameId, game.whiteTime);
      return;
    }

    socket.emit("matchmaking:error", "Could not find a match, please retry");
  });

  on("matchmaking:leave", async () => {
    if (data.queuedTimeControl) {
      await matchmakingService.leaveQueue(user.sub, data.queuedTimeControl);
      data.queuedTimeControl = undefined;
    }
  });

  on("game:move", async (payload: unknown) => {
    const { gameId, move } = (payload ?? {}) as {
      gameId?: unknown;
      move?: unknown;
    };
    if (typeof gameId !== "string" || typeof move !== "number") {
      socket.emit("game:error", "Invalid move payload");
      return;
    }

    const result = await gameRoomService.makeMove(gameId, user.sub, move);

    if (result.valid && result.game) {
      io.to(room(gameId)).emit("game:move_made", {
        move,
        fen: result.game.fen,
        whiteTime: result.game.whiteTime,
        blackTime: result.game.blackTime,
      });
      if (result.ended) finishGame(io, gameId, result.ended);
      else
        armClock(
          io,
          gameRoomService,
          gameId,
          gameRoomService.timeLeftForSideToMove(result.game),
        );
      return;
    }

    socket.emit("game:error", result.error ?? "Invalid move");
    if (result.ended) finishGame(io, gameId, result.ended); // flagged on move
  });

  on("game:resign", async (gameId: unknown) => {
    if (typeof gameId !== "string") return;
    const ended = await gameRoomService.resign(gameId, user.sub);
    if (ended) finishGame(io, gameId, ended);
  });

  on("disconnect", async () => {
    logger.info(
      { userId: user.sub, socketId: socket.id },
      "Socket disconnected",
    );

    if (data.queuedTimeControl) {
      await matchmakingService.leaveQueue(user.sub, data.queuedTimeControl);
    }

    // No reconnect grace period yet: leaving mid-game forfeits it
    const gameId = data.activeGameId;
    if (gameId) {
      const ended = await gameRoomService.resign(gameId, user.sub, "ABANDONED");
      if (ended) finishGame(io, gameId, ended);
    }
  });
}

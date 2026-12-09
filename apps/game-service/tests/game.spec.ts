import { describe, it, expect, vi, beforeEach } from "vitest";
import { MatchmakingService } from "../src/services/MatchmakingService";
import { GameRoomService } from "../src/services/GameRoomService";
import { ActiveGame } from "../src/core/types";
import { Move, MoveFlags, squareToIndex } from "@chess/engine";

vi.mock("../src/infrastructure/grpc/AuthClient", () => ({
  authClient: {
    getUserInfo: vi.fn().mockResolvedValue({ elo: 1500 }),
  },
}));

const sq = squareToIndex;

// ------------------------------------------------------------------
// Matchmaking
// ------------------------------------------------------------------
describe("MatchmakingService", () => {
  let redis: any;
  let service: MatchmakingService;

  beforeEach(() => {
    redis = {
      eval: vi.fn(),
      zrem: vi.fn().mockResolvedValue(1),
      hdel: vi.fn(),
    };
    service = new MatchmakingService(redis);
  });

  it("queues the player when no one is waiting", async () => {
    redis.eval.mockResolvedValueOnce(null);

    const result = await service.joinQueue({
      userId: "user1",
      username: "p1",
      timeControl: "3|0",
      socketId: "sock1",
    });

    expect(result).toBeNull();
    const [, numKeys, zset, hash, userId, payload] = redis.eval.mock.calls[0];
    expect([numKeys, zset, hash, userId]).toEqual([
      2,
      "mmq:v2:3|0",
      "mmq:v2:3|0:players",
      "user1",
    ]);
    expect(JSON.parse(payload)).toMatchObject({ userId: "user1", elo: 1500 });
  });

  it("matches with the waiting player", async () => {
    redis.eval.mockResolvedValueOnce(
      JSON.stringify({
        userId: "user1",
        username: "p1",
        socketId: "sock1",
        elo: 1300,
      }),
    );

    const result = await service.joinQueue({
      userId: "user2",
      username: "p2",
      timeControl: "3|0",
      socketId: "sock2",
    });

    expect(result?.opponent.userId).toBe("user1");
    expect(result?.selfElo).toBe(1500);
    expect(result?.gameId).toBeDefined();
  });

  it("leaves the queue by userId (independent of stored payload)", async () => {
    await service.leaveQueue("user1", "5|0");
    expect(redis.zrem).toHaveBeenCalledWith("mmq:v2:5|0", "user1");
    expect(redis.hdel).toHaveBeenCalledWith("mmq:v2:5|0:players", "user1");
  });
});

// ------------------------------------------------------------------
// Game rooms
// ------------------------------------------------------------------
function makeGame(overrides: Partial<ActiveGame> = {}): ActiveGame {
  return {
    gameId: "g1",
    white: { userId: "w", username: "white", socketId: "sw", elo: 1200 },
    black: { userId: "b", username: "black", socketId: "sb", elo: 1200 },
    timeControl: "3|0",
    fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    whiteTime: 180_000,
    blackTime: 180_000,
    lastMoveTimestamp: Date.now(),
    status: "IN_PROGRESS",
    ...overrides,
  };
}

describe("GameRoomService", () => {
  let store: Map<string, string>;
  let redis: any;
  let prisma: any;
  let service: GameRoomService;

  const put = (g: ActiveGame) =>
    store.set(`game:${g.gameId}`, JSON.stringify(g));

  beforeEach(() => {
    store = new Map();
    redis = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => void store.set(k, v)),
      del: vi.fn(async (k: string) => void store.delete(k)),
    };
    prisma = { game: { create: vi.fn(), update: vi.fn() } };
    service = new GameRoomService(redis, prisma);
  });

  it("rejects resignation from a user who is not playing", async () => {
    put(makeGame());
    expect(await service.resign("g1", "intruder")).toBeNull();
    expect(store.has("game:g1")).toBe(true);
    expect(prisma.game.update).not.toHaveBeenCalled();
  });

  it("lets a participant resign; the opponent wins", async () => {
    put(makeGame());
    expect(await service.resign("g1", "w")).toEqual({
      reason: "RESIGNATION",
      winner: "BLACK",
    });
    expect(prisma.game.update.mock.calls[0][0].data).toMatchObject({
      result: "BLACK_WINS",
      reason: "RESIGNATION",
    });
  });

  it("rejects a move by the player whose turn it is not", async () => {
    put(makeGame());
    const r = await service.makeMove(
      "g1",
      "b",
      Move.encode(sq("e7"), sq("e5"), 0),
    );
    expect(r).toMatchObject({ valid: false, error: "Not your turn" });
  });

  it("rejects an illegal move", async () => {
    put(makeGame());
    const r = await service.makeMove(
      "g1",
      "w",
      Move.encode(sq("e2"), sq("e5"), 0),
    );
    expect(r).toMatchObject({ valid: false, error: "Illegal move" });
  });

  it("honours an underpromotion request", async () => {
    put(makeGame({ fen: "8/P7/8/8/8/8/8/k6K w - - 0 1" }));
    const r = await service.makeMove(
      "g1",
      "w",
      Move.encode(sq("a7"), sq("a8"), MoveFlags.PR_KNIGHT),
    );
    expect(r.valid).toBe(true);
    expect(r.game!.fen.startsWith("N7/")).toBe(true);
  });

  it("promotes to a queen when no piece is requested", async () => {
    put(makeGame({ fen: "8/P7/8/8/8/8/8/k6K w - - 0 1" }));
    const r = await service.makeMove(
      "g1",
      "w",
      Move.encode(sq("a7"), sq("a8"), 0),
    );
    expect(r.game!.fen.startsWith("Q7/")).toBe(true);
  });

  it("detects checkmate and names the winner", async () => {
    // Fool's mate: black to play Qh4#
    put(
      makeGame({
        fen: "rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2",
      }),
    );
    const r = await service.makeMove(
      "g1",
      "b",
      Move.encode(sq("d8"), sq("h4"), 0),
    );
    expect(r.ended).toEqual({ reason: "CHECKMATE", winner: "BLACK" });
  });

  it("flags a player who moves after their time ran out", async () => {
    put(makeGame({ whiteTime: 1_000, lastMoveTimestamp: Date.now() - 5_000 }));
    const r = await service.makeMove(
      "g1",
      "w",
      Move.encode(sq("e2"), sq("e4"), 1),
    );
    expect(r.valid).toBe(false);
    expect(r.ended).toEqual({ reason: "TIMEOUT", winner: "BLACK" });
    expect(store.has("game:g1")).toBe(false);
  });

  it("checkTimeout flags the side to move, or reports time left", async () => {
    put(makeGame({ lastMoveTimestamp: Date.now() - 1_000 }));
    const alive = await service.checkTimeout("g1");
    expect(alive.ended).toBeUndefined();
    expect(alive.remainingMs).toBeGreaterThan(170_000);

    put(
      makeGame({
        blackTime: 500,
        lastMoveTimestamp: Date.now() - 1_000,
        fen: makeGame().fen.replace(" w ", " b "),
      }),
    );
    expect((await service.checkTimeout("g1")).ended).toEqual({
      reason: "TIMEOUT",
      winner: "WHITE",
    });
  });

  it("deducts elapsed time from the mover's clock", async () => {
    put(makeGame({ lastMoveTimestamp: Date.now() - 2_000 }));
    const r = await service.makeMove(
      "g1",
      "w",
      Move.encode(sq("e2"), sq("e4"), 1),
    );
    expect(r.game!.whiteTime).toBeLessThanOrEqual(178_000);
    expect(r.game!.whiteTime).toBeGreaterThan(177_000);
    expect(r.game!.blackTime).toBe(180_000);
  });
});

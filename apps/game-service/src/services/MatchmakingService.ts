// ============================================================
// Matchmaking Service
//
// One queue per time control, keyed by userId:
//   mmq:v2:{tc}          ZSET  userId -> join timestamp (FIFO order)
//   mmq:v2:{tc}:players  HASH  userId -> PlayerSession JSON
// (New namespace on purpose: the previous version stored plain SETs at
// matchmaking:{tc}; reusing those keys fails with WRONGTYPE after upgrade.)
//
// Joining runs a Lua script so "pop the longest-waiting other player,
// or enqueue me" is atomic: two simultaneous joins can never grab the
// same opponent, and a user is never matched against themselves.
// Leaving removes by userId, so it always finds the entry.
// ============================================================
import { Redis } from "ioredis";
import { v4 as uuidv4 } from "uuid";
import { MatchmakingRequest, TimeControl, PlayerSession } from "../core/types";
import { logger } from "@chess/logger";

import { authClient } from "../infrastructure/grpc/AuthClient";

// KEYS[1] = queue zset, KEYS[2] = players hash
// ARGV[1] = userId, ARGV[2] = player JSON, ARGV[3] = now (ms)
// Returns the opponent's JSON, or false if the caller was enqueued.
const JOIN_SCRIPT = `
local first = redis.call('ZRANGE', KEYS[1], 0, 1)
for _, member in ipairs(first) do
  if member ~= ARGV[1] then
    redis.call('ZREM', KEYS[1], member)
    local payload = redis.call('HGET', KEYS[2], member)
    redis.call('HDEL', KEYS[2], member)
    if payload then return payload end
  end
end
redis.call('ZADD', KEYS[1], 'NX', ARGV[3], ARGV[1])
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
return false
`;

function queueKeys(tc: TimeControl): [string, string] {
  return [`mmq:v2:${tc}`, `mmq:v2:${tc}:players`];
}

export class MatchmakingService {
  constructor(private readonly redis: Redis) {}

  /**
   * Attempts to find a match for the user.
   * If a match is found, returns the opponent and a generated gameId.
   * If no match, adds user to queue and returns null.
   */
  async joinQueue(req: MatchmakingRequest): Promise<{
    gameId: string;
    opponent: PlayerSession;
    selfElo: number;
  } | null> {
    const [queueKey, playersKey] = queueKeys(req.timeControl);

    // 1. Fetch user Elo via gRPC
    const userInfo = await authClient.getUserInfo(req.userId);
    const userElo = userInfo ? userInfo.elo : 1200;

    const self: PlayerSession = {
      userId: req.userId,
      username: req.username,
      socketId: req.socketId,
      elo: userElo,
    };

    // 2. Atomically pop an opponent or enqueue ourselves
    const opponentRaw = (await this.redis.eval(
      JOIN_SCRIPT,
      2,
      queueKey,
      playersKey,
      req.userId,
      JSON.stringify(self),
      Date.now().toString(),
    )) as string | null;

    if (!opponentRaw) {
      logger.info(
        { userId: req.userId, timeControl: req.timeControl },
        "User joined matchmaking queue",
      );
      return null;
    }

    const opponent = JSON.parse(opponentRaw) as PlayerSession;
    const gameId = uuidv4();
    logger.info(
      {
        gameId,
        p1: opponent.userId,
        p2: req.userId,
        timeControl: req.timeControl,
      },
      "Match created",
    );

    return { gameId, opponent, selfElo: userElo };
  }

  /**
   * Removes a user from the matchmaking queue.
   */
  async leaveQueue(userId: string, timeControl: TimeControl): Promise<void> {
    const [queueKey, playersKey] = queueKeys(timeControl);
    const removed = await this.redis.zrem(queueKey, userId);
    await this.redis.hdel(playersKey, userId);
    if (removed) {
      logger.info({ userId, timeControl }, "User left matchmaking queue");
    }
  }
}

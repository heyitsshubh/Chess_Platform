// ============================================================
// Core Types and Interfaces
// ============================================================

export const TIME_CONTROLS = ["1|0", "3|0", "5|0", "10|0"] as const;
export type TimeControl = (typeof TIME_CONTROLS)[number];

// Socket payloads are untrusted: validate before use
export function isTimeControl(value: unknown): value is TimeControl {
  return (
    typeof value === "string" &&
    (TIME_CONTROLS as readonly string[]).includes(value)
  );
}

export interface PlayerSession {
  userId: string;
  username: string;
  socketId: string;
  elo: number;
}

export interface MatchmakingRequest {
  userId: string;
  username: string;
  timeControl: TimeControl;
  socketId: string;
}

export interface ActiveGame {
  gameId: string;
  white: PlayerSession;
  black: PlayerSession;
  timeControl: TimeControl;
  fen: string;
  // Clocks in milliseconds remaining
  whiteTime: number;
  blackTime: number;
  lastMoveTimestamp: number; // Unix epoch of last move
  status: "IN_PROGRESS" | "COMPLETED" | "ABORTED";
}

export type Winner = "WHITE" | "BLACK";

export type GameEndReason =
  "CHECKMATE" | "STALEMATE" | "RESIGNATION" | "TIMEOUT" | "ABANDONED";

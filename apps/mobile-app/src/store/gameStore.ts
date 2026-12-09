// ============================================================
// Game Store (Zustand)
//
// Manages matchmaking and live game state.
// Follows SRP - only responsible for chess game state.
// ============================================================
import { create } from "zustand";

export type GameStatus = "idle" | "searching" | "playing" | "ended";
export type PieceColor = "white" | "black";

export interface PlayerInfo {
  userId: string;
  username: string;
  elo: number;
}

export interface ActiveGame {
  gameId: string;
  fen: string;
  white: PlayerInfo;
  black: PlayerInfo;
  myColor: PieceColor;
  whiteTime: number;
  blackTime: number;
  currentTurn: PieceColor;
  status: GameStatus;
  winner?: PieceColor | "draw";
  endReason?: string;
}

interface GameState {
  status: GameStatus;
  game: ActiveGame | null;
  selectedSquare: number | null;
  validMoves: number[];
  error: string | null;
}

interface GameActions {
  setSearching: () => void;
  setIdle: () => void;
  initGame: (data: {
    gameId: string;
    fen: string;
    white: PlayerInfo;
    black: PlayerInfo;
    whiteTime: number;
    blackTime: number;
    myUserId: string;
  }) => void;
  applyMove: (fen: string, whiteTime: number, blackTime: number) => void;
  /** winner as sent by the server: "WHITE" | "BLACK" | "DRAW" */
  endGame: (winner: string | undefined, reason: string) => void;
  selectSquare: (square: number | null) => void;
  setValidMoves: (moves: number[]) => void;
  setError: (error: string | null) => void;
  clearError: () => void;
  reset: () => void;
}

const initialState: GameState = {
  status: "idle",
  game: null,
  selectedSquare: null,
  validMoves: [],
  error: null,
};

// Side to move is the 2nd FEN field — the server's FEN is the source of truth
function turnFromFen(fen: string): PieceColor {
  return fen.split(" ")[1] === "b" ? "black" : "white";
}

function normalizeWinner(winner: string | undefined): PieceColor | "draw" {
  const w = winner?.toLowerCase();
  return w === "white" || w === "black" ? w : "draw";
}

export const useGameStore = create<GameState & GameActions>((set, get) => ({
  ...initialState,

  setSearching: () => set({ status: "searching", error: null }),
  setIdle: () => set({ status: "idle", game: null }),

  initGame: ({ gameId, fen, white, black, whiteTime, blackTime, myUserId }) => {
    const myColor: PieceColor = white.userId === myUserId ? "white" : "black";
    set({
      status: "playing",
      error: null,
      selectedSquare: null,
      validMoves: [],
      game: {
        gameId,
        fen,
        white,
        black,
        myColor,
        whiteTime,
        blackTime,
        currentTurn: turnFromFen(fen),
        status: "playing",
      },
    });
  },

  applyMove: (fen, whiteTime, blackTime) => {
    const { game } = get();
    if (!game) return;
    set({
      game: {
        ...game,
        fen,
        whiteTime,
        blackTime,
        currentTurn: turnFromFen(fen),
      },
      selectedSquare: null,
      validMoves: [],
    });
  },

  endGame: (winner, reason) => {
    const { game } = get();
    if (!game) return;
    set({
      game: {
        ...game,
        status: "ended",
        winner: normalizeWinner(winner),
        endReason: reason,
      },
      status: "ended",
      selectedSquare: null,
      validMoves: [],
    });
  },

  selectSquare: (square) => set({ selectedSquare: square }),
  setValidMoves: (moves) => set({ validMoves: moves }),
  setError: (error) => set({ error }),
  clearError: () => set({ error: null }),
  reset: () => set(initialState),
}));

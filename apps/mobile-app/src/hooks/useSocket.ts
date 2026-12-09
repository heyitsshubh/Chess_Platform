// ============================================================
// Socket connection (one per app session)
//
// useSocketConnection() owns the connection: call it ONCE, in the
// authenticated layout. It connects when logged in and disconnects
// on logout. useSocket() just returns emitters that use that single
// shared socket, so screens never open their own connections.
// ============================================================
import { useEffect, useMemo } from "react";
import { io, Socket } from "socket.io-client";
import { useAuthStore } from "@/store/authStore";
import { useGameStore } from "@/store/gameStore";

const SOCKET_URL = process.env.EXPO_PUBLIC_API_URL ?? "http://localhost";

let socket: Socket | null = null;

export function useSocketConnection() {
  const token = useAuthStore((s) => s.token);
  const userId = useAuthStore((s) => s.user?.id);

  useEffect(() => {
    if (!token || !userId) return;

    const s = io(SOCKET_URL, {
      path: "/socket.io/",
      transports: ["websocket"],
      auth: { token },
      reconnectionAttempts: 5,
    });
    socket = s;
    const game = () => useGameStore.getState();

    s.on("connect", () => console.log("[Socket] Connected:", s.id));
    s.on("disconnect", (reason) =>
      console.log("[Socket] Disconnected:", reason),
    );

    s.on("matchmaking:matched", (data) => {
      game().initGame({ ...data, myUserId: userId });
    });
    s.on("matchmaking:error", (message: string) => {
      game().setIdle();
      game().setError(message);
    });

    s.on("game:move_made", ({ fen, whiteTime, blackTime }) => {
      game().applyMove(fen, whiteTime, blackTime);
    });
    s.on("game:end", ({ winner, reason }) => {
      game().endGame(winner, reason);
    });
    s.on("game:error", (message: string) => {
      game().setError(message);
    });

    return () => {
      s.disconnect();
      if (socket === s) socket = null;
    };
  }, [token, userId]);
}

export function useSocket() {
  return useMemo(
    () => ({
      joinQueue: (timeControl: string) => {
        socket?.emit("matchmaking:join", timeControl);
      },
      leaveQueue: () => {
        socket?.emit("matchmaking:leave");
        useGameStore.getState().setIdle();
      },
      sendMove: (gameId: string, move: number) => {
        socket?.emit("game:move", { gameId, move });
      },
      resign: (gameId: string) => {
        socket?.emit("game:resign", gameId);
      },
    }),
    [],
  );
}

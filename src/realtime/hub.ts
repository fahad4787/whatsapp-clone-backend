import type { WebSocket } from "ws";

export type RealtimeFrame = {
  type: string;
  data?: unknown;
};

type SocketMeta = {
  userId: string;
  rooms: Set<string>;
};

/** In-process room hub (single Render instance is enough for Wave 5). */
class RealtimeHub {
  private readonly meta = new Map<WebSocket, SocketMeta>();
  private readonly byUser = new Map<string, Set<WebSocket>>();
  private readonly rooms = new Map<string, Set<WebSocket>>();
  /** Sockets that showed life (pong / ping / message) since the last heartbeat sweep. */
  private readonly alive = new Set<WebSocket>();

  attach(socket: WebSocket, userId: string) {
    this.meta.set(socket, { userId, rooms: new Set() });
    this.alive.add(socket);
    let set = this.byUser.get(userId);
    if (!set) {
      set = new Set();
      this.byUser.set(userId, set);
    }
    set.add(socket);
  }

  detach(socket: WebSocket) {
    const info = this.meta.get(socket);
    if (!info) return;
    for (const room of [...info.rooms]) {
      this.leaveRoom(socket, room);
    }
    this.meta.delete(socket);
    this.alive.delete(socket);
    const set = this.byUser.get(info.userId);
    if (set) {
      set.delete(socket);
      if (set.size === 0) this.byUser.delete(info.userId);
    }
  }

  userId(socket: WebSocket): string | null {
    return this.meta.get(socket)?.userId ?? null;
  }

  roomsOf(socket: WebSocket): string[] {
    return [...(this.meta.get(socket)?.rooms ?? [])];
  }

  isOnline(userId: string): boolean {
    return (this.byUser.get(userId)?.size ?? 0) > 0;
  }

  /** Distinct users with at least one open WebSocket on this instance. */
  onlineUserCount(): number {
    return this.byUser.size;
  }

  /** True if the user currently has a socket joined to this conversation (chat open). */
  isInRoom(userId: string, conversationId: string): boolean {
    const sockets = this.byUser.get(userId);
    if (!sockets) return false;
    for (const socket of sockets) {
      if (this.meta.get(socket)?.rooms.has(conversationId)) return true;
    }
    return false;
  }

  /** Distinct user ids currently joined to a conversation room. */
  onlineUserIdsInRoom(conversationId: string): string[] {
    const room = this.rooms.get(conversationId);
    if (!room) return [];
    const ids = new Set<string>();
    for (const socket of room) {
      const uid = this.userId(socket);
      if (uid) ids.add(uid);
    }
    return [...ids];
  }

  joinRoom(socket: WebSocket, conversationId: string) {
    const info = this.meta.get(socket);
    if (!info) return;
    info.rooms.add(conversationId);
    let room = this.rooms.get(conversationId);
    if (!room) {
      room = new Set();
      this.rooms.set(conversationId, room);
    }
    room.add(socket);
  }

  leaveRoom(socket: WebSocket, conversationId: string) {
    const info = this.meta.get(socket);
    info?.rooms.delete(conversationId);
    const room = this.rooms.get(conversationId);
    if (!room) return;
    room.delete(socket);
    if (room.size === 0) this.rooms.delete(conversationId);
  }

  send(socket: WebSocket, frame: RealtimeFrame) {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(JSON.stringify(frame));
  }

  /** Broadcast to everyone in a conversation room (optionally skip a user). */
  toRoom(conversationId: string, frame: RealtimeFrame, exceptUserId?: string) {
    const room = this.rooms.get(conversationId);
    if (!room) return;
    for (const socket of room) {
      const uid = this.userId(socket);
      if (!uid || (exceptUserId && uid === exceptUserId)) continue;
      this.send(socket, frame);
    }
  }

  /** Deliver to all sockets for a user (any room). */
  toUser(userId: string, frame: RealtimeFrame) {
    const set = this.byUser.get(userId);
    if (!set) return;
    for (const socket of set) {
      this.send(socket, frame);
    }
  }

  markAlive(socket: WebSocket) {
    if (this.meta.has(socket)) this.alive.add(socket);
  }

  /**
   * Drop sockets whose client vanished without a close frame (network loss, process killed).
   * Without this the TCP connection lingers for minutes and peers keep seeing "online".
   * Each sweep pings every socket; one that stayed silent for a whole interval is terminated,
   * which fires its "close" handler (offline broadcast + last_seen_at). Dead peers are
   * detected within 1–2 intervals.
   */
  startHeartbeat(intervalMs = 15_000): () => void {
    const timer = setInterval(() => {
      for (const socket of [...this.meta.keys()]) {
        if (!this.alive.has(socket)) {
          try {
            socket.terminate();
          } catch {
            // already gone
          }
          continue;
        }
        this.alive.delete(socket);
        try {
          socket.ping();
        } catch {
          // closing; the close handler cleans up
        }
      }
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** For tests — wipe state between cases. */
  reset() {
    this.alive.clear();
    this.meta.clear();
    this.byUser.clear();
    this.rooms.clear();
  }
}

export const realtimeHub = new RealtimeHub();

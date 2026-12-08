import { prisma } from "./db.js";
import { realtimeHub } from "./realtime/hub.js";

/** Tell every peer in shared chats that this user went online/offline (app-level). */
export async function broadcastUserPresence(userId: string, online: boolean) {
  try {
    await broadcastUserPresenceUnsafe(userId, online);
  } catch {
    // Best-effort and always called fire-and-forget: a DB hiccup (or shutdown)
    // must never surface as an unhandled rejection.
  }
}

async function broadcastUserPresenceUnsafe(userId: string, online: boolean) {
  const seenAt = online ? null : new Date().toISOString();
  if (!online) {
    void import("./privacy.js")
      .then(({ touchLastSeen }) => touchLastSeen(userId))
      .catch(() => undefined);
  }

  const memberships = await prisma.conversationMember.findMany({
    where: { userId },
    select: { conversationId: true },
  });
  if (memberships.length === 0) return;

  const conversationIds = memberships.map((m) => m.conversationId);
  const peers = await prisma.conversationMember.findMany({
    where: {
      conversationId: { in: conversationIds },
      userId: { not: userId },
    },
    select: { userId: true, conversationId: true },
  });

  const byPeer = new Map<string, string[]>();
  for (const p of peers) {
    // Only connected peers can receive a frame; skip the rest (and their privacy lookups).
    if (!realtimeHub.isOnline(p.userId)) continue;
    const list = byPeer.get(p.userId) ?? [];
    list.push(p.conversationId);
    byPeer.set(p.userId, list);
  }
  if (byPeer.size === 0) return;

  const { presenceVisibility } = await import("./privacy.js");
  const visibility = await presenceVisibility(
    [...byPeer.keys()].map((viewerId) => ({ targetId: userId, viewerId })),
  );

  // The awaits above take time: if the user reconnected (or dropped) meanwhile, this frame
  // is stale and could land after the newer one, leaving peers with the wrong state.
  if (realtimeHub.isOnline(userId) !== online) return;

  for (const [peerId, rooms] of byPeer) {
    const vis = visibility.get(`${userId}|${peerId}`);
    // Same rule as the conversation DTO: no online visibility → no presence at all.
    if (!vis?.online) continue;
    for (const conversationId of rooms) {
      realtimeHub.toUser(peerId, {
        type: "presence",
        data: {
          user_id: userId,
          conversation_id: conversationId,
          online,
          last_seen_at: vis.lastSeen ? seenAt : null,
        },
      });
    }
  }
}

/** Push a changed name / about / photo to everyone who shares a chat with this user. */
export async function broadcastProfileUpdate(userId: string) {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return;
    const rows = await prisma.conversationMember.findMany({
      where: { userId },
      select: { conversationId: true },
    });
    if (rows.length === 0) return;
    const peers = await prisma.conversationMember.findMany({
      where: { conversationId: { in: rows.map((r) => r.conversationId) }, userId: { not: userId } },
      select: { userId: true },
      distinct: ["userId"],
    });
    // Photo / About are filtered per viewer by the owner's privacy setting.
    const directs = await prisma.conversation.findMany({
      where: {
        directKey: { in: peers.map((p) => [userId, p.userId].sort().join(":")) },
      },
      select: { directKey: true },
    });
    const contactKeys = new Set(directs.map((d) => d.directKey));
    const savedRows = await prisma.contact.findMany({
      where: { ownerId: { in: peers.map((p) => p.userId) }, contactUserId: userId },
      select: { ownerId: true, name: true },
    });
    const savedAs = new Map(savedRows.map((c) => [c.ownerId, c.name]));
    for (const p of peers) {
      if (!realtimeHub.isOnline(p.userId)) continue;
      const isContact = contactKeys.has([userId, p.userId].sort().join(":"));
      const ok = (level: string) => level === "everyone" || (level === "contacts" && isContact);
      realtimeHub.toUser(p.userId, {
        type: "profile",
        data: {
          user_id: userId,
          display_name: savedAs.get(p.userId) ?? user.phone,
          about: ok(user.aboutPrivacy) ? user.about : null,
          avatar_url: ok(user.profilePhotoPrivacy) ? user.avatarUrl : null,
        },
      });
    }
  } catch {
    // Best-effort, fire-and-forget.
  }
}

/** Members of a conversation who currently have the app open (WS attached). */
export async function onlineMemberIds(conversationId: string): Promise<string[]> {
  const members = await prisma.conversationMember.findMany({
    where: { conversationId },
    select: { userId: true },
  });
  return members.map((m) => m.userId).filter((id) => realtimeHub.isOnline(id));
}

/**
 * presence_snapshot payload for [viewerId]: members of the conversation with the app open,
 * and (1:1 chats only) the peer's last_seen_at when it is offline and visible to the viewer.
 * Group snapshots keep the plain online list (no per-member privacy work on large groups).
 */
export async function presenceSnapshot(conversationId: string, viewerId: string) {
  const members = await prisma.conversationMember.findMany({
    where: { conversationId },
    select: { userId: true, user: { select: { lastSeenAt: true } } },
  });
  const onlineIds = members.map((m) => m.userId).filter((id) => realtimeHub.isOnline(id));
  const lastSeen: Record<string, string> = {};
  if (members.length !== 2) {
    return { conversation_id: conversationId, online_user_ids: onlineIds, last_seen: lastSeen };
  }
  const peer = members.find((m) => m.userId !== viewerId);
  if (!peer) {
    return { conversation_id: conversationId, online_user_ids: onlineIds, last_seen: lastSeen };
  }
  const { presenceVisibility } = await import("./privacy.js");
  const vis = (await presenceVisibility([{ targetId: peer.userId, viewerId }])).get(
    `${peer.userId}|${viewerId}`,
  );
  const visibleOnline = onlineIds.filter((id) => id !== peer.userId || vis?.online);
  if (vis?.online && vis.lastSeen && !realtimeHub.isOnline(peer.userId) && peer.user.lastSeenAt) {
    lastSeen[peer.userId] = peer.user.lastSeenAt.toISOString();
  }
  return { conversation_id: conversationId, online_user_ids: visibleOnline, last_seen: lastSeen };
}

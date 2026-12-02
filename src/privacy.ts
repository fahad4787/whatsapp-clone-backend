import { prisma } from "./db.js";

export type PrivacyLevel = "everyone" | "contacts" | "nobody" | "same_as_last_seen";

/** Whether viewer may see target's last-seen / online. Reciprocal: if target hides from viewer, viewer also hidden. */
export async function canSeePresence(
  viewerId: string,
  targetId: string,
  kind: "last_seen" | "online",
): Promise<boolean> {
  if (viewerId === targetId) return true;
  const [viewer, target] = await Promise.all([
    prisma.user.findUnique({
      where: { id: viewerId },
      select: { lastSeenPrivacy: true, onlinePrivacy: true },
    }),
    prisma.user.findUnique({
      where: { id: targetId },
      select: { lastSeenPrivacy: true, onlinePrivacy: true, lastSeenAt: true },
    }),
  ]);
  if (!viewer || !target) return false;

  const targetSetting =
    kind === "last_seen"
      ? target.lastSeenPrivacy
      : target.onlinePrivacy === "same_as_last_seen"
        ? target.lastSeenPrivacy
        : target.onlinePrivacy;

  const viewerSetting =
    kind === "last_seen"
      ? viewer.lastSeenPrivacy
      : viewer.onlinePrivacy === "same_as_last_seen"
        ? viewer.lastSeenPrivacy
        : viewer.onlinePrivacy;

  if (targetSetting === "nobody" || viewerSetting === "nobody") return false;
  if (targetSetting === "everyone" && viewerSetting === "everyone") return true;

  // "contacts" = share only if they have a DIRECT conversation (mutual chat).
  if (targetSetting === "contacts" || viewerSetting === "contacts") {
    const key = [viewerId, targetId].sort().join(":");
    const direct = await prisma.conversation.findUnique({ where: { directKey: key } });
    return Boolean(direct);
  }
  return true;
}

export type PresenceVisibility = { online: boolean; lastSeen: boolean };

type PrivacyRow = { id: string; lastSeenPrivacy: string; onlinePrivacy: string };

function presenceSetting(u: PrivacyRow, kind: "last_seen" | "online"): string {
  if (kind === "last_seen") return u.lastSeenPrivacy;
  return u.onlinePrivacy === "same_as_last_seen" ? u.lastSeenPrivacy : u.onlinePrivacy;
}

/**
 * Batched [canSeePresence] (same reciprocal rules) for many (target, viewer) pairs, plus
 * blocks either way (blocked = nothing visible, as in the conversation DTO).
 * Three queries total. Result key: `${targetId}|${viewerId}`.
 */
export async function presenceVisibility(
  pairs: Array<{ targetId: string; viewerId: string }>,
): Promise<Map<string, PresenceVisibility>> {
  const out = new Map<string, PresenceVisibility>();
  const list = pairs.filter((p) => p.targetId !== p.viewerId);
  if (list.length === 0) return out;
  const ids = [...new Set(list.flatMap((p) => [p.targetId, p.viewerId]))];
  const keyOf = (a: string, b: string) => [a, b].sort().join(":");
  const [users, blocks, directs] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, lastSeenPrivacy: true, onlinePrivacy: true },
    }),
    prisma.block.findMany({
      where: { blockerId: { in: ids }, blockedId: { in: ids } },
      select: { blockerId: true, blockedId: true },
    }),
    prisma.conversation.findMany({
      where: { directKey: { in: [...new Set(list.map((p) => keyOf(p.targetId, p.viewerId)))] } },
      select: { directKey: true },
    }),
  ]);
  const byId = new Map(users.map((u) => [u.id, u as PrivacyRow]));
  const blocked = new Set(blocks.map((b) => keyOf(b.blockerId, b.blockedId)));
  const direct = new Set(directs.map((d) => d.directKey));
  for (const { targetId, viewerId } of list) {
    const key = `${targetId}|${viewerId}`;
    const target = byId.get(targetId);
    const viewer = byId.get(viewerId);
    if (!target || !viewer || blocked.has(keyOf(targetId, viewerId))) {
      out.set(key, { online: false, lastSeen: false });
      continue;
    }
    const allow = (kind: "last_seen" | "online") => {
      const t = presenceSetting(target, kind);
      const v = presenceSetting(viewer, kind);
      if (t === "nobody" || v === "nobody") return false;
      if (t === "everyone" && v === "everyone") return true;
      if (t === "contacts" || v === "contacts") return direct.has(keyOf(targetId, viewerId));
      return true;
    };
    out.set(key, { online: allow("online"), lastSeen: allow("last_seen") });
  }
  return out;
}

export async function touchLastSeen(userId: string) {
  await prisma.user.update({
    where: { id: userId },
    data: { lastSeenAt: new Date() },
  });
}

/** Wave 39 — who may open target via profile QR / deep link. */
export async function canOpenProfileLink(
  viewerId: string,
  targetId: string,
): Promise<boolean> {
  if (viewerId === targetId) return false;
  const target = await prisma.user.findUnique({
    where: { id: targetId },
    select: { linksPrivacy: true, bannedAt: true },
  });
  if (!target || target.bannedAt) return false;
  if (target.linksPrivacy === "nobody") return false;
  if (target.linksPrivacy === "everyone") return true;
  // contacts = share a DIRECT conversation
  const key = [viewerId, targetId].sort().join(":");
  const direct = await prisma.conversation.findUnique({ where: { directKey: key } });
  return Boolean(direct);
}

/** Wave 39 — both parties must allow read receipts (WhatsApp-style reciprocal). */
export async function allowReadReceipts(
  readerId: string,
  peerId: string | null | undefined,
): Promise<boolean> {
  const reader = await prisma.user.findUnique({
    where: { id: readerId },
    select: { readReceipts: true },
  });
  if (!reader?.readReceipts) return false;
  if (!peerId) return true;
  const peer = await prisma.user.findUnique({
    where: { id: peerId },
    select: { readReceipts: true },
  });
  return peer?.readReceipts !== false;
}

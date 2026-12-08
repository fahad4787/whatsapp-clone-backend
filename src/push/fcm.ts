import { readFileSync } from "node:fs";
import { cert, getApps, initializeApp, type App } from "firebase-admin/app";
import { getMessaging, type BatchResponse } from "firebase-admin/messaging";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { realtimeHub } from "../realtime/hub.js";

let app: App | null = null;

/**
 * Parse a service-account JSON from an env var. Hosting dashboards often turn the
 * private_key's "\\n" escapes into real newlines, which makes strict JSON.parse fail.
 */
export function parseServiceAccount(raw: string): Record<string, unknown> {
  const text = raw.trim();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    const repaired = text.replace(/\r?\n/g, "\\n").replace(/\t/g, "\\t");
    return JSON.parse(repaired) as Record<string, unknown>;
  }
}

export function initFcm(): boolean {
  if (app) return true;
  try {
    let serviceAccount: Record<string, unknown> | undefined;
    if (config.fcmServiceAccountJson) {
      serviceAccount = parseServiceAccount(config.fcmServiceAccountJson);
    } else if (config.fcmServiceAccountPath) {
      serviceAccount = JSON.parse(
        readFileSync(config.fcmServiceAccountPath, "utf8"),
      ) as Record<string, unknown>;
    }
    if (!serviceAccount) {
      return false;
    }
    app =
      getApps()[0] ??
      initializeApp({
        credential: cert(serviceAccount as Parameters<typeof cert>[0]),
      });
    return true;
  } catch (err) {
    console.warn("[fcm] init failed", err);
    return false;
  }
}

export function fcmEnabled(): boolean {
  return Boolean(app) || initFcm();
}

/** Notify conversation peers who are not currently connected over WebSocket. */
export async function notifyNewMessage(opts: {
  conversationId: string;
  senderId: string;
  preview: string;
  messageId: string;
}) {
  const now = new Date();
  const members = await prisma.conversationMember.findMany({
    where: {
      conversationId: opts.conversationId,
      userId: { not: opts.senderId },
    },
    select: { userId: true, mutedUntil: true },
  });
  const away = members.filter((m) => !realtimeHub.isInRoom(m.userId, opts.conversationId));
  const isMuted = (m: { mutedUntil: Date | null }) =>
    Boolean(m.mutedUntil && m.mutedUntil.getTime() > now.getTime());
  const notifyUserIds = away.filter((m) => !isMuted(m)).map((m) => m.userId);
  // Muted members get no notification but still need a silent wake so their phone can
  // report "delivered" (double tick for the sender) without opening the chat.
  const silentUserIds = away.filter(isMuted).map((m) => m.userId);
  if (notifyUserIds.length === 0 && silentUserIds.length === 0) return;
  if (!fcmEnabled() || !app) return;
  const msg = app;

  const [devices, conv, sender, saved] = await Promise.all([
    prisma.device.findMany({
      where: {
        userId: { in: [...notifyUserIds, ...silentUserIds] },
        pushToken: { not: null },
      },
      select: { userId: true, pushToken: true },
    }),
    prisma.conversation.findUnique({
      where: { id: opts.conversationId },
      select: { type: true, title: true, avatarUrl: true },
    }),
    prisma.user.findUnique({
      where: { id: opts.senderId },
      select: { phone: true, avatarUrl: true },
    }),
    prisma.contact.findMany({
      where: { ownerId: { in: notifyUserIds }, contactUserId: opts.senderId },
      select: { ownerId: true, name: true },
    }),
  ]);
  const savedAs = new Map(saved.map((c) => [c.ownerId, c.name]));
  const loud = new Set(notifyUserIds);
  const tokensFor = (pred: (uid: string) => boolean) =>
    devices
      .filter((d) => pred(d.userId))
      .map((d) => d.pushToken)
      .filter((t): t is string => Boolean(t));
  const silentTokens = tokensFor((u) => !loud.has(u));

  const preview = opts.preview.slice(0, 180);
  const isGroup = conv?.type === "GROUP";
  const avatar = (isGroup ? conv?.avatarUrl : sender?.avatarUrl) || "";
  // Unsaved senders show as their number; saved ones as the name each recipient chose.
  const loudGroups = new Map<string, { title: string; body: string; tokens: string[] }>();
  for (const d of devices) {
    if (!d.pushToken || !loud.has(d.userId)) continue;
    const senderName = savedAs.get(d.userId) || sender?.phone || "";
    const title = (isGroup ? conv?.title : senderName) || "Aivora";
    const body = isGroup && senderName ? `${senderName}: ${preview}` : preview;
    const key = `${title}\u0000${body}`;
    const g = loudGroups.get(key) ?? { title, body, tokens: [] };
    g.tokens.push(d.pushToken);
    loudGroups.set(key, g);
  }
  const dead: string[] = [];
  const collect = (res: BatchResponse, list: string[]) =>
    res.responses.forEach((r, i) => {
      if (!r.success && r.error?.code === "messaging/registration-token-not-registered") {
        dead.push(list[i]);
      }
    });

  const sends: Promise<void>[] = [];
  if (silentTokens.length > 0) {
    sends.push(
      getMessaging(msg)
        .sendEachForMulticast({
          tokens: silentTokens,
          data: {
            type: "message_silent",
            conversation_id: opts.conversationId,
            message_id: opts.messageId,
          },
          android: { priority: "high", ttl: 60_000 },
        })
        .then((r) => collect(r, silentTokens)),
    );
  }
  // Data-only on purpose: with a `notification` block Android draws a plain app-icon
  // notification itself when the app is closed, so the contact's photo/name can't be used.
  for (const g of loudGroups.values()) {
    sends.push(
      getMessaging(msg)
        .sendEachForMulticast({
          tokens: g.tokens,
          data: {
            type: "message",
            conversation_id: opts.conversationId,
            message_id: opts.messageId,
            title: g.title,
            preview: g.body,
            avatar_url: avatar,
            is_group: isGroup ? "1" : "0",
          },
          android: { priority: "high", ttl: 120_000 },
        })
        .then((r) => collect(r, g.tokens)),
    );
  }
  await Promise.all(sends);
  for (const token of dead) {
    void prisma.device.updateMany({ where: { pushToken: token }, data: { pushToken: null } });
  }
}

/** Wake callees who have no open WebSocket (cold start / background). */
export async function notifyIncomingCall(opts: {
  calleeIds: string[];
  callId: string;
  media: string;
  callerName: string;
  /** calleeId -> name that callee saved for the caller; others see `callerName` (the number). */
  callerNameFor?: Map<string, string>;
  conversationId: string | null;
  initiatorId?: string | null;
}) {
  const offlineIds = opts.calleeIds.filter((id) => !realtimeHub.isOnline(id));
  if (offlineIds.length === 0) return;

  const devices = await prisma.device.findMany({
    where: {
      userId: { in: offlineIds },
      pushToken: { not: null },
    },
    select: { pushToken: true, userId: true },
  });
  const tokens = devices
    .map((d) => d.pushToken)
    .filter((t): t is string => Boolean(t));
  if (tokens.length === 0) return;

  if (!fcmEnabled() || !app) {
    console.info("[fcm] skip incoming call (not configured)", {
      callId: opts.callId,
      tokens: tokens.length,
    });
    return;
  }

  const media = opts.media === "video" ? "video" : "audio";
  // Each callee sees the name they saved for the caller, else the caller's number.
  const byName = new Map<string, string[]>();
  for (const d of devices) {
    if (!d.pushToken) continue;
    const name = opts.callerNameFor?.get(d.userId) ?? opts.callerName;
    byName.set(name, [...(byName.get(name) ?? []), d.pushToken]);
  }

  // Data-only on purpose: with a `notification` block, Android shows a plain notification
  // itself when the app is closed and never calls onMessageReceived, so the phone would
  // not ring, show the call screen, or report "Ringing" back to the caller.
  for (const [callerName, groupTokens] of byName) {
    const body =
      media === "video" ? `${callerName} is video calling…` : `${callerName} is calling…`;
    const res: BatchResponse = await getMessaging(app).sendEachForMulticast({
      tokens: groupTokens,
      data: {
        type: "call",
        call_id: opts.callId,
        media,
        caller_name: callerName.slice(0, 80),
        conversation_id: opts.conversationId ?? "",
        initiator_id: opts.initiatorId ?? "",
        title: "Incoming call",
        preview: body,
      },
      android: {
        priority: "high",
        // A call stops ringing after 60s server-side; don't deliver it to a phone that comes online later.
        ttl: 60_000,
      },
    });
    res.responses.forEach((r, i) => {
      if (!r.success && r.error?.code === "messaging/registration-token-not-registered") {
        void prisma.device.updateMany({
          where: { pushToken: groupTokens[i] },
          data: { pushToken: null },
        });
      }
    });
  }
}

/** Thin wake for offline invitees when a scheduled call is created. */
export async function notifyScheduledCallInvite(opts: {
  inviteeIds: string[];
  title: string;
  organizerName: string;
  scheduledCallId: string;
  startsAt: string;
}) {
  const offlineIds = opts.inviteeIds.filter((id) => !realtimeHub.isOnline(id));
  if (offlineIds.length === 0) return;

  const devices = await prisma.device.findMany({
    where: {
      userId: { in: offlineIds },
      pushToken: { not: null },
    },
    select: { pushToken: true },
  });
  const tokens = devices
    .map((d) => d.pushToken)
    .filter((t): t is string => Boolean(t));
  if (tokens.length === 0) return;

  if (!fcmEnabled() || !app) {
    console.info("[fcm] skip scheduled invite (not configured)", {
      scheduledCallId: opts.scheduledCallId,
      tokens: tokens.length,
    });
    return;
  }

  const body = `${opts.organizerName} invited you: ${opts.title}`;
  const res: BatchResponse = await getMessaging(app).sendEachForMulticast({
    tokens,
    notification: {
      title: "Scheduled call",
      body,
    },
    data: {
      type: "scheduled_call",
      scheduled_call_id: opts.scheduledCallId,
      starts_at: opts.startsAt,
      title: "Scheduled call",
      preview: body.slice(0, 120),
    },
    android: {
      priority: "high",
      notification: {
        channelId: "messages",
        priority: "high",
        defaultSound: true,
      },
    },
  });

  res.responses.forEach((r, i) => {
    if (!r.success && r.error?.code === "messaging/registration-token-not-registered") {
      const token = tokens[i];
      void prisma.device.updateMany({
        where: { pushToken: token },
        data: { pushToken: null },
      });
    }
  });
}

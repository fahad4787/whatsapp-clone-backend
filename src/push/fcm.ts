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
  // Push unless chat is open or muted for this member.
  const notifyUserIds = members
    .filter((m) => !m.mutedUntil || m.mutedUntil.getTime() <= now.getTime())
    .map((m) => m.userId)
    .filter((id) => !realtimeHub.isInRoom(id, opts.conversationId));
  if (notifyUserIds.length === 0) return;

  const devices = await prisma.device.findMany({
    where: {
      userId: { in: notifyUserIds },
      pushToken: { not: null },
    },
    select: { id: true, pushToken: true },
  });
  const tokens = devices
    .map((d) => d.pushToken)
    .filter((t): t is string => Boolean(t));
  if (tokens.length === 0) return;

  if (!fcmEnabled() || !app) {
    console.info("[fcm] skip send (not configured)", {
      conversationId: opts.conversationId,
      tokens: tokens.length,
      preview: opts.preview.slice(0, 80),
    });
    return;
  }

  const preview = opts.preview.slice(0, 180);
  const [conv, sender] = await Promise.all([
    prisma.conversation.findUnique({
      where: { id: opts.conversationId },
      select: { type: true, title: true, avatarUrl: true },
    }),
    prisma.user.findUnique({
      where: { id: opts.senderId },
      select: { displayName: true, avatarUrl: true },
    }),
  ]);
  const isGroup = conv?.type === "GROUP";
  const title = (isGroup ? conv?.title : sender?.displayName) || "Aivora";
  const avatar = (isGroup ? conv?.avatarUrl : sender?.avatarUrl) || "";
  const body = isGroup && sender?.displayName ? `${sender.displayName}: ${preview}` : preview;
  // Data-only on purpose: with a `notification` block Android draws a plain app-icon
  // notification itself when the app is closed, so the contact's photo/name can't be used.
  const res: BatchResponse = await getMessaging(app).sendEachForMulticast({
    tokens,
    data: {
      type: "message",
      conversation_id: opts.conversationId,
      message_id: opts.messageId,
      title,
      preview: body,
      avatar_url: avatar,
      is_group: isGroup ? "1" : "0",
    },
    android: {
      priority: "high",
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

/** Wake callees who have no open WebSocket (cold start / background). */
export async function notifyIncomingCall(opts: {
  calleeIds: string[];
  callId: string;
  media: string;
  callerName: string;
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
    select: { pushToken: true },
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
  const body =
    media === "video"
      ? `${opts.callerName} is video calling…`
      : `${opts.callerName} is calling…`;

  // Data-only on purpose: with a `notification` block, Android shows a plain notification
  // itself when the app is closed and never calls onMessageReceived, so the phone would
  // not ring, show the call screen, or report "Ringing" back to the caller.
  const res: BatchResponse = await getMessaging(app).sendEachForMulticast({
    tokens,
    data: {
      type: "call",
      call_id: opts.callId,
      media,
      caller_name: opts.callerName.slice(0, 80),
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
      const token = tokens[i];
      void prisma.device.updateMany({
        where: { pushToken: token },
        data: { pushToken: null },
      });
    }
  });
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

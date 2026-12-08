import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db.js";
import { contactNameMap } from "../contacts.js";
import { livekitConfigured, livekitUrl, mintLivekitToken } from "../livekit.js";
import { messageInclude, toMessageDto } from "../messages.js";
import { requireUser } from "../plugins/auth.js";
import { notifyIncomingCall } from "../push/fcm.js";
import { callBus } from "../realtime/callBus.js";
import { realtimeHub } from "../realtime/hub.js";

const RING_TTL_MS = 45_000;

type CallRow = Awaited<ReturnType<typeof loadCall>>;

async function loadCall(id: string) {
  return prisma.call.findUnique({
    where: { id },
    include: {
      initiator: { select: { id: true, phone: true, displayName: true, avatarUrl: true } },
      participants: {
        include: {
          user: { select: { id: true, phone: true, displayName: true, avatarUrl: true } },
        },
      },
      conversation: { select: { id: true, type: true, title: true } },
    },
  });
}

function durationSeconds(call: { answeredAt: Date | null; endedAt: Date | null }): number {
  if (!call.answeredAt || !call.endedAt) return 0;
  return Math.max(0, Math.round((call.endedAt.getTime() - call.answeredAt.getTime()) / 1000));
}

/** calleeId -> the name that callee saved for the call's initiator (absent if unsaved). */
async function callerNamesFor(calleeIds: string[], initiatorId: string): Promise<Map<string, string>> {
  const rows = await prisma.contact.findMany({
    where: { ownerId: { in: calleeIds }, contactUserId: initiatorId },
    select: { ownerId: true, name: true },
  });
  return new Map(rows.map((r) => [r.ownerId, r.name]));
}

function initiatorNameFor(byCallee: Map<string, string>, calleeId: string, initiatorId: string) {
  const n = byCallee.get(calleeId);
  return new Map<string, string>(n ? [[initiatorId, n]] : []);
}

function toCallDto(
  call: NonNullable<CallRow>,
  view?: { viewerId: string; names: Map<string, string> },
) {
  const dto = toCallDtoRaw(call);
  if (view) {
    for (const p of dto.participants) {
      if (p.user_id !== view.viewerId) p.user.display_name = view.names.get(p.user_id) ?? p.user.phone;
    }
    if (dto.caller && dto.initiator_id !== view.viewerId) {
      dto.caller.name = view.names.get(dto.initiator_id) ?? call.initiator.phone;
    }
  }
  return dto;
}

function toCallDtoRaw(call: NonNullable<CallRow>) {
  return {
    id: call.id,
    kind: call.kind,
    media: call.media.toLowerCase(),
    conversation_id: call.conversationId,
    initiator_id: call.initiatorId,
    room_name: call.roomName,
    status: call.status.toLowerCase(),
    end_reason: call.endReason,
    drop_in: false,
    started_at: call.startedAt.toISOString(),
    answered_at: call.answeredAt?.toISOString() ?? null,
    ended_at: call.endedAt?.toISOString() ?? null,
    duration_seconds: durationSeconds(call),
    expires_at: call.expiresAt?.toISOString() ?? null,
    group_title:
      call.conversation?.type === "GROUP"
        ? call.conversation.title ?? "Group"
        : call.kind === "group"
          ? "Group call"
          : null,
    caller: {
      id: call.initiator.id,
      name: call.initiator.displayName || call.initiator.phone,
      avatar_url: call.initiator.avatarUrl,
    },
    participants: call.participants.map((p) => ({
      user_id: p.userId,
      status: p.status.toLowerCase(),
      joined_at: p.joinedAt?.toISOString() ?? null,
      left_at: p.leftAt?.toISOString() ?? null,
      ringing: p.status === "RINGING",
      delivered: p.ringingAt != null,
      silenced: false,
      user: {
        id: p.user.id,
        phone: p.user.phone,
        display_name: p.user.displayName,
        avatar_url: p.user.avatarUrl,
      },
    })),
  };
}

async function tokenFor(userId: string, call: NonNullable<CallRow>, displayName?: string | null) {
  const token = await mintLivekitToken({
    roomName: call.roomName,
    identity: userId,
    name: displayName ?? undefined,
  });
  return {
    call: toCallDto(call),
    token,
    livekit_url: livekitUrl(),
    invited: false,
  };
}

function notifyParticipants(
  call: NonNullable<CallRow>,
  type: string,
  exceptUserId?: string,
  extra?: Record<string, unknown>,
) {
  const payload = { ...toCallDto(call), ...extra };
  for (const p of call.participants) {
    if (exceptUserId && p.userId === exceptUserId) continue;
    realtimeHub.toUser(p.userId, { type, data: payload });
  }
}

/** Sends an event to some participants only (e.g. stop the ring for one member of a group call). */
function notifyUsers(
  call: NonNullable<CallRow>,
  userIds: string[],
  type: string,
  extra?: Record<string, unknown>,
) {
  const payload = { ...toCallDto(call), ...extra };
  for (const id of new Set(userIds)) realtimeHub.toUser(id, { type, data: payload });
}

/** Ends the call for everyone: whoever is still ringing missed it, whoever is in it has left. */
async function endCallForAll(
  callId: string,
  status: "ENDED" | "MISSED" | "REJECTED",
  endReason: string,
) {
  const now = new Date();
  await prisma.callParticipant.updateMany({
    where: { callId, status: "RINGING" },
    data: { status: "MISSED", leftAt: now },
  });
  await prisma.callParticipant.updateMany({
    where: { callId, status: "JOINED" },
    data: { status: "LEFT", leftAt: now },
  });
  await prisma.call.update({
    where: { id: callId },
    data: { status, endReason, endedAt: now },
  });
  const updated = await loadCall(callId);
  if (!updated) return null;
  notifyParticipants(updated, "call.ended", undefined, { end_reason: endReason });
  await postCallSystemMessage(updated);
  callBus.changed();
  return updated;
}

function countStatus(call: NonNullable<CallRow>, status: "RINGING" | "JOINED") {
  return call.participants.filter((p) => p.status === status).length;
}

/** Bolta/WhatsApp-style centered call notice in the chat timeline. */
function callNoticeText(call: NonNullable<CallRow>): string {
  const video = call.media === "VIDEO";
  const kind = video ? "Video call" : "Voice call";
  const reason = call.endReason ?? "";
  const dur = durationSeconds(call);

  if (call.answeredAt) {
    const m = Math.floor(dur / 60);
    const s = dur % 60;
    return `${kind} · ${m}:${s.toString().padStart(2, "0")}`;
  }
  if (reason === "rejected" || call.status === "REJECTED") {
    return `${kind} declined`;
  }
  if (reason === "cancelled") {
    return `${kind} cancelled`;
  }
  if (reason === "busy") {
    return `${kind} · busy`;
  }
  // timeout / missed / unanswered hangup
  return video ? "Missed video call" : "Missed voice call";
}

async function postCallSystemMessage(call: NonNullable<CallRow>) {
  const conversationId = call.conversationId;
  if (!conversationId) return;
  // Whoever answered or declined already knows about this call, so it isn't unread for them.
  const handledBy = call.participants
    .filter(
      (m) =>
        m.joinedAt ||
        m.status === "REJECTED" ||
        (call.endReason === "callee_hangup" && m.status === "LEFT"),
    )
    .map((m) => m.userId);
  const now = new Date();
  try {
    const notice = await prisma.message.create({
      data: {
        conversationId,
        senderId: call.initiatorId,
        type: "TEXT",
        text: callNoticeText(call),
        clientId: `call-notice-${call.id}`,
        payload: {
          system: true,
          kind: "call",
          call_id: call.id,
          media: call.media.toLowerCase(),
          end_reason: call.endReason,
          status: call.status.toLowerCase(),
          duration_seconds: durationSeconds(call),
          handled_by: handledBy,
        },
        status: "SENT",
        receipts: {
          create: handledBy
            .filter((userId) => userId !== call.initiatorId)
            .map((userId) => ({ userId, deliveredAt: now, readAt: now })),
        },
      },
      include: messageInclude,
    });
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { updatedAt: new Date() },
    });
    const dto = toMessageDto(notice);
    realtimeHub.toRoom(conversationId, { type: "message", data: dto });
    const peers = await prisma.conversationMember.findMany({
      where: { conversationId },
      select: { userId: true },
    });
    for (const peer of peers) {
      if (!realtimeHub.isInRoom(peer.userId, conversationId)) {
        realtimeHub.toUser(peer.userId, { type: "message", data: dto });
      }
    }
  } catch {
    // Unique clientId on retry — ignore.
  }
}

/**
 * Wave 52 — Silence unknown callers.
 * Skip ring when callee opted in and there is no shared conversation / prior DIRECT chat.
 */
async function shouldSilenceCallee(
  calleeId: string,
  callerId: string,
  conversationId: string | null,
): Promise<boolean> {
  if (conversationId) return false;
  const callee = await prisma.user.findUnique({
    where: { id: calleeId },
    select: { silenceUnknownCallers: true },
  });
  if (!callee?.silenceUnknownCallers) return false;
  const key = [callerId, calleeId].sort().join(":");
  const direct = await prisma.conversation.findUnique({ where: { directKey: key } });
  return !direct;
}

/** Shared LiveKit ring path used by POST /api/calls and scheduled-call start. */
export async function createAndRingCall(opts: {
  userId: string;
  conversationId: string | null;
  calleeIds: string[];
  media: "audio" | "video";
}): Promise<
  | { ok: true; result: Awaited<ReturnType<typeof tokenFor>> }
  | { ok: false; code: number; error: string }
> {
  if (!livekitConfigured()) {
    return { ok: false, code: 503, error: "livekit_not_configured" };
  }

  const calleeIds = [...new Set(opts.calleeIds)].filter((id) => id !== opts.userId);
  if (calleeIds.length === 0) {
    return { ok: false, code: 400, error: "no_callees" };
  }
  if (calleeIds.length > 8) {
    return { ok: false, code: 400, error: "too_many_callees" };
  }

  const blocks = await prisma.block.findMany({
    where: {
      OR: [
        { blockerId: opts.userId, blockedId: { in: calleeIds } },
        { blockerId: { in: calleeIds }, blockedId: opts.userId },
      ],
    },
  });
  if (blocks.length > 0) {
    return { ok: false, code: 403, error: "blocked" };
  }

  const me = await prisma.user.findUnique({ where: { id: opts.userId } });
  const roomName = `call_${randomUUID().replace(/-/g, "")}`;
  const media = opts.media === "video" ? "VIDEO" : "AUDIO";
  const expiresAt = new Date(Date.now() + RING_TTL_MS);

  const call = await prisma.call.create({
    data: {
      kind: calleeIds.length > 1 ? "group" : "direct",
      media,
      conversationId: opts.conversationId,
      initiatorId: opts.userId,
      roomName,
      status: "RINGING",
      expiresAt,
      participants: {
        create: [
          { userId: opts.userId, status: "JOINED", joinedAt: new Date() },
          ...calleeIds.map((id) => ({ userId: id, status: "RINGING" as const })),
        ],
      },
    },
  });

  const full = await loadCall(call.id);
  if (!full) {
    return { ok: false, code: 500, error: "create_failed" };
  }

  // Wave 52 — ring only callees who have not silenced unknown callers for this initiator.
  const ringTargets: string[] = [];
  for (const calleeId of calleeIds) {
    if (await shouldSilenceCallee(calleeId, opts.userId, opts.conversationId)) continue;
    ringTargets.push(calleeId);
  }

  const callerNameFor = await callerNamesFor(ringTargets, full.initiatorId);
  for (const calleeId of ringTargets) {
    realtimeHub.toUser(calleeId, {
      type: "call.incoming",
      data: toCallDto(full, { viewerId: calleeId, names: initiatorNameFor(callerNameFor, calleeId, full.initiatorId) }),
    });
  }
  if (ringTargets.length > 0) {
    void notifyIncomingCall({
      calleeIds: ringTargets,
      callId: full.id,
      media: full.media.toLowerCase(),
      callerName: full.initiator.phone || "Aivora",
      callerNameFor,
      conversationId: full.conversationId,
      initiatorId: full.initiatorId,
    }).catch(() => undefined);
  }

  setTimeout(() => {
    void (async () => {
      const current = await loadCall(call.id);
      if (!current) return;
      if (current.status === "RINGING") {
        await endCallForAll(call.id, "MISSED", "timeout");
        return;
      }
      if (current.status !== "ACTIVE") return;
      // Group call already running: whoever is still ringing missed it; stop their ring only.
      const stillRinging = current.participants
        .filter((p) => p.status === "RINGING")
        .map((p) => p.userId);
      if (stillRinging.length === 0) return;
      await prisma.callParticipant.updateMany({
        where: { callId: call.id, status: "RINGING" },
        data: { status: "MISSED", leftAt: new Date() },
      });
      const after = await loadCall(call.id);
      if (!after) return;
      if (countStatus(after, "JOINED") <= 1) {
        await endCallForAll(call.id, "ENDED", "timeout");
        return;
      }
      notifyUsers(after, stillRinging, "call.ended", { end_reason: "timeout" });
      callBus.changed();
    })();
  }, RING_TTL_MS);

  const result = await tokenFor(opts.userId, full, me?.displayName);
  callBus.changed();
  return { ok: true, result };
}

export async function callRoutes(app: FastifyInstance) {
  app.post("/api/calls", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const parsed = z
      .object({
        conversation_id: z.string().min(1).optional(),
        media: z.enum(["audio", "video"]).default("audio"),
        user_ids: z.array(z.string().min(1)).max(8).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_body" });
    }

    let conversationId = parsed.data.conversation_id ?? null;
    let calleeIds: string[] = [];

    if (conversationId) {
      const membership = await prisma.conversationMember.findUnique({
        where: { conversationId_userId: { conversationId, userId } },
      });
      if (!membership) {
        return reply.code(403).send({ error: "not_member" });
      }
      const members = await prisma.conversationMember.findMany({
        where: { conversationId },
        select: { userId: true },
      });
      calleeIds = members.map((m) => m.userId).filter((id) => id !== userId);
    } else if (parsed.data.user_ids?.length) {
      calleeIds = [...new Set(parsed.data.user_ids)].filter((id) => id !== userId);
    } else {
      return reply.code(400).send({ error: "conversation_or_users_required" });
    }

    const started = await createAndRingCall({
      userId,
      conversationId,
      calleeIds,
      media: parsed.data.media,
    });
    if (!started.ok) {
      return reply.code(started.code).send({ error: started.error });
    }
    return reply.code(201).send(started.result);
  });

  app.get("/api/calls/history", { preHandler: requireUser }, async (req) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const q = req.query as { limit?: string };
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50) || 50));

    const rows = await prisma.call.findMany({
      where: { participants: { some: { userId } } },
      orderBy: { startedAt: "desc" },
      take: limit,
      include: {
        initiator: { select: { id: true, phone: true, displayName: true, avatarUrl: true } },
        participants: {
          include: {
            user: { select: { id: true, phone: true, displayName: true, avatarUrl: true } },
          },
        },
        conversation: { select: { id: true, type: true, title: true } },
      },
    });

    const names = await contactNameMap(userId);
    return {
      items: rows.map((call) => {
        const dto = toCallDto(call, { viewerId: userId, names });
        const peer = call.participants.find((p) => p.userId !== userId)?.user;
        const peerName =
          call.conversation?.type === "GROUP"
            ? call.conversation.title || "Group"
            : (peer ? names.get(peer.id) ?? peer.phone : undefined) || dto.caller?.name || "Unknown";
        const outgoing = call.initiatorId === userId;
        const missed =
          !outgoing &&
          (call.status === "MISSED" ||
            call.status === "REJECTED" ||
            call.participants.some(
              (p) =>
                p.userId === userId &&
                (p.status === "MISSED" ||
                  p.status === "REJECTED" ||
                  // Never joined a call that is over (covers rows left "ringing" by older servers).
                  (!p.joinedAt && call.status !== "RINGING" && call.status !== "ACTIVE")),
            ));
        const direction = outgoing ? "outgoing" : missed ? "missed" : "incoming";
        return {
          ...dto,
          peer_name: peerName,
          peer_user_id: peer?.id ?? null,
          peer_avatar_url: peer?.avatarUrl ?? null,
          direction,
          missed,
          video: call.media === "VIDEO",
        };
      }),
    };
  });

  app.get("/api/calls/:id", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const call = await loadCall(id);
    if (!call) return reply.code(404).send({ error: "not_found" });
    if (!call.participants.some((p) => p.userId === userId)) {
      return reply.code(403).send({ error: "forbidden" });
    }
    return toCallDto(call);
  });

  // Add people to a call that is already running (WhatsApp "Add participant").
  app.post("/api/calls/:id/invite", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const parsed = z
      .object({ user_ids: z.array(z.string().min(1)).min(1).max(8) })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body" });

    const call = await loadCall(id);
    if (!call) return reply.code(404).send({ error: "not_found" });
    const mine = call.participants.find((p) => p.userId === userId);
    if (!mine || mine.status !== "JOINED") return reply.code(403).send({ error: "forbidden" });
    if (!["RINGING", "ACTIVE"].includes(call.status)) {
      return reply.code(409).send({ error: "call_not_active" });
    }

    const ids = [...new Set(parsed.data.user_ids)].filter((u) => u !== userId);
    const blocks = await prisma.block.findMany({
      where: {
        OR: [
          { blockerId: userId, blockedId: { in: ids } },
          { blockerId: { in: ids }, blockedId: userId },
        ],
      },
    });
    const blockedIds = new Set(blocks.flatMap((b) => [b.blockerId, b.blockedId]));
    const targets = ids.filter((u) => {
      if (blockedIds.has(u)) return false;
      const existing = call.participants.find((p) => p.userId === u);
      return !existing || !["JOINED", "RINGING"].includes(existing.status);
    });
    const active = call.participants.filter((p) => ["JOINED", "RINGING"].includes(p.status)).length;
    if (targets.length === 0) return reply.code(400).send({ error: "no_valid_users" });
    if (active + targets.length > 9) return reply.code(400).send({ error: "too_many_participants" });

    for (const u of targets) {
      await prisma.callParticipant.upsert({
        where: { callId_userId: { callId: id, userId: u } },
        create: { callId: id, userId: u, status: "RINGING" },
        update: { status: "RINGING", joinedAt: null, leftAt: null, ringingAt: null },
      });
    }
    await prisma.call.update({
      where: { id },
      data: { kind: "group", expiresAt: new Date(Date.now() + RING_TTL_MS) },
    });
    const after = await loadCall(id);
    if (!after) return reply.code(500).send({ error: "invite_failed" });

    const callerNameFor = await callerNamesFor(targets, after.initiatorId);
    for (const u of targets) {
      realtimeHub.toUser(u, {
        type: "call.incoming",
        data: toCallDto(after, { viewerId: u, names: initiatorNameFor(callerNameFor, u, after.initiatorId) }),
      });
    }
    void notifyIncomingCall({
      calleeIds: targets,
      callId: after.id,
      media: after.media.toLowerCase(),
      callerName: after.initiator.phone || "Aivora",
      callerNameFor,
      conversationId: after.conversationId,
      initiatorId: after.initiatorId,
    }).catch(() => undefined);
    // Everyone already in the call sees the new people as "Calling".
    notifyUsers(
      after,
      after.participants.filter((p) => !targets.includes(p.userId)).map((p) => p.userId),
      "call.updated",
    );
    setTimeout(() => {
      void (async () => {
        await prisma.callParticipant.updateMany({
          where: { callId: id, userId: { in: targets }, status: "RINGING" },
          data: { status: "MISSED", leftAt: new Date() },
        });
        callBus.changed();
      })();
    }, RING_TTL_MS);
    callBus.changed();
    return reply.code(200).send(toCallDto(after));
  });

  app.post("/api/calls/:id/:action", { preHandler: requireUser }, async (req, reply) => {
    if (!livekitConfigured()) {
      return reply.code(503).send({ error: "livekit_not_configured" });
    }
    const userId = (req as typeof req & { userId: string }).userId;
    const { id, action } = req.params as { id: string; action: string };
    const act = action.trim().toLowerCase();
    if (!["answer", "reject", "end", "leave", "ringing"].includes(act)) {
      return reply.code(400).send({ error: "invalid_action" });
    }

    const call = await loadCall(id);
    if (!call) return reply.code(404).send({ error: "not_found" });
    const mine = call.participants.find((p) => p.userId === userId);
    if (!mine) return reply.code(403).send({ error: "forbidden" });

    if (act === "ringing") {
      // The callee's phone got the call: the caller's screen moves from "Calling" to "Ringing".
      if (mine.status !== "RINGING" || !["RINGING", "ACTIVE"].includes(call.status)) {
        return { call: toCallDto(call), token: null, livekit_url: null, invited: false };
      }
      if (!mine.ringingAt) {
        await prisma.callParticipant.update({
          where: { callId_userId: { callId: id, userId } },
          data: { ringingAt: new Date() },
        });
      }
      const after = (await loadCall(id)) ?? call;
      const others = after.participants.filter((p) => p.userId !== userId).map((p) => p.userId);
      notifyUsers(after, others, "call.ringing", { ringing_user_id: userId });
      return { call: toCallDto(after), token: null, livekit_url: null, invited: false };
    }

    if (act === "answer") {
      // A group call that is already running can still be joined by a member who is not in it.
      const lateGroupJoin =
        call.kind === "group" && call.status === "ACTIVE" && mine.status !== "JOINED";
      if (call.status !== "RINGING" && !lateGroupJoin) {
        return reply.code(409).send({ error: "not_ringing" });
      }
      if (call.status === "RINGING" && call.expiresAt && call.expiresAt.getTime() < Date.now()) {
        await endCallForAll(id, "MISSED", "timeout");
        return reply.code(410).send({ error: "expired" });
      }
      await prisma.call.update({
        where: { id },
        data: { status: "ACTIVE", answeredAt: call.answeredAt ?? new Date() },
      });
      await prisma.callParticipant.update({
        where: { callId_userId: { callId: id, userId } },
        data: { status: "JOINED", joinedAt: new Date() },
      });
      const updated = await loadCall(id);
      if (!updated) return reply.code(500).send({ error: "update_failed" });
      notifyParticipants(updated, "call.answered", userId);
      callBus.changed();
      const me = await prisma.user.findUnique({ where: { id: userId } });
      return tokenFor(userId, updated, me?.displayName);
    }

    if (act === "reject") {
      if (call.kind === "group") {
        if (mine.status !== "RINGING" || !["RINGING", "ACTIVE"].includes(call.status)) {
          return reply.code(409).send({ error: "not_ringing" });
        }
        // One member declining a group call only drops them out of it.
        await prisma.callParticipant.update({
          where: { callId_userId: { callId: id, userId } },
          data: { status: "REJECTED", leftAt: new Date() },
        });
        const after = await loadCall(id);
        if (!after) return reply.code(500).send({ error: "update_failed" });
        if (countStatus(after, "RINGING") === 0 && countStatus(after, "JOINED") <= 1) {
          const ended = await endCallForAll(
            id,
            call.status === "RINGING" ? "REJECTED" : "ENDED",
            "rejected",
          );
          return { call: toCallDto(ended ?? after), token: null, livekit_url: null, invited: false };
        }
        // Stop the ring on the decliner's other devices; the call goes on for everyone else.
        notifyUsers(after, [userId], "call.ended", { end_reason: "rejected" });
        callBus.changed();
        return { call: toCallDto(after), token: null, livekit_url: null, invited: false };
      }
      if (call.status !== "RINGING") {
        return reply.code(409).send({ error: "not_ringing" });
      }
      // 1:1 decline always ends the call for everyone.
      await prisma.callParticipant.update({
        where: { callId_userId: { callId: id, userId } },
        data: { status: "REJECTED", leftAt: new Date() },
      });
      await prisma.callParticipant.updateMany({
        where: { callId: id, status: "RINGING" },
        data: { status: "MISSED", leftAt: new Date() },
      });
      await prisma.call.update({
        where: { id },
        data: { status: "REJECTED", endReason: "rejected", endedAt: new Date() },
      });
      const updated = await loadCall(id);
      if (!updated) return reply.code(500).send({ error: "update_failed" });
      // Tear down every participant UI (caller ringing + any other devices).
      notifyParticipants(updated, "call.rejected", undefined, { end_reason: "rejected" });
      notifyParticipants(updated, "call.ended", undefined, { end_reason: "rejected" });
      await postCallSystemMessage(updated);
      callBus.changed();
      return { call: toCallDto(updated), token: null, livekit_url: null, invited: false };
    }

    // end | leave (hang up / cancel while ringing)
    if (["ENDED", "REJECTED", "MISSED"].includes(call.status)) {
      return { call: toCallDto(call), token: null, livekit_url: null, invited: false };
    }
    const wasRinging = call.status === "RINGING";
    const endReason = wasRinging
      ? userId === call.initiatorId
        ? "cancelled"
        : "callee_hangup"
      : userId === call.initiatorId
        ? "caller_hangup"
        : "callee_hangup";
    await prisma.callParticipant.update({
      where: { callId_userId: { callId: id, userId } },
      data: {
        status: call.kind === "group" && mine.status === "RINGING" ? "REJECTED" : "LEFT",
        leftAt: new Date(),
      },
    });
    if (call.kind === "group") {
      const after = await loadCall(id);
      if (!after) return reply.code(500).send({ error: "update_failed" });
      const joined = countStatus(after, "JOINED");
      const ringing = countStatus(after, "RINGING");
      // Keep a group call going while two people are in it, or one is waiting on others to answer
      // (unless the caller cancels before anyone answered).
      const callerCancelled = wasRinging && userId === call.initiatorId;
      if (!callerCancelled && (joined >= 2 || (joined >= 1 && ringing >= 1))) {
        notifyUsers(after, [userId], "call.ended", { end_reason: endReason });
        callBus.changed();
        return { call: toCallDto(after), token: null, livekit_url: null, invited: false };
      }
    }
    const updated = await endCallForAll(id, wasRinging ? "MISSED" : "ENDED", endReason);
    if (!updated) return reply.code(500).send({ error: "update_failed" });
    return { call: toCallDto(updated), token: null, livekit_url: null, invited: false };
  });
}

/** Admin moderation: tear down a ringing/active call for every participant. */
export async function forceEndCallByAdmin(callId: string): Promise<
  | { ok: true; call: ReturnType<typeof toCallDto> }
  | { ok: false; code: number; error: string }
> {
  const call = await loadCall(callId);
  if (!call) return { ok: false, code: 404, error: "not_found" };
  if (["ENDED", "REJECTED", "MISSED"].includes(call.status)) {
    return { ok: true, call: toCallDto(call) };
  }
  const wasRinging = call.status === "RINGING";
  await prisma.callParticipant.updateMany({
    where: { callId, status: { in: ["RINGING", "JOINED"] } },
    data: { status: "LEFT", leftAt: new Date() },
  });
  await prisma.call.update({
    where: { id: callId },
    data: {
      status: wasRinging ? "MISSED" : "ENDED",
      endReason: "admin_force_end",
      endedAt: new Date(),
    },
  });
  const updated = await loadCall(callId);
  if (!updated) return { ok: false, code: 500, error: "update_failed" };
  notifyParticipants(updated, "call.ended", undefined, {
    end_reason: "admin_force_end",
  });
  await postCallSystemMessage(updated);
  callBus.changed();
  return { ok: true, call: toCallDto(updated) };
}

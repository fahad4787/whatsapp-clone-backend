import type { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db.js";
import { contactNameMap } from "../contacts.js";
import { isBlockedEitherWay, notSuppressedFor } from "../blocks.js";
import { firstUrlInText, unfurlUrl } from "../linkPreview.js";
import { messageTypeFromMime, previewForType } from "../mediaTypes.js";
import {
  buildContactPayload,
  buildEventPayload,
  buildLocationPayload,
  buildPollPayload,
  messageInclude,
  previewForRichType,
  toMessageDto,
} from "../messages.js";
import { allowReadReceipts } from "../privacy.js";
import { requireUser } from "../plugins/auth.js";
import { canViewerSeeStatus } from "../statusPrivacy.js";
import { realtimeHub } from "../realtime/hub.js";
import { notifyNewMessage } from "../push/fcm.js";
import type { MessageType } from "@prisma/client";

async function assertMember(conversationId: string, userId: string) {
  return prisma.conversationMember.findUnique({
    where: {
      conversationId_userId: { conversationId, userId },
    },
  });
}

async function loadMessageDto(id: string, viewerId: string) {
  const msg = await prisma.message.findUnique({
    where: { id },
    include: messageInclude,
  });
  if (!msg) return null;
  return toMessageDto(msg, viewerId);
}

function broadcastMessage(conversationId: string, dto: ReturnType<typeof toMessageDto>, exceptUserId?: string) {
  realtimeHub.toRoom(conversationId, { type: "message", data: dto });
  void prisma.conversationMember
    .findMany({
      where: {
        conversationId,
        ...(exceptUserId ? { userId: { not: exceptUserId } } : {}),
      },
      select: { userId: true },
    })
    .then((peers) => {
      for (const peer of peers) {
        if (!realtimeHub.isInRoom(peer.userId, conversationId)) {
          realtimeHub.toUser(peer.userId, { type: "message", data: dto });
        }
      }
    });
}

const EDIT_WINDOW_MS = 15 * 60 * 1000;

/** Dual-write per-user receipts alongside Message.status. Reading implies delivered. */
async function recordReceipts(
  userId: string,
  messageIds: string[],
  kind: "delivered" | "read",
) {
  if (messageIds.length === 0) return;
  const now = new Date();
  await prisma.messageReceipt.createMany({
    data: messageIds.map((messageId) => ({
      messageId,
      userId,
      deliveredAt: now,
      readAt: kind === "read" ? now : null,
    })),
    skipDuplicates: true,
  });
  await prisma.messageReceipt.updateMany({
    where: { messageId: { in: messageIds }, userId, deliveredAt: null },
    data: { deliveredAt: now },
  });
  if (kind === "read") {
    await prisma.messageReceipt.updateMany({
      where: { messageId: { in: messageIds }, userId, readAt: null },
      data: { readAt: now },
    });
  }
}

async function emitReceipt(
  conversationId: string,
  status: "delivered" | "read",
  messageIds: string[],
) {
  if (messageIds.length === 0) return;
  const frame = {
    type: "receipt" as const,
    data: {
      conversation_id: conversationId,
      message_ids: messageIds,
      message_id: messageIds[0] ?? null,
      status,
    },
  };
  realtimeHub.toRoom(conversationId, frame);
  // Senders who left the room (e.g. on home) still need tick updates.
  const msgs = await prisma.message.findMany({
    where: { id: { in: messageIds } },
    select: { senderId: true },
  });
  const senderIds = [...new Set(msgs.map((m) => m.senderId))];
  for (const senderId of senderIds) {
    if (!realtimeHub.isInRoom(senderId, conversationId)) {
      realtimeHub.toUser(senderId, frame);
    }
  }
}

export async function messageRoutes(app: FastifyInstance) {
  app.get("/api/conversations/:id/messages", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const q = req.query as { limit?: string; before?: string; q?: string };
    const search = q.q?.trim();
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50) || 50));

    const member = await assertMember(id, userId);
    if (!member) {
      return reply.code(404).send({ error: "not_found" });
    }

    // Latest page by default; `before` (ISO createdAt) loads older. Always return asc for UI.
    const createdAtFilter: { gt?: Date; lt?: Date } = {};
    if (member.clearedAt) createdAtFilter.gt = member.clearedAt;
    if (q.before) createdAtFilter.lt = new Date(q.before);

    const rowsRaw = await prisma.message.findMany({
      where: {
        conversationId: id,
        ...notSuppressedFor(userId),
        hides: { none: { userId } },
        deletedForEveryoneAt: search ? null : undefined,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        ...(Object.keys(createdAtFilter).length ? { createdAt: createdAtFilter } : {}),
        ...(search
          ? { text: { contains: search, mode: "insensitive" as const } }
          : {}),
      },
      orderBy: { createdAt: "desc" },
      take: limit,
      include: messageInclude,
    });
    const rows = search ? rowsRaw : rowsRaw.slice().reverse();

    const convMeta = await prisma.conversation.findUnique({
      where: { id },
      include: { members: { select: { userId: true } } },
    });
    const peerId = convMeta?.members.find((m) => m.userId !== userId)?.userId;
    const blocked =
      convMeta?.type === "DIRECT" && peerId
        ? await isBlockedEitherWay(userId, peerId)
        : false;

    // Blocked chats never advance ticks (WhatsApp single-tick behavior).
    if (!blocked) {
      const toDeliver = await prisma.message.findMany({
        where: {
          conversationId: id,
          ...notSuppressedFor(userId),
          senderId: { not: userId },
          status: "SENT",
          deletedForEveryoneAt: null,
        },
        select: { id: true },
      });
      // Per-user receipts also cover group messages already past SENT.
      const toReceipt = await prisma.message.findMany({
        where: {
          conversationId: id,
          ...notSuppressedFor(userId),
          senderId: { not: userId },
          deletedForEveryoneAt: null,
          receipts: { none: { userId, deliveredAt: { not: null } } },
        },
        select: { id: true },
      });
      await recordReceipts(userId, toReceipt.map((m) => m.id), "delivered");
      if (toDeliver.length > 0) {
        await prisma.message.updateMany({
          where: { id: { in: toDeliver.map((m) => m.id) } },
          data: { status: "DELIVERED" },
        });
        void emitReceipt(
          id,
          "delivered",
          toDeliver.map((m) => m.id),
        );
      }
    }

    return { items: rows.map((m) => toMessageDto(m, userId)) };
  });

  app.post("/api/conversations/:id/messages", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const attachmentSchema = z
      .object({
        key: z.string().min(1).max(200),
        url: z.string().url().max(2000),
        mime: z.string().min(3).max(100).optional(),
        size: z.number().int().nonnegative().optional(),
        name: z.string().max(200).optional(),
        width: z.number().int().nonnegative().optional(),
        height: z.number().int().nonnegative().optional(),
        duration: z.number().int().nonnegative().optional(),
        thumbnail_url: z.string().url().max(2000).optional(),
        thumbnail_key: z.string().max(200).optional(),
      })
      .optional();

    const parsed = z
      .object({
        text: z.string().trim().max(4000).optional(),
        client_id: z.string().min(1).max(80).optional(),
        as_document: z.boolean().optional(),
        view_once: z.boolean().optional(),
        attachment: attachmentSchema,
        reply_to_status: z.string().min(1).optional().nullable(),
        reply_to: z
          .object({ id: z.string().min(1) })
          .optional()
          .nullable(),
        contact: z
          .object({
            name: z.string().trim().min(1).max(80),
            phones: z.array(z.string().min(1).max(40)).default([]),
            user_id: z.string().min(1).optional().nullable(),
          })
          .optional(),
        location: z
          .object({
            lat: z.number().min(-90).max(90),
            lng: z.number().min(-180).max(180),
            address: z.string().trim().max(200).optional().nullable(),
            name: z.string().trim().max(120).optional().nullable(),
            live: z.boolean().optional(),
            accuracy: z.number().min(0).max(5000).optional().nullable(),
            duration_seconds: z.number().int().min(60).max(8 * 3600).optional(),
          })
          .optional(),
        poll: z
          .object({
            question: z.string().trim().min(1).max(200),
            options: z.array(z.string().trim().min(1).max(80)).min(2).max(12),
            multiple: z.boolean().optional(),
          })
          .optional(),
        event: z
          .object({
            title: z.string().trim().min(1).max(120),
            description: z.string().trim().max(1000).optional().nullable(),
            location: z.string().trim().max(200).optional().nullable(),
            starts_at: z.string().min(1),
            ends_at: z.string().optional().nullable(),
            timezone: z.string().max(64).optional().nullable(),
            with_call: z.boolean().optional(),
          })
          .optional(),
      })
      .refine(
        (b) =>
          (b.text && b.text.length > 0) ||
          b.attachment ||
          b.contact ||
          b.location ||
          b.poll ||
          b.event,
        { message: "message_required" },
      )
      .safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_body" });
    }

    const member = await assertMember(id, userId);
    if (!member) {
      return reply.code(404).send({ error: "not_found" });
    }

    const conv = await prisma.conversation.findUnique({
      where: { id },
      include: { members: { select: { userId: true, role: true } } },
    });
    if (conv?.type === "GROUP" && conv.onlyAdminsCanSend && member.role !== "ADMIN") {
      return reply.code(403).send({ error: "admins_only" });
    }
    // Blocked either way: WhatsApp-style — the message is kept for the sender (one tick) but is
    // never delivered, notified, or shown to the other side, even after an unblock.
    let suppressed = false;
    if (conv?.type === "DIRECT") {
      const blockPeerId = conv.members.find((m) => m.userId !== userId)?.userId;
      if (blockPeerId && (await isBlockedEitherWay(userId, blockPeerId))) {
        suppressed = true;
      }
    }

    if (parsed.data.client_id) {
      const existing = await prisma.message.findUnique({
        where: {
          conversationId_clientId: {
            conversationId: id,
            clientId: parsed.data.client_id,
          },
        },
        include: messageInclude,
      });
      if (existing) {
        return toMessageDto(existing, userId);
      }
    }

    let replyToId: string | undefined;
    if (parsed.data.reply_to?.id) {
      const parent = await prisma.message.findFirst({
        where: { id: parsed.data.reply_to.id, conversationId: id },
      });
      if (!parent) {
        return reply.code(400).send({ error: "invalid_reply_to" });
      }
      replyToId = parent.id;
    }

    // Reply to / like of a status: keep a snapshot so the chat can show the status above the message.
    let statusReply: Prisma.InputJsonValue | undefined;
    if (parsed.data.reply_to_status) {
      const st = await prisma.status.findUnique({ where: { id: parsed.data.reply_to_status } });
      if (st && st.expiresAt.getTime() > Date.now() && st.userId !== userId) {
        const ok = await canViewerSeeStatus({
          authorId: st.userId,
          viewerId: userId,
          audience: st.audience,
          audienceIds: st.audienceIds,
        });
        if (ok) {
          const sa = (st.attachment ?? {}) as Record<string, unknown>;
          statusReply = {
            id: st.id,
            author_id: st.userId,
            kind: st.kind,
            text: st.text ?? null,
            background: st.background ?? null,
            url: (sa.thumbnail_url as string | undefined) ?? (st.kind === "image" ? (sa.url as string | undefined) : undefined) ?? null,
          };
        }
      }
    }

    const att = parsed.data.attachment;
    let msgType: MessageType = att ? messageTypeFromMime(att.mime) : "TEXT";
    // "Send as document": keep photos/videos as plain files (no media bubble).
    if (att && parsed.data.as_document) msgType = "FILE";
    let payload: Prisma.InputJsonValue | undefined;
    let text = parsed.data.text?.trim() || null;

    if (parsed.data.contact) {
      msgType = "CONTACT";
      payload = buildContactPayload(parsed.data.contact);
      text = previewForRichType("CONTACT", payload);
    } else if (parsed.data.location) {
      msgType = "LOCATION";
      payload = buildLocationPayload(parsed.data.location);
      text = previewForRichType("LOCATION", payload);
    } else if (parsed.data.poll) {
      msgType = "POLL";
      payload = buildPollPayload(parsed.data.poll);
      text = previewForRichType("POLL", payload);
    } else if (parsed.data.event) {
      msgType = "EVENT";
      payload = buildEventPayload(parsed.data.event);
      text = previewForRichType("EVENT", payload);
    } else if (att) {
      text = text || previewForType(msgType, att.name);
    }

    const viewOnce = Boolean(parsed.data.view_once);
    if (viewOnce && !(att && (msgType === "IMAGE" || msgType === "VIDEO"))) {
      return reply.code(400).send({ error: "view_once_requires_image" });
    }

    let preview: Prisma.InputJsonValue | undefined;
    if (msgType === "TEXT" && text) {
      const senderPrefs = await prisma.user.findUnique({
        where: { id: userId },
        select: { disableLinkPreviews: true },
      });
      if (!senderPrefs?.disableLinkPreviews) {
        const url = firstUrlInText(text);
        if (url) {
          const card = await unfurlUrl(url);
          if (card) preview = card;
        }
      }
    }

    if (statusReply && msgType === "TEXT") {
      payload = { status_reply: statusReply };
    }

    const ttl = conv?.disappearingSeconds ?? 0;
    const expiresAt =
      ttl > 0 ? new Date(Date.now() + ttl * 1000) : undefined;

    const created = await prisma.message.create({
      data: {
        conversationId: id,
        senderId: userId,
        type: msgType,
        text,
        attachment: att ?? undefined,
        payload,
        preview,
        clientId: parsed.data.client_id,
        status: "SENT",
        replyToId,
        expiresAt,
        viewOnce,
        suppressed,
      },
    });

    if (suppressed) {
      const sentDto = await loadMessageDto(created.id, userId);
      if (!sentDto) return reply.code(500).send({ error: "create_failed" });
      realtimeHub.toUser(userId, { type: "message", data: sentDto });
      return reply.code(201).send(sentDto);
    }

    await prisma.conversation.update({
      where: { id },
      data: { updatedAt: new Date() },
    });

    // If any peer is connected, mark delivered immediately.
    const peers = await prisma.conversationMember.findMany({
      where: { conversationId: id, userId: { not: userId } },
      select: { userId: true },
    });
    const onlinePeers = peers.filter((p) => realtimeHub.isOnline(p.userId));
    const anyPeerOnline = onlinePeers.length > 0;
    if (anyPeerOnline) {
      await prisma.message.update({
        where: { id: created.id },
        data: { status: "DELIVERED" },
      });
      for (const peer of onlinePeers) {
        await recordReceipts(peer.userId, [created.id], "delivered");
      }
    }

    const dto = await loadMessageDto(created.id, userId);
    if (!dto) {
      return reply.code(500).send({ error: "create_failed" });
    }
    // Sender is in room when composing — notify room + offline peers.
    realtimeHub.toRoom(id, { type: "message", data: dto });
    for (const peer of peers) {
      if (!realtimeHub.isInRoom(peer.userId, id)) {
        realtimeHub.toUser(peer.userId, { type: "message", data: dto });
      }
    }

    if (anyPeerOnline) {
      void emitReceipt(id, "delivered", [created.id]);
    }

    const pushPreview =
      created.type === "TEXT" || created.type === "IMAGE" || created.type === "AUDIO" ||
      created.type === "FILE" || created.type === "VIDEO"
        ? previewForType(created.type, att?.name)
        : (created.text ?? previewForRichType(created.type, payload));
    void notifyNewMessage({
      conversationId: id,
      senderId: userId,
      preview: created.type === "TEXT" ? (created.text ?? pushPreview) : pushPreview,
      messageId: created.id,
    }).catch((err) => {
      req.log.warn({ err }, "push notify failed");
    });

    return reply.code(201).send(dto);
  });

  /** Shared media gallery for a conversation (images / videos / docs / audio). */
  app.get("/api/conversations/:id/media", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const q = req.query as { type?: string; limit?: string };
    const member = await assertMember(id, userId);
    if (!member) {
      return reply.code(404).send({ error: "not_found" });
    }

    const typeFilter = (q.type ?? "all").toLowerCase();
    const types =
      typeFilter === "images"
        ? (["IMAGE"] as const)
        : typeFilter === "videos"
          ? (["VIDEO"] as const)
          : typeFilter === "docs" || typeFilter === "documents"
            ? (["FILE"] as const)
            : typeFilter === "audio" || typeFilter === "voice"
              ? (["AUDIO"] as const)
              : (["IMAGE", "VIDEO", "FILE", "AUDIO"] as const);

    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 60) || 60));
    const rows = await prisma.message.findMany({
      where: {
        conversationId: id,
        ...notSuppressedFor(userId),
        type: { in: [...types] },
        deletedForEveryoneAt: null,
        attachment: { not: Prisma.DbNull },
        viewOnce: false,
        hides: { none: { userId } },
        ...(member.clearedAt ? { createdAt: { gt: member.clearedAt } } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: limit,
      include: messageInclude,
    });

    return {
      items: rows.map((m) => toMessageDto(m, userId)),
    };
  });

  app.get("/api/conversations/:id/media/counts", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const member = await assertMember(id, userId);
    if (!member) {
      return reply.code(404).send({ error: "not_found" });
    }
    const base = {
      conversationId: id,
      ...notSuppressedFor(userId),
      deletedForEveryoneAt: null,
      attachment: { not: Prisma.DbNull },
      viewOnce: false,
      hides: { none: { userId } },
      ...(member.clearedAt ? { createdAt: { gt: member.clearedAt } } : {}),
    };
    const [images, videos, docs, audio] = await Promise.all([
      prisma.message.count({ where: { ...base, type: "IMAGE" } }),
      prisma.message.count({ where: { ...base, type: "VIDEO" } }),
      prisma.message.count({ where: { ...base, type: "FILE" } }),
      prisma.message.count({ where: { ...base, type: "AUDIO" } }),
    ]);
    return { images, videos, docs, audio, total: images + videos + docs + audio };
  });

  app.post("/api/conversations/:id/read", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const member = await assertMember(id, userId);
    if (!member) {
      return reply.code(404).send({ error: "not_found" });
    }

    const convMeta = await prisma.conversation.findUnique({
      where: { id },
      include: { members: { select: { userId: true } } },
    });
    const peerId = convMeta?.members.find((m) => m.userId !== userId)?.userId;
    if (
      convMeta?.type === "DIRECT" &&
      peerId &&
      (await isBlockedEitherWay(userId, peerId))
    ) {
      return { ok: true, updated: 0 };
    }

    const toRead = await prisma.message.findMany({
      where: {
        conversationId: id,
        ...notSuppressedFor(userId),
        senderId: { not: userId },
        status: { in: ["SENT", "DELIVERED"] },
        deletedForEveryoneAt: null,
      },
      select: { id: true },
    });
    const toReceipt = await prisma.message.findMany({
      where: {
        conversationId: id,
        ...notSuppressedFor(userId),
        senderId: { not: userId },
        deletedForEveryoneAt: null,
        receipts: { none: { userId, readAt: { not: null } } },
      },
      select: { id: true },
    });
    await recordReceipts(userId, toReceipt.map((m) => m.id), "read");
    const rrOk = await allowReadReceipts(userId, peerId);
    if (rrOk && toRead.length > 0) {
      await prisma.message.updateMany({
        where: { id: { in: toRead.map((m) => m.id) } },
        data: { status: "READ" },
      });
      void emitReceipt(
        id,
        "read",
        toRead.map((m) => m.id),
      );
    }

    // 200 + JSON so Android Retrofit (ResponseBody) does not fail on empty 204.
    return { ok: true, updated: rrOk ? toRead.length : 0 };
  });

  app.post("/api/messages/delivered", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const parsed = z
      .object({
        message_ids: z.array(z.string().min(1)).min(1).max(100),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_body" });
    }

    const messages = await prisma.message.findMany({
      where: {
        id: { in: parsed.data.message_ids },
        ...notSuppressedFor(userId),
        senderId: { not: userId },
        deletedForEveryoneAt: null,
      },
    });
    if (messages.length === 0) {
      return { updated: 0 };
    }

    // Only mark if caller is a member of that conversation.
    const allowed: string[] = [];
    const memberIds: string[] = [];
    const byConv = new Map<string, string[]>();
    for (const m of messages) {
      const mem = await assertMember(m.conversationId, userId);
      if (!mem) continue;
      memberIds.push(m.id);
      if (m.status !== "SENT") continue;
      allowed.push(m.id);
      const list = byConv.get(m.conversationId) ?? [];
      list.push(m.id);
      byConv.set(m.conversationId, list);
    }
    await recordReceipts(userId, memberIds, "delivered");
    if (allowed.length === 0) {
      return { updated: 0 };
    }

    await prisma.message.updateMany({
      where: { id: { in: allowed } },
      data: { status: "DELIVERED" },
    });
    for (const [conversationId, ids] of byConv) {
      void emitReceipt(conversationId, "delivered", ids);
    }
    return { updated: allowed.length };
  });

  app.delete("/api/messages/:id", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const q = req.query as { for?: string };
    const scope = (q.for ?? "me").toLowerCase();

    const msg = await prisma.message.findUnique({ where: { id } });
    if (!msg) {
      return reply.code(404).send({ error: "not_found" });
    }
    const member = await assertMember(msg.conversationId, userId);
    if (!member) {
      return reply.code(404).send({ error: "not_found" });
    }

    if (scope === "everyone") {
      if (msg.senderId !== userId) {
        return reply.code(403).send({ error: "forbidden" });
      }
      await prisma.message.update({
        where: { id },
        data: {
          deletedForEveryoneAt: new Date(),
          text: null,
          attachment: Prisma.DbNull,
        },
      });
      const dto = await loadMessageDto(id, userId);
      if (!dto) {
        return reply.code(404).send({ error: "not_found" });
      }
      realtimeHub.toRoom(msg.conversationId, { type: "message_deleted", data: dto });
      realtimeHub.toRoom(msg.conversationId, { type: "message", data: dto });
      return dto;
    }

    await prisma.messageHide.upsert({
      where: { messageId_userId: { messageId: id, userId } },
      create: { messageId: id, userId },
      update: {},
    });
    return { ok: true };
  });

  app.post("/api/conversations/:id/clear", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const member = await assertMember(id, userId);
    if (!member) {
      return reply.code(404).send({ error: "not_found" });
    }

    await prisma.conversationMember.update({
      where: { conversationId_userId: { conversationId: id, userId } },
      data: { clearedAt: new Date() },
    });

    return { ok: true };
  });

  // --- Wave 15: edit, info, view-once ---

  app.put("/api/messages/:id", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const parsed = z
      .object({ text: z.string().trim().min(1).max(4000) })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_body" });
    }

    const msg = await prisma.message.findUnique({ where: { id } });
    if (!msg || msg.deletedForEveryoneAt) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (!(await assertMember(msg.conversationId, userId))) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (msg.senderId !== userId) {
      return reply.code(403).send({ error: "forbidden" });
    }
    if (msg.type !== "TEXT") {
      return reply.code(400).send({ error: "not_editable" });
    }
    if (Date.now() - msg.createdAt.getTime() > EDIT_WINDOW_MS) {
      return reply.code(400).send({ error: "edit_window_expired" });
    }

    let preview: Prisma.InputJsonValue | typeof Prisma.DbNull = Prisma.DbNull;
    const url = firstUrlInText(parsed.data.text);
    if (url) {
      const card = await unfurlUrl(url);
      if (card) preview = card;
    }

    await prisma.message.update({
      where: { id },
      data: { text: parsed.data.text, editedAt: new Date(), preview },
    });
    const dto = await loadMessageDto(id, userId);
    if (!dto) return reply.code(404).send({ error: "not_found" });
    broadcastMessage(msg.conversationId, dto);
    return dto;
  });

  app.get("/api/messages/:id/info", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const msg = await prisma.message.findUnique({
      where: { id },
      include: { ...messageInclude, receipts: true, conversation: { select: { type: true } } },
    });
    if (!msg || !(await assertMember(msg.conversationId, userId))) {
      return reply.code(404).send({ error: "not_found" });
    }

    const receipts = msg.receipts.filter((r) => r.userId !== msg.senderId);
    // Pre-wave-15 DIRECT messages only carry Message.status; synthesize the peer's entry.
    if (msg.conversation.type === "DIRECT" && receipts.length === 0 && msg.status !== "SENT") {
      const peer = await prisma.conversationMember.findFirst({
        where: { conversationId: msg.conversationId, userId: { not: msg.senderId } },
        select: { userId: true },
      });
      if (peer) {
        receipts.push({
          id: "",
          messageId: msg.id,
          userId: peer.userId,
          deliveredAt: msg.updatedAt,
          readAt: msg.status === "READ" ? msg.updatedAt : null,
        });
      }
    }

    const users = await prisma.user.findMany({
      where: { id: { in: receipts.map((r) => r.userId) } },
      select: { id: true, displayName: true, phone: true },
    });
    const saved = await contactNameMap(userId);
    const nameOf = new Map(users.map((u) => [u.id, saved.get(u.id) || u.phone]));
    const entry = (r: { userId: string }, at: Date) => ({
      user_id: r.userId,
      display_name: nameOf.get(r.userId) ?? null,
      at: at.toISOString(),
    });

    return {
      message: toMessageDto(msg, userId),
      delivered: receipts.flatMap((r) => (r.deliveredAt ? [entry(r, r.deliveredAt)] : [])),
      read: receipts.flatMap((r) => (r.readAt ? [entry(r, r.readAt)] : [])),
    };
  });

  app.post("/api/messages/:id/view-once", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const msg = await prisma.message.findUnique({ where: { id }, include: messageInclude });
    if (!msg || msg.deletedForEveryoneAt || !msg.viewOnce) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (!(await assertMember(msg.conversationId, userId))) {
      return reply.code(404).send({ error: "not_found" });
    }
    // Sender never consumes the view; they keep seeing it until a recipient opens.
    if (msg.senderId === userId) {
      return toMessageDto(msg, userId);
    }

    const { count } = await prisma.messageViewOnceOpen.createMany({
      data: [{ messageId: id, userId }],
      skipDuplicates: true,
    });
    // Let the sender's clients flip to "Opened".
    const senderDto = await loadMessageDto(id, msg.senderId);
    if (senderDto) realtimeHub.toUser(msg.senderId, { type: "message", data: senderDto });
    // Only the opening call receives the attachment; later calls get the stripped DTO.
    if (count > 0) return toMessageDto(msg, userId);
    const dto = await loadMessageDto(id, userId);
    return dto ?? reply.code(404).send({ error: "not_found" });
  });

  app.post("/api/messages/:id/reactions", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const parsed = z
      .object({ emoji: z.string().trim().min(1).max(16) })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_body" });
    }

    const msg = await prisma.message.findUnique({ where: { id } });
    if (!msg || msg.deletedForEveryoneAt) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (!(await assertMember(msg.conversationId, userId))) {
      return reply.code(404).send({ error: "not_found" });
    }

    const existing = await prisma.messageReaction.findUnique({
      where: { messageId_userId: { messageId: id, userId } },
    });
    if (existing && existing.emoji === parsed.data.emoji) {
      await prisma.messageReaction.delete({ where: { id: existing.id } });
    } else {
      await prisma.messageReaction.upsert({
        where: { messageId_userId: { messageId: id, userId } },
        create: { messageId: id, userId, emoji: parsed.data.emoji },
        update: { emoji: parsed.data.emoji },
      });
    }

    const dto = await loadMessageDto(id, userId);
    if (!dto) return reply.code(404).send({ error: "not_found" });
    broadcastMessage(msg.conversationId, dto);
    return dto;
  });

  app.post("/api/messages/:id/star", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const msg = await prisma.message.findUnique({ where: { id } });
    if (!msg) return reply.code(404).send({ error: "not_found" });
    if (!(await assertMember(msg.conversationId, userId))) {
      return reply.code(404).send({ error: "not_found" });
    }

    await prisma.messageStar.upsert({
      where: { messageId_userId: { messageId: id, userId } },
      create: { messageId: id, userId },
      update: {},
    });
    const dto = await loadMessageDto(id, userId);
    return dto ?? reply.code(404).send({ error: "not_found" });
  });

  app.delete("/api/messages/:id/star", { preHandler: requireUser }, async (req) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    await prisma.messageStar.deleteMany({ where: { messageId: id, userId } });
    const dto = await loadMessageDto(id, userId);
    return dto ?? { ok: true };
  });

  app.get("/api/me/starred", { preHandler: requireUser }, async (req) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const stars = await prisma.messageStar.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: {
        message: { include: messageInclude },
      },
    });
    return {
      items: stars
        .filter((s) => !s.message.deletedForEveryoneAt)
        .map((s) => ({
          ...toMessageDto(s.message, userId),
          conversation_id: s.message.conversationId,
          starred_at: s.createdAt.toISOString(),
        })),
    };
  });

  app.post("/api/messages/:id/forward", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const parsed = z
      .object({ conversation_id: z.string().min(1) })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_body" });
    }

    const source = await prisma.message.findUnique({ where: { id } });
    if (!source || source.deletedForEveryoneAt) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (!(await assertMember(source.conversationId, userId))) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (source.viewOnce) {
      return reply.code(400).send({ error: "view_once_not_forwardable" });
    }
    const targetId = parsed.data.conversation_id;
    if (!(await assertMember(targetId, userId))) {
      return reply.code(404).send({ error: "target_not_found" });
    }

    const created = await prisma.message.create({
      data: {
        conversationId: targetId,
        senderId: userId,
        type: source.type,
        text: source.text,
        attachment: source.attachment ?? undefined,
        payload: source.payload ?? undefined,
        status: "SENT",
        forwarded: true,
      },
    });
    await prisma.conversation.update({
      where: { id: targetId },
      data: { updatedAt: new Date() },
    });

    const dto = await loadMessageDto(created.id, userId);
    if (!dto) return reply.code(500).send({ error: "forward_failed" });
    broadcastMessage(targetId, dto, userId);
    realtimeHub.toRoom(targetId, { type: "message", data: dto });

    const preview =
      created.type === "IMAGE" ? "Photo" : (created.text ?? "Forwarded message");
    void notifyNewMessage({
      conversationId: targetId,
      senderId: userId,
      preview,
      messageId: created.id,
    }).catch(() => {});

    return reply.code(201).send(dto);
  });

  app.post("/api/messages/:id/vote", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const parsed = z
      .object({
        option_id: z.string().min(1).optional(),
        option_ids: z.array(z.string().min(1)).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_body" });
    }
    const msg = await prisma.message.findUnique({ where: { id } });
    if (!msg || msg.type !== "POLL" || msg.deletedForEveryoneAt) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (!(await assertMember(msg.conversationId, userId))) {
      return reply.code(404).send({ error: "not_found" });
    }
    const payload = (msg.payload ?? {}) as {
      question?: string;
      multiple?: boolean;
      closed?: boolean;
      options?: { id: string; text: string; voter_ids: string[] }[];
    };
    if (payload.closed) {
      return reply.code(400).send({ error: "poll_closed" });
    }
    const optionIds = new Set(
      parsed.data.option_ids?.length
        ? parsed.data.option_ids
        : parsed.data.option_id
          ? [parsed.data.option_id]
          : [],
    );
    if (optionIds.size === 0) {
      return reply.code(400).send({ error: "option_required" });
    }
    if (!payload.multiple && optionIds.size > 1) {
      return reply.code(400).send({ error: "single_choice" });
    }
    const options = (payload.options ?? []).map((o) => {
      const voters = new Set(o.voter_ids ?? []);
      voters.delete(userId);
      if (optionIds.has(o.id)) voters.add(userId);
      return { ...o, voter_ids: [...voters] };
    });
    if (![...optionIds].every((oid) => options.some((o) => o.id === oid))) {
      return reply.code(400).send({ error: "invalid_option" });
    }
    const updated = await prisma.message.update({
      where: { id },
      data: { payload: { ...payload, options } },
      include: messageInclude,
    });
    // Broadcast viewer-neutral DTO so peers don't inherit this voter's `mine` flags.
    broadcastMessage(msg.conversationId, toMessageDto(updated));
    return toMessageDto(updated, userId);
  });

  app.post("/api/messages/:id/rsvp", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const parsed = z
      .object({
        answer: z.enum(["going", "maybe", "not_going"]),
        plus_one: z.boolean().optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_body" });
    }
    const msg = await prisma.message.findUnique({ where: { id } });
    if (!msg || msg.type !== "EVENT" || msg.deletedForEveryoneAt) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (!(await assertMember(msg.conversationId, userId))) {
      return reply.code(404).send({ error: "not_found" });
    }
    const payload = (msg.payload ?? {}) as {
      title?: string;
      rsvps?: { user_id: string; answer: string; plus_one?: boolean }[];
      [k: string]: unknown;
    };
    if (payload.cancelled) {
      return reply.code(400).send({ error: "event_cancelled" });
    }
    const rsvps = (payload.rsvps ?? []).filter((r) => r.user_id !== userId);
    rsvps.push({
      user_id: userId,
      answer: parsed.data.answer,
      plus_one: Boolean(parsed.data.plus_one),
    });
    const updated = await prisma.message.update({
      where: { id },
      data: { payload: { ...payload, rsvps } },
      include: messageInclude,
    });
    broadcastMessage(msg.conversationId, toMessageDto(updated));
    return toMessageDto(updated, userId);
  });

  // —— Wave 26: live location ping ——
  app.put("/api/messages/:id/live-location", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const parsed = z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        accuracy: z.number().min(0).max(5000).optional().nullable(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_body" });
    }
    const msg = await prisma.message.findUnique({ where: { id } });
    if (!msg || msg.type !== "LOCATION" || msg.deletedForEveryoneAt) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (msg.senderId !== userId) {
      return reply.code(403).send({ error: "forbidden" });
    }
    if (!(await assertMember(msg.conversationId, userId))) {
      return reply.code(404).send({ error: "not_found" });
    }
    const payload = (msg.payload ?? {}) as Record<string, unknown>;
    if (!payload.live || payload.ended) {
      return reply.code(400).send({ error: "not_live" });
    }
    const expiresAt = payload.expires_at ? Date.parse(String(payload.expires_at)) : NaN;
    if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
      const ended = await prisma.message.update({
        where: { id },
        data: {
          payload: { ...payload, ended: true, updated_at: new Date().toISOString() },
          text: "Live location ended",
        },
        include: messageInclude,
      });
      broadcastMessage(msg.conversationId, toMessageDto(ended));
      return reply.code(400).send({ error: "expired" });
    }
    const updated = await prisma.message.update({
      where: { id },
      data: {
        payload: {
          ...payload,
          lat: parsed.data.lat,
          lng: parsed.data.lng,
          accuracy: parsed.data.accuracy ?? payload.accuracy ?? null,
          updated_at: new Date().toISOString(),
        },
        text: "Live location",
      },
      include: messageInclude,
    });
    broadcastMessage(msg.conversationId, toMessageDto(updated));
    return toMessageDto(updated, userId);
  });
}

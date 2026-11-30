import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { realtimeHub } from "../realtime/hub.js";
import { requireUser } from "../plugins/auth.js";

async function ensureSeedChannels() {
  const count = await prisma.channel.count();
  if (count > 0) return;
  const news = await prisma.channel.create({
    data: {
      name: "Aivora News",
      slug: "aivora-news",
      description: "Official product news and tips.",
      verified: true,
      listed: true,
      posts: {
        create: [
          { text: "Welcome to Aivora News — follow for product updates." },
          { text: "Wave 21 channels are live. Tap Follow to get posts here." },
        ],
      },
    },
  });
  await prisma.channel.create({
    data: {
      name: "Aivora Updates",
      slug: "aivora-updates",
      description: "Release notes and maintenance notices.",
      listed: true,
      posts: {
        create: [{ text: "Today's briefing: identity, chrome, and channels shipped." }],
      },
    },
  });
  void news;
}

/** Shareable web link for a channel; the app opens it, the browser shows [channelPage]. */
export function channelShareUrl(slug: string): string {
  const base = config.publicBaseUrl.replace(/\/+$/, "");
  return `${base}/c/${encodeURIComponent(slug)}`;
}

function escapeHtml(raw: string): string {
  return raw.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Landing page for a shared channel link, for phones without the app (or a browser tap). */
export function channelPage(ch: { name: string; slug: string; description: string | null }): string {
  const deep = `aivora://channel/${encodeURIComponent(ch.slug)}`;
  const name = escapeHtml(ch.name);
  const about = ch.description ? `<p style="color:#444">${escapeHtml(ch.description)}</p>` : "";
  return `<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${name} · Aivora</title></head><body style="font-family:system-ui;padding:2rem;text-align:center"><h1>${name}</h1>${about}<p><a href="${deep}">Open channel in Aivora</a></p><p style="color:#666;font-size:14px">Install Aivora if the link does nothing.</p></body></html>`;
}

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64) || `channel-${Date.now()}`;
}

async function toChannelDto(channelId: string, userId: string | null) {
  const ch = await prisma.channel.findUnique({
    where: { id: channelId },
    include: {
      _count: { select: { followers: true, posts: true } },
      posts: {
        where: { deletedAt: null },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
      followers: userId
        ? { where: { userId }, take: 1 }
        : { take: 0 },
    },
  });
  if (!ch) return null;
  const follow = ch.followers[0];
  const last = ch.posts[0];
  return {
    id: ch.id,
    name: ch.name,
    slug: ch.slug,
    description: ch.description,
    avatar_url: ch.avatarUrl,
    verified: ch.verified,
    listed: ch.listed,
    follower_count: ch._count.followers,
    last_post_at: last?.createdAt.toISOString() ?? null,
    following: Boolean(follow),
    muted: follow?.muted ?? false,
    is_admin: userId != null && ch.ownerId === userId,
    unread_count: 0,
    last_post_preview: last ? postPreview(last.text, last.attachment)?.slice(0, 120) ?? null : null,
    url: channelShareUrl(ch.slug),
  };
}

const postAttachmentSchema = z.object({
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
});

/** Text for list previews; media-only posts read like chat ("Photo", "Voice message"). */
function postPreview(text: string, attachment: unknown): string | null {
  if (text.trim()) return text;
  const mime = (attachment as { mime?: string } | null)?.mime ?? "";
  if (!attachment) return null;
  if (mime.startsWith("image/")) return "Photo";
  if (mime.startsWith("video/")) return "Video";
  if (mime.startsWith("audio/")) return "Voice message";
  return "Document";
}

async function toPostDto(postId: string, userId: string | null) {
  const post = await prisma.channelPost.findUnique({
    where: { id: postId },
    include: { reactions: true },
  });
  if (!post || post.deletedAt) return null;
  const byEmoji = new Map<string, number>();
  for (const r of post.reactions) {
    byEmoji.set(r.emoji, (byEmoji.get(r.emoji) ?? 0) + 1);
  }
  const mine = userId
    ? post.reactions.find((r) => r.userId === userId)?.emoji ?? null
    : null;
  return {
    id: post.id,
    text: post.text,
    attachment: post.attachment ?? null,
    created_at: post.createdAt.toISOString(),
    edited_at: null,
    deleted: false,
    view_count: post.viewCount,
    reactions: [...byEmoji.entries()].map(([emoji, count]) => ({ emoji, count })),
    my_reaction: mine,
  };
}

/**
 * Push a channel change to everyone who follows it (and its owner) so open channel
 * screens stay in the same order on every device without refetching.
 */
async function broadcastToChannel(
  channelId: string,
  frame: { type: string; data: unknown },
) {
  const ch = await prisma.channel.findUnique({
    where: { id: channelId },
    select: { ownerId: true, followers: { select: { userId: true } } },
  });
  if (!ch) return;
  const ids = new Set(ch.followers.map((f) => f.userId));
  if (ch.ownerId) ids.add(ch.ownerId);
  for (const id of ids) realtimeHub.toUser(id, frame);
}

/** Reaction counts without the viewer's own reaction, for broadcasts. */
async function broadcastPost(channelId: string, slug: string, postId: string) {
  const post = await toPostDto(postId, null);
  if (!post) return;
  await broadcastToChannel(channelId, { type: "channel.post", data: { slug, post } });
}

export async function channelRoutes(app: FastifyInstance) {
  /** Public landing for shared channel links (opens the app via the aivora:// scheme). */
  app.get("/c/:slug", async (req, reply) => {
    const slug = String((req.params as { slug?: string }).slug ?? "").trim();
    const ch = slug ? await prisma.channel.findUnique({ where: { slug } }) : null;
    if (!ch) return reply.code(404).type("text/html").send("<!doctype html><title>Aivora</title><p>Channel not found.</p>");
    return reply.type("text/html").send(channelPage(ch));
  });

  app.get("/api/channels", { preHandler: requireUser }, async (req) => {
    await ensureSeedChannels();
    const userId = (req as typeof req & { userId: string }).userId;
    const q = (req.query as { q?: string }).q?.trim();
    const rows = await prisma.channel.findMany({
      where: {
        listed: true,
        ...(q
          ? {
              OR: [
                { name: { contains: q, mode: "insensitive" } },
                { slug: { contains: q, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      orderBy: { updatedAt: "desc" },
      take: 100,
    });
    const items = [];
    for (const r of rows) {
      const dto = await toChannelDto(r.id, userId);
      if (dto) items.push(dto);
    }
    return { items };
  });

  app.post("/api/channels", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const parsed = z
      .object({
        name: z.string().trim().min(2).max(80),
        slug: z.string().trim().min(2).max(64).optional(),
        description: z.string().trim().max(500).optional().nullable(),
        listed: z.boolean().optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_body" });
    }
    let slug = parsed.data.slug ? slugify(parsed.data.slug) : slugify(parsed.data.name);
    const taken = await prisma.channel.findUnique({ where: { slug } });
    if (taken) slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
    const ch = await prisma.channel.create({
      data: {
        name: parsed.data.name,
        slug,
        description: parsed.data.description ?? null,
        listed: parsed.data.listed ?? true,
        ownerId: userId,
      },
    });
    await prisma.channelFollow.create({
      data: { channelId: ch.id, userId },
    });
    return reply.code(201).send(await toChannelDto(ch.id, userId));
  });

  app.get("/api/channels/:slug", { preHandler: requireUser }, async (req, reply) => {
    await ensureSeedChannels();
    const userId = (req as typeof req & { userId: string }).userId;
    const { slug } = req.params as { slug: string };
    const ch = await prisma.channel.findUnique({ where: { slug } });
    if (!ch) return reply.code(404).send({ error: "not_found" });
    return toChannelDto(ch.id, userId);
  });

  app.get("/api/channels/:slug/posts", { preHandler: requireUser }, async (req, reply) => {
    await ensureSeedChannels();
    const userId = (req as typeof req & { userId: string }).userId;
    const { slug } = req.params as { slug: string };
    const ch = await prisma.channel.findUnique({ where: { slug } });
    if (!ch) return reply.code(404).send({ error: "not_found" });
    const posts = await prisma.channelPost.findMany({
      where: { channelId: ch.id, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    // Bump view counts lightly
    if (posts.length > 0) {
      await prisma.channelPost.updateMany({
        where: { id: { in: posts.map((p) => p.id) } },
        data: { viewCount: { increment: 1 } },
      });
    }
    const items = [];
    for (const p of posts) {
      const dto = await toPostDto(p.id, userId);
      if (dto) items.push(dto);
    }
    return { items };
  });

  app.post("/api/channels/:slug/posts", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { slug } = req.params as { slug: string };
    const parsed = z
      .object({
        text: z.string().trim().max(4000).optional(),
        attachment: postAttachmentSchema.optional(),
      })
      .refine((b) => Boolean(b.text) || Boolean(b.attachment), { message: "empty_post" })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_body" });
    }
    const ch = await prisma.channel.findUnique({ where: { slug } });
    if (!ch) return reply.code(404).send({ error: "not_found" });
    if (ch.ownerId && ch.ownerId !== userId) {
      return reply.code(403).send({ error: "forbidden" });
    }
    // Seed channels (no owner): allow any authenticated user to post (thin staging).
    const post = await prisma.channelPost.create({
      data: {
        channelId: ch.id,
        authorId: userId,
        text: parsed.data.text ?? "",
        attachment: parsed.data.attachment ?? undefined,
      },
    });
    await prisma.channel.update({
      where: { id: ch.id },
      data: { updatedAt: new Date() },
    });
    await broadcastPost(ch.id, slug, post.id);
    return reply.code(201).send(await toPostDto(post.id, userId));
  });

  app.post("/api/channels/:slug/follow", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { slug } = req.params as { slug: string };
    const parsed = z
      .object({ muted: z.boolean().optional() })
      .safeParse(req.body ?? {});
    const ch = await prisma.channel.findUnique({ where: { slug } });
    if (!ch) return reply.code(404).send({ error: "not_found" });
    await prisma.channelFollow.upsert({
      where: { channelId_userId: { channelId: ch.id, userId } },
      create: {
        channelId: ch.id,
        userId,
        muted: parsed.success ? Boolean(parsed.data.muted) : false,
      },
      update: {
        muted: parsed.success && parsed.data.muted !== undefined
          ? parsed.data.muted
          : undefined,
      },
    });
    return toChannelDto(ch.id, userId);
  });

  app.delete("/api/channels/:slug/follow", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { slug } = req.params as { slug: string };
    const ch = await prisma.channel.findUnique({ where: { slug } });
    if (!ch) return reply.code(404).send({ error: "not_found" });
    await prisma.channelFollow.deleteMany({
      where: { channelId: ch.id, userId },
    });
    return toChannelDto(ch.id, userId);
  });

  app.post(
    "/api/channels/:slug/posts/:postId/reaction",
    { preHandler: requireUser },
    async (req, reply) => {
      const userId = (req as typeof req & { userId: string }).userId;
      const { slug, postId } = req.params as { slug: string; postId: string };
      const parsed = z
        .object({ emoji: z.string().min(1).max(16) })
        .safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_body" });
      }
      const ch = await prisma.channel.findUnique({ where: { slug } });
      if (!ch) return reply.code(404).send({ error: "not_found" });
      const post = await prisma.channelPost.findFirst({
        where: { id: postId, channelId: ch.id, deletedAt: null },
      });
      if (!post) return reply.code(404).send({ error: "not_found" });
      await prisma.channelPostReaction.upsert({
        where: { postId_userId: { postId, userId } },
        create: { postId, userId, emoji: parsed.data.emoji },
        update: { emoji: parsed.data.emoji },
      });
      await broadcastPost(ch.id, slug, postId);
      return toPostDto(postId, userId);
    },
  );

  app.delete(
    "/api/channels/:slug/posts/:postId/reaction",
    { preHandler: requireUser },
    async (req, reply) => {
      const userId = (req as typeof req & { userId: string }).userId;
      const { slug, postId } = req.params as { slug: string; postId: string };
      const ch = await prisma.channel.findUnique({ where: { slug } });
      if (!ch) return reply.code(404).send({ error: "not_found" });
      const post = await prisma.channelPost.findFirst({
        where: { id: postId, channelId: ch.id, deletedAt: null },
      });
      if (!post) return reply.code(404).send({ error: "not_found" });
      await prisma.channelPostReaction.deleteMany({ where: { postId, userId } });
      await broadcastPost(ch.id, slug, postId);
      return toPostDto(postId, userId);
    },
  );

  app.delete(
    "/api/channels/:slug/posts/:postId",
    { preHandler: requireUser },
    async (req, reply) => {
      const userId = (req as typeof req & { userId: string }).userId;
      const { slug, postId } = req.params as { slug: string; postId: string };
      const ch = await prisma.channel.findUnique({ where: { slug } });
      if (!ch) return reply.code(404).send({ error: "not_found" });
      const post = await prisma.channelPost.findFirst({
        where: { id: postId, channelId: ch.id, deletedAt: null },
      });
      if (!post) return reply.code(404).send({ error: "not_found" });
      // Owned channels: only the owner. Seed channels (no owner): only the post's author.
      const allowed = ch.ownerId ? ch.ownerId === userId : post.authorId === userId;
      if (!allowed) return reply.code(403).send({ error: "forbidden" });
      await prisma.channelPost.update({
        where: { id: postId },
        data: { deletedAt: new Date() },
      });
      await broadcastToChannel(ch.id, {
        type: "channel.post_deleted",
        data: { slug, post_id: postId },
      });
      return reply.code(204).send();
    },
  );

  app.post("/api/channels/:slug/report", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { slug } = req.params as { slug: string };
    const parsed = z
      .object({ reason: z.string().trim().min(2).max(500).optional() })
      .safeParse(req.body ?? {});
    const ch = await prisma.channel.findUnique({ where: { slug } });
    if (!ch) return reply.code(404).send({ error: "not_found" });
    await prisma.report.create({
      data: {
        reporterId: userId,
        reason: parsed.success
          ? `channel:${slug}:${parsed.data.reason ?? "report"}`
          : `channel:${slug}`,
      },
    });
    return reply.code(201).send({ ok: true });
  });
}

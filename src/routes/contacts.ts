import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db.js";
import { toContactDto } from "../contacts.js";
import { requireUser } from "../plugins/auth.js";

const include = {
  contactUser: { select: { id: true, phone: true, avatarUrl: true, about: true } },
};

export async function contactRoutes(app: FastifyInstance) {
  app.get("/api/contacts", { preHandler: requireUser }, async (req) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const rows = await prisma.contact.findMany({
      where: { ownerId: userId, contactUser: { bannedAt: null } },
      include,
      orderBy: { name: "asc" },
    });
    return { items: rows.map(toContactDto) };
  });

  app.post("/api/contacts", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(80),
        phone: z.string().trim().min(5).max(32).optional(),
        user_id: z.string().min(1).optional(),
      })
      .refine((b) => b.phone || b.user_id)
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body" });
    const { name, phone, user_id } = parsed.data;

    let target: { id: string } | null = null;
    if (user_id) {
      target = await prisma.user.findFirst({ where: { id: user_id, bannedAt: null }, select: { id: true } });
    } else if (phone) {
      const digits = phone.replace(/\D/g, "");
      if (digits.length < 5) return reply.code(400).send({ error: "invalid_phone" });
      target = await prisma.user.findFirst({ where: { phone: `+${digits}`, bannedAt: null }, select: { id: true } });
      if (!target) {
        // Local format (leading 0, no country code): accept a single number ending in these digits.
        const national = digits.replace(/^0+/, "");
        if (national.length >= 7) {
          const hits = await prisma.user.findMany({
            where: { phone: { endsWith: national }, bannedAt: null },
            select: { id: true },
            take: 2,
          });
          if (hits.length === 1) target = hits[0]!;
        }
      }
    }
    if (!target) return reply.code(404).send({ error: "user_not_found" });
    if (target.id === userId) return reply.code(400).send({ error: "self" });

    const row = await prisma.contact.upsert({
      where: { ownerId_contactUserId: { ownerId: userId, contactUserId: target.id } },
      create: { ownerId: userId, contactUserId: target.id, name },
      update: { name },
      include,
    });
    return reply.code(201).send(toContactDto(row));
  });

  app.put("/api/contacts/:id", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const parsed = z.object({ name: z.string().trim().min(1).max(80) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_body" });
    const existing = await prisma.contact.findUnique({
      where: { ownerId_contactUserId: { ownerId: userId, contactUserId: id } },
    });
    if (!existing) return reply.code(404).send({ error: "not_found" });
    const row = await prisma.contact.update({ where: { id: existing.id }, data: { name: parsed.data.name }, include });
    return toContactDto(row);
  });

  app.delete("/api/contacts/:id", { preHandler: requireUser }, async (req, reply) => {
    const userId = (req as typeof req & { userId: string }).userId;
    const { id } = req.params as { id: string };
    const r = await prisma.contact.deleteMany({ where: { ownerId: userId, contactUserId: id } });
    if (r.count === 0) return reply.code(404).send({ error: "not_found" });
    return { ok: true };
  });
}

import { mkdirSync } from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import compress from "@fastify/compress";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import { config } from "./config.js";
import { healthRoutes } from "./routes/health.js";
import { authRoutes } from "./routes/auth.js";
import { meRoutes } from "./routes/me.js";
import { adminAuthRoutes } from "./routes/admin/auth.js";
import { adminOtpRoutes } from "./routes/admin/otps.js";
import { adminUserRoutes } from "./routes/admin/users.js";
import { adminReportRoutes } from "./routes/admin/reports.js";
import { adminMetricsRoutes } from "./routes/admin/metrics.js";
import { adminConversationRoutes } from "./routes/admin/conversations.js";
import { adminCallRoutes } from "./routes/admin/calls.js";
import { adminSettingsRoutes } from "./routes/admin/settings.js";
import { adminCountryRoutes } from "./routes/admin/countries.js";
import { adminAuditRoutes } from "./routes/admin/audit.js";
import { adminAdminsRoutes } from "./routes/admin/admins.js";
import { adminChannelRoutes } from "./routes/admin/channels.js";
import { adminStickerRoutes } from "./routes/admin/stickers.js";
import { adminFirewallRoutes } from "./routes/admin/firewall.js";
import { adminLegalRoutes } from "./routes/admin/legal.js";
import { adminSecurityRoutes } from "./routes/admin/security.js";
import { appConfigRoutes } from "./routes/appConfig.js";
import { legalRoutes } from "./routes/legal.js";
import { conversationRoutes } from "./routes/conversations.js";
import { messageRoutes } from "./routes/messages.js";
import { mediaRoutes } from "./routes/media.js";
import { deviceRoutes } from "./routes/devices.js";
import { peopleRoutes } from "./routes/people.js";
import { contactRoutes } from "./routes/contacts.js";
import { listRoutes } from "./routes/lists.js";
import { reportRoutes } from "./routes/reports.js";
import { blockRoutes } from "./routes/blocks.js";
import { callRoutes } from "./routes/calls.js";
import { callLinkRoutes } from "./routes/callLinks.js";
import { scheduledCallRoutes } from "./routes/scheduledCalls.js";
import { statusRoutes } from "./routes/status.js";
import { channelRoutes } from "./routes/channels.js";
import { communityRoutes } from "./routes/communities.js";
import { stickerRoutes } from "./routes/stickers.js";
import { wsRoutes } from "./routes/ws.js";
import { initFcm } from "./push/fcm.js";
import { loadUpload } from "./fileStore.js";

const uploadsRoot = path.join(process.cwd(), "uploads");
mkdirSync(path.join(uploadsRoot, "avatars"), { recursive: true });
mkdirSync(path.join(uploadsRoot, "group-avatars"), { recursive: true });
mkdirSync(path.join(uploadsRoot, "media"), { recursive: true });

export async function buildApp() {
  const app = Fastify({
    logger: {
      level: config.nodeEnv === "test" ? "silent" : "info",
    },
  });

  await app.register(cors, {
    origin: config.corsOrigin.split(",").map((s: string) => s.trim()),
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });

  // Brotli + gzip for JSON responses (clients advertise Accept-Encoding).
  await app.register(compress, {
    global: true,
    encodings: ["br", "gzip", "deflate"],
    threshold: 1024,
  });

  await app.register(websocket, {
    options: { maxPayload: 64 * 1024 },
  });

  await app.register(multipart, {
    limits: {
      fileSize: 25 * 1024 * 1024,
      files: 1,
    },
  });

  await app.register(fastifyStatic, {
    root: uploadsRoot,
    prefix: "/uploads/",
    decorateReply: false,
  });

  // Files missing on disk (after a redeploy) are restored from Postgres.
  app.setNotFoundHandler(async (req, reply) => {
    const urlPath = req.url.split("?")[0];
    if (req.method === "GET" && urlPath.startsWith("/uploads/")) {
      const rel = decodeURIComponent(urlPath.slice("/uploads/".length));
      if (!rel.includes("..")) {
        const row = await loadUpload(rel);
        if (row) {
          return reply
            .header("Content-Type", row.mime)
            .header("Cache-Control", "public, max-age=86400")
            .send(Buffer.from(row.data));
        }
      }
    }
    return reply.code(404).send({ error: "not_found" });
  });

  await app.register(healthRoutes);
  await app.register(appConfigRoutes);
  await app.register(authRoutes);
  await app.register(meRoutes);
  await app.register(adminAuthRoutes);
  await app.register(adminOtpRoutes);
  await app.register(adminUserRoutes);
  await app.register(adminReportRoutes);
  await app.register(adminMetricsRoutes);
  await app.register(adminConversationRoutes);
  await app.register(adminCallRoutes);
  await app.register(adminSettingsRoutes);
  await app.register(adminCountryRoutes);
  await app.register(adminAuditRoutes);
  await app.register(adminAdminsRoutes);
  await app.register(adminChannelRoutes);
  await app.register(adminStickerRoutes);
  await app.register(adminFirewallRoutes);
  await app.register(adminLegalRoutes);
  await app.register(adminSecurityRoutes);
  await app.register(legalRoutes);
  await app.register(conversationRoutes);
  await app.register(messageRoutes);
  await app.register(mediaRoutes);
  await app.register(deviceRoutes);
  await app.register(peopleRoutes);
  await app.register(contactRoutes);
  await app.register(listRoutes);
  await app.register(reportRoutes);
  await app.register(blockRoutes);
  await app.register(callRoutes);
  await app.register(callLinkRoutes);
  await app.register(scheduledCallRoutes);
  await app.register(statusRoutes);
  await app.register(channelRoutes);
  await app.register(communityRoutes);
  await app.register(stickerRoutes);
  await app.register(wsRoutes);

  initFcm();

  return app;
}

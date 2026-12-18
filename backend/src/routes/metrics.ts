import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { metricsRegistry, refreshQueueMetrics } from "../lib/metrics";

function normalizeIp(rawIp: string | undefined): string {
  if (!rawIp) return "";
  const trimmed = rawIp.trim().toLowerCase();
  return trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
}

/**
 * Return true if the IP belongs to loopback or an RFC1918 / RFC4193 private network
 * (e.g., localhost, Docker Compose internal bridge, or private VPC subnet).
 */
export function isInternalIp(rawIp: string | undefined): boolean {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;

  if (ip === "127.0.0.1" || ip === "::1" || ip === "localhost") {
    return true;
  }

  // IPv6 Unique Local Address (fc00::/7) and Link-Local (fe80::/10)
  if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:")) {
    return true;
  }

  const ipv4Parts = ip.split(".");
  if (ipv4Parts.length !== 4) return false;

  const octets = ipv4Parts.map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false;
  }

  const [a, b] = octets;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (Docker bridge/overlay)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local

  return false;
}

function safeTokenMatch(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

function extractMetricsToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  const metricsHeader = request.headers["x-metrics-secret"];
  if (typeof metricsHeader === "string" && metricsHeader.trim()) {
    return metricsHeader.trim();
  }

  const engineHeader = request.headers["x-engine-secret"];
  if (typeof engineHeader === "string" && engineHeader.trim()) {
    return engineHeader.trim();
  }

  return null;
}

function isAuthorizedMetricsRequest(request: FastifyRequest): boolean {
  const expectedSecret = process.env.METRICS_SECRET || process.env.ENGINE_SECRET;
  const providedToken = extractMetricsToken(request);

  if (expectedSecret && providedToken && safeTokenMatch(providedToken, expectedSecret)) {
    return true;
  }

  // Only allow unauthenticated scraping from internal/loopback networks when the
  // resolved client IP (and direct socket peer) are both internal.
  const clientIp = request.ip;
  const socketIp = request.raw.socket?.remoteAddress;
  return isInternalIp(clientIp) && (!socketIp || isInternalIp(socketIp));
}

export default async function metricsRoutes(server: FastifyInstance) {
  server.get("/metrics", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isAuthorizedMetricsRequest(request)) {
      return reply.status(401).send({
        error: "Unauthorized: metrics require internal network access or valid metrics token",
      });
    }

    await refreshQueueMetrics();
    const payload = await metricsRegistry.metrics();

    reply.header("Content-Type", metricsRegistry.contentType);
    reply.header("Cache-Control", "no-store");
    return reply.status(200).send(payload);
  });
}

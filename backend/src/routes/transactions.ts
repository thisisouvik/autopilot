// @ts-nocheck
import { FastifyInstance } from "fastify";
import { verifyAuth } from "../middleware/auth";
import { getDb } from "../lib/db";
import { buildPage, parseDateRange, parsePagination } from "../lib/pagination";
import { parseQuery } from "../schemas/common";
import { transactionsQuerySchema } from "../schemas/transactions";

export default async function transactionsRoutes(server: FastifyInstance) {
  server.addHook("onRequest", verifyAuth);

  server.get("/", async (request: any, reply: any) => {
    const parsedQuery = parseQuery(transactionsQuerySchema, request.query, reply);
    if (!parsedQuery.ok) return;

    const sql = getDb();
    const query = request.query as any;
    const pagination = parsePagination(query);
    if (!pagination.ok) return reply.status(400).send({ error: pagination.error });
    const range = parseDateRange(query);
    if (!range.ok) return reply.status(400).send({ error: range.error });

    const assetFilter = parsedQuery.data.asset ?? null;
    const typeFilter = parsedQuery.data.type ?? null;

    const txRows = await sql`
      SELECT * FROM "AutomatedTransaction"
      WHERE "userId" = ${request.user!.id}::uuid
        AND (${assetFilter}::text IS NULL OR asset = ${assetFilter})
        AND (${typeFilter}::text IS NULL OR type = ${typeFilter})
        AND (${range.from}::timestamptz IS NULL OR "createdAt" >= ${range.from}::timestamptz)
        AND (${range.to}::timestamptz IS NULL OR "createdAt" <= ${range.to}::timestamptz)
        AND (${pagination.cursor?.createdAt ?? null}::timestamptz IS NULL OR
             ("createdAt", id) < (${pagination.cursor?.createdAt ?? null}::timestamptz, ${pagination.cursor?.id ?? null}::uuid))
      ORDER BY "createdAt" DESC, id DESC
      LIMIT ${pagination.limit + 1}
      OFFSET ${pagination.offset}
    `;
    const page = buildPage(txRows as any[], pagination);
    return reply.send({ transactions: page.items, pagination: page.pagination });
  });
}


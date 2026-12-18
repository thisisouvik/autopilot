import DashboardShell from "@/components/DashboardShell";
import RulesClient, { type Rule } from "./RulesClient";
import { getSession } from "@/lib/session";
import { neon } from "@neondatabase/serverless";

interface DbRuleRow {
  id: string;
  trigger: string | null;
  action: string | null;
  amount: number | string | null;
  isPercentage?: boolean | null;
  is_percentage?: boolean | null;
  status: string | null;
  description: string | null;
  memo: string | null;
  createdAt?: string | Date | null;
  created_at?: string | Date | null;
}

export default async function RulesPage() {
  const session = await getSession();
  const sql = neon(process.env.DATABASE_URL!);

  const rawRules = await sql`
    SELECT r.id, r.trigger, r.action, r.amount, r."isPercentage",
           r.status, r.description, r.memo, r."createdAt"
    FROM "Rule" r
    JOIN "User" u ON r."userId" = u.id
    WHERE u."publicKey" = ${session.publicKey}
    ORDER BY r."createdAt" DESC
    LIMIT 20
  `.catch(() => []);

  const rules: Rule[] = (rawRules as DbRuleRow[]).map((r) => ({
    id: r.id,
    trigger: r.trigger ?? "",
    action: r.action ?? "",
    amount: Number(r.amount ?? 0),
    isPercentage: r.isPercentage ?? r.is_percentage ?? false,
    status: r.status ?? "active",
    description: r.description ?? null,
    memo: r.memo ?? null,
    createdAt: new Date(r.createdAt ?? r.created_at ?? 0).toISOString(),
  }));

  return (
    <DashboardShell publicKey={session.publicKey}>
      <RulesClient initialRules={rules} />
    </DashboardShell>
  );
}

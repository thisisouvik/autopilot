import "dotenv/config";
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { getDb } from "../lib/db";

const DEFAULT_USER_COUNT = 1000;
const BATCH_SIZE = 50;
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

export interface SeededLoadUser {
  id: string;
  publicKey: string;
  vaultPublicKey: string;
  ruleId: string;
  goalId: string;
  cookie: string;
}

function deterministicUuid(prefix: string, index: number): string {
  const hex = createHash("sha256").update(`${prefix}:${index}`).digest("hex").slice(0, 32);
  // Format as UUID v4-compatible identifier
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function deterministicPublicKey(index: number): string {
  const seed = createHash("sha256").update(`autopilot:load:wallet:${index}`).digest();
  return Keypair.fromRawEd25519Seed(seed).publicKey();
}

function deterministicVaultContract(index: number): string {
  const salt = createHash("sha256").update(`autopilot:load:vault:${index}`).digest();
  return StrKey.encodeContract(salt);
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replaceAll("=", "")
    .replaceAll("+", "-")
    .replaceAll("/", "_");
}

function signJwtHs256(payload: Record<string, unknown>, secret: string): string {
  const header = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64Url(JSON.stringify(payload));
  const data = `${header}.${body}`;
  const sig = base64Url(createHmac("sha256", secret).update(data).digest());
  return `${data}.${sig}`;
}

export function buildSeededUsers(count: number, jwtSecret: string): SeededLoadUser[] {
  const nowSec = Math.floor(Date.now() / 1000);
  const users: SeededLoadUser[] = [];

  for (let i = 1; i <= count; i++) {
    const id = deterministicUuid("user", i);
    const publicKey = deterministicPublicKey(i);
    const vaultPublicKey = deterministicVaultContract(i);
    const ruleId = deterministicUuid("rule", i);
    const goalId = deterministicUuid("goal", i);
    const token = signJwtHs256(
      {
        id,
        publicKey,
        iat: nowSec,
        exp: nowSec + SESSION_TTL_SECONDS,
      },
      jwtSecret,
    );

    users.push({
      id,
      publicKey,
      vaultPublicKey,
      ruleId,
      goalId,
      cookie: `session=${token}`,
    });
  }

  return users;
}

async function seedDatabase(users: SeededLoadUser[]): Promise<void> {
  const sql = getDb();

  for (let offset = 0; offset < users.length; offset += BATCH_SIZE) {
    const batch = users.slice(offset, offset + BATCH_SIZE);
    await Promise.all(
      batch.map(async (user, idx) => {
        const userNumber = offset + idx + 1;
        await sql`
          INSERT INTO "User" (id, "publicKey", "dailyLimit", "weeklyLimit", "createdAt", "updatedAt")
          VALUES (${user.id}::uuid, ${user.publicKey}, 500.0000000, 2000.0000000, NOW(), NOW())
          ON CONFLICT ("publicKey") DO UPDATE
            SET "dailyLimit" = EXCLUDED."dailyLimit",
                "weeklyLimit" = EXCLUDED."weeklyLimit",
                "updatedAt" = NOW()
        `;

        await sql`
          INSERT INTO "Rule" (id, "userId", trigger, action, amount, "isPercentage", status, memo, description, "createdAt", "updatedAt")
          VALUES (
            ${user.ruleId}::uuid,
            ${user.id}::uuid,
            'on every payment received',
            'save',
            10,
            true,
            'active',
            'AutoPilot:save',
            ${`Load test savings rule #${userNumber}`},
            NOW(),
            NOW()
          )
          ON CONFLICT (id) DO NOTHING
        `;

        await sql`
          INSERT INTO "Vault" (id, "userId", type, "publicKey", "encryptedSecret", "xlmBalance", "usdcBalance", "createdAt", "updatedAt")
          VALUES (
            ${deterministicUuid("vault", userNumber)}::uuid,
            ${user.id}::uuid,
            'savings',
            ${user.vaultPublicKey},
            NULL,
            '100.0000000',
            '25.0000000',
            NOW(),
            NOW()
          )
          ON CONFLICT ("userId", type) DO NOTHING
        `;

        await sql`
          INSERT INTO "Goal" (id, "userId", name, "targetAmount", "currentAmount", emoji, "linkedRuleId", "createdAt", "updatedAt")
          VALUES (
            ${user.goalId}::uuid,
            ${user.id}::uuid,
            ${`Emergency Reserve #${userNumber}`},
            1000,
            100,
            '🎯',
            ${user.ruleId}::uuid,
            NOW(),
            NOW()
          )
          ON CONFLICT (id) DO NOTHING
        `;
      }),
    );
  }
}

async function main() {
  const count = Math.max(1, Number(process.env.LOAD_TEST_USERS ?? DEFAULT_USER_COUNT) || DEFAULT_USER_COUNT);
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    throw new Error("JWT_SECRET must be set to mint load-test session cookies");
  }

  const users = buildSeededUsers(count, jwtSecret);
  if (process.env.SKIP_DB_SEED !== "true") {
    await seedDatabase(users);
    console.log(`Seeded ${users.length} active wallets, rules, vaults, and goals into Postgres.`);
  } else {
    console.log(`SKIP_DB_SEED=true — generated ${users.length} deterministic load-test session tokens only.`);
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(here, "../../../tests/load/seeded-users.json");
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        count: users.length,
        users,
      },
      null,
      2,
    ),
    "utf8",
  );
  console.log(`Wrote ${users.length} load-test user credentials to ${outPath}`);
}

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((err) => {
    console.error("Failed to seed load test dataset:", err);
    process.exit(1);
  });
}

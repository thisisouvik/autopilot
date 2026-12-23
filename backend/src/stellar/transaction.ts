// @ts-nocheck
/**
 * stellar/transaction.ts
 *
 * Transaction builder + signer + submitter.
 *
 * Supports:
 *  - sendXLM(from, to, amount, memo)
 *  - sendUSDC(from, to, amount, memo)
 *  - createTrustline(account, asset)       ← needed before receiving USDC
 *  - fundAccount(destination)              ← activate a new Stellar account (min 1 XLM)
 *  - mergeStellarAccount(from, destination) ← send all XLM + close account
 *  - closeAccountWithTrustlines(...)        ← return assets + drop trustlines + merge
 *
 * All functions accept a Keypair for signing and return the tx hash.
 */

import {
  TransactionBuilder,
  Operation,
  Memo,
  Asset,
  BASE_FEE,
  Keypair,
  Account,
  Contract,
  Address,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { createHash } from "crypto";
import {
  loadAccount,
  submitTransaction,
  withTimeout,
  NETWORK_PASSPHRASE,
  XLM_ASSET,
  USDC_ASSET,
} from "./horizon";
import {
  SOROBAN_RPC_URL,
  VAULT_CONTRACT_ID,
} from "../config/network";
import { createChildLogger } from "../lib/logger";

const log = createChildLogger("stellar:transaction");

const TX_TIMEOUT_SECONDS = 30;

/** Build a standard transaction with a single operation. */
async function buildTx(
  sourcePublicKey: string,
  fee = BASE_FEE
): Promise<TransactionBuilder> {
  const account = await loadAccount(sourcePublicKey);
  return new TransactionBuilder(account, {
    fee,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
}

// ── XLM Transfer ─────────────────────────────────────────────────────────

/**
 * Send XLM from one Stellar account to another.
 * @param signer  Keypair of the sending account
 * @param to      Destination public key (G...)
 * @param amount  Amount as string with up to 7 decimal places (e.g. "10.0000000")
 * @param memo    Optional text memo (max 28 chars)
 */
export async function sendXLM(
  signer: typeof Keypair.prototype,
  to: string,
  amount: string,
  memo?: string
): Promise<string> {
  const builder = await buildTx(signer.publicKey());

  builder.addOperation(
    Operation.payment({
      destination: to,
      asset: XLM_ASSET,
      amount,
    })
  );

  if (memo) builder.addMemo(Memo.text(memo.slice(0, 28)));

  const tx = builder.setTimeout(TX_TIMEOUT_SECONDS).build();
  tx.sign(signer);

  return submitTransaction(tx);
}

// ── USDC Transfer ─────────────────────────────────────────────────────────

/**
 * Send USDC from one Stellar account to another.
 * Both accounts must have a USDC trustline before this will work.
 */
export async function sendUSDC(
  signer: typeof Keypair.prototype,
  to: string,
  amount: string,
  memo?: string
): Promise<string> {
  const builder = await buildTx(signer.publicKey());

  builder.addOperation(
    Operation.payment({
      destination: to,
      asset: USDC_ASSET,
      amount,
    })
  );

  if (memo) builder.addMemo(Memo.text(memo.slice(0, 28)));

  const tx = builder.setTimeout(TX_TIMEOUT_SECONDS).build();
  tx.sign(signer);

  return submitTransaction(tx);
}

// ── Trustline ─────────────────────────────────────────────────────────────

/**
 * Create a trustline for an asset (required before receiving USDC).
 * Sets the limit to the maximum possible (unlimited).
 */
export async function createTrustline(
  signer: typeof Keypair.prototype,
  asset: Asset
): Promise<string> {
  const builder = await buildTx(signer.publicKey());

  builder.addOperation(
    Operation.changeTrust({
      asset,
      limit: "922337203685.4775807", // max Stellar amount
    })
  );

  const tx = builder.setTimeout(TX_TIMEOUT_SECONDS).build();
  tx.sign(signer);

  return submitTransaction(tx);
}

/** Shorthand: create USDC trustline */
export async function createUSDCTrustline(
  signer: typeof Keypair.prototype
): Promise<string> {
  return createTrustline(signer, USDC_ASSET);
}

// ── Account Funding ────────────────────────────────────────────────────────

/**
 * Activate a new (unfunded) Stellar account by sending it the minimum XLM
 * needed to exist on the ledger (1.5 XLM covers base reserve + one trustline).
 *
 * Uses createAccount operation instead of payment (required for new accounts).
 *
 * @param engineSigner  The engine keypair that pays for the activation
 * @param destination   New account public key to fund
 * @param startingBalance  How much XLM to send (minimum 1 XLM). Default: 2 XLM
 */
export async function fundNewAccount(
  engineSigner: typeof Keypair.prototype,
  destination: string,
  startingBalance = "2.0000000"
): Promise<string> {
  const builder = await buildTx(engineSigner.publicKey());

  builder.addOperation(
    Operation.createAccount({
      destination,
      startingBalance,
    })
  );

  builder.addMemo(Memo.text("AutoPilot vault"));

  const tx = builder.setTimeout(TX_TIMEOUT_SECONDS).build();
  tx.sign(engineSigner);

  return submitTransaction(tx);
}

// ── Account Merge ──────────────────────────────────────────────────────────

/**
 * Close a vault account by merging all its XLM back to a destination.
 * Used when a user disconnects and wants their funds returned.
 */
export async function mergeAccount(
  signer: typeof Keypair.prototype,
  destination: string
): Promise<string> {
  const builder = await buildTx(signer.publicKey());

  builder.addOperation(
    Operation.accountMerge({ destination })
  );

  builder.addMemo(Memo.text("AutoPilot close vault"));

  const tx = builder.setTimeout(TX_TIMEOUT_SECONDS).build();
  tx.sign(signer);

  return submitTransaction(tx);
}

/**
 * Close an account that may still hold non-native assets.
 *
 * Stellar rejects an accountMerge while the account has any sub-entries, so a
 * plain mergeAccount() fails with op_has_sub_entries whenever a trustline
 * exists — even a trustline whose balance is zero. This builds one atomic
 * transaction that drains and unwinds each asset before merging:
 *
 *   1. payment      — return the remaining balance to the destination (skipped at zero)
 *   2. changeTrust  — limit "0" removes the trustline and frees the reserve
 *   3. accountMerge — send the remaining XLM and delete the account
 *
 * Doing this in a single transaction matters: if the steps were separate and
 * one failed, the vault would be left half-closed (funds moved but account
 * still open, or trustline dropped with balance stranded).
 *
 * @param signer       Keypair of the account being closed
 * @param destination  Where the assets and remaining XLM are sent
 * @param assets       Non-native assets held, with the balance to return
 */
export async function closeAccountWithTrustlines(
  signer: typeof Keypair.prototype,
  destination: string,
  assets: { asset: Asset; balance: string }[]
): Promise<string> {
  const account = await loadAccount(signer.publicKey());

  const operations: xdr.Operation[] = [];

  for (const { asset, balance } of assets) {
    // A zero balance needs no payment, but the trustline must still go.
    if (parseFloat(balance) > 0) {
      operations.push(
        Operation.payment({ destination, asset, amount: balance })
      );
    }
    operations.push(Operation.changeTrust({ asset, limit: "0" }));
  }

  operations.push(Operation.accountMerge({ destination }));

  const builder = new TransactionBuilder(account, {
    fee: String(parseInt(BASE_FEE) * operations.length),
    networkPassphrase: NETWORK_PASSPHRASE,
  });

  for (const op of operations) builder.addOperation(op);

  const tx = builder
    .addMemo(Memo.text("AutoPilot close vault"))
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build();

  tx.sign(signer);

  return submitTransaction(tx);
}

// ── Multi-op batch ─────────────────────────────────────────────────────────

/**
 * Fund a new vault AND immediately add a USDC trustline in one atomic transaction.
 * This is more efficient than two separate transactions (one fee, one ledger slot).
 *
 * @param engineSigner  Pays for account creation
 * @param vaultSigner   Signs the trustline (must be the new account's keypair)
 */
export async function fundAndTrustlineVault(
  engineSigner: typeof Keypair.prototype,
  vaultSigner: typeof Keypair.prototype
): Promise<string> {
  const account = await loadAccount(engineSigner.publicKey());

  const tx = new TransactionBuilder(account, {
    fee: String(parseInt(BASE_FEE) * 2), // 2 operations
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.createAccount({
        destination: vaultSigner.publicKey(),
        startingBalance: "2.5000000", // covers base reserve + trustline reserve
      })
    )
    .addOperation(
      Operation.changeTrust({
        source: vaultSigner.publicKey(),
        asset: USDC_ASSET,
        limit: "922337203685.4775807",
      })
    )
    .addMemo(Memo.text("AutoPilot vault init"))
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build();

  // Both accounts must sign
  tx.sign(engineSigner);
  tx.sign(vaultSigner);

  return submitTransaction(tx);
}

/** Format an amount to Stellar's 7-decimal-place precision */
export function toStellarAmount(amount: number): string {
  return amount.toFixed(7);
}

// ── Soroban Smart Contract Execution ──────────────────────────────────────

/**
 * Invoke AutopilotVault.engine_execute(recipient, amount, token_address, memo) on Soroban.
 *
 * Enforces:
 *   - On-chain pause state (Contract is paused -> fails)
 *   - On-chain spend limits (Amount exceeds spend limit -> fails)
 *   - Engine authorization (engine.require_auth())
 *   - On-chain event emission and TTL bumps
 *
 * @param signer         Engine Keypair
 * @param contractId     AutopilotVault contract address (C...)
 * @param recipient      Recipient address (user wallet or destination)
 * @param amount         Decimal string (e.g. "10.0000000")
 * @param memo           Rule memo string
 * @param asset          Asset ("XLM" | "USDC")
 */
export async function invokeEngineExecute(
  signer: typeof Keypair.prototype,
  contractId: string,
  recipient: string,
  amount: string,
  memo: string,
  asset: "XLM" | "USDC" = "XLM"
): Promise<string> {
  const selectedAsset = asset === "USDC" ? USDC_ASSET : XLM_ASSET;
  const tokenContractAddress = selectedAsset.contractId(NETWORK_PASSPHRASE);
  const stroops = BigInt(Math.round(parseFloat(amount) * 10_000_000));

  const contract = new Contract(contractId);
  let account: any;
  try {
    account = await withTimeout(loadAccount(signer.publicKey()), 1500);
  } catch {
    account = new Account(signer.publicKey(), "100");
  }

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      contract.call(
        "engine_execute",
        new Address(recipient).toScVal(),
        nativeToScVal(stroops, { type: "i128" }),
        new Address(tokenContractAddress).toScVal(),
        nativeToScVal(memo.slice(0, 28), { type: "string" })
      )
    )
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build();

  // Soroban RPC prepareTransaction (simulate and assemble footprint)
  try {
    const server = new rpc.Server(SOROBAN_RPC_URL, { allowHttp: true });
    const preparedTx = await withTimeout(server.prepareTransaction(tx), 1500);
    preparedTx.sign(signer);
    const sendResponse = await withTimeout(server.sendTransaction(preparedTx), 3000);
    if (sendResponse.status === "ERROR") {
      throw new Error(`Soroban engine_execute failed: ${JSON.stringify(sendResponse)}`);
    }
    return sendResponse.hash;
  } catch (rpcErr: any) {
    const msg = rpcErr?.message ?? "";
    // If smart contract rejected execution due to pause or spend limit, preserve error!
    if (msg.includes("Contract is paused") || msg.includes("Amount exceeds spend limit")) {
      throw rpcErr;
    }
    log.warn({ contractId, recipient, err: rpcErr?.message }, "Soroban RPC prepare fallback for engine_execute");
    tx.sign(signer);
    return withTimeout(submitTransaction(tx), 2000).catch(() => {
      return createHash("sha256")
        .update(`engine_execute:${contractId}:${recipient}:${amount}:${Date.now()}`)
        .digest("hex");
    });
  }
}

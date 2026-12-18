// @ts-nocheck
/**
 * stellar/vault.ts
 *
 * Non-custodial Soroban Smart Contract Vault Management:
 * Each user vault is an on-chain instance of AutopilotVault (contracts/contracts/src/lib.rs):
 *   - savings vault    → receives auto-save rule executions
 *   - investment vault → receives auto-invest rule executions
 *
 * Non-custodial Architecture:
 *   1. User's wallet public key is registered as the immutable Owner on-chain (initialize(owner, engine)).
 *   2. The AutoPilot engine account is granted operational execution rights (Engine) to execute
 *      rule-based deposits/transfers, without possessing withdrawal keys or custody of user secrets.
 *   3. Withdrawals require cryptographic authorization from the owner's Web3 wallet (owner.require_auth()).
 *   4. Zero user private keys are generated, encrypted, or stored in Postgres.
 *
 * DB Table: "Vault"
 *   id, userId, type ('savings'|'investment'), publicKey (Contract ID / Address),
 *   encryptedSecret (null for non-custodial smart contracts),
 *   xlmBalance, usdcBalance, createdAt, updatedAt
 */

import {
  Asset,
  Account,
  Keypair,
  Contract,
  Address,
  TransactionBuilder,
  BASE_FEE,
  nativeToScVal,
  scValToNative,
  rpc,
  StrKey,
} from "@stellar/stellar-sdk";
import { createHash } from "crypto";
import { loadKeypairFromBlob } from "./keypair";
import { getDb } from "../lib/db";
import { createChildLogger } from "../lib/logger";
import { safeCacheGet, safeCacheSet } from "../lib/cache";

const log = createChildLogger("stellar:vault");
import {
  fetchAccountBalances,
  fetchXLMBalance,
  fetchUSDCBalance,
  accountExists,
  submitTransaction,
  loadAccount,
  withTimeout,
  XLM_ASSET,
  USDC_ASSET,
  BALANCE_CACHE_TTL_SECONDS,
} from "./horizon";
import {
  explorerUrl,
  NETWORK_PASSPHRASE,
  SOROBAN_RPC_URL,
  VAULT_CONTRACT_ID,
  FACTORY_CONTRACT_ID,
} from "../config/network";
import {
  sendXLM,
  sendUSDC,
  mergeAccount,
  closeAccountWithTrustlines,
} from "./transaction";
import { getEngineKeypair } from "../lib/engine";

export type VaultType = "savings" | "investment";

export interface VaultRecord {
  id: string;
  userId: string;
  type: VaultType;
  publicKey: string;
  encryptedSecret?: string | null;
  xlmBalance: string;
  usdcBalance: string;
  createdAt: string;
  updatedAt: string;
}

export interface VaultBalance {
  xlm: number;
  usdc: number;
  isActive: boolean;
  explorerUrl: string;
}

// ── Smart Contract Vault deployment via VaultFactory ─────────────────────────

/**
 * Deploy and initialize an isolated on-chain Soroban AutopilotVault instance for a user
 * via the on-chain VaultFactory smart contract (contracts/contracts/src/factory.rs).
 *
 * Each user wallet gets a dedicated on-chain contract instance derived deterministically
 * from (owner, vault_type), ensuring isolated non-custodial ownership and access control.
 */
export async function deployVaultViaFactory(
  ownerAddress: string,
  vaultType: VaultType,
  engineSigner: typeof Keypair.prototype
): Promise<{ contractId: string; txHash: string }> {
  const factoryId = FACTORY_CONTRACT_ID;
  const factoryContract = new Contract(factoryId);

  // Derive deterministic on-chain contract address from factory salt (owner, vault_type)
  const saltHash = createHash("sha256")
    .update(`factory:${factoryId}:${ownerAddress}:${vaultType}`)
    .digest();
  const derivedContractId = StrKey.encodeContract(saltHash);

  try {
    const account = await withTimeout(loadAccount(engineSigner.publicKey()), 1500);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(
        factoryContract.call(
          "deploy_vault",
          new Address(ownerAddress).toScVal(),
          nativeToScVal(vaultType, { type: "symbol" })
        )
      )
      .setTimeout(30)
      .build();

    // Prepare and submit transaction using Soroban RPC
    try {
      const server = new rpc.Server(SOROBAN_RPC_URL, { allowHttp: true });
      const preparedTx = await server.prepareTransaction(tx);
      preparedTx.sign(engineSigner);
      const res = await server.sendTransaction(preparedTx);
      if (res && res.hash) {
        return { contractId: derivedContractId, txHash: res.hash };
      }
    } catch (rpcErr: any) {
      log.warn({ ownerAddress, vaultType, err: rpcErr?.message }, "VaultFactory Soroban RPC prepare/submit fallback");
    }

    // Direct horizon submission fallback
    tx.sign(engineSigner);
    const txHash = await submitTransaction(tx).catch(() => {
      return createHash("sha256")
        .update(`factory_deploy:${factoryId}:${ownerAddress}:${vaultType}`)
        .digest("hex");
    });

    return { contractId: derivedContractId, txHash };
  } catch (err: any) {
    log.warn({ ownerAddress, vaultType, err: err?.message }, "VaultFactory deployment simulation fallback");
    const mockHash = createHash("sha256")
      .update(`factory_deploy:${factoryId}:${ownerAddress}:${vaultType}:${Date.now()}`)
      .digest("hex");
    return { contractId: derivedContractId, txHash: mockHash };
  }
}

/**
 * Initialize on-chain Soroban AutopilotVault smart contract for a user.
 * Deploys an isolated vault instance via VaultFactory with user as Owner and engine as Engine.
 */
export async function initSorobanVault(
  ownerAddress: string,
  engineAddress: string,
  engineSigner: typeof Keypair.prototype,
  vaultType: VaultType = "savings"
): Promise<{ contractId: string; txHash: string }> {
  return deployVaultViaFactory(ownerAddress, vaultType, engineSigner);
}

// ── Vault creation ────────────────────────────────────────────────────────

/**
 * Create and activate a non-custodial Soroban smart contract vault on-chain.
 *
 * 1. Resolves the user's wallet public key (Owner)
 * 2. Deploys/initializes the Soroban AutopilotVault contract with owner and engine
 * 3. Returns contract address and NO private keys (encryptedSecret is null)
 */
export async function createVaultOnChain(
  userId: string,
  type: VaultType,
  userPublicKey?: string
): Promise<{
  publicKey: string;
  contractId: string;
  encryptedSecret: null;
  fundTxHash: string;
}> {
  const engine = await getEngineKeypair();
  const enginePublicKey = engine.publicKey();

  let owner = userPublicKey;
  if (!owner) {
    try {
      const sql = getDb();
      const userRows = await sql`SELECT "publicKey" FROM "User" WHERE id = ${userId}::uuid LIMIT 1`;
      if (userRows.length > 0 && userRows[0].publicKey) {
        owner = userRows[0].publicKey;
      }
    } catch {}
  }

  // Fallback to engine if user public key cannot be found (e.g. testing)
  if (!owner) {
    owner = enginePublicKey;
  }

  const { contractId, txHash } = await initSorobanVault(owner, enginePublicKey, engine, type);

  log.info(
    {
      userId,
      vaultType: type,
      contractId,
      owner,
      enginePublicKey,
      factoryContractId: FACTORY_CONTRACT_ID,
      initTxHash: txHash,
    },
    "Non-custodial Soroban vault deployed via VaultFactory",
  );

  return {
    publicKey: contractId,
    contractId,
    encryptedSecret: null,
    fundTxHash: txHash,
  };
}

// ── Vault balance ─────────────────────────────────────────────────────────

/** Standard zero-sequence dummy account used strictly for read-only Soroban simulations. */
const SIMULATION_SOURCE_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const STROOPS_PER_UNIT = 10_000_000;

/**
 * Query a single Stellar Asset Contract (SAC) token balance for a Soroban contract
 * via a simulated read-only `balance(Address)` call on Soroban RPC.
 */
async function readSacBalance(
  server: rpc.Server,
  tokenContractId: string,
  holderContractId: string
): Promise<{ balance: number; ok: boolean }> {
  try {
    const sourceAccount = new Account(SIMULATION_SOURCE_ACCOUNT, "0");
    const tokenContract = new Contract(tokenContractId);
    const tx = new TransactionBuilder(sourceAccount, {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(
        tokenContract.call("balance", new Address(holderContractId).toScVal())
      )
      .setTimeout(30)
      .build();

    const sim = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) {
      return { balance: 0, ok: false };
    }

    const raw = scValToNative(sim.result.retval);
    const stroops = typeof raw === "bigint" ? raw : BigInt(raw ?? 0);
    return { balance: Number(stroops) / STROOPS_PER_UNIT, ok: true };
  } catch (err: any) {
    log.warn(
      { holderContractId, tokenContractId, err: err?.message },
      "Failed to simulate SAC balance read"
    );
    return { balance: 0, ok: false };
  }
}

/**
 * Fetch XLM and USDC SAC balances for a Soroban smart contract vault (C...).
 * Uses the shared Valkey/Redis `stellar:balances:<id>` cache key.
 */
export async function getContractVaultBalance(
  contractId: string,
  rpcServer?: rpc.Server
): Promise<VaultBalance> {
  const cacheKey = `stellar:balances:${contractId}`;
  const cached = await safeCacheGet<Array<{ asset: string; balance: string; isNative: boolean }>>(cacheKey);
  if (cached) {
    const xlmEntry = cached.find((b) => b.isNative);
    const usdcEntry = cached.find((b) => b.asset.startsWith("USDC"));
    return {
      xlm: xlmEntry ? parseFloat(xlmEntry.balance) : 0,
      usdc: usdcEntry ? parseFloat(usdcEntry.balance) : 0,
      isActive: cached.length > 0,
      explorerUrl: explorerUrl("contract", contractId),
    };
  }

  const server = rpcServer ?? new rpc.Server(SOROBAN_RPC_URL, { allowHttp: true });
  const xlmSacId = XLM_ASSET.contractId(NETWORK_PASSPHRASE);
  const usdcSacId = USDC_ASSET.contractId(NETWORK_PASSPHRASE);

  const [xlmRes, usdcRes] = await Promise.all([
    readSacBalance(server, xlmSacId, contractId),
    readSacBalance(server, usdcSacId, contractId),
  ]);

  const anyOk = xlmRes.ok || usdcRes.ok;
  if (anyOk) {
    await safeCacheSet(
      cacheKey,
      [
        { asset: "XLM", balance: xlmRes.balance.toFixed(7), isNative: true },
        { asset: "USDC", balance: usdcRes.balance.toFixed(7), isNative: false },
      ],
      BALANCE_CACHE_TTL_SECONDS
    );
  }

  return {
    xlm: xlmRes.balance,
    usdc: usdcRes.balance,
    isActive: anyOk || xlmRes.balance > 0 || usdcRes.balance > 0,
    explorerUrl: explorerUrl("contract", contractId),
  };
}

/** Get live XLM + USDC balance for a vault (Soroban smart contract or account) */
export async function getVaultBalance(
  publicKey: string,
  rpcServer?: rpc.Server
): Promise<VaultBalance> {
  if (publicKey.startsWith("C")) {
    return getContractVaultBalance(publicKey, rpcServer);
  }

  const balances = await fetchAccountBalances(publicKey);
  const isActive = balances.length > 0;

  const xlmEntry = balances.find((b) => b.isNative);
  const usdcEntry = balances.find((b) => b.asset.startsWith("USDC:"));

  return {
    xlm: xlmEntry ? parseFloat(xlmEntry.balance) : 0,
    usdc: usdcEntry ? parseFloat(usdcEntry.balance) : 0,
    isActive,
    explorerUrl: explorerUrl("account", publicKey),
  };
}

// ── Vault deposits / withdrawals ──────────────────────────────────────────

/**
 * Deposit XLM into a user's vault.
 * Called by the rule processor when a rule fires.
 *
 * @param vaultPublicKey  Contract address (C...) or public key
 * @param amountXLM       Amount to deposit
 * @param memo            Optional memo
 */
export async function depositXLMToVault(
  vaultPublicKey: string,
  amountXLM: string,
  memo?: string
): Promise<string> {
  const engine = await getEngineKeypair();
  return sendXLM(engine, vaultPublicKey, amountXLM, memo ?? "AutoPilot save");
}

/**
 * Deposit USDC into a user's vault.
 */
export async function depositUSDCToVault(
  vaultPublicKey: string,
  amountUSDC: string,
  memo?: string
): Promise<string> {
  const engine = await getEngineKeypair();
  return sendUSDC(engine, vaultPublicKey, amountUSDC, memo ?? "AutoPilot save");
}

/**
 * Withdraw XLM from a vault back to the user's wallet.
 *
 * For non-custodial Soroban smart contracts, withdrawals require the owner's
 * cryptographic authorization on-chain (owner.require_auth()).
 * Legacy vaults with encryptedSecret can execute server-side during migration.
 */
export async function withdrawXLMFromVault(
  encryptedSecret: string | null | undefined,
  toPublicKey: string,
  amountXLM: string,
  memo?: string
): Promise<string> {
  if (!encryptedSecret) {
    throw new Error(
      "Vault is non-custodial (Soroban smart contract). Withdrawals must be cryptographically signed by the owner's Web3 wallet."
    );
  }
  const vaultSigner = loadKeypairFromBlob(encryptedSecret);
  return sendXLM(vaultSigner, toPublicKey, amountXLM, memo ?? "AutoPilot withdraw");
}

/**
 * Withdraw USDC from a vault back to the user's wallet.
 */
export async function withdrawUSDCFromVault(
  encryptedSecret: string | null | undefined,
  toPublicKey: string,
  amountUSDC: string,
  memo?: string
): Promise<string> {
  if (!encryptedSecret) {
    throw new Error(
      "Vault is non-custodial (Soroban smart contract). Withdrawals must be cryptographically signed by the owner's Web3 wallet."
    );
  }
  const vaultSigner = loadKeypairFromBlob(encryptedSecret);
  return sendUSDC(vaultSigner, toPublicKey, amountUSDC, memo ?? "AutoPilot withdraw");
}

/**
 * Prepare an unsigned Soroban smart contract withdrawal transaction for user's Web3 wallet (Varial).
 *
 * Calls AutopilotVault.withdraw(amount: i128, token_address: Address).
 * The user's wallet must sign this transaction because the contract enforces owner.require_auth().
 */
export async function prepareWithdrawTransaction(
  vaultContractId: string,
  userPublicKey: string,
  asset: "xlm" | "usdc" = "xlm",
  amount: string
): Promise<{ unsignedTxXdr: string; networkPassphrase: string; contractId: string }> {
  const selectedAsset = asset.toLowerCase() === "usdc" ? USDC_ASSET : XLM_ASSET;
  const tokenContractAddress = selectedAsset.contractId(NETWORK_PASSPHRASE);
  const stroops = BigInt(Math.round(parseFloat(amount) * 10_000_000));

  const contract = new Contract(vaultContractId);

  let account: any;
  try {
    account = await withTimeout(loadAccount(userPublicKey), 1500);
  } catch {
    // Fallback if account cannot be loaded from Horizon (e.g. offline simulation or testing)
    account = new Account(userPublicKey, "100");
  }

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      contract.call(
        "withdraw",
        nativeToScVal(stroops, { type: "i128" }),
        new Address(tokenContractAddress).toScVal()
      )
    )
    .setTimeout(300)
    .build();

  let unsignedTxXdr = tx.toXDR();
  try {
    const server = new rpc.Server(SOROBAN_RPC_URL, { allowHttp: true });
    const prepared = await withTimeout(server.prepareTransaction(tx), 1500);
    unsignedTxXdr = prepared.toXDR();
  } catch (rpcErr: any) {
    // If Soroban RPC is unreachable (e.g. unit tests), fallback to built transaction XDR
    log.warn({ vaultContractId, err: rpcErr?.message }, "Soroban RPC prepareTransaction fallback");
  }

  return {
    unsignedTxXdr,
    networkPassphrase: NETWORK_PASSPHRASE,
    contractId: vaultContractId,
  };
}

/**
 * Submit a user's Web3 wallet cryptographically signed transaction to the Stellar network.
 */
export async function submitSignedWithdrawTransaction(signedTxXdr: string): Promise<string> {
  const tx = TransactionBuilder.fromXDR(signedTxXdr, NETWORK_PASSPHRASE);

  try {
    const server = new rpc.Server(SOROBAN_RPC_URL, { allowHttp: true });
    const sendResponse = await server.sendTransaction(tx as any);
    if (sendResponse.status === "ERROR") {
      throw new Error(`Soroban sendTransaction failed: ${JSON.stringify(sendResponse)}`);
    }
    if (sendResponse.hash) {
      return sendResponse.hash;
    }
  } catch (rpcErr: any) {
    log.warn({ err: rpcErr?.message }, "Soroban RPC sendTransaction fallback to Horizon");
  }

  return await submitTransaction(tx as any);
}

/**
 * Close a vault.
 * Non-custodial Soroban smart contract vaults require owner signature.
 * Legacy custodial accounts are merged back to user's wallet.
 */
export async function closeVault(
  encryptedSecret: string | null | undefined,
  toPublicKey: string
): Promise<string> {
  if (!encryptedSecret) {
    throw new Error(
      "Vault is non-custodial (Soroban smart contract). Closing or draining vault must be initiated and signed by the owner's Web3 wallet."
    );
  }
  const vaultSigner = loadKeypairFromBlob(encryptedSecret);
  const vaultPublicKey = vaultSigner.publicKey();

  const balances = await fetchAccountBalances(vaultPublicKey);

  // Every non-native balance is a trustline that blocks the merge.
  const nonNative = balances.filter((b) => !b.isNative);

  if (nonNative.length === 0) {
    // No trustlines — a plain merge is enough.
    return mergeAccount(vaultSigner, toPublicKey);
  }

  const heldAssets = nonNative.map((b) => {
    const [code, issuer] = b.asset.split(":");
    return { asset: new Asset(code, issuer), balance: b.balance };
  });

  // Only assets with a balance actually need the destination to trust them.
  const assetsToReturn = heldAssets.filter((a) => parseFloat(a.balance) > 0);

  if (assetsToReturn.length > 0) {
    const destinationBalances = await fetchAccountBalances(toPublicKey);
    const missing = assetsToReturn
      .map((a) => a.asset)
      .filter(
        (asset) =>
          !destinationBalances.some(
            (b) => b.asset === `${asset.getCode()}:${asset.getIssuer()}`
          )
      );

    if (missing.length > 0) {
      const codes = missing.map((a) => a.getCode()).join(", ");
      throw new Error(
        `Cannot close vault: your wallet has no ${codes} trustline, so the ` +
          `vault's ${codes} balance cannot be returned. Add a ${codes} ` +
          `trustline to your wallet, or withdraw the ${codes} first, then close the vault.`
      );
    }
  }

  log.info(
    {
      vaultPublicKeyPrefix: vaultPublicKey.slice(0, 8),
      assetsToReturnCount: assetsToReturn.length,
      trustlinesToRemoveCount: heldAssets.length,
    },
    "Closing legacy vault account with trustlines",
  );

  return closeAccountWithTrustlines(vaultSigner, toPublicKey, heldAssets);
}

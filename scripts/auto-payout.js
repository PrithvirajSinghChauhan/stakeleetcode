#!/usr/bin/env node

/**
 * MVP payout automation for the LeetCode challenge vault.
 *
 * - Scans Horizon payments to the stake vault account.
 * - Reads Soroban contract storage to see which challenges are settled.
 * - Sends the staked XLM back to the winner (or platform) once verified.
 *
 * This script is intentionally simple: configuration values are hard-coded,
 * no retries/backoff are implemented, and it trusts the contract to contain
 * authoritative challenge outcomes. Use only on testnet for experimentation.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  Asset,
  BASE_FEE,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
  Server as HorizonServer,
  xdr as stellarXdr
} from 'stellar-sdk';
import {
  Address,
  SorobanRpc,
  nativeToScVal,
  scValToNative
} from '@stellar/soroban-client';

// --------------------------- Configuration --------------------------- //

const CONFIG = {
  horizonUrl: 'https://horizon-testnet.stellar.org',
  sorobanRpcUrl: 'https://soroban-testnet.stellar.org',
  networkPassphrase: Networks.TESTNET,
  contractId: 'CC5WC6EUFXOGSI52OXTYVY5U6YYVYR7IVH6NQ2NM25EZHBY6OQVXGSVO',
  stakeVaultSecret: 'SBXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
  platformAddress: 'GCB2Z3XA2OB4HFCZFUSZPXBT3PFCBT6NV5UTELE2DKCNOSV7K4VTIKVM',
  horizonPageLimit: 200
};

if (!CONFIG.stakeVaultSecret || CONFIG.stakeVaultSecret.includes('X')) {
  console.error('\n⚠️  Update CONFIG.stakeVaultSecret with your testnet secret key before running this script.\n');
  process.exit(1);
}

const VAULT_KEYPAIR = Keypair.fromSecret(CONFIG.stakeVaultSecret);
const VAULT_PUBLIC = VAULT_KEYPAIR.publicKey();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STATE_PATH = path.join(__dirname, 'payout-state.json');

const horizon = new HorizonServer(CONFIG.horizonUrl);
const soroban = new SorobanRpc.Server(CONFIG.sorobanRpcUrl, { allowHttp: true });
const contractAddress = new Address(CONFIG.contractId);

// ------------------------------ Helpers ------------------------------ //

function loadState() {
  if (!fs.existsSync(STATE_PATH)) {
    return { processedChallenges: {} };
  }
  try {
    const raw = fs.readFileSync(STATE_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.warn('Failed to read state file, starting fresh:', err.message);
    return { processedChallenges: {} };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function normalizeValue(value) {
  if (value instanceof Map) {
    const obj = {};
    for (const [key, val] of value.entries()) {
      obj[key] = normalizeValue(val);
    }
    return obj;
  }
  if (Array.isArray(value)) {
    return value.map(normalizeValue);
  }
  if (typeof value === 'bigint') {
    return value;
  }
  if (value && typeof value === 'object') {
    if (typeof value.toString === 'function') {
      return value.toString();
    }
  }
  return value;
}

async function readContractSlot(keyScVal) {
  const ledgerKey = stellarXdr.LedgerKey.contractData(
    new stellarXdr.LedgerKeyContractData({
      contract: contractAddress.toScAddress(),
      key: keyScVal,
      durability: stellarXdr.ContractDataDurability.persistent()
    })
  );

  const response = await soroban.getLedgerEntries([ledgerKey]);
  const entry = response.entries?.[0];
  if (!entry) {
    return null;
  }

  const ledgerEntry = stellarXdr.LedgerEntry.fromXDR(entry.xdr, 'base64');
  const contractData = ledgerEntry.data.contractData();
  const val = contractData.val();
  return normalizeValue(scValToNative(val));
}

async function getPlatformAddress() {
  const platformVal = await readContractSlot(nativeToScVal('PLATFORM', { type: 'symbol' }));
  return typeof platformVal === 'string' ? platformVal : CONFIG.platformAddress;
}

async function fetchChallengeCount() {
  const counterVal = await readContractSlot(nativeToScVal('COUNTER', { type: 'symbol' }));
  if (counterVal === null || counterVal === undefined) {
    return 0;
  }
  if (typeof counterVal === 'bigint') {
    return Number(counterVal);
  }
  return Number(counterVal);
}

async function fetchChallenge(challengeId) {
  const key = nativeToScVal(BigInt(challengeId), { type: 'u64' });
  const raw = await readContractSlot(key);
  if (!raw) {
    return null;
  }
  return raw;
}

async function findStakePayment(challengeId) {
  const response = await horizon
    .payments()
    .forAccount(VAULT_PUBLIC)
    .join('transactions')
    .order('desc')
    .limit(CONFIG.horizonPageLimit)
    .call();

  return response.records.find((record) => {
    if (record.type !== 'payment') return false;
    if (record.to !== VAULT_PUBLIC) return false;
    const memoType = record.transaction?.memo_type;
    const memo = record.transaction?.memo;
    return memoType === 'id' && memo === challengeId.toString();
  });
}

async function sendPayout(destination, amount, memoId) {
  const account = await horizon.loadAccount(VAULT_PUBLIC);

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: CONFIG.networkPassphrase
  })
    .addOperation(Operation.payment({
      destination,
      asset: Asset.native(),
      amount
    }))
    .addMemo(Memo.id(memoId.toString()))
    .setTimeout(60)
    .build();

  tx.sign(VAULT_KEYPAIR);
  const result = await horizon.submitTransaction(tx);
  return result.hash;
}

// ------------------------------ Workflow ----------------------------- //

async function processChallenge(challengeId, state, platformAddress) {
  const challenge = await fetchChallenge(challengeId);
  if (!challenge) {
    return { status: 'missing' };
  }

  const settled = Boolean(challenge.is_settled);
  if (!settled) {
    return { status: 'pending' };
  }

  if (state.processedChallenges[challengeId]) {
    return { status: 'skipped', reason: 'already processed' };
  }

  const winner = challenge.is_completed ? challenge.user : platformAddress;
  if (!winner) {
    return { status: 'error', reason: 'winner-undetermined' };
  }

  const paymentRecord = await findStakePayment(challengeId);
  if (!paymentRecord) {
    return { status: 'error', reason: 'stake-payment-not-found' };
  }

  const amount = paymentRecord.amount;
  const source = paymentRecord.from;
  const originalTx = paymentRecord.transaction_hash;

  const payoutHash = await sendPayout(winner, amount, challengeId);

  state.processedChallenges[challengeId] = {
    payoutHash,
    at: new Date().toISOString(),
    winner,
    amount,
    originalTx,
    source
  };
  saveState(state);

  return { status: 'paid', payoutHash, winner, amount };
}

async function main() {
  console.log('🔄 Starting payout scan...');

  const state = loadState();
  const platformAddress = await getPlatformAddress();
  const totalChallenges = await fetchChallengeCount();

  if (!totalChallenges) {
    console.log('No challenges recorded on-chain yet.');
    return;
  }

  console.log(`Found ${totalChallenges} challenges in contract storage.`);

  for (let id = 1; id <= totalChallenges; id += 1) {
    try {
      const result = await processChallenge(id, state, platformAddress);
      switch (result.status) {
        case 'missing':
          console.log(`• #${id}: not present in storage (skipping)`);
          break;
        case 'pending':
          console.log(`• #${id}: still pending verification`);
          break;
        case 'skipped':
          console.log(`• #${id}: already processed`);
          break;
        case 'error':
          console.warn(`• #${id}: unable to pay out (${result.reason})`);
          break;
        case 'paid':
          console.log(`• #${id}: payout sent to ${result.winner} (${result.amount} XLM) [${result.payoutHash}]`);
          break;
        default:
          console.log(`• #${id}: unhandled status ${result.status}`);
      }
    } catch (error) {
      console.error(`• #${id}: unexpected error`, error);
    }
  }

  console.log('✅ Scan complete.');
}

main().catch((error) => {
  console.error('Payout script failed:', error);
  process.exit(1);
});

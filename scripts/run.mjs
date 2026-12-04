import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageLoadedAccountsDataSizeLimit,
  signTransactionMessageWithSigners,
} from '@solana/kit';
import { connect } from './rpc.mjs';

const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
const FALCON = 1;
const XMSS = 2;
const encoder = getAddressEncoder();
const signerBinary = process.env.PQ_DEMO_SIGNER ?? fileURLToPath(
  new URL('../target/release/pq-vault-demo-signer', import.meta.url),
);

const [endpoint, programArg, payerFile, outputFile] = process.argv.slice(2);
if (!endpoint || !programArg || !payerFile || !outputFile) {
  throw new Error('usage: npm run demo -- RPC_URL PROGRAM_ADDRESS PAYER_KEYPAIR OUTPUT_JSON');
}
const { network, rpc } = await connect(endpoint);
const program = address(programArg);
const payerKey = JSON.parse(await readFile(payerFile, 'utf8'));
assert.ok(Array.isArray(payerKey) && payerKey.length === 64);
assert.ok(payerKey.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255));
const payer = await createKeyPairSignerFromBytes(Uint8Array.from(payerKey));
const recipient = (await generateKeyPairSigner()).address;
const instance = randomBytes(16);
const [vault] = await getProgramDerivedAddress({
  programAddress: program,
  seeds: ['pq-vault', encoder.encode(payer.address), instance],
});
const keyDirectory = await mkdtemp(join(tmpdir(), 'pq-vault-demo-'));
let lastConfirmedSlot = 0;

try {
  const result = await run();
  await writeFile(outputFile, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await rm(keyDirectory, { recursive: true });
}

async function run() {
  const keys = JSON.parse(runSigner('init', keyDirectory));
  const receipts = {};
  const snapshots = {};
  const initData = Buffer.concat([
    Buffer.of(0), instance, Buffer.from(keys.falcon, 'hex'), Buffer.from(keys.xmss, 'hex'),
  ]);
  receipts.initialize = await send(await build(initData, [
    { address: payer.address, role: AccountRole.WRITABLE_SIGNER },
    { address: vault, role: AccountRole.WRITABLE },
    { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
  ]));
  snapshots.initial = await readVault();
  assertState(snapshots.initial, { scheme: FALCON, epoch: 0, nonce: 0, nextLeaf: 0 });

  const firstSpend = spendInstruction(FALCON, 0, 0, 1_000_000);
  receipts.falconSpend = await send(await build(firstSpend, spendAccounts()));
  snapshots.beforeCutover = await readVault();
  assertState(snapshots.beforeCutover, { scheme: FALCON, epoch: 0, nonce: 1, nextLeaf: 0 });
  assert.equal(snapshots.beforeCutover.lamports, snapshots.initial.lamports - 1_000_000);

  const queuedData = spendInstruction(FALCON, 0, 1, 250_000);
  const queued = await build(queuedData, spendAccounts());
  const queuedSimulation = await rpc('simulateTransaction', [queued.wire, {
    encoding: 'base64', commitment: 'confirmed', sigVerify: true,
  }]);
  assert.equal(queuedSimulation.value.err, null, 'the exact queued transaction must be valid before cutover');

  const epoch = Buffer.alloc(4);
  const recoverySignature = sign('xmss', 'pq-vault/cutover/v1', [epoch]);
  receipts.cutover = await send(await build(Buffer.concat([Buffer.of(2), epoch, recoverySignature]), [
    { address: vault, role: AccountRole.WRITABLE },
  ]));
  snapshots.afterCutover = await readVault();
  assertState(snapshots.afterCutover, { scheme: XMSS, epoch: 1, nonce: 1, nextLeaf: 1 });
  assert.equal(snapshots.afterCutover.lamports, snapshots.beforeCutover.lamports);

  // Submit the unchanged transaction, including its original fee-payer signature.
  receipts.oldQueuedRejected = await send(queued, 0x7100);
  const freshFalcon = spendInstruction(FALCON, 1, 1, 250_000);
  receipts.retiredSignerRejected = await send(await build(freshFalcon, spendAccounts()), 0x7101);
  snapshots.afterRejections = await readVault();
  assert.deepEqual(snapshots.afterRejections, snapshots.afterCutover);

  const finalSpend = spendInstruction(XMSS, 1, 1, 700_000);
  receipts.xmssSpend = await send(await build(finalSpend, spendAccounts()));
  snapshots.final = await readVault();
  assertState(snapshots.final, { scheme: XMSS, epoch: 1, nonce: 2, nextLeaf: 2 });
  assert.equal(snapshots.final.lamports, snapshots.afterCutover.lamports - 700_000);
  const recipientBalance = await rpc('getBalance', [recipient, { commitment: 'confirmed' }]);
  assert.equal(recipientBalance.value, 1_700_000);

  return {
    network, program, vault, recipient, transactionVersion: 1,
    schemes: { before: 'Falcon-512', after: 'Blueshift DKKW25 XMSS (height 8)' },
    signatureBytes: { falcon: firstSpend.length - 22, xmss: finalSpend.length - 22 },
    queuedBeforeCutover: {
      signature: queued.signature, wireSha256: queued.sha256, valid: true,
      simulationSlot: queuedSimulation.context.slot,
      simulatedComputeUnits: queuedSimulation.value.unitsConsumed,
    },
    snapshots, receipts, recipientBalance: recipientBalance.value,
  };
}

function runSigner(...args) {
  return execFileSync(signerBinary, args, { encoding: 'utf8' }).trim();
}

function sign(scheme, domain, fields) {
  const digest = createHash('sha256')
    .update(Buffer.concat([Buffer.from(domain), encoder.encode(program), encoder.encode(vault), ...fields]))
    .digest('hex');
  return Buffer.from(runSigner(scheme, keyDirectory, digest), 'hex');
}

function spendInstruction(scheme, epoch, nonce, amount) {
  const header = Buffer.alloc(21);
  header.writeUInt8(scheme, 0);
  header.writeUInt32LE(epoch, 1);
  header.writeBigUInt64LE(BigInt(nonce), 5);
  header.writeBigUInt64LE(BigInt(amount), 13);
  const signature = sign(scheme === FALCON ? 'falcon' : 'xmss', 'pq-vault/spend/v1', [
    encoder.encode(recipient), header,
  ]);
  return Buffer.concat([Buffer.of(1), header, signature]);
}

function spendAccounts() {
  return [
    { address: vault, role: AccountRole.WRITABLE },
    { address: recipient, role: AccountRole.WRITABLE },
  ];
}

async function build(data, accounts) {
  const latest = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  let message = createTransactionMessage({ version: 1 });
  message = setTransactionMessageFeePayerSigner(payer, message);
  message = setTransactionMessageLifetimeUsingBlockhash({
    blockhash: latest.value.blockhash,
    lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight),
  }, message);
  message = setTransactionMessageComputeUnitLimit(600_000, message);
  message = setTransactionMessageLoadedAccountsDataSizeLimit(4 * 1024 * 1024, message);
  message = appendTransactionMessageInstruction({ programAddress: program, accounts, data }, message);
  const transaction = await signTransactionMessageWithSigners(message);
  const wire = getBase64EncodedWireTransaction(transaction);
  const bytes = Buffer.from(wire, 'base64');
  return {
    signature: getSignatureFromTransaction(transaction),
    wire, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

async function send(packet, expectedError) {
  const signature = await rpc('sendTransaction', [packet.wire, {
    encoding: 'base64', skipPreflight: true, preflightCommitment: 'confirmed', maxRetries: 5,
  }]);
  assert.equal(signature, packet.signature);
  console.error(`submitted ${signature}`);
  const result = await waitForReceipt(signature);
  const [encoded, encoding] = result.transaction;
  assert.equal(encoding, 'base64');
  const bytes = Buffer.from(encoded, 'base64');
  assert.equal(bytes.length, packet.bytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), packet.sha256);
  const error = expectedError === undefined ? null : { InstructionError: [0, { Custom: expectedError }] };
  assert.deepEqual(result.meta.err, error, `unexpected execution result for ${signature}`);
  assert.equal(result.version, 1);
  assert.ok(Number.isInteger(result.meta.computeUnitsConsumed));
  lastConfirmedSlot = Math.max(lastConfirmedSlot, result.slot);
  return {
    signature, slot: result.slot, bytes: bytes.length, wireSha256: packet.sha256,
    computeUnits: result.meta.computeUnitsConsumed, error: result.meta.err,
  };
}

async function waitForReceipt(signature) {
  for (let i = 0; i < 45; i++) {
    const result = await rpc('getTransaction', [signature, {
      encoding: 'base64', commitment: 'confirmed', maxSupportedTransactionVersion: 1,
    }]);
    if (result !== null) return result;
    await setTimeout(700);
  }
  throw new Error(`no confirmed receipt for ${signature}`);
}

async function readVault() {
  const { value } = await rpc('getAccountInfo', [vault, {
    encoding: 'base64', commitment: 'confirmed', minContextSlot: lastConfirmedSlot,
  }]);
  assert.ok(value, 'missing vault');
  assert.equal(value.owner, program);
  const bytes = Buffer.from(value.data[0], 'base64');
  assert.equal(bytes.subarray(0, 4).toString(), 'PQV1');
  return {
    address: vault, owner: value.owner, lamports: value.lamports,
    scheme: bytes.readUInt8(4), epoch: bytes.readUInt32LE(5),
    nonce: Number(bytes.readBigUInt64LE(9)), nextLeaf: bytes.readUInt32LE(17),
  };
}

function assertState(actual, expected) {
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(actual[name], value, `unexpected vault ${name}`);
  }
}

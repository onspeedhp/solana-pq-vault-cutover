import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressDecoder,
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

const [endpoint, vaultProgramArg, payerFile, outputFile, sdkDist] = process.argv.slice(2);
if (!endpoint || !vaultProgramArg || !payerFile || !outputFile || !sdkDist) {
  throw new Error('usage: npm run demo:vector -- RPC_URL VAULT_PROGRAM PAYER_KEYPAIR OUTPUT_JSON VECTOR_SDK_DIST');
}
const { network, rpc } = await connect(endpoint);
const vaultProgram = address(vaultProgramArg);
const sdkDir = pathToFileURL(resolve(sdkDist) + '/');
const sdk = Object.assign({}, ...await Promise.all([
  'scheme.js', 'instructions.js', 'digest.js', 'schemes/falcon512.js', 'schemes/xmss.js',
].map(file => import(new URL(file, sdkDir)))));
const { PublicKey, TransactionInstruction, SystemProgram } =
  createRequire(new URL('instructions.js', sdkDir))('@solana/web3.js');
const vectorProgram = address(sdk.PROGRAM_ID.toBase58());
let lastConfirmedSlot = 0;
assert.equal((await readAccount(vectorProgram)).executable, true, 'Vector must be deployed');
assert.equal((await readAccount(vaultProgram)).executable, true, 'vault must be deployed');

const signerBinary = process.env.PQ_DEMO_SIGNER ?? fileURLToPath(
  new URL('../target/release/pq-vault-demo-signer', import.meta.url),
);
const payerBytes = JSON.parse(await readFile(payerFile, 'utf8'));
assert.ok(Array.isArray(payerBytes) && payerBytes.length === 64);
assert.ok(payerBytes.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255));
const payer = await createKeyPairSignerFromBytes(Uint8Array.from(payerBytes));
const payerKey = new PublicKey(payer.address);
const recipient = (await generateKeyPairSigner()).address;
const instance = randomBytes(16);
const [vault] = await getProgramDerivedAddress({
  programAddress: vaultProgram,
  seeds: ['vector-vault', payerKey.toBytes(), instance],
});
const vaultKey = new PublicKey(vault);
const decoder = getAddressDecoder();
const keyDir = await mkdtemp(join(tmpdir(), 'pq-vector-vault-'));

try {
  const result = await run();
  await writeFile(outputFile, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await rm(keyDir, { recursive: true });
}

async function run() {
  const keys = JSON.parse(hostSigner('init'));
  const falcon = vectorAccount(sdk.FALCON512, keys.falcon);
  const xmss = vectorAccount(sdk.XMSS, keys.xmss);
  const receipts = {};
  const snapshots = {};
  receipts.initializeFalcon = await send([sdk.createInitializeFalcon512(payerKey, falcon.identity)]);
  receipts.initializeXmss = await send([sdk.createInitializeXmss(payerKey, xmss.identity)]);
  receipts.initializeVault = await send([vaultInstruction(
    [meta(payerKey, true, true), meta(vaultKey, true), meta(SystemProgram.programId),
      meta(sdk.PROGRAM_ID), meta(falcon.key), meta(xmss.key)],
    Buffer.concat([Buffer.of(0), instance]),
  )]);
  snapshots.initial = await snapshot(falcon, xmss);
  checkVault(snapshots.initial, { epoch: 0, nonce: 0 });

  const firstSpend = await authorized(falcon, spend(falcon, 0, 0, 1_000_000));
  receipts.falconSpend = await submit(firstSpend);
  snapshots.beforeCutover = await snapshot(falcon, xmss);
  checkVault(snapshots.beforeCutover, {
    nonce: 1, lamports: snapshots.initial.lamports - 1_000_000,
  });
  assert.notEqual(snapshots.beforeCutover.falconNonce, snapshots.initial.falconNonce);

  const queued = await authorized(falcon, spend(falcon, 0, 1, 250_000));
  const simulated = await rpc('simulateTransaction', [queued.wire, {
    encoding: 'base64', commitment: 'confirmed', sigVerify: true, minContextSlot: lastConfirmedSlot,
  }]);
  assert.equal(simulated.value.err, null, JSON.stringify(simulated.value.logs));

  const takeover = vaultInstruction(
    [meta(vaultKey, true), meta(xmss.key, false, true)],
    Buffer.of(2, 0, 0, 0, 0),
  );
  receipts.cutover = await submit(await authorized(xmss, takeover));
  snapshots.afterCutover = await snapshot(falcon, xmss);
  checkVault(snapshots.afterCutover, {
    epoch: 1, nonce: 1, lamports: snapshots.beforeCutover.lamports,
    falconNonce: snapshots.beforeCutover.falconNonce, xmssNextLeaf: 1,
  });
  assert.notEqual(snapshots.afterCutover.xmssNonce, snapshots.beforeCutover.xmssNonce);

  receipts.oldQueuedRejected = await submit(queued, 0x7100);
  const freshFalcon = await authorized(falcon, spend(falcon, 1, 1, 250_000));
  receipts.retiredSignerRejected = await submit(freshFalcon, 0x7101);
  snapshots.afterRejections = await snapshot(falcon, xmss);
  assert.deepEqual(snapshots.afterRejections, snapshots.afterCutover, 'failed CPIs must roll back Vector');

  receipts.xmssSpend = await submit(await authorized(xmss, spend(xmss, 1, 1, 700_000)));
  snapshots.final = await snapshot(falcon, xmss);
  checkVault(snapshots.final, {
    epoch: 1, nonce: 2, lamports: snapshots.afterCutover.lamports - 700_000, xmssNextLeaf: 2,
  });
  const balance = await rpc('getBalance', [recipient, {
    commitment: 'confirmed', minContextSlot: lastConfirmedSlot,
  }]);
  assert.equal(balance.value, 1_700_000);

  return {
    network, vaultProgram, vectorProgram, vault, recipient, transactionVersion: 1,
    authorities: { falcon: falcon.key.toBase58(), xmss: xmss.key.toBase58() },
    queuedBeforeCutover: {
      signature: queued.signature, wireSha256: queued.sha256,
      valid: true, simulationSlot: simulated.context.slot,
      simulatedComputeUnits: simulated.value.unitsConsumed,
    },
    snapshots, receipts, recipientBalance: balance.value,
  };
}

function hostSigner(command, ...args) {
  return execFileSync(signerBinary, [command, keyDir, ...args], { encoding: 'utf8' }).trim();
}

function vectorAccount(scheme, pubkeyHex) {
  const identity = Buffer.from(pubkeyHex, 'hex');
  return { scheme, identity, key: sdk.findVectorPda(scheme, identity)[0] };
}

async function readVector(account) {
  const value = await readAccount(account.key.toBase58());
  assert.equal(value.owner, vectorProgram);
  const data = Buffer.from(value.data[0], 'base64');
  assert.equal(data.length, sdk.vectorAccountLen(account.scheme));
  const state = sdk.deserializeVectorAccount(data);
  assert.equal(state.scheme, account.scheme.id);
  assert.deepEqual(Buffer.from(state.seed), sha256(account.identity));
  const nextLeaf = account.scheme === sdk.XMSS ? data.readUInt32LE(sdk.VECTOR_HEADER_LEN + 41) : undefined;
  return { nonce: state.nonce, nextLeaf };
}

async function authorized(account, instruction) {
  const { nonce } = await readVector(account);
  const post = [sdk.createPassthroughInstruction(account.scheme, account.identity, [instruction])];
  const isXmss = account.scheme === sdk.XMSS;
  // The outer blockhash bounds how long the demo packet is valid. Use the same
  // expiry inside the signed digest and the instruction as well.
  const slot = await rpc('getSlot', [{ commitment: 'confirmed' }]);
  const validUntil = BigInt(slot) + 150n;
  const digest = isXmss
    ? sdk.rotatingAdvanceVectorDigest(account.scheme, nonce, account.identity, account.identity, [],
      post, payerKey, validUntil)
    : sdk.advanceVectorDigest(account.scheme, nonce, account.identity, [], post, payerKey, validUntil);
  const signature = isXmss
    ? Buffer.from(hostSigner('xmss', Buffer.from(sdk.signedDigest(digest)).toString('hex')), 'hex')
    : Buffer.from(hostSigner('vector-falcon', Buffer.from(digest).toString('hex')), 'hex');
  const advance = isXmss
    ? sdk.createRotatingAdvanceInstruction(account.scheme, account.identity, account.identity,
      signature, validUntil)
    : sdk.createAdvanceInstruction(account.scheme, account.identity, signature, validUntil);
  return build([advance, ...post]);
}

function spend(account, epoch, nonce, amount) {
  const data = Buffer.alloc(21);
  data[0] = 1;
  data.writeUInt32LE(epoch, 1);
  data.writeBigUInt64LE(BigInt(nonce), 5);
  data.writeBigUInt64LE(BigInt(amount), 13);
  return vaultInstruction([
    meta(vaultKey, true), meta(account.key, false, true), meta(new PublicKey(recipient), true),
  ], data);
}

function meta(pubkey, isWritable = false, isSigner = false) {
  return { pubkey, isSigner, isWritable };
}

function vaultInstruction(keys, data) {
  return new TransactionInstruction({ programId: new PublicKey(vaultProgram), keys, data });
}

async function build(instructions) {
  const latest = await rpc('getLatestBlockhash', [{
    commitment: 'confirmed', minContextSlot: lastConfirmedSlot,
  }]);
  let message = createTransactionMessage({ version: 1 });
  message = setTransactionMessageFeePayerSigner(payer, message);
  message = setTransactionMessageLifetimeUsingBlockhash({
    blockhash: latest.value.blockhash,
    lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight),
  }, message);
  message = setTransactionMessageComputeUnitLimit(600_000, message);
  message = setTransactionMessageLoadedAccountsDataSizeLimit(4 * 1024 * 1024, message);
  for (const instruction of instructions) {
    message = appendTransactionMessageInstruction({
      programAddress: address(instruction.programId.toBase58()),
      accounts: instruction.keys.map(key => ({
        address: address(key.pubkey.toBase58()),
        role: key.isSigner
          ? (key.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER)
          : (key.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY),
      })),
      data: instruction.data,
    }, message);
  }
  const transaction = await signTransactionMessageWithSigners(message);
  const wire = getBase64EncodedWireTransaction(transaction);
  return {
    signature: getSignatureFromTransaction(transaction), wire,
    sha256: sha256(Buffer.from(wire, 'base64')).toString('hex'),
  };
}

async function send(instructions) {
  return submit(await build(instructions));
}

async function submit(packet, expectedError) {
  const signature = await rpc('sendTransaction', [packet.wire, {
    encoding: 'base64', skipPreflight: true, preflightCommitment: 'confirmed', maxRetries: 5,
  }]);
  assert.equal(signature, packet.signature);
  console.error('submitted', signature);
  for (let attempt = 0; attempt < 45; attempt++) {
    const receipt = await rpc('getTransaction', [signature, {
      encoding: 'base64', commitment: 'confirmed', maxSupportedTransactionVersion: 1,
    }]);
    if (receipt === null) {
      await setTimeout(700);
      continue;
    }
    assert.equal(receipt.version, 1);
    assert.deepEqual(receipt.transaction, [packet.wire, 'base64']);
    const error = expectedError === undefined ? null : { InstructionError: [1, { Custom: expectedError }] };
    assert.deepEqual(receipt.meta.err, error, JSON.stringify(receipt.meta.logMessages));
    assert.ok(Number.isInteger(receipt.meta.computeUnitsConsumed));
    if (expectedError !== undefined) {
      assert.ok(receipt.meta.logMessages.includes(`Program ${vaultProgram} invoke [2]`));
      assert.ok(receipt.meta.logMessages.includes(
        `Program ${vaultProgram} failed: custom program error: 0x${expectedError.toString(16)}`,
      ));
    }
    lastConfirmedSlot = Math.max(lastConfirmedSlot, receipt.slot);
    return {
      signature, slot: receipt.slot, bytes: Buffer.from(packet.wire, 'base64').length,
      wireSha256: packet.sha256, computeUnits: receipt.meta.computeUnitsConsumed, error,
      logs: receipt.meta.logMessages,
    };
  }
  throw new Error(`no confirmed receipt for ${signature}`);
}

async function readAccount(key) {
  const { value } = await rpc('getAccountInfo', [key, {
    encoding: 'base64', commitment: 'confirmed', minContextSlot: lastConfirmedSlot,
  }]);
  assert.ok(value, `missing account ${key}`);
  return value;
}

async function snapshot(falcon, xmss) {
  const value = await readAccount(vault);
  assert.equal(value.owner, vaultProgram);
  const data = Buffer.from(value.data[0], 'base64');
  assert.equal(data.length, 112);
  assert.equal(data.subarray(0, 4).toString(), 'PQVV');
  assert.equal(decoder.decode(data.subarray(16, 48)), vectorProgram);
  assert.equal(decoder.decode(data.subarray(48, 80)), falcon.key.toBase58());
  assert.equal(decoder.decode(data.subarray(80, 112)), xmss.key.toBase58());
  const falconState = await readVector(falcon);
  const xmssState = await readVector(xmss);
  return {
    vault, owner: value.owner, lamports: value.lamports, epoch: data.readUInt32LE(4),
    nonce: Number(data.readBigUInt64LE(8)), falconNonce: Buffer.from(falconState.nonce).toString('hex'),
    xmssNonce: Buffer.from(xmssState.nonce).toString('hex'), xmssNextLeaf: xmssState.nextLeaf,
  };
}

function checkVault(actual, expected) {
  for (const [field, value] of Object.entries(expected)) assert.equal(actual[field], value, field);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest();
}

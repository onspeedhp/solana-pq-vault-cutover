import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
} from '@solana/kit';
import { connect } from './rpc.mjs';

const [endpoint, reportFile] = process.argv.slice(2);
if (!endpoint || !reportFile) {
  throw new Error('usage: npm run check:evidence -- RPC_URL REPORT_JSON');
}
const { network, rpc } = await connect(endpoint);
const report = JSON.parse(await readFile(reportFile, 'utf8'));
assert.equal(report.network, network);
assert.equal(report.transactionVersion, 1);

const cases = {
  initialize: { opcode: 0, error: null },
  falconSpend: { opcode: 1, scheme: 1, epoch: 0, amount: 1_000_000, error: null },
  cutover: { opcode: 2, error: null },
  oldQueuedRejected: { opcode: 1, scheme: 1, epoch: 0, error: 0x7100 },
  retiredSignerRejected: { opcode: 1, scheme: 1, epoch: 1, error: 0x7101 },
  xmssSpend: { opcode: 1, scheme: 2, epoch: 1, amount: 700_000, error: null },
};
const transactionDecoder = getTransactionDecoder();
const messageDecoder = getCompiledTransactionMessageDecoder();
let previousSlot = -1;
let previousBalance;
for (const [name, test] of Object.entries(cases)) {
  const reported = report.receipts[name];
  const result = await rpc('getTransaction', [reported.signature, {
    encoding: 'base64', commitment: 'confirmed', maxSupportedTransactionVersion: 1,
  }]);
  assert.ok(result, `missing confirmed receipt for ${name}`);
  assert.equal(result.version, 1);
  assert.equal(result.slot, reported.slot);
  assert.ok(result.slot >= previousSlot);
  previousSlot = result.slot;

  const [base64, encoding] = result.transaction;
  assert.equal(encoding, 'base64');
  const wire = Buffer.from(base64, 'base64');
  assert.equal(wire.length, reported.bytes);
  assert.equal(createHash('sha256').update(wire).digest('hex'), reported.wireSha256);
  assert.equal(result.meta.computeUnitsConsumed, reported.computeUnits);
  const expectedError = test.error === null ? null : { InstructionError: [0, { Custom: test.error }] };
  assert.deepEqual(result.meta.err, expectedError);
  assert.deepEqual(result.meta.err, reported.error);

  const transaction = transactionDecoder.decode(wire);
  assert.equal(getSignatureFromTransaction(transaction), reported.signature);
  const message = messageDecoder.decode(transaction.messageBytes);
  assert.equal(message.version, 1);
  assert.equal(message.numInstructions, 1);
  assert.equal(message.staticAccounts[message.instructionHeaders[0].programAccountIndex], report.program);
  const payload = message.instructionPayloads[0];
  const vaultIndex = payload.instructionAccountIndices[test.opcode === 0 ? 1 : 0];
  assert.equal(message.staticAccounts[vaultIndex], report.vault, 'every case must use the same vault');
  const data = Buffer.from(payload.instructionData);
  assert.equal(data.readUInt8(0), test.opcode);
  if (test.opcode === 1) {
    assert.equal(data.readUInt8(1), test.scheme);
    assert.equal(data.readUInt32LE(2), test.epoch);
    assert.equal(message.staticAccounts[payload.instructionAccountIndices[1]], report.recipient);
    const expectedLength = test.scheme === 1 ? 666 : 1_037;
    assert.equal(data.length - 22, expectedLength);
  }

  const before = result.meta.preBalances[vaultIndex];
  const after = result.meta.postBalances[vaultIndex];
  if (previousBalance !== undefined) assert.equal(before, previousBalance);
  if (test.opcode === 0) {
    assert.equal(before, 0);
    assert.ok(after >= 5_000_000);
  } else {
    assert.equal(after, before - (test.amount ?? 0));
  }
  previousBalance = after;
  console.log(`${name} ${reported.computeUnits} CU ${reported.bytes} bytes ${reported.signature}`);
}

assert.equal(report.queuedBeforeCutover.signature, report.receipts.oldQueuedRejected.signature);
assert.equal(report.queuedBeforeCutover.wireSha256, report.receipts.oldQueuedRejected.wireSha256);
assert.ok(report.queuedBeforeCutover.simulationSlot <= report.receipts.cutover.slot);
console.log(`Verified six confirmed ${network} receipts against the same vault: ${report.vault}`);

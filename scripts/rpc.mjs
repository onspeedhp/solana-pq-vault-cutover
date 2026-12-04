import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';

const DEVNET = 'https://api.devnet.solana.com/';
const DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';

export async function connect(endpoint) {
  const url = new URL(endpoint);
  const network = url.href === DEVNET ? 'devnet' : 'localnet';
  if (network === 'localnet' && (
    url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
    url.username || url.password || url.pathname !== '/' || url.search || url.hash
  )) {
    throw new Error('only the official Solana devnet or a local 127.0.0.1 validator is supported');
  }
  let lastRequest = 0;

  async function rpc(method, params = []) {
    for (let attempt = 0; ; attempt++) {
      if (network === 'devnet') {
        // Keep the public RPC below its per-method and connection quotas.
        const delay = Math.max(0, 550 - (Date.now() - lastRequest));
        if (delay > 0) await setTimeout(delay);
        lastRequest = Date.now();
      }
      const response = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(20_000),
      });
      const throttled = response.status === 429;
      const transientRead = method !== 'sendTransaction' && [502, 503, 504].includes(response.status);
      if (attempt < 5 && (throttled || transientRead)) {
        const retryAfter = Number(response.headers.get('retry-after'));
        await response.body?.cancel();
        // A throttled send is retried with the exact same signed packet.
        await backoff(attempt, retryAfter);
        continue;
      }
      if (!response.ok) throw new Error(`${method} HTTP ${response.status}`);
      const payload = await response.json();
      if (attempt < 5 && (payload.error?.code === 429 || payload.error?.code === -32016)) {
        await backoff(attempt, 0);
        continue;
      }
      if (payload.error) throw new Error(`${method}: ${JSON.stringify(payload.error)}`);
      return payload.result;
    }
  }

  if (network === 'devnet') {
    assert.equal(await rpc('getGenesisHash'), DEVNET_GENESIS_HASH, 'RPC must be Solana devnet');
  }
  return { network, rpc };
}

function backoff(attempt, retryAfterSeconds) {
  const serverDelay = Number.isFinite(retryAfterSeconds) ? retryAfterSeconds * 1_000 : 0;
  return setTimeout(Math.min(20_000, Math.max(serverDelay, 2_500 * 2 ** attempt)));
}

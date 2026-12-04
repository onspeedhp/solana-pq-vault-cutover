# Vector vault cutover on localnet

The vault enrolls two Vector PDAs. The Falcon PDA can spend from the vault at epoch 0. The XMSS PDA can authorize recovery through Vector's `Advance` and `Passthrough`. Recovery switches the vault to epoch 1 and activates the XMSS PDA for spending. The vault keeps its address, balance, program owner and spend nonce at cutover.

The runner simulates an exact Falcon payout before cutover and submits its unchanged wire bytes afterward. The Falcon Vector nonce stays the same through cutover. Vector verifies both the queued payout and a fresh Falcon signature, then the downstream vault rejects them with `StaleEpoch` and `InactiveAuthority`, respectively. The failed calls roll back Vector's state. An XMSS payout succeeds from the same vault afterward.

| v1 transaction | Direct verifier CU | Direct wire bytes | Vector CU | Vector wire bytes |
| --- | ---: | ---: | ---: | ---: |
| Falcon spend | 392,524 | 936 | 176,264 | 1,057 |
| Cutover | 36,972 | 1,257 | 39,450 | 1,420 |
| Pre-signed Falcon spend rejected | 138 | 936 | 175,944 | 1,057 |
| Fresh Falcon spend rejected | 144 | 936 | 165,971 | 1,057 |
| XMSS spend | 37,296 | 1,307 | 39,833 | 1,469 |

Both runs used the same Agave 4.3.0 local validator. The direct verifier checks the vault's authority and epoch before verifying a signature. Vector runs signature verification before the vault's policy check. Vector also prepares the Falcon public key at enrollment and uses its own verifier build settings. The numbers are end-to-end observations for these builds and test keys. [Receipts and binary hashes](vector-localnet.json) · [Pinned Vector source](https://github.com/blueshift-gg/vector/tree/4b31a5dab4fe52555e84c19fc89f53c31f3a1c5a)

## Reproduce

Use Node.js 24+, Agave 4.3.0, platform-tools v1.57 and an unused localhost RPC port. Run the setup from this repository. The setup assigns a disposable program address to Vector in both its SBF source and SDK.

```sh
npm ci --ignore-scripts
cargo build --release --locked -p pq-vault-demo-signer

CUTOVER_RUN="$(mktemp -d)"
VECTOR_REV=4b31a5dab4fe52555e84c19fc89f53c31f3a1c5a
git clone https://github.com/blueshift-gg/vector.git "$CUTOVER_RUN/vector"
git -C "$CUTOVER_RUN/vector" checkout --detach "$VECTOR_REV"
for name in payer vector-program vault-program direct-program; do
  solana-keygen new --no-bip39-passphrase --silent --outfile "$CUTOVER_RUN/$name.json"
done
VECTOR_DEMO_ID="$(solana-keygen pubkey "$CUTOVER_RUN/vector-program.json")"

node --input-type=module - "$CUTOVER_RUN/vector" "$VECTOR_DEMO_ID" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [checkout, address] = process.argv.slice(2);
const original = 'vectorcLBXJ2TuoKuUygkEi6FWqvBnbHDEDWoYamfjV';
for (const file of ['programs/vector/src/lib.rs', 'sdk/ts/src/scheme.ts']) {
  const path = join(checkout, file);
  const source = readFileSync(path, 'utf8');
  if (!source.includes(original)) throw new Error(`missing Vector address in ${file}`);
  writeFileSync(path, source.replace(original, address));
}
NODE

(
  cd "$CUTOVER_RUN/vector"
  npm install --legacy-peer-deps --ignore-scripts
  npm run build --workspace @blueshift-gg/vector
  cargo build-sbf --arch v0 --manifest-path programs/vector/Cargo.toml \
    --sbf-out-dir "$CUTOVER_RUN" -- --locked
)
cargo build-sbf --arch v3 --manifest-path vector-vault/Cargo.toml \
  --sbf-out-dir "$CUTOVER_RUN" -- --locked
cargo build-sbf --arch v3 --manifest-path program/Cargo.toml \
  --sbf-out-dir "$CUTOVER_RUN" -- --locked
```

Start the validator in the same shell and wait for its RPC before funding the payer.

```sh
solana-test-validator --ledger "$CUTOVER_RUN/ledger" --bind-address 127.0.0.1 \
  --rpc-port 18959 --gossip-port 18958 --faucet-port 19959 --dynamic-port-range 19000-19100 \
  --bpf-program "$CUTOVER_RUN/vector-program.json" "$CUTOVER_RUN/vector.so" \
  --bpf-program "$CUTOVER_RUN/vault-program.json" "$CUTOVER_RUN/pq_vector_vault.so" \
  --bpf-program "$CUTOVER_RUN/direct-program.json" "$CUTOVER_RUN/pq_vault_program.so" \
  > "$CUTOVER_RUN/validator.log" 2>&1 &

CUTOVER_RPC=http://127.0.0.1:18959
solana --url "$CUTOVER_RPC" --keypair "$CUTOVER_RUN/payer.json" airdrop 2
npm run demo:vector -- "$CUTOVER_RPC" "$(solana-keygen pubkey "$CUTOVER_RUN/vault-program.json")" \
  "$CUTOVER_RUN/payer.json" "$CUTOVER_RUN/vector-receipts.json" "$CUTOVER_RUN/vector/sdk/ts/dist"
npm run demo -- "$CUTOVER_RPC" "$(solana-keygen pubkey "$CUTOVER_RUN/direct-program.json")" \
  "$CUTOVER_RUN/payer.json" "$CUTOVER_RUN/direct-receipts.json"
```

# Solana PQ vault cutover

An SBF proof of concept for retiring a signing scheme without moving a funded SOL vault. A vault starts with Falcon-512 for spending and a separate, pre-enrolled hash-based XMSS key for recovery. A valid XMSS recovery signature permanently switches this vault to XMSS and increments its authorization epoch. The vault PDA, program owner, balance and spend nonce survive the cutover.

A second implementation uses Vector for signature verification and CPI signing. Its recovery policy lives in the same funded vault throughout the cutover. See the [Vector Devnet results](evidence/vector-devnet.md) and the [localnet comparison and reproduction steps](evidence/vector-localnet.md).

## Solana Devnet results

[Vault account](https://explorer.solana.com/address/5dRiUymgZyS5xJ8ik39VYgQgGnx2fWZKDe5XJqYXndF7?cluster=devnet) · [Program deployment](https://explorer.solana.com/tx/bZz7tCs7SpaVxGbz8nsXWRgXNeRZS6SpHMzGuEYHsEv83Ps4Qxr35g9v4gt4tgqB6nt4eYNSS18XL5woSkWTUZ4?cluster=devnet) · [Machine-readable results](evidence/devnet.json)

| Transaction | Result | CU | Wire bytes |
|---|---|---:|---:|
| [Initialize](https://explorer.solana.com/tx/55ipQz44Bizsy9o2nkyuMRzHuFyMFRozuhn9ov2mgQWazxJ5errACXNtCqMUh4ePFxfSdMsWhahQtxS2TpsEiJBb?cluster=devnet) | Confirmed | 93,398 | 1,204 |
| [Falcon spend](https://explorer.solana.com/tx/4nhYxNV6RLwBbdeJZ5KfVwUcC1vtTGFhVUFq2FFkPcwXU875cD1BwMENd7cHAHpgyf1Ki4g1rAoCkhAQ8PueE7iG?cluster=devnet) | Confirmed | 392,629 | 936 |
| [Cutover](https://explorer.solana.com/tx/4jDjaxUMGBzGKMTkexHUZXfSfffdoevTSdgDVAsctTzRV9Z8FdZvFLDba3Jj3GbtRkUuxpQEQ2wMXono97sTGnga?cluster=devnet) | Confirmed | 36,968 | 1,257 |
| [Pre-signed Falcon spend](https://explorer.solana.com/tx/hrubMv4j9rP9ZnTRAAF6LF7vpbXhAfPQMkksNmBuCF9tPqxVH8biwTrjMr9wjLEySLHXRbS1xWMttm9EhC5cHMc?cluster=devnet) | Rejected with `StaleEpoch` | 138 | 936 |
| [Fresh spend signed by retired Falcon key](https://explorer.solana.com/tx/5dKaqn3uvMYLV8FGKJKZ8FjGFfipLU6qxQ4C4EL9zsRWrSvh16uApdMJSXA3QPWPxT1g3MX6Nekgi6vJM6SrEHft?cluster=devnet) | Rejected with `InactiveScheme` | 144 | 936 |
| [XMSS spend](https://explorer.solana.com/tx/4axPr8sbYPraC6TmSBwK9Ydrk797RqU58RxVZVRHeLcZNuqcjpXmQeeUV55CsfrDikTyNSWQshF9cnQQWHTMCF6q?cluster=devnet) | Confirmed | 37,294 | 1,307 |

Both spends use the same funded PDA. Cutover and the rejected transactions leave its lamports unchanged. The measurements are one run of this implementation with Solana v1 transactions.

```sh
npm ci --ignore-scripts
npm run check:evidence -- https://api.devnet.solana.com evidence/devnet.json
```

[Plain-text results](evidence/devnet.txt)

## What the runner verifies

1. Initialize and fund a vault, then execute a real Falcon-authorized SOL transfer.
2. Sign and simulate an additional Falcon transaction while it is still valid.
3. Submit an XMSS-authorized cutover. Compare the account address, owner, balance and spend nonce before and after.
4. Submit the exact previously signed transaction, including its original fee-payer signature. The program rejects it with `StaleEpoch` (`0x7100`).
5. Use the Falcon key to sign a fresh intent against the new epoch and current nonce. The program rejects it with `InactiveScheme` (`0x7101`).
6. Execute an XMSS-authorized transfer and verify the balances of the same vault and recipient.

The runner obtains confirmed receipts through `getTransaction`, including for both failed submissions. Transaction size is the decoded byte length of the confirmed base64 transaction. CU is `meta.computeUnitsConsumed`. For the queued payout, the report records its signature and wire SHA-256 both before and after the cutover.

The read-only verifier decodes each confirmed transaction, checks that it invokes the expected program against the same vault and verifies the vault balance changes and the recorded error, CU and wire bytes. It needs only the RPC URL and the report, with no keypairs.

## Reproduce

Use Node.js 24+, Rust 1.89+ for the host signer, and Agave `cargo-build-sbf` with platform tools v1.57. The validator must support SBPF v3 and Solana transaction v1. Use disposable test keys and keep them outside the repository.

```sh
npm ci --ignore-scripts
cargo build --locked --release -p pq-vault-demo-signer

DEMO_DIR="$(mktemp -d)"
solana-keygen new --no-bip39-passphrase --silent --outfile "$DEMO_DIR/payer.json"
solana-keygen new --no-bip39-passphrase --silent --outfile "$DEMO_DIR/program.json"
solana-keygen new --no-bip39-passphrase --silent --outfile "$DEMO_DIR/buffer.json"
cargo build-sbf --manifest-path program/Cargo.toml --arch v3 \
  --tools-version v1.57 --sbf-out-dir "$DEMO_DIR" -- --locked
```

For localnet, start a test validator with `solana-test-validator --rpc-port 18899 --bind-address 127.0.0.1` in a separate terminal and run `solana --url http://127.0.0.1:18899 --keypair "$DEMO_DIR/payer.json" airdrop 10`. For devnet, fund the test payer with devnet SOL and set `RPC_URL` to `https://api.devnet.solana.com`.

The public devnet RPC can throttle program writes. If it does, resume with the same buffer and replace `--use-rpc` with `--use-tpu-client`.

```sh
RPC_URL=http://127.0.0.1:18899
solana --url "$RPC_URL" --keypair "$DEMO_DIR/payer.json" program deploy \
  "$DEMO_DIR/pq_vault_program.so" --program-id "$DEMO_DIR/program.json" \
  --buffer "$DEMO_DIR/buffer.json" --use-rpc
npm run demo -- "$RPC_URL" "$(solana-keygen pubkey "$DEMO_DIR/program.json")" \
  "$DEMO_DIR/payer.json" "$DEMO_DIR/receipts.json"
npm run check:evidence -- "$RPC_URL" "$DEMO_DIR/receipts.json"
```

## Authorization model

The vault address derives from the program ID, the depositor address and a random instance identifier. Neither verification key participates in address derivation. Each spend digest binds the program ID, vault, recipient, scheme, authorization epoch, monotonic spend nonce and amount. The recovery digest binds the program ID, vault and existing epoch. The fallback key is fixed in the initialized vault, and only a valid signature under that key can activate it.

Blueshift's XMSS implementation uses a stateful DKKW25 tree of height 8. The signer durably reserves leaves before producing signatures and the program records the next permissible leaf. The outer transaction's fee payer uses Solana's standard signing path. The two PQ signatures authorize vault state changes inside the program. The example uses a single irreversible cutover, direct SOL transfers and an upgradeable devnet/localnet deployment. It is a research PoC with no security audit.

- [Falcon verifier](https://github.com/blueshift-gg/solana-falcon512)
- [XMSS verifier and stateful signer](https://github.com/blueshift-gg/solana-xmss)
- [Solana transaction receipts](https://solana.com/docs/rpc/http/gettransaction)

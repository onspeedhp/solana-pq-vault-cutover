# Vector vault cutover on Solana Devnet

[Funded vault](https://explorer.solana.com/address/62dFkscsJLaU8Nqe8oruGmcgFF5eSwo66ojzhWtoGECd?cluster=devnet) · [Vector deployment](https://explorer.solana.com/tx/441BkxDRnNjS1d6wCRxXtfpTZTpSMTgLSEsV2fV3EFutSVFfgNanwk6DiLSGHTFxA22arE44CX2TnrsHsU3GzFho?cluster=devnet) · [Vault deployment](https://explorer.solana.com/tx/5vuC7B9hN8y7Ux8tsLnyfdirkvJtkqS35pBDivkHs2WsLbjH6aXJzfpi1AGtxT5V3MHX9wAx5eUUWxQinCEyC4Je?cluster=devnet) · [Finalized receipts and binary hashes](vector-devnet.json)

| v1 transaction | Result | CU | Wire bytes |
| --- | --- | ---: | ---: |
| [Initialize Falcon PDA](https://explorer.solana.com/tx/2M7KNTFWd5X9aNPCMGS4xQuWQFzfS5Ce2Y1JaBk8cFC3ytAAkjTpd2oTME85xXCuUq58KUE4vrB4DX4C3136xczJ?cluster=devnet) | Succeeded | 51,129 | 1,148 |
| [Initialize XMSS PDA](https://explorer.solana.com/tx/3cZDmqswuDArwex5gu2CYuS9VUfz6xch6jNNh51zNSSw36UNXZEuRumABJdornzpBSLkY87SeExMUVfwJiPe2mDh?cluster=devnet) | Succeeded | 15,612 | 292 |
| [Initialize and fund vault](https://explorer.solana.com/tx/2yLycadaS1Gb93iQWFsLbDfibXpMWuMpxXbpmprCxmQyrc3gengbepe8Um7FuWeMN6ujRfnUiE6kDaHx7AmHpbYc?cluster=devnet) | Succeeded | 5,783 | 365 |
| [Falcon spend](https://explorer.solana.com/tx/1VJXV2GbE1UdD6BvV9REyjCRXDeZ5P3cGgEqvwLtw3Sa1nTTqBh31zwc6yT19S2uEJ9xjraxU25zSRapWMSN3S4?cluster=devnet) | Succeeded | 175,941 | 1,057 |
| [Falcon → XMSS cutover](https://explorer.solana.com/tx/SdJHKPGNLq59KWXEdVn9BHy13psanSCR3frFHuCFBgTe4g1y2jrX4WUuQvZpJTFe8jZLJPF4SNvMqxfkFeFLDFw?cluster=devnet) | Succeeded | 39,450 | 1,420 |
| [Pre-signed Falcon spend](https://explorer.solana.com/tx/41Pq3Wzz8sKAQyKaRrCBD4BdJVJNPHbTwFgw2g6NzrWMbCmtnA3ziGga1DBgb4ndajeq2JDQA6B6Xtoay9i8zSaF?cluster=devnet) | Rejected with `StaleEpoch` | 165,803 | 1,057 |
| [Fresh Falcon spend after cutover](https://explorer.solana.com/tx/4pssjSCDEa8ANj71xBdoGHrMcR4wZvby36QLuvMcDMcN6kTCS7UTqXhCWxdSc6qiLvpgAKAx2LcUDRyJyeQ7JU7q?cluster=devnet) | Rejected with `InactiveAuthority` | 175,887 | 1,057 |
| [XMSS spend](https://explorer.solana.com/tx/4zsx4zCZNMij7txZ3kvm3xLjjAwY6afhUKCQEex1iceDEBZkkTeVkrbhcg9kBtzNDW9wi3WJiMSjCNRfrw1Nnuwh?cluster=devnet) | Succeeded | 39,823 | 1,469 |

The pre-enrolled XMSS Vector PDA alone authorized the cutover. The vault kept its address, program owner, spend nonce and 4,618,000 lamports while epoch changed from 0 to 1. The exact pre-signed Falcon packet passed simulation before the cutover. Afterward, Vector verified Falcon but the downstream vault rejected the original packet and a newly signed Falcon spend. The runner matched the pre-cutover and post-cutover packet signatures and wire hashes, and checked that both rejections left the vault and Vector nonces unchanged. An XMSS payment then moved 700,000 lamports from the same vault.

CU is `meta.computeUnitsConsumed` and wire bytes are the decoded base64 transaction length. Both deployment binaries were read back from Devnet and matched the bytes sent at deployment.

## SBPF v3 build

Devnet enforces SIMD-0500 for new deployments. The Vector deployment uses the pinned upstream revision from the localnet reproduction, a disposable program ID and SBPF v3 static syscall bindings. The [compatibility patch](vector-sbpf-v3.patch) forwards the dynamic Ed25519 dependency call to the static syscall binding. The cutover tests exercise Falcon-512 and XMSS. [Devnet feature activation](https://solana.com/news/solana-changelog-december-3-2026)

Follow the [localnet setup](vector-localnet.md#reproduce) through checkout, apply the patch before replacing the Vector program ID, and use the following command in the upstream checkout to build Vector for Devnet.

```sh
git apply /absolute/path/to/solana-pq-vault-cutover/evidence/vector-sbpf-v3.patch
# Replace the program ID and build the SDK as in vector-localnet.md.
cargo build-sbf --arch v3 --manifest-path programs/vector/Cargo.toml \
  --sbf-out-dir "$CUTOVER_RUN" -- --locked \
  --features solana-nostd-sha256/static-syscalls,solana-nostd-keccak/static-syscalls,solana-secp256k1/static-syscalls
```

Build the vault with SBPF v3 and deploy both programs using the same program IDs configured when building. Run the demo against the official Devnet RPC with a funded Devnet-only payer.

```sh
npm run demo:vector -- https://api.devnet.solana.com "$VAULT_DEMO_ID" \
  "$CUTOVER_RUN/payer.json" "$CUTOVER_RUN/vector-devnet-receipts.json" "$CUTOVER_RUN/vector/sdk/ts/dist"
```

# Devnet evidence

The devnet deployment was read back with `solana program dump` and compared byte-for-byte with the SBPF v3 build.

- Program: `GJYpUt1q4Q6VUUeVh23AXj3ycEQXwnxFME1w1ueyp61G`
- Build toolchain: cargo-build-sbf 4.3.0, platform-tools v1.57, SBPF v3
- Deployed ELF SHA-256: `53cf0f60e1f99efd6aec33927bada3f6ce3a344a09285873423655cad12d4b21`
- Machine-readable receipts: [devnet.json](devnet.json)
- Plain-text results: [devnet.txt](devnet.txt)

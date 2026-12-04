# Devnet evidence

The devnet deployment was read back with `solana program dump` and compared byte-for-byte with the SBPF v3 build.

- Program: `GJYpUt1q4Q6VUUeVh23AXj3ycEQXwnxFME1w1ueyp61G`
- Build toolchain: cargo-build-sbf 4.3.0, platform-tools v1.57, SBPF v3
- Deployed ELF SHA-256: `53cf0f60e1f99efd6aec33927bada3f6ce3a344a09285873423655cad12d4b21`
- Report: [devnet.json](devnet.json)
- Share image: [devnet-card.png](devnet-card.png)

## ImageGen prompt

```text
Use case: infographic-diagram
Asset type: premium landscape 16:9 X launch image documenting a real Solana Devnet test.
Art direction: contemporary engineering editorial. Nearly black charcoal field, warm-white Swiss grotesk text, subtle Solana-adjacent mint and light lavender used for emphasis. A sculptural translucent single vault core sits at the right, with a thin violet signal ending and a mint signal taking over while the core stays fixed. Technical precision, restrained lighting, no generic hacker imagery.
Layout: generous uniform margins, text and metrics occupy the left two thirds, the art occupies the right third and never overlaps text. Large readable headline and an aligned three-row table with tabular numerals. The bottom evidence line must be readable in a mobile timeline crop.
Render only this literal text, in this order and with these exact numerals:
"SOLANA DEVNET  /  ON-CHAIN POC"
"Same vault. New scheme."
"Falcon-512 → XMSS"
"FALCON SPEND        392,629 CU     936 B"
"SCHEME CUTOVER      36,968 CU     1,257 B"
"XMSS SPEND           37,294 CU     1,307 B"
"Old key rejected   ·   Pre-signed spend rejected"
Constraints: Do not introduce other words, dates, logos, wallet addresses, or fake signatures. Match every character and comma. One deliberate visual composition, sharp legible type, refined contrast and spacing, no watermark.
```

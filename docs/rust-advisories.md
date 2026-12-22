# Rust advisories

`cargo audit -f contracts/Cargo.lock` reported two vulnerabilities on 2026-12-23. Both crates arrive through `soroban-sdk` 30.1.0, the only external dependency the contracts name.

| Advisory | Crate | Problem | Fixed in | Path from `soroban-sdk` |
| --- | --- | --- | --- | --- |
| [RUSTSEC-2026-0387](https://rustsec.org/advisories/RUSTSEC-2026-0387.html) | `crypto-bigint` 0.5.5 | Timing can depend on secret values | 0.7.6 (yanked, use 0.7.9 or later) | `soroban-env-host` 30.0.1, then `elliptic-curve` 0.13 (directly and through `ecdsa`, `k256` and `p256`) |
| [RUSTSEC-2026-0620](https://rustsec.org/advisories/RUSTSEC-2026-0620.html) | `curve25519-dalek` 4.1.3 | The AVX-512 backend can compute wrong results | 5.1.0 | `ed25519-dalek` 2.2.0, used by `soroban-sdk` and `soroban-env-host` |

## Why this repository cannot fix them

The fixed versions are outside the version ranges of the crates above them, so `cargo update` and `[patch]` with a published release cannot select them.

- `elliptic-curve` 0.13 requires `crypto-bigint` 0.5.
- `ed25519-dalek` 2 requires `curve25519-dalek` 4, and `soroban-sdk` and `soroban-env-host` require `ed25519-dalek` 2. The host's own direct dependency on `curve25519-dalek` already resolves to 5.1.0.

On 2026-12-23 `soroban-sdk` 30.1.0 and `soroban-env-host` 30.0.1 were the newest releases. The fix has to come from them.

## What is affected here

- Neither crate is compiled into the contract Wasm. `soroban-env-host` is a dependency of native builds only, which here means the tests. This command lists neither crate:

  ```sh
  cargo tree --manifest-path contracts/Cargo.toml --workspace --target wasm32v1-none -e normal
  ```

- The AVX-512 backend of `curve25519-dalek` 4.1.3 needs a nightly compiler. [`rust-toolchain.toml`](../rust-toolchain.toml) pins stable 1.94.1.
- The host that runs contracts on the network is built by the people who run it. The lock file here does not choose its dependencies.

`cargo audit` also warns that `paste` and `chrono` are unmaintained. Those are notices, not vulnerabilities.

set shell := ["bash", "-cu"]

default: check

# Install JS dependencies and Git hooks.
setup:
    bun install
    bunx lefthook install

# Desktop app with the local speech engine, so narration works in dev.
dev:
    bun run tauri dev --features neural-tts

# Desktop app without the neural runtime (silent; verifies the licence-free build).
dev-silent:
    bun run tauri dev

# Local Linux alpha AppImage with narration enabled (never uploads).
alpha:
    ./scripts/bundle-appimage.sh

# Exact source archives for the linked native runtime (ship beside the AppImage).
alpha-source:
    ./scripts/alpha-source.sh

# Installable AppImage with narration; works even when Tauri's linuxdeploy cache is broken.
build:
    ./scripts/bundle-appimage.sh

# AppImage without the neural runtime (licence-free build).
build-silent:
    bun run tauri build

fmt:
    bunx biome format --write .
    cargo fmt --manifest-path src-tauri/Cargo.toml

check: check-frontend check-rust

check-frontend:
    bunx biome check .
    bunx tsc --noEmit

check-rust:
    cargo fmt --manifest-path src-tauri/Cargo.toml --check
    cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings

test: test-frontend test-rust

test-frontend:
    bunx vitest run

test-rust:
    cd src-tauri && cargo nextest run

# Rust tests with the CI nextest profile (JUnit at src-tauri/target/nextest/ci/junit.xml).
test-rust-ci:
    cd src-tauri && cargo nextest run --profile ci

# Rust line coverage summary; needs cargo-llvm-cov (`cargo install cargo-llvm-cov`).
coverage:
    cd src-tauri && cargo llvm-cov nextest --summary-only

bindings:
    cargo run --manifest-path src-tauri/Cargo.toml --example export-bindings

check-bindings: bindings
    git diff --exit-code -- src/bindings.ts

bench:
    cd src-tauri && cargo bench

audit:
    cd src-tauri && cargo deny check

hooks-install:
    bunx lefthook install

ci: check test check-bindings audit

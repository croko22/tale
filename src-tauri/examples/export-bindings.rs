//! Writes the tauri-specta TypeScript bindings to `src/bindings.ts` without
//! starting the app (`just bindings`).
//!
//! An example rather than a binary: Tauri bundles every binary of the package.

fn main() {
    if let Err(error) = tale_lib::export_bindings() {
        eprintln!("failed to export TypeScript bindings: {error}");
        std::process::exit(1);
    }
}

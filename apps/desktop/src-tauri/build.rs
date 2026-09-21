use std::env;
use std::fs;
use std::path::PathBuf;
use sha2::{Digest, Sha256};

fn collect_assets(root: &PathBuf, directory: &PathBuf, output: &mut Vec<(String, PathBuf)>) {
    for entry in fs::read_dir(directory).expect("shared UI directory") {
        let entry = entry.expect("shared UI entry");
        let path = entry.path();
        if path.is_dir() {
            collect_assets(root, &path, output);
        } else if path.is_file() {
            let relative = path.strip_prefix(root).expect("shared UI path").to_string_lossy().replace('\\', "/");
            if !relative.ends_with(".map") { output.push((relative, path)); }
        }
    }
}

fn main() {
    // Tauri embeds the built shared web tree. Cargo cannot infer that
    // relationship from the generated directory, so walk the source tree here:
    // a changed shared UI must rebuild the embedded Desktop bytes.
    let mut ui_fingerprint = 0xcbf29ce484222325_u64;
    let ui_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../web/dist");
    let mut assets = Vec::new();
    collect_assets(&ui_root, &ui_root, &mut assets);
    assets.sort_by(|left, right| left.0.cmp(&right.0));
    if assets.is_empty() { panic!("shared UI asset tree is empty; build apps/web before Tauri"); }
    println!("cargo:rerun-if-changed={}", ui_root.display());
    let mut ui_digest = Sha256::new();
    for (index, (asset, source)) in assets.iter().enumerate() {
        let bytes = fs::read(&source).expect("shared UI asset");
        println!("cargo:rerun-if-changed={}", source.display());
        if index > 0 { ui_digest.update([0]); }
        ui_digest.update(asset.as_bytes());
        ui_digest.update([0]);
        ui_digest.update(&bytes);
        // The Tauri code generator writes an asset manifest whose Rust source
        // can otherwise look unchanged when only a frontend byte changes.
        // Feed the exact shared bytes into a compile-time environment value so
        // Cargo must rebuild the context that embeds that manifest as well.
        for byte in asset.as_bytes().iter().chain([0].iter()).chain(bytes.iter()) {
            ui_fingerprint ^= u64::from(*byte);
            ui_fingerprint = ui_fingerprint.wrapping_mul(0x100000001b3);
        }
    }
    println!("cargo:rustc-env=ENCLAVIS_UI_BUILD_FINGERPRINT={ui_fingerprint:016x}");
    println!("cargo:rustc-env=ENCLAVIS_UI_BUILD_SHA256={:x}", ui_digest.finalize());
    // tauri-codegen names its compressed files by their input digest but keeps
    // old files in OUT_DIR.  Its generated manifest can therefore keep naming
    // the previous bytes across a frontend-only rebuild.  OUT_DIR is Cargo's
    // generated directory for this exact build script, so clearing this one
    // child before Tauri regenerates is safe and makes the manifest and shared
    // UI source move together.
    let generated_assets = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR")).join("tauri-codegen-assets");
    if generated_assets.exists() {
        fs::remove_dir_all(&generated_assets).expect("clear generated Tauri assets");
    }
    let contract = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../packages/connect/src/contracts/host-lifecycle-actions.json");
    println!("cargo:rerun-if-changed={}", contract.display());
    let value: serde_json::Value = serde_json::from_str(&fs::read_to_string(&contract).expect("lifecycle action contract"))
        .expect("valid lifecycle action contract");
    let actions = value.get("actions").and_then(serde_json::Value::as_object).expect("lifecycle actions");
    let mut generated = String::from("pub fn lifecycle_args(action: &str) -> Option<&'static [&'static str]> { match action {\n");
    // Escape at the sink, not with a validation regex: emit every interpolated
    // string through a correct Rust string literal encoder.  `{:?}` on a `&str`
    // is exactly that, producing a quoted Rust string literal with quotes and
    // backslashes escaped.  A JSON key or argument holding a quote would
    // otherwise close the literal and write arbitrary Rust into the generated
    // crate, because the prior `\"{}\"` interpolation was unescaped.  This fixes
    // future fields too, not only the two that exist today.
    for (action, entry) in actions {
        let daemon = entry.get("daemon").and_then(serde_json::Value::as_array).expect("daemon args");
        generated.push_str(&format!("{:?} => Some(&[", action));
        for argument in daemon {
            generated.push_str(&format!("{:?},", argument.as_str().expect("string argument")));
        }
        generated.push_str("]),\n");
    }
    generated.push_str("_ => None, } }\n");
    fs::write(PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR")).join("lifecycle_actions.rs"), generated)
        .expect("write lifecycle action contract");
    tauri_build::build()
}

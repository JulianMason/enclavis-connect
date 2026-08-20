use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    // Tauri embeds `../dist`, which the packaging script copies from these
    // shared sources immediately before Cargo runs.  Cargo cannot infer that
    // relationship from the generated directory, so name the source assets
    // here: a changed shared UI must rebuild the embedded Desktop bytes.
    for asset in ["index.html", "app.js", "render.js", "styles.css", "refresh-controller.js"] {
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../src").join(asset);
        println!("cargo:rerun-if-changed={}", source.display());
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

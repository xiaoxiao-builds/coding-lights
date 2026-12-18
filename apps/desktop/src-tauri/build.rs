fn main() {
    println!("cargo:rerun-if-changed=gen/schemas/capabilities.json");
    tauri_build::build()
}

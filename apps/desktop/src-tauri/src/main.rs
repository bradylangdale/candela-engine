// Candela desktop shell (#195 / M5-2, ADR-006): one web build, wrapped.
// No renderer of its own — the Tauri webview loads the existing
// apps/web build unchanged (frontendDist in tauri.conf.json), so the
// M1 demo and M4 demo run in the shell exactly as on static hosting.
// Pyodide stays lazy-loaded inside the web build; nothing here blocks
// first paint on the Python bundle.
fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running candela desktop shell");
}

fn main() {
    // Shown in Settings → About.
    let rustc = std::env::var("RUSTC").unwrap_or_else(|_| "rustc".into());
    let version = std::process::Command::new(rustc).arg("--version").output();
    let version = version.map(|v| String::from_utf8_lossy(&v.stdout).into_owned()).unwrap_or_default();
    println!("cargo:rustc-env=MONOMACRO_RUSTC={}", version.split_whitespace().nth(1).unwrap_or("stable"));
    tauri_build::build();
}

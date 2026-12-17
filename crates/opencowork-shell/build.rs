use std::{env, path::PathBuf, process::Command};

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let src = "src/assistant/mac.m";
    println!("cargo:rerun-if-changed={src}");
    let obj = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("mac.o");
    let arch = if env::var("CARGO_CFG_TARGET_ARCH").unwrap() == "aarch64" {
        "arm64"
    } else {
        "x86_64"
    };
    assert!(Command::new("xcrun")
        .args([
            "clang",
            "-arch",
            arch,
            "-fobjc-arc",
            "-fblocks",
            "-mmacosx-version-min=12.0",
            "-c",
            src,
            "-o"
        ])
        .arg(&obj)
        .status()
        .unwrap()
        .success());
    println!("cargo:rustc-link-arg={}", obj.display());
    for framework in [
        "AppKit",
        "ApplicationServices",
        "Vision",
        "ScreenCaptureKit",
        "QuartzCore",
    ] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}

include!("../mac_build.rs");
fn main() {
    compile(
        "src/assistant/mac.m",
        &[
            "AppKit",
            "ApplicationServices",
            "Vision",
            "ScreenCaptureKit",
            "QuartzCore",
        ],
    );
}

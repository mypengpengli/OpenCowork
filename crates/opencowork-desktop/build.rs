include!("../mac_build.rs");
fn main() {
    compile("src/mac.m", &["AppKit", "ApplicationServices"]);
}

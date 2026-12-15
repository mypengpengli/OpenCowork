use super::{
    log_directory, reserve_local_port, spawn_shell_process, terminate_shell_process, wait_for_shell,
};
use anyhow::Context;
use reqwest::blocking::Client;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Child,
    time::Duration,
};

#[derive(Deserialize)]
struct Status {
    id: String,
    running: usize,
}

pub(super) struct Host {
    client: Client,
    port: u16,
    marker: PathBuf,
    child: Option<Child>,
}

fn status(client: &Client, port: u16) -> Option<Status> {
    let response = client
        .get(format!("http://127.0.0.1:{port}/api/desktop-session"))
        .send()
        .ok()?
        .error_for_status()
        .ok()?;
    serde_json::from_slice(&response.bytes().ok()?).ok()
}

impl Host {
    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/", self.port)
    }
    fn directory(cwd: &Path) -> anyhow::Result<PathBuf> {
        // Scope to this executable, project and configuration. AS, other
        // checkouts and a different app version cannot adopt this host.
        let key = format!(
            "{:?}|{:?}|{:?}|{}",
            std::env::current_exe()?,
            cwd,
            std::env::var_os("OPENCOWORK_CONFIG_HOME"),
            env!("CARGO_PKG_VERSION")
        );
        let dir = log_directory()
            .join("background")
            .join(format!("{:x}", Sha256::digest(key)));
        Ok(dir)
    }
    pub fn connect(cwd: &Path) -> anyhow::Result<Self> {
        let dir = Self::directory(cwd)?;
        fs::create_dir_all(&dir)?;
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(2))
            .build()?;
        for file in fs::read_dir(&dir)?.flatten() {
            let name = file.file_name();
            let Some((port, nonce)) = name
                .to_str()
                .and_then(|s| s.strip_suffix(".park"))
                .and_then(|s| s.split_once('.'))
            else {
                continue;
            };
            let Ok(port) = port.parse::<u16>() else {
                continue;
            };
            if nonce.len() != 32 || !nonce.bytes().all(|c| c.is_ascii_hexdigit()) {
                continue;
            }
            if let Some(info) = status(&client, port) {
                if info.id == nonce && fs::remove_file(file.path()).is_ok() {
                    return Ok(Self {
                        client,
                        port,
                        marker: file.path(),
                        child: None,
                    });
                }
            } else if file
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|m| m.elapsed().ok())
                .is_some_and(|age| age.as_secs() > 86400)
            {
                let _ = fs::remove_file(file.path());
            }
        }
        let port = reserve_local_port()?;
        let mut child = spawn_shell_process(cwd, port, &dir)?;
        let ready = wait_for_shell(&format!("http://127.0.0.1:{port}/"), &mut child)
            .and_then(|()| status(&client, port).context("Cannot read desktop host identity"));
        match ready {
            Ok(info) => Ok(Self {
                client,
                port,
                marker: dir.join(format!("{port}.{}.park", info.id)),
                child: Some(child),
            }),
            Err(e) => {
                let _ = terminate_shell_process(&mut child);
                Err(e)
            }
        }
    }
    pub fn idle(&self) -> bool {
        status(&self.client, self.port).is_some_and(|info| info.running == 0)
    }
    pub fn release(&mut self) -> bool {
        if let Some(child) = &mut self.child {
            return terminate_shell_process(child).is_ok();
        }
        self.park()
    }
    fn park(&self) -> bool {
        fs::File::create_new(&self.marker).is_ok()
    }
    pub fn close(&mut self) -> bool {
        if self
            .child
            .as_mut()
            .is_some_and(|c| matches!(c.try_wait(), Ok(Some(_))))
        {
            return true;
        }
        if self.idle() {
            return self.release();
        }
        if !confirm_background() {
            return false;
        }
        self.park()
    }
}

#[cfg(windows)]
fn confirm_background() -> bool {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            hwnd: *mut std::ffi::c_void,
            text: *const u16,
            title: *const u16,
            flags: u32,
        ) -> i32;
    }
    let msg:Vec<u16>="有任务尚未结束或暂时无法确认状态。关闭窗口后允许任务在后台继续吗？\n\n是　关闭窗口，保留任务及其已有权限。重新打开应用可管理任务。\n否　返回后台任务列表，可先停止任务。".encode_utf16().chain(Some(0)).collect();
    let title: Vec<u16> = "OpenCowork · 后台任务"
        .encode_utf16()
        .chain(Some(0))
        .collect();
    unsafe { MessageBoxW(std::ptr::null_mut(), msg.as_ptr(), title.as_ptr(), 0x124) == 6 }
}
#[cfg(not(windows))]
fn confirm_background() -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    #[test]
    fn reconnect_claims_the_original_host_once() {
        let socket = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = socket.local_addr().unwrap().port();
        let root = std::env::temp_dir().join(format!("oc-claim-{}-{port}", std::process::id()));
        let dir = Host::directory(&root).unwrap();
        fs::create_dir_all(&dir).unwrap();
        let marker = dir.join(format!("{port}.1234567890abcdef1234567890abcdef.park"));
        fs::File::create_new(&marker).unwrap();
        let server = std::thread::spawn(move || {
            let (mut client, _) = socket.accept().unwrap();
            let mut buf = [0; 4096];
            let n = client.read(&mut buf).unwrap();
            assert!(buf[..n].starts_with(b"GET /api/desktop-session "));
            let body = r#"{"id":"1234567890abcdef1234567890abcdef","running":1}"#;
            write!(
                client,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            )
            .unwrap();
        });
        let mut host = Host::connect(&root).unwrap();
        assert!(host.child.is_none());
        assert_eq!(host.port, port);
        assert!(!marker.exists());
        assert!(host.release());
        assert!(marker.exists());
        fs::remove_file(marker).unwrap();
        fs::remove_dir(dir).unwrap();
        server.join().unwrap();
    }
}

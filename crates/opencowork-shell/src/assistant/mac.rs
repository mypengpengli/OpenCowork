use super::{
    decision::{AppPolicy, Settings},
    execution::{Plan, Step},
    Observation, ObservationEvent,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    ffi::{c_char, c_void, CStr, CString},
    process::Command,
    time::Duration,
};

extern "C" {
    fn oc_mac(
        input: *const c_char,
        guard: Option<extern "C" fn(*mut c_void) -> bool>,
        ctx: *mut c_void,
    ) -> *mut c_char;
    fn oc_release(ptr: *mut c_char);
    fn oc_escape() -> bool;
    fn oc_outline(x: f64, y: f64, w: f64, h: f64);
    fn getppid() -> i32;
}
pub fn escape() -> bool {
    unsafe { oc_escape() }
}
pub fn parent_is_running(pid: u32) -> bool {
    unsafe { getppid() as u32 == pid }
}
pub fn in_apartment<T>(f: impl FnOnce() -> anyhow::Result<T>) -> anyhow::Result<T> {
    f()
}

type Guard<'a> = dyn FnMut() -> bool + 'a;
extern "C" fn authorize(ctx: *mut c_void) -> bool {
    // Called synchronously only after the native target is revalidated.
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
        (&mut *ctx.cast::<&mut Guard>())()
    }))
    .unwrap_or(false)
}
fn invoke(request: Value, mut guard: Option<&mut Guard>) -> Result<Value, String> {
    let input = CString::new(request.to_string()).map_err(|e| e.to_string())?;
    let ctx = guard.as_mut().map_or(std::ptr::null_mut(), |g| {
        std::ptr::from_mut(g).cast::<c_void>()
    });
    let result = unsafe {
        let raw = oc_mac(input.as_ptr(), guard.is_some().then_some(authorize), ctx);
        if raw.is_null() {
            return Err("macOS call failed".into());
        }
        let result = serde_json::from_slice::<Value>(CStr::from_ptr(raw).to_bytes());
        oc_release(raw);
        result
    }
    .map_err(|e| e.to_string())?;
    if let Some(err) = result["error"].as_str() {
        return Err(err.into());
    }
    Ok(result)
}
fn front() -> Option<Value> {
    invoke(json!({"op":"front"}), None)
        .ok()
        .filter(|v| v["pid"].is_number())
}
pub fn foreground_input() -> Option<(u64, u32, u32)> {
    let v = front()?;
    Some((
        v["hwnd"].as_u64()?,
        v["pid"].as_u64()? as u32,
        v["stamp"].as_u64()? as u32,
    ))
}
pub struct ObserverLock(std::fs::File);
impl ObserverLock {
    pub fn acquire() -> anyhow::Result<Self> {
        let f = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(opencowork_runtime::default_config_home().join("mac-observer.lock"))?;
        f.try_lock()
            .map_err(|_| anyhow::anyhow!("Observation is active in another window"))?;
        Ok(Self(f))
    }
}
pub struct Screen {
    last: Option<(u64, u32, u64)>,
}
impl Screen {
    pub fn new() -> anyhow::Result<Self> {
        invoke(json!({"op":"permission"}), None).map_err(anyhow::Error::msg)?;
        Ok(Self { last: None })
    }
    pub fn language(&self) -> &str {
        "zh-Hans / en-US"
    }
    pub fn clear(&mut self) {
        self.last = None
    }
    pub fn sample(&mut self, host: u32, settings: &Settings) -> anyhow::Result<Sample> {
        let Some(mut q) = front() else {
            self.clear();
            return Ok(Sample::Locked);
        };
        let pid = q["pid"].as_u64().unwrap_or_default() as u32;
        if pid == host || pid == std::process::id() {
            self.clear();
            return Ok(Sample::Skipped);
        }
        let app = q["app"].as_str().unwrap_or_default().to_owned();
        if app.is_empty() || matches!(settings.app_policy(&app), AppPolicy::Ignore) {
            self.clear();
            return Ok(Sample::Excluded);
        }
        let hwnd = q["hwnd"].as_u64().unwrap_or_default();
        let stamp = q["stamp"].as_u64().unwrap_or_default() as u32;
        let window = q["window"].as_str().unwrap_or_default().to_owned();
        q["op"] = json!("sample");
        let mut event = ObservationEvent::WindowSwitch;
        if let Some((_, prev, hash)) = self.last.filter(|last| last.0 == hwnd) {
            q["hash"] = json!(hash);
            event = if prev == stamp {
                ObservationEvent::ScreenChange
            } else {
                ObservationEvent::AfterInput
            };
        }
        let v = invoke(q, None).map_err(anyhow::Error::msg)?;
        if v["unchanged"] == true {
            return Ok(Sample::Unchanged);
        }
        let Some(hash) = v["hash"].as_u64() else {
            self.clear();
            return Ok(Sample::Skipped);
        };
        let preview = STANDARD.decode(v["png"].as_str().unwrap_or_default())?;
        let text = v["text"].as_str().unwrap_or_default().to_owned();
        self.last = Some((hwnd, stamp, hash));
        let crop = (matches!(settings.app_policy(&app), AppPolicy::Allow) && settings.use_images)
            .then(|| preview.clone());
        Ok(Sample::Observed {
            window,
            hwnd,
            pid,
            app,
            window_text: Some(text.clone()),
            text,
            visual_change: true,
            event,
            preview,
            crop,
        })
    }
}

pub fn inspect(item: &Observation) -> Result<Value, String> {
    invoke(
        json!({"op":"controls","hwnd":item.hwnd,"app":item.app,"pid":item.pid,"window":item.window}),
        None,
    )
}
pub fn controls(plan: &Plan) -> Result<Value, String> {
    invoke(
        json!({"op":"controls","hwnd":plan.hwnd,"app":plan.app,"pid":plan.pid,"window":plan.title}),
        None,
    )
}
pub fn dispatch(
    plan: &Plan,
    step: &Step,
    row: &Value,
    state: &Value,
    background: bool,
    stamp: u32,
    before: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let mut before = Some(before);
    let mut guard = || {
        !opencowork_runtime::default_config_home()
            .join("computer-paused.json")
            .exists()
            && before.take().is_some_and(|f| f().is_ok())
    };
    invoke(
        json!({"op":"controls","hwnd":plan.hwnd,"app":plan.app,"pid":plan.pid,"window":plan.title,
        "url":state["url"],"element":row,"action":step.action,"value":step.value,"background":background,"stamp":stamp}),
        Some(&mut guard),
    )?;
    Ok(())
}
pub fn outline(row: &Value, active: impl Fn() -> bool) -> Result<(), String> {
    if !active() {
        return Err("Target changed".into());
    }
    let mut child = Command::new(std::env::current_exe().map_err(|e| e.to_string())?)
        .arg("--highlight-control")
        .args(["x", "y", "width", "height"].map(|key| row[key].to_string()))
        .spawn()
        .map_err(|e| e.to_string())?;
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            return if status.success() {
                Ok(())
            } else {
                Err("Highlight failed".into())
            };
        }
        if !active() {
            let _ = child.kill();
            let _ = child.wait();
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    Ok(())
}
pub fn highlight() -> anyhow::Result<()> {
    let args = std::env::args()
        .skip(2)
        .map(|s| s.parse::<f64>())
        .collect::<Result<Vec<_>, _>>()?;
    anyhow::ensure!(
        args.len() == 4
            && args.iter().all(|v| v.is_finite() && v.abs() < 65536.0)
            && args[2] > 0.
            && args[3] > 0.
    );
    unsafe { oc_outline(args[0], args[1], args[2], args[3]) };
    Ok(())
}
pub enum Sample {
    Locked,
    Skipped,
    Excluded,
    Unchanged,
    Observed {
        window: String,
        hwnd: u64,
        pid: u32,
        app: String,
        text: String,
        window_text: Option<String>,
        visual_change: bool,
        event: super::ObservationEvent,
        preview: Vec<u8>,
        crop: Option<Vec<u8>>,
    },
}

use super::{execution, now_ms, same_origin, screen, ApiError, Assistant};
use axum::{
    extract::Path,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use serde::Deserialize;
use std::time::{Duration, Instant};
use uuid::Uuid;
#[cfg(windows)]
use windows::{
    core::w,
    Win32::{
        Foundation::{COLORREF, RECT},
        Graphics::Gdi::{CreateSolidBrush, DeleteObject, FillRect, GetDC, ReleaseDC},
        UI::WindowsAndMessaging::*,
    },
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Highlight {
    plan_id: Uuid,
    step: usize,
}

pub(crate) async fn guide(
    Extension(assistant): Extension<Assistant>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(highlight): Json<Highlight>,
) -> Result<StatusCode, ApiError> {
    same_origin(&headers)?;
    tokio::task::spawn_blocking(move || show(assistant, id, highlight))
        .await
        .map_err(|error| ApiError::internal(error.to_string()))?
        .map_err(ApiError::bad_request)?;
    Ok(StatusCode::NO_CONTENT)
}

fn show(assistant: Assistant, id: Uuid, highlight: Highlight) -> Result<(), String> {
    let (plan, observation, revision) = {
        let data = assistant.data();
        let plan = data
            .learning
            .cases
            .iter()
            .find(|case| case.id == id && case.status.open() && case.upload_allowed(&data.decision))
            .and_then(|case| case.plan.as_ref())
            .filter(|plan| plan.id == highlight.plan_id)
            .ok_or("Refresh the plan")?;
        let observation = data
            .log
            .iter()
            .rev()
            .find(|item| {
                item.id == plan.observation_id
                    && item.session == data.session
                    && now_ms().saturating_sub(item.time_ms) < 180_000
            })
            .ok_or("Observe the target again")?;
        (plan.clone(), observation.clone(), data.revision)
    };
    let step = plan.steps.get(highlight.step).ok_or("Step unavailable")?;
    let active = || {
        let data = assistant.data();
        data.enabled
            && data.revision == revision
            && data.execution_worker.is_none()
            && data.learning.cases.iter().any(|case| {
                case.id == id
                    && case.upload_allowed(&data.decision)
                    && case.plan.as_ref().is_some_and(|p| p.id == plan.id)
            })
    };
    let focused = || {
        screen::foreground_input()
            .is_some_and(|(hwnd, pid, _)| hwnd == plan.hwnd && pid == plan.pid)
    };
    let start = Instant::now();
    while !focused() && active() && start.elapsed() < Duration::from_secs(15) {
        std::thread::sleep(Duration::from_millis(100));
    }
    if !active() || !focused() {
        return Err("Open the target window and try again".into());
    }
    let state = execution::inspect(&observation);
    execution::validate_site(&plan, &state)?;
    let item = execution::resolve(&state, step, false)?;
    #[cfg(target_os = "macos")]
    {
        let stamp = screen::foreground_input();
        screen::outline(item, || {
            active() && focused() && screen::foreground_input() == stamp
        })
    }
    #[cfg(windows)]
    {
        let coordinate = |v: &serde_json::Value| {
            v.as_i64()
                .and_then(|n| i32::try_from(n).ok())
                .ok_or("Missing control bounds")
        };
        let x = coordinate(&state["window"]["x"])? + coordinate(&item["left"])?;
        let y = coordinate(&state["window"]["y"])? + coordinate(&item["top"])?;
        let width = coordinate(&item["width"])?;
        let height = coordinate(&item["height"])?;
        if width <= 0 || height <= 0 || !focused() || !active() {
            return Err("Target changed".into());
        }
        let stamp = screen::foreground_input();
        outline(x, y, width, height, || {
            active() && screen::foreground_input() == stamp
        })
    }
}

#[cfg(windows)]
// A transparent, non-activating popup. No mouse or keyboard events are posted.
fn outline(
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    active: impl Fn() -> bool,
) -> Result<(), String> {
    let width = width + 12;
    let height = height + 12;
    unsafe {
        let hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_LAYERED,
            w!("STATIC"),
            w!(""),
            WS_POPUP,
            x - 6,
            y - 6,
            width,
            height,
            None,
            None,
            None,
            None,
        )
        .map_err(|e| e.to_string())?;
        let draw = || -> windows::core::Result<()> {
            let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
            SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_COLORKEY)?;
            SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                x - 6,
                y - 6,
                width,
                height,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            )?;
            let border = CreateSolidBrush(COLORREF(0x94e000));
            let clear = CreateSolidBrush(COLORREF(0));
            let start = Instant::now();
            while active() && start.elapsed() < Duration::from_secs(4) {
                let mut msg = MSG::default();
                while PeekMessageW(&mut msg, Some(hwnd), 0, 0, PM_REMOVE).as_bool() {
                    DispatchMessageW(&msg);
                }
                let dc = GetDC(Some(hwnd));
                FillRect(
                    dc,
                    &RECT {
                        left: 0,
                        top: 0,
                        right: width,
                        bottom: height,
                    },
                    border,
                );
                FillRect(
                    dc,
                    &RECT {
                        left: 4,
                        top: 4,
                        right: width - 4,
                        bottom: height - 4,
                    },
                    clear,
                );
                ReleaseDC(Some(hwnd), dc);
                std::thread::sleep(Duration::from_millis(40));
            }
            let _ = DeleteObject(border.into());
            let _ = DeleteObject(clear.into());
            Ok(())
        };
        let result = draw();
        let _ = DestroyWindow(hwnd);
        result.map_err(|e| e.to_string())
    }
}

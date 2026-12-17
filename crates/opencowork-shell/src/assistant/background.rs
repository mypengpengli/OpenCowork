use super::{
    execution::{Action, Plan, Step},
    screen,
};
use anyhow::{anyhow, ensure, Result};
use serde_json::Value;
use windows::{
    core::{w, BSTR},
    Win32::{
        Foundation::{CloseHandle, HANDLE, HWND, WAIT_ABANDONED, WAIT_OBJECT_0},
        System::{
            Com::{CoCreateInstance, CLSCTX_INPROC_SERVER},
            Ole::{
                SafeArrayDestroy, SafeArrayGetElement, SafeArrayGetElemsize, SafeArrayGetLBound,
                SafeArrayGetUBound,
            },
            Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject},
            Variant::VARIANT,
        },
        UI::{
            Accessibility::*,
            WindowsAndMessaging::{GetWindowTextW, GetWindowThreadProcessId},
        },
    },
};

struct DesktopLock(HANDLE);

impl DesktopLock {
    fn acquire() -> Result<Self> {
        unsafe {
            let handle = CreateMutexW(None, false, w!("Local\\OpenCowork.Computer.Desktop"))?;
            if !matches!(
                WaitForSingleObject(handle, 0),
                WAIT_OBJECT_0 | WAIT_ABANDONED
            ) {
                let _ = CloseHandle(handle);
                anyhow::bail!("Another desktop action is running");
            }
            Ok(Self(handle))
        }
    }
}

impl Drop for DesktopLock {
    fn drop(&mut self) {
        unsafe {
            let _ = ReleaseMutex(self.0);
            let _ = CloseHandle(self.0);
        }
    }
}

// Compare the same UIA runtime ID as the PowerShell observer, including nested providers.
fn runtime_id(element: &IUIAutomationElement) -> Result<String> {
    unsafe {
        let array = element.GetRuntimeId()?;
        ensure!(!array.is_null(), "Missing UIA identity");
        let read = || -> Result<String> {
            ensure!(SafeArrayGetElemsize(array) == 4, "Invalid UIA identity");
            let first = SafeArrayGetLBound(array, 1)?;
            let last = SafeArrayGetUBound(array, 1)?;
            ensure!(
                (0..128).contains(&last.saturating_sub(first)),
                "Invalid UIA identity"
            );
            let mut parts = Vec::new();
            for index in first..=last {
                let mut part = 0i32;
                SafeArrayGetElement(array, &index, (&mut part as *mut i32).cast())?;
                parts.push(part.to_string());
            }
            Ok(parts.join("."))
        };
        let result = read();
        SafeArrayDestroy(array)?;
        result
    }
}

pub(super) fn dispatch(
    plan: &Plan,
    step: &Step,
    row: &Value,
    state: &Value,
    before_input: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    screen::in_apartment(|| unsafe {
        let _lock = DesktopLock::acquire()?;
        let client: IUIAutomation2 = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
        client.SetAutoSetFocus(false)?;
        client.SetConnectionTimeout(2000)?;
        client.SetTransactionTimeout(3500)?;
        let hwnd = HWND(plan.hwnd as _);
        let root = client.ElementFromHandle(hwnd)?;
        let name = row["name"]
            .as_str()
            .ok_or_else(|| anyhow!("Missing control name"))?;
        let condition = client.CreatePropertyCondition(UIA_NamePropertyId, &VARIANT::from(name))?;
        let matches = root.FindAll(TreeScope_Descendants, &condition)?;
        let count = matches.Length()?;
        ensure!((1..=64).contains(&count), "Background control unavailable");
        let mut found = None;
        for index in 0..count {
            let element = matches.GetElement(index)?;
            if row["runtimeId"] == runtime_id(&element)? {
                ensure!(found.is_none(), "Ambiguous background target");
                found = Some(element);
            }
        }
        let element = found.ok_or_else(|| anyhow!("Background control changed"))?;
        let rect = element.CurrentBoundingRectangle()?;
        let window = &state["window"];
        ensure!(
            element.CurrentIsEnabled()?.as_bool()
                && !element.CurrentIsPassword()?.as_bool()
                && !element.CurrentIsOffscreen()?.as_bool()
                && element.CurrentName()?.to_string() == name
                && row["automationId"] == element.CurrentAutomationId()?.to_string()
                && row["width"] == rect.right - rect.left
                && row["height"] == rect.bottom - rect.top
                && window["x"]
                    .as_i64()
                    .zip(row["left"].as_i64())
                    .is_some_and(|(x, left)| x + left == i64::from(rect.left))
                && window["y"]
                    .as_i64()
                    .zip(row["top"].as_i64())
                    .is_some_and(|(y, top)| y + top == i64::from(rect.top)),
            "Background control changed"
        );
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let mut title = [0u16; 1024];
        let length = GetWindowTextW(hwnd, &mut title);
        ensure!(
            pid == plan.pid
                && length > 0
                && String::from_utf16_lossy(&title[..length as usize]) == plan.title,
            "Background window changed"
        );
        let commit = || -> Result<()> {
            ensure!(
                !opencowork_runtime::default_config_home()
                    .join("computer-paused.json")
                    .exists(),
                "Computer control paused"
            );
            before_input().map_err(anyhow::Error::msg)?;
            ensure!(
                screen::foreground_input().is_some_and(|(h, _, _)| h != plan.hwnd),
                "User took control"
            );
            Ok(())
        };
        match step.action {
            Action::SetValue => {
                let field =
                    element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)?;
                ensure!(
                    !field.CurrentIsReadOnly()?.as_bool()
                        && row["value"] == field.CurrentValue()?.to_string(),
                    "Field changed"
                );
                let value = step
                    .value
                    .as_deref()
                    .ok_or_else(|| anyhow!("Missing field value"))?;
                commit()?;
                field.SetValue(&BSTR::from(value))?;
            }
            Action::Select => {
                let choice = element.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                    UIA_SelectionItemPatternId,
                )?;
                commit()?;
                choice.Select()?;
            }
            Action::Invoke | Action::Click => {
                let button = element
                    .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)?;
                commit()?;
                button.Invoke()?;
            }
        }
        Ok(())
    })
    .map_err(|e| e.to_string())
}

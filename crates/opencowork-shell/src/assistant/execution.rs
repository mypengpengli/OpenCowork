use super::{cases, context, Observation};
use opencowork_tools::GlobalToolRegistry;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Step {
    pub action: Action,
    pub control: String,
    pub value: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    SetValue,
    Invoke,
    Select,
    Click,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Proposal {
    pub(super) choice_id: String,
    #[serde(default)]
    pub(super) routine_id: Option<Uuid>,
    #[serde(default)]
    values: Vec<String>,
    before: String,
    verify: String,
    #[serde(default)]
    site: Option<String>,
    #[serde(default)]
    steps: Vec<Step>,
    #[serde(default)]
    reply: Option<Reply>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Reply {
    pub recipient: String,
    pub message: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Routine {
    pub app: String,
    pub site: Option<String>,
    pub steps: Vec<Step>,
}

impl Routine {
    pub(super) fn demonstrated(&self, observations: &[Observation]) -> bool {
        if self.app.is_empty()
            || self.app.eq_ignore_ascii_case("wxworklocal.exe")
            || self.steps.is_empty()
            || self.steps.len() > 8
            || is_browser(&self.app) != self.site.is_some()
        {
            return false;
        }
        let mut frames = observations.windows(2);
        let mut window = None;
        for step in &self.steps {
            if step.value.is_some()
                || step.control.trim().is_empty()
                || step.control.chars().count() > 240
            {
                return false;
            }
            let Some(pair) = frames.find(|pair| {
                let (item, next) = (&pair[0], &pair[1]);
                let text = item.window_text.as_deref().unwrap_or(&item.text);
                item.hwnd != 0
                    && item.pid != 0
                    && item.app == self.app
                    && !item.assistant_action
                    && !next.assistant_action
                    && item.hwnd == next.hwnd
                    && item.pid == next.pid
                    && item.app == next.app
                    && item.session == next.session
                    && item.seq < next.seq
                    && matches!(next.event, super::ObservationEvent::AfterInput)
                    && text.contains(&step.control)
                    && window.is_none_or(|id| (item.hwnd, item.pid, item.session) == id)
                    && self.site.as_ref().is_none_or(|host| {
                        !host.is_empty()
                            && text
                                .split_whitespace()
                                .any(|part| site_host(part).as_ref() == Some(host))
                    })
            }) else {
                return false;
            };
            window = Some((pair[0].hwnd, pair[0].pid, pair[0].session));
        }
        true
    }

    pub(super) fn record(plan: &Plan, dispatched: usize) -> Option<Self> {
        if plan.reply.is_some() || dispatched == 0 || dispatched != plan.steps.len() {
            return None;
        }
        let mut steps = plan.steps.clone();
        for step in &mut steps {
            step.value = None;
        }
        Some(Self {
            app: plan.app.clone(),
            site: plan.site.clone(),
            steps,
        })
    }
}

impl Proposal {
    pub(super) fn bind(
        mut self,
        cases: &[cases::Case],
        active: &cases::Case,
        latest: &Observation,
    ) -> Option<Self> {
        let Some(id) = self.routine_id else {
            return Some(self);
        };
        let source = cases.iter().find(|c| {
            c.id == id
                && !c.draft_stale
                && c.status == cases::Status::Done
                && c.draft.as_ref().is_some_and(|d| d.installed.is_some())
        })?;
        let routine = source.routine.as_ref()?;
        if !self.steps.is_empty()
            || self.reply.is_some()
            || routine.app != latest.app
            || routine.site != self.site.as_deref().and_then(site_host)
        {
            return None;
        }
        let mut values = std::mem::take(&mut self.values).into_iter();
        self.steps = routine.steps.clone();
        for step in &mut self.steps {
            if step.action == Action::SetValue {
                let value = values.next()?;
                let current_fact = [
                    context::Field::Account,
                    context::Field::Project,
                    context::Field::Subject,
                ]
                .iter()
                .any(|field| active.unique(*field) == Some(value.as_str()));
                let visible = if value
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                {
                    context::contains_identifier(&latest.text, &value)
                } else {
                    latest.text.contains(&value)
                };
                if value.trim().is_empty() || (!visible && !current_fact) {
                    return None;
                }
                step.value = Some(value);
            }
        }
        values.next().is_none().then_some(self)
    }

    pub(super) fn is_reply(&self) -> bool {
        self.reply.is_some()
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub id: Uuid,
    pub version: u64,
    pub observation_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routine_id: Option<Uuid>,
    pub hwnd: u64,
    pub pid: u32,
    pub title: String,
    pub app: String,
    pub site: Option<String>,
    pub before: String,
    pub verify: String,
    pub steps: Vec<Step>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<Reply>,
}

impl Plan {
    pub(super) fn from_proposal(
        version: u64,
        observation: &Observation,
        proposal: Proposal,
    ) -> Option<Self> {
        let before = cases::limit(&proposal.before, 220);
        let verify = cases::limit(&proposal.verify, 220);
        let before_key = cases::normalized(&before);
        let valid_reply = proposal.reply.as_ref().is_some_and(|reply| {
            observation.app.eq_ignore_ascii_case("wxworklocal.exe")
                && proposal.site.is_none()
                && proposal.steps.is_empty()
                && reply.recipient == before
                && reply.message == verify
                && reply.recipient.chars().count() <= 90
                && reply.message.chars().count() <= 180
                && !reply.recipient.chars().any(char::is_control)
                && !reply.message.chars().any(char::is_control)
        });
        if !proposal.values.is_empty()
            || (proposal.routine_id.is_some() && proposal.reply.is_some())
            || observation.hwnd == 0
            || observation.pid == 0
            || observation.window.is_empty()
            || observation.app.is_empty()
            || before_key.chars().count() < if valid_reply { 2 } else { 3 }
            || !cases::normalized(&format!("{} {}", observation.window, observation.text))
                .contains(&before_key)
            || cases::normalized(&verify).chars().count() < 3
            || before_key == cases::normalized(&verify)
            || (proposal.reply.is_some() && !valid_reply)
            || (proposal.steps.is_empty() && !valid_reply)
            || proposal.steps.len() > 8
            || proposal.steps.iter().any(|step| {
                step.control.trim().is_empty()
                    || step.control.chars().count() > 240
                    || match step.action {
                        Action::SetValue => step
                            .value
                            .as_ref()
                            .is_none_or(|value| value.chars().count() > 1000),
                        _ => step.value.is_some(),
                    }
            })
        {
            return None;
        }
        let app = observation.app.clone();
        let site = proposal.site.and_then(|site| site_host(&site));
        if is_browser(&app) && site.is_none() {
            return None;
        }
        Some(Self {
            id: Uuid::new_v4(),
            version,
            observation_id: observation.id,
            routine_id: proposal.routine_id,
            hwnd: observation.hwnd,
            pid: observation.pid,
            title: observation.window.clone(),
            app,
            site,
            before,
            verify,
            steps: proposal.steps,
            reply: proposal.reply,
        })
    }

    pub fn same_recipe(&self, other: &Self) -> bool {
        self.routine_id == other.routine_id
            && self.app == other.app
            && self.title == other.title
            && self.site == other.site
            && self.before == other.before
            && self.verify == other.verify
            && self.steps == other.steps
            && self.reply == other.reply
    }
}

fn is_browser(app: &str) -> bool {
    matches!(
        app.to_ascii_lowercase().as_str(),
        "chrome.exe"
            | "msedge.exe"
            | "firefox.exe"
            | "brave.exe"
            | "opera.exe"
            | "vivaldi.exe"
            | "chromium.exe"
            | "com.google.chrome"
            | "com.apple.safari"
            | "com.microsoft.edgemac"
            | "org.mozilla.firefox"
            | "com.brave.browser"
            | "company.thebrowser.browser"
    )
}

fn site_host(value: &str) -> Option<String> {
    let value = value.trim();
    let url = if value.contains("://") {
        reqwest::Url::parse(value).ok()?
    } else {
        reqwest::Url::parse(&format!("https://{value}")).ok()?
    };
    (matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| {
        url.host_str().map(|host| {
            url.port()
                .map_or_else(|| host.to_owned(), |port| format!("{host}:{port}"))
        })
    })
    .flatten()
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RunStatus {
    WaitingTarget,
    Running,
    Done,
    Stopped,
    Unverified,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: Uuid,
    pub plan_id: Uuid,
    pub status: RunStatus,
    pub changed: usize,
    pub detail: String,
    #[serde(default)]
    pub started_ms: Option<u64>,
    #[serde(default)]
    pub ended_ms: Option<u64>,
}

impl Run {
    pub fn is_running(&self) -> bool {
        matches!(self.status, RunStatus::WaitingTarget | RunStatus::Running)
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    Once,
    Timed,
    Always,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub id: Uuid,
    #[serde(default)]
    pub workspace: String,
    pub case_id: Uuid,
    pub mode: Mode,
    pub expires_ms: Option<u64>,
    pub plan: Plan,
    #[serde(default)]
    pub from_global_setting: bool,
}

pub(super) fn target_in_background(plan: &Plan) -> bool {
    foreground().is_some_and(|(hwnd, _, _)| hwnd != plan.hwnd)
}

pub(super) fn run(
    plan: &Plan,
    background: bool,
    check: impl Fn() -> Result<(), String>,
    progress: impl Fn(usize) -> Result<(), String>,
) -> Result<String, String> {
    let started = Instant::now();
    let stamp = loop {
        if background {
            if plan.reply.is_some() || foreground().is_none_or(|(hwnd, _, _)| hwnd == plan.hwnd) {
                return Err("Background control requires an inactive target".into());
            }
            break 0;
        }
        check()?;
        if let Some((hwnd, pid, stamp)) = foreground() {
            if hwnd == plan.hwnd && pid == plan.pid {
                thread::sleep(Duration::from_millis(450));
                if foreground() == Some((hwnd, pid, stamp)) {
                    break stamp;
                }
            }
        }
        if started.elapsed() >= Duration::from_secs(35) {
            return Err("Target window did not become active and idle".into());
        }
        thread::sleep(Duration::from_millis(200));
    };
    if let Some(reply) = &plan.reply {
        #[cfg(windows)]
        return super::reply::run(plan, reply, stamp, check, progress);
        #[cfg(not(windows))]
        {
            let _ = reply;
            return Err("Chat replies are available on Windows".into());
        }
    }
    let mut computer = GlobalToolRegistry::builtin();
    let mut idle = stamp;
    let check_target = |idle| -> Result<(), String> {
        check()?;
        if background {
            return if foreground().is_some_and(|(hwnd, _, _)| hwnd != plan.hwnd) {
                Ok(())
            } else {
                Err("User returned to the target window".into())
            };
        }
        if foreground() != Some((plan.hwnd, plan.pid, idle)) {
            return Err("User input or window focus changed; assistant released control".into());
        }
        Ok(())
    };
    check_target(idle)?;
    #[cfg(not(target_os = "macos"))]
    let list = call(&mut computer, &json!({"action":"list_windows"}))?;
    check_target(idle)?;
    #[cfg(not(target_os = "macos"))]
    let target = find_target(&list, plan, plan.hwnd, plan.pid)?;
    #[cfg(not(target_os = "macos"))]
    let state = |computer: &mut GlobalToolRegistry| observe_target(computer, plan, target);
    #[cfg(target_os = "macos")]
    let state = |_: &mut GlobalToolRegistry| super::screen::controls(plan);
    let mut current = state(&mut computer)?;
    check_target(idle)?;
    validate_site(plan, &current)?;
    if verified(&current, &plan.verify) {
        return Ok(format!("Already verified: {}", plan.verify));
    }
    if !visible(&current, &plan.before) {
        return Err("Current page no longer matches the approved starting evidence".into());
    }
    for (index, step) in plan.steps.iter().enumerate() {
        check_target(idle)?;
        validate_site(plan, &current)?;
        if verified(&current, &plan.verify) {
            return Ok(format!("Verified: {}", plan.verify));
        }
        let element = resolve(&current, step, background)?;
        #[cfg(target_os = "macos")]
        {
            super::screen::dispatch(plan, step, element, &current, background, idle, || {
                check_target(idle)?;
                progress(index + 1)
            })?;
            thread::sleep(Duration::from_millis(100));
            check_target(idle)?;
            current = state(&mut computer)?;
            validate_site(plan, &current)?;
            if step.action == Action::SetValue
                && resolve(&current, step, true)?["value"].as_str() != step.value.as_deref()
            {
                return Err("Mac field did not confirm the value".into());
            }
        }
        #[cfg(not(target_os = "macos"))]
        if background {
            #[cfg(windows)]
            super::background::dispatch(plan, step, element, &current, || {
                check_target(idle)?;
                progress(index + 1)
            })?;
            #[cfg(not(windows))]
            return Err("Background controls require Windows".into());
            check_target(idle)?;
            thread::sleep(Duration::from_millis(100));
            current = state(&mut computer)?;
            validate_site(plan, &current)?;
            if step.action == Action::SetValue {
                let updated = resolve(&current, step, true)?;
                if updated["value"].as_str() != step.value.as_deref() {
                    return Err("The background field did not confirm its new value".into());
                }
            }
        } else {
            let action = match step.action {
                Action::SetValue => "set_value",
                Action::Click => "click",
                _ => "secondary_action",
            };
            let mut request = json!({
                "action":action, "window":target, "stateId":current["stateId"], "elementIndex":element["index"],
                "includeScreenshot":false, "includeText":true,
                "automationView":if is_browser(&plan.app) {"raw"} else {"control"},
                "requireForeground":true, "expectedInputStamp":idle,
            });
            if action == "secondary_action" {
                request["secondaryAction"] = json!(if step.action == Action::Select {
                    "Select"
                } else {
                    "Invoke"
                });
            }
            if let Some(value) = &step.value {
                request["text"] = json!(value);
                request["fallbackToTyping"] = json!(true);
            }
            check_target(idle)?;
            progress(index + 1)?;
            current = call(&mut computer, &request)?;
            idle = current["lastInputStamp"]
                .as_u64()
                .and_then(|input| u32::try_from(input).ok())
                .ok_or("Could not verify desktop input after the step")?;
        }
        check_target(idle)?;
        // Read again when the next control is still loading. Never replay a dispatched step.
        if let Some(next) = plan.steps.get(index + 1) {
            let until = Instant::now() + Duration::from_secs(3);
            while resolve(&current, next, background).is_err()
                && !verified(&current, &plan.verify)
                && Instant::now() < until
            {
                check_target(idle)?;
                validate_site(plan, &current)?;
                thread::sleep(Duration::from_millis(100));
                current = state(&mut computer)?;
            }
        }
    }
    for _ in 0..8 {
        check_target(idle)?;
        current = state(&mut computer)?;
        validate_site(plan, &current)?;
        if verified(&current, &plan.verify) {
            return Ok(format!("Verified: {}", plan.verify));
        }
        thread::sleep(Duration::from_millis(300));
    }
    Err("Action dispatched, but the expected result did not appear. Check the site before retrying.".into())
}

/// Read the receipt of a prior run, including after a restart with a new window handle.
#[cfg(target_os = "macos")]
pub(super) fn verify_receipt(plan: &Plan) -> Result<String, String> {
    let state = super::screen::controls(plan)?;
    validate_site(plan, &state)?;
    verified(&state, &plan.verify)
        .then(|| format!("Verified: {}", plan.verify))
        .ok_or("Receipt not visible".into())
}
#[cfg(not(target_os = "macos"))]
pub(super) fn verify_receipt(plan: &Plan) -> Result<String, String> {
    let mut computer = GlobalToolRegistry::builtin();
    let until = Instant::now() + Duration::from_secs(25);
    loop {
        if let Some((hwnd, pid, _)) = foreground() {
            let list = call(&mut computer, &json!({"action":"list_windows"}))?;
            if let Ok(target) = find_target(&list, plan, hwnd, pid) {
                #[cfg(windows)]
                if let Some(reply) = &plan.reply {
                    return super::reply::verify(hwnd, pid, reply);
                }
                let current = observe_target(&mut computer, plan, target)?;
                if foreground().is_none_or(|(active, owner, _)| active != hwnd || owner != pid) {
                    return Err("The target window changed during receipt verification".into());
                }
                validate_site(plan, &current)?;
                return verified(&current, &plan.verify)
                    .then(|| format!("Verified: {}", plan.verify))
                    .ok_or_else(|| {
                        "Receipt not visible. Open the result for this request and verify again."
                            .into()
                    });
            }
        }
        if Instant::now() >= until {
            return Err("Open the approved target window to verify the receipt".into());
        }
        thread::sleep(Duration::from_millis(300));
    }
}

#[cfg(windows)]
pub(super) fn inspect(latest: &Observation) -> Value {
    let mut computer = GlobalToolRegistry::builtin();
    let Ok(list) = call(&mut computer, &json!({"action":"list_windows"})) else {
        return Value::Null;
    };
    let Some(target) = list["windows"].as_array().into_iter().flatten().find(|w| {
        w["id"] == latest.hwnd && w["processId"] == latest.pid && w["title"] == latest.window
    }) else {
        return Value::Null;
    };
    call(&mut computer, &json!({
        "action":"get_window_state", "window":target, "includeScreenshot":false, "includeText":true,
        "readOnlySnapshot":true,
        "automationView":if is_browser(&latest.app) {"raw"} else {"control"}
    })).unwrap_or_default()
}

#[cfg(target_os = "macos")]
pub(super) fn inspect(latest: &Observation) -> Value {
    super::screen::inspect(latest).unwrap_or_default()
}
#[cfg(any(windows, target_os = "macos"))]
pub(super) fn matches_start(state: &Value, plan: &Value) -> bool {
    plan["before"].as_str().is_some_and(|s| visible(state, s))
        && (plan["routineId"].is_string()
            || plan["steps"][0]["control"]
                .as_str()
                .is_some_and(|c| ready(state, c)))
}

fn find_target<'a>(list: &'a Value, plan: &Plan, hwnd: u64, pid: u32) -> Result<&'a Value, String> {
    list["windows"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| {
            item["id"].as_u64() == Some(hwnd)
                && item["processId"].as_u64() == Some(u64::from(pid))
                && item["title"].as_str() == Some(plan.title.as_str())
                && item["app"].as_str().is_some_and(|app| {
                    app.rsplit(['\\', '/'])
                        .next()
                        .is_some_and(|tail| tail.eq_ignore_ascii_case(&plan.app))
                })
        })
        .ok_or_else(|| "Observed target window or application is no longer available".into())
}

fn observe_target(
    computer: &mut GlobalToolRegistry,
    plan: &Plan,
    target: &Value,
) -> Result<Value, String> {
    call(
        computer,
        &json!({
            "action":"get_window_state", "window":target, "includeScreenshot":false, "includeText":true,
            "automationView":if is_browser(&plan.app) {"raw"} else {"control"}
        }),
    )
}

fn call(computer: &mut GlobalToolRegistry, request: &Value) -> Result<Value, String> {
    let text = computer
        .execute("Computer", request)
        .map_err(|error| error.to_string())?;
    let value: Value = serde_json::from_str(&text).map_err(|error| error.to_string())?;
    if value["requiresObservation"].as_bool() == Some(true) {
        return Err("The target needs a fresh observation".into());
    }
    Ok(value)
}

pub(super) fn resolve<'a>(
    state: &'a Value,
    step: &Step,
    background: bool,
) -> Result<&'a Value, String> {
    let mut elements = state["elements"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| {
            let supports = |name: &str| {
                item["actions"]
                    .as_array()
                    .is_some_and(|actions| actions.iter().any(|action| action == name))
            };
            let capable = match step.action {
                Action::Click => !background || supports("Invoke"),
                Action::SetValue => {
                    supports("SetValue") || (!background && item["role"] == "ControlType.Edit")
                }
                Action::Invoke => supports("Invoke"),
                Action::Select => supports("Select"),
            };
            capable
                && item["name"].as_str().map(str::trim) == Some(step.control.trim())
                && item["enabled"] == true
                && item["password"] == false
        });
    let element = elements
        .next()
        .filter(|_| elements.next().is_none())
        .ok_or_else(|| {
            format!(
                "Expected one enabled '{}' control supporting {:?}",
                step.control, step.action
            )
        })?;
    Ok(element)
}

fn ready(state: &Value, control: &str) -> bool {
    state["elements"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|item| {
            item["name"].as_str().map(str::trim) == Some(control.trim()) && item["enabled"] == true
        })
}

fn visible(state: &Value, phrase: &str) -> bool {
    let phrase = cases::normalized(phrase);
    if phrase.is_empty() {
        return false;
    }
    let matches = |value: &Value| {
        value
            .as_str()
            .is_some_and(|text| cases::normalized(text).contains(&phrase))
    };
    matches(&state["window"]["title"])
        || matches(&state["text"])
        || matches(&state["documentText"])
        || state["elements"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|item| matches(&item["name"]) || matches(&item["value"]))
}

fn verified(state: &Value, phrase: &str) -> bool {
    let expected = cases::normalized(phrase);
    let exact_line = |value: &Value| {
        value
            .as_str()
            .is_some_and(|text| text.lines().any(|line| cases::normalized(line) == expected))
    };
    !expected.is_empty()
        && (exact_line(&state["text"])
            || exact_line(&state["documentText"])
            || state["elements"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|item| {
                    matches!(
                        item["role"].as_str(),
                        Some(
                            "ControlType.Text"
                                | "ControlType.Document"
                                | "ControlType.StatusBar"
                                | "ControlType.Pane"
                        )
                    ) && (exact_line(&item["name"])
                        || exact_line(&item["value"])
                        || exact_line(&item["documentText"]))
                }))
}
pub(super) fn validate_site(plan: &Plan, state: &Value) -> Result<(), String> {
    if let Some(site) = &plan.site {
        #[cfg(target_os = "macos")]
        let actual = state["url"].as_str().and_then(site_host);
        #[cfg(not(target_os = "macos"))]
        let actual = state["elements"]
            .as_array()
            .into_iter()
            .flatten()
            .find_map(|item| {
                let name = item["name"].as_str()?.to_lowercase();
                (name.contains("address and search")
                    || name.contains("search or enter address")
                    || name.contains("地址和搜索")
                    || name.contains("地址栏")
                    || name.contains("地址与搜索"))
                .then(|| item["value"].as_str().and_then(site_host))
                .flatten()
            });
        if actual.as_ref() != Some(site) {
            return Err(format!(
                "Could not verify the approved website {site} in the browser address bar"
            ));
        }
    }
    Ok(())
}

#[cfg(any(windows, target_os = "macos"))]
fn foreground() -> Option<(u64, u32, u32)> {
    super::screen::foreground_input()
}

#[cfg(not(any(windows, target_os = "macos")))]
fn foreground() -> Option<(u64, u32, u32)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demonstrations_require_each_transition_in_the_same_window() {
        use super::super::{context::tests::observation, ObservationEvent};
        let mut frames = ["Account", "Submit", "Done"]
            .into_iter()
            .enumerate()
            .map(|(i, label)| {
                let mut frame = observation(i as u64, "Test", label);
                frame.hwnd = 1;
                frame.pid = 2;
                frame.event = ObservationEvent::AfterInput;
                frame
            })
            .collect::<Vec<_>>();
        let mut routine: Routine = serde_json::from_value(json!({
            "app":"fixture.exe","steps":[{"action":"setValue","control":"Account"},
            {"action":"invoke","control":"Submit"}]
        }))
        .unwrap();
        assert!(routine.demonstrated(&frames));
        assert!(!routine.demonstrated(&frames[..2]));
        frames[1].hwnd = 9;
        assert!(!routine.demonstrated(&frames));
        frames[1].hwnd = 1;
        routine.steps.reverse();
        assert!(!routine.demonstrated(&frames));
        routine.steps.reverse();
        routine.steps[0].value = Some("old account".into());
        assert!(!routine.demonstrated(&frames));
    }

    #[test]
    fn routine_rebinds_only_current_values_and_requires_an_enabled_skill() {
        use super::super::context::tests::observation;
        let mut latest = observation(1, "Access", "Member ID A170");
        latest.hwnd = 3;
        latest.pid = 7;
        let original: Proposal = serde_json::from_value(json!({
            "choiceId":"prepare","before":"Member ID","verify":"Approved A17",
            "steps":[{"action":"setValue","control":"Member ID","value":"A17"},
                {"action":"invoke","control":"Submit"}]
        }))
        .unwrap();
        let plan = Plan::from_proposal(1, &latest, original).unwrap();
        assert!(Routine::record(&plan, 1).is_none());
        let mut old = cases::Case::new("prior", &latest);
        old.status = cases::Status::Done;
        old.routine = Routine::record(&plan, 2);
        assert!(!serde_json::to_string(&old.routine).unwrap().contains("A17"));
        old.draft = Some(
            serde_json::from_value(json!({
                "title":"Access", "trigger":"Request","steps":["Fill"],"checks":["Receipt"],
                "exceptions":[],"installed":"SKILL.md"
            }))
            .unwrap(),
        );
        let mut active = cases::Case::new("current", &latest);
        let id = old.id;
        let request = |values: Vec<&str>| {
            serde_json::from_value::<Proposal>(json!({
                "choiceId":"prepare","before":"Member ID","verify":"Approved A170",
                "routineId":id,"values":values
            }))
            .unwrap()
        };
        let bind = |source: &cases::Case, active: &cases::Case, values| {
            request(values).bind(std::slice::from_ref(source), active, &latest)
        };
        assert!(bind(&old, &active, vec!["A17"]).is_none());
        assert!(bind(&old, &active, vec![]).is_none());
        assert!(bind(&old, &active, vec!["A170", "extra"]).is_none());
        let proposal = bind(&old, &active, vec!["A170"]).unwrap();
        assert_eq!(proposal.steps[0].value.as_deref(), Some("A170"));
        active
            .user_correction(context::Field::Account, "C23", 2)
            .unwrap();
        assert!(bind(&old, &active, vec!["C23"]).is_some());
        old.draft_stale = true;
        assert!(bind(&old, &active, vec!["C23"]).is_none());
        old.draft_stale = false;
        old.draft.as_mut().unwrap().installed = None;
        assert!(bind(&old, &active, vec!["C23"]).is_none());
    }

    #[test]
    fn only_accepts_a_standalone_receipt_from_a_readable_control() {
        let state = json!({
            "window": {"title": "Approved A948"},
            "documentText": "Not Approved A948\nWaiting for confirmation",
            "elements": [{"role":"ControlType.Edit", "value":"Approved A948"}]
        });
        assert!(!verified(&state, "Approved A948"));
        let status = json!({
            "documentText": "Approval fixture\nApproved A948\n",
            "elements": [{"role":"ControlType.Text", "name":"Approved A948"}]
        });
        assert!(verified(&status, "Approved A948"));
        assert!(!verified(&status, "Approved A94"));
    }
}

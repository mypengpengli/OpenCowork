use crate::DesktopEvent;
use tao::event_loop::EventLoopProxy;
#[derive(serde::Deserialize)]
pub struct Notice {
    id: String,
    pub title: String,
    pub text: String,
}

pub fn watch_notices(url: &str, proxy: EventLoopProxy<DesktopEvent>) {
    let url = format!("{url}api/assistant/notice");
    std::thread::spawn(move || {
        let Ok(client) = reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(2))
            .build()
        else {
            return;
        };
        let mut displayed = std::collections::VecDeque::<String>::new();
        loop {
            std::thread::sleep(std::time::Duration::from_secs(2));
            let notice = client
                .get(&url)
                .send()
                .and_then(|response| response.error_for_status())
                .and_then(|response| response.json::<Option<Notice>>());
            if let Ok(Some(notice)) = notice {
                if displayed.contains(&notice.id) {
                    continue;
                }
                displayed.push_back(notice.id.clone());
                if displayed.len() > 48 {
                    displayed.pop_front();
                }
                if proxy.send_event(DesktopEvent::Notice(notice)).is_err() {
                    break;
                }
            }
        }
    });
}

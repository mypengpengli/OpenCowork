use crate::{notices::Notice, DesktopEvent};
use std::ffi::{c_char, CString};
use tao::event_loop::EventLoopProxy;

extern "C" {
    fn oc_install(callback: extern "C" fn(i32));
    fn oc_notify(title: *const c_char, text: *const c_char);
}

thread_local! {
    static PROXY:std::cell::OnceCell<EventLoopProxy<DesktopEvent>>=const {std::cell::OnceCell::new()};
}
extern "C" fn action(id: i32) {
    PROXY.with(|slot| {
        if let Some(proxy) = slot.get() {
            let _ = proxy.send_event(match id {
                1 => DesktopEvent::ShowAssistant,
                2 => DesktopEvent::Pause,
                3 => DesktopEvent::Quit,
                _ => DesktopEvent::Show,
            });
        }
    });
}
pub fn install(proxy: EventLoopProxy<DesktopEvent>) {
    PROXY.with(|slot| {
        let _ = slot.set(proxy);
    });
    unsafe { oc_install(action) }
}
pub fn notify(notice: Notice) {
    if let (Ok(title), Ok(text)) = (CString::new(notice.title), CString::new(notice.text)) {
        unsafe { oc_notify(title.as_ptr(), text.as_ptr()) }
    }
}

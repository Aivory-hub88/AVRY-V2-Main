//! Push notifications (APNs) for the Mac app. The same design as the iOS shell.
//!
//! The page asks for them with the one native command it may call, `push_enable`: macOS shows its
//! permission prompt (only the first time) and, on yes, the app registers with APNs. The device token
//! comes back through the app delegate, which Tauri does not expose, so the two delegate methods are
//! added to its class at run time. The result reaches the page as a DOM event:
//!
//! ```js
//!     window.addEventListener('aivory-push', e => e.detail)
//!     // { status: 'token',  token: '<hex>', environment: 'sandbox' | 'production' }
//!     // { status: 'granted' }   permission given, the token follows
//!     // { status: 'denied' }
//!     // { status: 'error', message: '...' }
//! ```
//!
//! and as `window.__AIVORY_DESKTOP__.push` (the last one). The page sends the token to the backend
//! (PUT /api/v1/push/devices); nothing here talks to Aivory's servers except an Approve / Deny decision.
//!
//! Remote notifications need a build signed with the `aps-environment` entitlement and a provisioning
//! profile (see `signing/README.md`). Without them macOS refuses registration and the page gets an
//! `error` event, so an ordinary dev build keeps working and simply has no push.

use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

static APP: OnceLock<AppHandle> = OnceLock::new();

#[cfg(target_os = "macos")]
#[link(name = "UserNotifications", kind = "framework")]
extern "C" {}

/// Hand the page a result. Safe to call from any thread.
fn emit(detail: serde_json::Value) {
    let Some(app) = APP.get() else { return };
    let Some(window) = app.get_webview_window("main") else { return };
    let js = format!(
        "(function(d){{window.__AIVORY_DESKTOP__=window.__AIVORY_DESKTOP__||{{platform:'macos'}};window.__AIVORY_DESKTOP__.push=d;\
         window.dispatchEvent(new CustomEvent('aivory-push',{{detail:d}}));}})({})",
        detail
    );
    let _ = window.eval(&js);
}

/// Where this build's pushes must be sent. It follows the `aps-environment` entitlement the app is
/// signed with: a Developer ID build is production, a development-signed one is sandbox. Set
/// AIVORY_PUSH_ENV=sandbox when building a release binary with a development profile.
fn environment() -> &'static str {
    match option_env!("AIVORY_PUSH_ENV") {
        Some("sandbox") => "sandbox",
        Some("production") => "production",
        _ if cfg!(debug_assertions) => "sandbox",
        _ => "production",
    }
}

/// Lower-case hex of the device token's bytes, the form APNs addresses a device by.
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Resolves a push payload's `url` (the backend sends paths such as "/inbox") into an in-app URL,
/// rejecting anything that would leave Aivory's own hosts.
pub fn resolve_notification_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.starts_with('/') {
        if trimmed.starts_with("//") || trimmed.starts_with("/\\") {
            return None;
        }
        if trimmed == "/dashboard" || trimmed.starts_with("/dashboard/") || trimmed.starts_with("/dashboard?") {
            format!("https://aivory.uk{trimmed}")
        } else {
            format!("https://aivory.uk/dashboard{trimmed}")
        }
    } else {
        trimmed.to_string()
    };
    let parsed = tauri::Url::parse(&candidate).ok()?;
    let internal = matches!(parsed.scheme(), "https" | "http") && parsed.host_str().map(crate::is_internal).unwrap_or(false);
    internal.then(|| parsed.to_string())
}

const BACKEND_URL: &str = "https://backend.aivory.id";

/// Approval ids are gateway ids ("pa_…"): letters, digits, `_` and `-` only, so one can never alter the request path.
pub fn valid_approval_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Follow a clicked notification: bring the window forward and go to its page.
fn open_url(raw: &str) {
    let Some(target) = resolve_notification_url(raw) else { return };
    let Some(app) = APP.get() else { return };
    let Some(window) = app.get_webview_window("main") else { return };
    if let Ok(literal) = serde_json::to_string(&target) {
        let _ = window.eval(&format!("window.location.assign({literal})"));
    }
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

/// The approval id of the panel on screen, so one push that reaches the app twice shows one panel.
static PANEL_ID: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
static PANEL_SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// What the approval panel shows and needs to decide.
pub struct Approval {
    pub title: String,
    pub body: String,
    pub id: String,
    pub token: String,
}

/// A small glass panel at the top right of the screen with Deny and Approve, shown over whatever the
/// user is doing. It is the Mac counterpart of the iPhone's Live Activity card.
pub fn show_approval(a: Approval) {
    if !valid_approval_id(&a.id) || a.token.is_empty() {
        return;
    }
    let Some(app) = APP.get() else { return };
    {
        let mut current = PANEL_ID.lock().unwrap_or_else(|e| e.into_inner());
        if current.as_deref() == Some(a.id.as_str()) {
            return;
        }
        *current = Some(a.id.clone());
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        for (label, window) in handle.webview_windows() {
            if label.starts_with("approval-") {
                let _ = window.destroy();
            }
        }
        let label = format!("approval-{}", PANEL_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        let data = serde_json::json!({ "title": a.title, "body": a.body, "id": a.id, "token": a.token });
        let (width, height) = (380.0_f64, 132.0_f64);
        let mut builder = tauri::WebviewWindowBuilder::new(&handle, &label, tauri::WebviewUrl::App("approval.html".into()))
            .title("Aivory approval")
            .inner_size(width, height)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .resizable(false)
            .skip_taskbar(true)
            .shadow(true)
            .focused(false)
            .accept_first_mouse(true)
            .visible_on_all_workspaces(true)
            .effects(tauri::utils::config::WindowEffectsConfig {
                effects: vec![tauri::utils::WindowEffect::HudWindow],
                state: None,
                radius: Some(20.0),
                color: None,
                interactive: false,
            })
            .initialization_script(format!("window.__APPROVAL__ = {data};"));
        if let Ok(Some(monitor)) = handle.primary_monitor() {
            let size = monitor.size().to_logical::<f64>(monitor.scale_factor());
            builder = builder.position((size.width - width - 14.0).max(0.0), 38.0);
        }
        if let Err(err) = builder.build() {
            eprintln!("approval panel: {err}");
        }
    });
}

/// Approve or deny from the panel. The answer (HTTP status, or 0 for no connection) goes back to the
/// panel as `window.__decided(status)`.
#[tauri::command]
pub fn approval_decide(window: tauri::WebviewWindow, decision: String, approval_id: String, token: String) -> Result<(), String> {
    if (decision != "approve" && decision != "deny") || !valid_approval_id(&approval_id) || token.is_empty() {
        return Err("invalid approval".into());
    }
    #[cfg(target_os = "macos")]
    {
        unsafe {
            mac::post_decision(&decision, &approval_id, &token, move |status| {
                let _ = window.eval(&format!("window.__decided({status})"));
            });
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        Err("approvals are only available in the Mac app".into())
    }
}

#[tauri::command]
pub fn approval_close(window: tauri::WebviewWindow) {
    *PANEL_ID.lock().unwrap_or_else(|e| e.into_inner()) = None;
    let _ = window.destroy();
}

pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
    #[cfg(target_os = "macos")]
    mac::install_delegate_methods();
}

/// Ask for permission (macOS prompts once) and register with APNs. The outcome arrives as an
/// `aivory-push` event, not as the return value: registration finishes later, in the delegate.
#[tauri::command]
pub fn push_enable(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        mac::request_permission_then_register(app);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        emit(serde_json::json!({ "status": "error", "message": "push is only available in the Mac app" }));
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::{emit, environment, hex, open_url, show_approval, Approval};
    use block2::{Block, RcBlock};
    use objc2::ffi::{class_replaceMethod, sel_registerName};
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::{class, msg_send};
    use std::ffi::c_void;
    use tauri::AppHandle;

    /// UNUserNotificationCenter exists only for a real .app bundle; asking for it from a bare dev
    /// binary raises an Objective-C exception.
    unsafe fn in_app_bundle() -> bool {
        let bundle: *mut AnyObject = msg_send![class!(NSBundle), mainBundle];
        if bundle.is_null() {
            return false;
        }
        let path: *mut AnyObject = msg_send![bundle, bundlePath];
        string_of(path).map(|p| p.ends_with(".app")).unwrap_or(false)
    }

    extern "C" fn did_register(_this: *mut AnyObject, _cmd: Sel, _app: *mut AnyObject, token: *mut AnyObject) {
        unsafe {
            let len: usize = msg_send![token, length];
            let bytes: *const c_void = msg_send![token, bytes];
            if bytes.is_null() || len == 0 {
                emit(serde_json::json!({ "status": "error", "message": "empty device token" }));
                return;
            }
            let slice = std::slice::from_raw_parts(bytes as *const u8, len);
            emit(serde_json::json!({ "status": "token", "token": hex(slice), "environment": environment() }));
        }
    }

    extern "C" fn did_fail(_this: *mut AnyObject, _cmd: Sel, _app: *mut AnyObject, error: *mut AnyObject) {
        unsafe {
            let desc: *mut AnyObject = msg_send![error, localizedDescription];
            let message = string_of(desc).unwrap_or_else(|| "registration failed".to_string());
            emit(serde_json::json!({ "status": "error", "message": message }));
        }
    }

    extern "C" fn will_present(
        _this: *mut AnyObject,
        _cmd: Sel,
        _center: *mut AnyObject,
        notification: *mut AnyObject,
        completion_handler: *mut AnyObject,
    ) {
        unsafe {
            // The app is in front: an approval gets the floating panel instead of a banner.
            let request: *mut AnyObject = msg_send![notification, request];
            let content: *mut AnyObject = msg_send![request, content];
            let user_info: *mut AnyObject = msg_send![content, userInfo];
            let category = string_of(msg_send![content, categoryIdentifier]);
            let panel = category.as_deref() == Some("APPROVAL")
                && match (dict_string(user_info, "approval_id"), dict_string(user_info, "action_token")) {
                    (Some(id), Some(token)) => {
                        show_approval(Approval {
                            title: string_of(msg_send![content, title]).unwrap_or_default(),
                            body: string_of(msg_send![content, body]).unwrap_or_default(),
                            id,
                            token,
                        });
                        true
                    }
                    _ => false,
                };
            if !completion_handler.is_null() {
                // UNNotificationPresentationOptionBanner (16) | List (8) | Sound (2)
                let options: usize = if panel { 8 } else { 16 | 8 | 2 };
                let block = &*(completion_handler as *const Block<dyn Fn(usize)>);
                block.call((options,));
            }
        }
    }

    /// A remote notification reaches a running app that is not in front: it also gets the panel.
    extern "C" fn did_receive_remote(_this: *mut AnyObject, _cmd: Sel, _app: *mut AnyObject, user_info: *mut AnyObject) {
        unsafe {
            let aps = dict_object(user_info, "aps");
            if string_of_opt(dict_string(aps, "category")).as_deref() != Some("APPROVAL") {
                return;
            }
            let (Some(id), Some(token)) = (dict_string(user_info, "approval_id"), dict_string(user_info, "action_token")) else { return };
            let alert = dict_object(aps, "alert");
            let is_dict: Bool = if alert.is_null() { Bool::NO } else { msg_send![alert, isKindOfClass: class!(NSDictionary)] };
            let (title, body) = if is_dict.as_bool() {
                (dict_string(alert, "title").unwrap_or_default(), dict_string(alert, "body").unwrap_or_default())
            } else {
                (String::new(), string_of(alert).unwrap_or_default())
            };
            show_approval(Approval { title: if title.is_empty() { "Approval needed".into() } else { title }, body, id, token });
        }
    }

    fn string_of_opt(s: Option<String>) -> Option<String> {
        s
    }

    unsafe fn dict_object(dict: *mut AnyObject, key: &str) -> *mut AnyObject {
        if dict.is_null() {
            return std::ptr::null_mut();
        }
        msg_send![dict, objectForKey: ns(key)]
    }

    extern "C" fn did_receive_response(
        _this: *mut AnyObject,
        _cmd: Sel,
        _center: *mut AnyObject,
        response: *mut AnyObject,
        completion_handler: *mut AnyObject,
    ) {
        unsafe {
            let notification: *mut AnyObject = msg_send![response, notification];
            let request: *mut AnyObject = msg_send![notification, request];
            let content: *mut AnyObject = msg_send![request, content];
            let user_info: *mut AnyObject = msg_send![content, userInfo];
            let action = string_of(msg_send![response, actionIdentifier]);
            // The Approve / Deny buttons: decide right here, then let the notification go.
            if let (Some(action), Some(id), Some(token)) = (
                action.as_deref().filter(|a| *a == "approve" || *a == "deny"),
                dict_string(user_info, "approval_id"),
                dict_string(user_info, "action_token"),
            ) {
                if super::valid_approval_id(&id) {
                    decide(action, &id, &token, completion_handler as usize);
                    return; // the completion handler is called when the request finishes
                }
            }
            if let Some(raw) = dict_string(user_info, "url") {
                open_url(&raw);
            }
            if !completion_handler.is_null() {
                let block = &*(completion_handler as *const Block<dyn Fn()>);
                block.call(());
            }
        }
    }

    unsafe fn ns(s: &str) -> *mut AnyObject {
        let c = std::ffi::CString::new(s).unwrap_or_default();
        msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()]
    }

    unsafe fn string_of(obj: *mut AnyObject) -> Option<String> {
        if obj.is_null() {
            return None;
        }
        let utf8: *const std::ffi::c_char = msg_send![obj, UTF8String];
        (!utf8.is_null()).then(|| std::ffi::CStr::from_ptr(utf8).to_string_lossy().into_owned())
    }

    unsafe fn dict_string(dict: *mut AnyObject, key: &str) -> Option<String> {
        if dict.is_null() {
            return None;
        }
        let val: *mut AnyObject = msg_send![dict, objectForKey: ns(key)];
        let is_string: Bool = if val.is_null() { Bool::NO } else { msg_send![val, isKindOfClass: class!(NSString)] };
        if is_string.as_bool() { string_of(val) } else { None }
    }

    /// A local notification that says how the decision went.
    unsafe fn tell(title: &str, body: &str) {
        let content: *mut AnyObject = msg_send![class!(UNMutableNotificationContent), new];
        let _: () = msg_send![content, setTitle: ns(title)];
        let _: () = msg_send![content, setBody: ns(body)];
        let id = ns("aivory-approval-result");
        let request: *mut AnyObject = msg_send![class!(UNNotificationRequest), requestWithIdentifier: id, content: content, trigger: std::ptr::null_mut::<AnyObject>()];
        let center: *mut AnyObject = msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
        let _: () = msg_send![center, addNotificationRequest: request, withCompletionHandler: std::ptr::null_mut::<AnyObject>()];
    }

    /// POST the decision to the backend with the token that came in the push. `on_done` gets the HTTP
    /// status (0 when there was no answer).
    pub unsafe fn post_decision(decision: &str, approval_id: &str, token: &str, on_done: impl Fn(isize) + 'static) {
        let body = serde_json::json!({ "decision": decision, "token": token }).to_string();
        let url: *mut AnyObject = msg_send![class!(NSURL), URLWithString: ns(&format!("{}/api/v1/push/approvals/{approval_id}/decide", super::BACKEND_URL))];
        let request: *mut AnyObject = msg_send![class!(NSMutableURLRequest), requestWithURL: url];
        let _: () = msg_send![request, setHTTPMethod: ns("POST")];
        let _: () = msg_send![request, setValue: ns("application/json"), forHTTPHeaderField: ns("Content-Type")];
        let _: () = msg_send![request, setTimeoutInterval: 20.0f64];
        let data: *mut AnyObject = msg_send![class!(NSData), dataWithBytes: body.as_ptr() as *const c_void, length: body.len()];
        let _: () = msg_send![request, setHTTPBody: data];
        let done = RcBlock::new(move |_data: *mut AnyObject, resp: *mut AnyObject, err: *mut AnyObject| {
            let status: isize = if resp.is_null() || !err.is_null() { 0 } else { msg_send![resp, statusCode] };
            on_done(status);
        });
        let session: *mut AnyObject = msg_send![class!(NSURLSession), sharedSession];
        let task: *mut AnyObject = msg_send![session, dataTaskWithRequest: request, completionHandler: &*done];
        let _: () = msg_send![task, resume];
        std::mem::forget(done);
    }

    /// The Approve / Deny buttons on the notification itself: decide, say how it went, then let the
    /// notification go (`completion` is its completion handler, as an address).
    unsafe fn decide(decision: &str, approval_id: &str, token: &str, completion: usize) {
        let verb = if decision == "approve" { "Approved" } else { "Denied" };
        post_decision(decision, approval_id, token, move |status| {
            let (title, text) = match status {
                200..=299 => (verb, "Done. The agent will carry on."),
                403 => ("Couldn’t decide", "This notification expired. Open Aivory to decide."),
                404 => ("Already decided", "Someone already answered this approval."),
                _ => ("Couldn’t decide", "No connection to Aivory. Open the app to decide."),
            };
            tell(title, text);
            if completion != 0 {
                let block = &*(completion as *const Block<dyn Fn()>);
                block.call(());
            }
        });
    }

    /// The category the backend names in `aps.category`: Approve and Deny sit on the notification itself.
    unsafe fn register_categories(center: *mut AnyObject) {
        // UNNotificationActionOptionDestructive = 2
        let approve: *mut AnyObject = msg_send![class!(UNNotificationAction), actionWithIdentifier: ns("approve"), title: ns("Approve"), options: 0usize];
        let deny: *mut AnyObject = msg_send![class!(UNNotificationAction), actionWithIdentifier: ns("deny"), title: ns("Deny"), options: 2usize];
        let actions: *mut AnyObject = msg_send![class!(NSArray), arrayWithObjects: [approve, deny].as_ptr(), count: 2usize];
        let none: *mut AnyObject = msg_send![class!(NSArray), array];
        let category: *mut AnyObject = msg_send![class!(UNNotificationCategory), categoryWithIdentifier: ns("APPROVAL"), actions: actions, intentIdentifiers: none, options: 0usize];
        let set: *mut AnyObject = msg_send![class!(NSSet), setWithObject: category];
        let _: () = msg_send![center, setNotificationCategories: set];
    }

    /// Adds the two APNs callbacks to the class of the app's delegate (Tao's, which does not implement
    /// them), plus the UNUserNotificationCenterDelegate callbacks for foreground display and clicks.
    pub fn install_delegate_methods() {
        unsafe {
            if !in_app_bundle() {
                return;
            }
            let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let delegate: *mut AnyObject = msg_send![app, delegate];
            if delegate.is_null() {
                return;
            }
            let class: &AnyClass = (*delegate).class();
            let cls = class as *const AnyClass as *mut AnyClass;
            type Cb = extern "C" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject);
            type UnCb = extern "C" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject, *mut AnyObject);
            let add = |name: &std::ffi::CStr, f: Cb| {
                let imp: Imp = std::mem::transmute(f);
                class_replaceMethod(cls as _, sel_registerName(name.as_ptr()).expect("selector"), imp, c"v@:@@".as_ptr());
            };
            let add_un = |name: &std::ffi::CStr, f: UnCb| {
                let imp: Imp = std::mem::transmute(f);
                class_replaceMethod(cls as _, sel_registerName(name.as_ptr()).expect("selector"), imp, c"v@:@@@".as_ptr());
            };
            add(c"application:didRegisterForRemoteNotificationsWithDeviceToken:", did_register);
            add(c"application:didFailToRegisterForRemoteNotificationsWithError:", did_fail);
            add(c"application:didReceiveRemoteNotification:", did_receive_remote);
            add_un(c"userNotificationCenter:willPresentNotification:withCompletionHandler:", will_present);
            add_un(c"userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:", did_receive_response);

            let center: *mut AnyObject = msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
            let _: () = msg_send![center, setDelegate: delegate];
            register_categories(center);
        }
    }

    fn register_for_remote_notifications() {
        unsafe {
            let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let _: () = msg_send![app, registerForRemoteNotifications];
        }
    }

    pub fn request_permission_then_register(app: AppHandle) {
        unsafe {
            if !in_app_bundle() {
                emit(serde_json::json!({ "status": "error", "message": "notifications need the installed Aivory app" }));
                return;
            }
            let center: *mut AnyObject = msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
            // UNAuthorizationOptionBadge | Sound | Alert
            let options: usize = 1 | 2 | 4;
            let handle = app.clone();
            let done = RcBlock::new(move |granted: Bool, _error: *mut AnyObject| {
                if granted.as_bool() {
                    emit(serde_json::json!({ "status": "granted" }));
                    // registerForRemoteNotifications belongs to the main thread.
                    let _ = handle.run_on_main_thread(register_for_remote_notifications);
                } else {
                    emit(serde_json::json!({ "status": "denied" }));
                }
            });
            let _: () = msg_send![center, requestAuthorizationWithOptions: options, completionHandler: &*done];
            // The system keeps the block until it has answered.
            std::mem::forget(done);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{hex, resolve_notification_url, valid_approval_id};

    #[test]
    fn approval_ids_cannot_change_the_request_path() {
        assert!(valid_approval_id("pa_1f2e-3d"));
        assert!(!valid_approval_id(""));
        assert!(!valid_approval_id("../x"));
        assert!(!valid_approval_id("a/b"));
        assert!(!valid_approval_id("a?b=1"));
    }

    #[test]
    fn token_bytes_become_lowercase_hex() {
        assert_eq!(hex(&[0x00, 0xab, 0x0f, 0xff]), "00ab0fff");
        assert_eq!(hex(&[]), "");
    }

    #[test]
    fn notification_urls_stay_inside_dashboard() {
        assert_eq!(resolve_notification_url("/inbox").as_deref(), Some("https://aivory.uk/dashboard/inbox"));
        assert_eq!(resolve_notification_url("/dashboard/inbox").as_deref(), Some("https://aivory.uk/dashboard/inbox"));
        assert_eq!(resolve_notification_url("//evil.example/x"), None);
        assert_eq!(resolve_notification_url("https://evil.example/phish"), None);
        assert_eq!(resolve_notification_url("javascript:alert(1)"), None);
        assert_eq!(resolve_notification_url(""), None);
    }
}

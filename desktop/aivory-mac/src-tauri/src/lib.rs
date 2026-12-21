use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{LogicalPosition, Manager, TitleBarStyle, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "macos")]
mod dialogs;
mod push;

const DEFAULT_URL: &str = "https://aivory.uk/dashboard";

/// The dashboard has no drag region, so the shell adds one: the top 32 px of the page moves the
/// window (double-click zooms it), except over anything clickable.
const DRAG_JS: &str = r#"
(function () {
  if (window.__aivoryDrag) return;
  window.__aivoryDrag = true;
  var H = 32;
  var skip = 'a,button,input,textarea,select,summary,label,[role=button],[role=link],[role=tab],[role=menuitem],[contenteditable=true],[data-no-drag]';
  function inv(cmd) {
    var t = window.__TAURI_INTERNALS__;
    if (t && t.invoke) t.invoke(cmd);
  }
  window.addEventListener('mousedown', function (e) {
    if (e.button !== 0 || e.clientY > H) return;
    var el = e.target;
    if (!(el instanceof Element) || el.closest(skip)) return;
    if (getComputedStyle(el).cursor === 'pointer') return;
    inv(e.detail === 2 ? 'plugin:window|internal_toggle_maximize' : 'plugin:window|start_dragging');
  }, true);
})();
"#;

/// The overlay title bar draws the traffic lights on top of the page, and they are wider than the
/// narrow sidebar. The sidebar and the content next to it each get 32 px of headroom (the drag
/// region's height), so their own backgrounds run to the top edge and nothing sits under the
/// lights. Pages without the sidebar pad the body instead. Applies to this app only.
const TITLEBAR_JS: &str = r#"
(function () {
  function add() {
    if (document.getElementById('aivory-desktop-css')) return;
    var s = document.createElement('style');
    s.id = 'aivory-desktop-css';
    s.textContent =
      '#app-sidebar, #app-sidebar + div { box-sizing: border-box !important; padding-top: 32px !important; }' +
      '#app-sidebar > div:first-child { padding-top: 24px !important; }' +
      'body:not(:has(#app-sidebar)) { box-sizing: border-box !important; padding-top: 32px !important; }';
    (document.head || document.documentElement).appendChild(s);
  }
  if (document.head) add();
  else document.addEventListener('DOMContentLoaded', add);
})();
"#;

/// Marks this as the Mac app. The dashboard keeps `window.__AIVORY_APP__` for the phone layout, so the
/// Mac app has its own marker; notifications use it to tell the backend which app to push to.
const DESKTOP_JS: &str = "window.__AIVORY_DESKTOP__ = window.__AIVORY_DESKTOP__ || { platform: 'macos' };";

/// Hosts that stay inside the app window. Everything else opens in the system browser.
fn is_internal(host: &str) -> bool {
    host == "localhost"
        || host == "aivory.uk"
        || host.ends_with(".aivory.uk")
        || host == "aivory.id"
        || host.ends_with(".aivory.id")
}

/// WebKit refuses to overwrite, so pick `name (2).ext` and so on when the file exists.
fn free_path(wanted: &Path) -> PathBuf {
    if !wanted.exists() {
        return wanted.to_path_buf();
    }
    let stem = wanted.file_stem().unwrap_or_default().to_string_lossy();
    let ext = wanted
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    (2..)
        .map(|n| wanted.with_file_name(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .expect("some numbered name is free")
}

/// Fn / Globe is handled by keyboard firmware, so a web page never receives it.
/// Watch the Fn modifier flag at the OS level and hand changes to the dashboard
/// as a DOM event (`aivory-fn`, detail "down" | "up"); the mic button uses it for
/// hold-to-talk. Only modifier-flag changes are observed, never key presses or
/// text. A local monitor sees only events sent to this app (a global one sees only
/// other apps'), so Fn works while Aivory is focused and needs no Input Monitoring.
#[cfg(target_os = "macos")]
fn watch_fn_key(handle: tauri::AppHandle) {
    use block2::RcBlock;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags};
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, Ordering};

    let down = AtomicBool::new(false);
    let handler = RcBlock::new(move |event: NonNull<NSEvent>| {
        // SAFETY: AppKit passes a live event for the duration of the callback.
        let fn_held = unsafe { event.as_ref() }
            .modifierFlags()
            .contains(NSEventModifierFlags::Function);
        if down.swap(fn_held, Ordering::Relaxed) == fn_held {
            return event.as_ptr();
        }
        let phase = if fn_held { "down" } else { "up" };
        if let Some(win) = handle.get_webview_window("main") {
            let _ = win.eval(format!(
                "window.dispatchEvent(new CustomEvent('aivory-fn',{{detail:'{phase}'}}))"
            ));
        }
        // Pass the event on unchanged.
        event.as_ptr()
    });
    // SAFETY: the handler returns the live event it was given.
    let monitor = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::FlagsChanged, &handler)
    };
    // The monitor must live as long as the app.
    std::mem::forget(monitor);
    std::mem::forget(handler);
}

pub fn run() {
    tauri::Builder::default()
        // New-tab links are handled by `on_new_window` below, so the plugin's click script
        // (which would need an extra permission for the remote page) stays off.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .invoke_handler(tauri::generate_handler![push::push_enable, push::approval_decide, push::approval_close])
        .setup(|app| {
            let target = std::env::var("AIVORY_URL").unwrap_or_else(|_| DEFAULT_URL.to_string());
            let url: tauri::Url = target.parse().expect("AIVORY_URL must be a valid URL");
            let handle = app.handle().clone();

            let popup_handle = handle.clone();
            let download_handle = handle.clone();
            let pending: Mutex<Vec<(tauri::Url, PathBuf)>> = Mutex::new(Vec::new());

            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Aivory")
                .inner_size(1360.0, 860.0)
                .min_inner_size(900.0, 600.0)
                .title_bar_style(TitleBarStyle::Overlay)
                .hidden_title(true)
                .traffic_light_position(LogicalPosition::new(18.0, 20.0))
                // Tauri's own file-drop handler swallows HTML5 drag-and-drop in the webview
                // (workflow node palette, CRM and database boards).
                .disable_drag_drop_handler()
                .initialization_script(DESKTOP_JS)
                .initialization_script(DRAG_JS)
                .initialization_script(TITLEBAR_JS)
                .on_navigation(move |u| {
                    let internal = u.host_str().map(is_internal).unwrap_or(false);
                    if internal || u.scheme() == "tauri" || u.scheme() == "about" {
                        return true;
                    }
                    let _ = handle.opener().open_url(u.as_str(), None::<&str>);
                    false
                })
                .on_new_window(move |u, features| {
                    // A sized `window.open` is a sign-in popup: the page needs a live handle
                    // to it. Everything else opens in the system browser.
                    if features.size().is_some() && matches!(u.scheme(), "https" | "about") {
                        return NewWindowResponse::Allow;
                    }
                    if matches!(u.scheme(), "http" | "https" | "mailto" | "tel") {
                        let _ = popup_handle.opener().open_url(u.as_str(), None::<&str>);
                    }
                    NewWindowResponse::Deny
                })
                .on_download(move |_, event| {
                    match event {
                        DownloadEvent::Requested { url, destination } => {
                            let name = destination
                                .file_name()
                                .map(|n| n.to_os_string())
                                .unwrap_or_else(|| "download".into());
                            let Ok(dir) = download_handle.path().download_dir() else {
                                return false;
                            };
                            *destination = free_path(&dir.join(name));
                            pending.lock().unwrap().push((url, destination.clone()));
                        }
                        // Show the file in Finder, as there is no download list in the app.
                        DownloadEvent::Finished { url, success, .. } => {
                            let mut list = pending.lock().unwrap();
                            if let Some(i) = list.iter().position(|(u, _)| *u == url) {
                                let (_, path) = list.remove(i);
                                if success {
                                    let _ = download_handle.opener().reveal_item_in_dir(path);
                                }
                            }
                        }
                        _ => {}
                    }
                    true
                })
                .build()?;
            #[cfg(target_os = "macos")]
            window.with_webview(|w| unsafe { dialogs::install(w.inner()) })?;
            #[cfg(target_os = "macos")]
            watch_fn_key(app.handle().clone());
            push::init(app.handle());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Aivory");
}

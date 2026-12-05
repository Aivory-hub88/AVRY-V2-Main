//! `alert`, `confirm` and `prompt` for the main webview. wry's UI delegate implements none of
//! them, so WebKit silently answers "cancel". The three delegate methods are added to wry's
//! delegate class at runtime, each showing a modal NSAlert (the calls are synchronous in JS).

use block2::DynBlock;
use objc2::ffi::class_addMethod;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Imp, Sel};
use objc2::{class, msg_send, sel};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
use std::ffi::{c_void, CStr};

const FIRST_BUTTON: isize = 1000; // NSAlertFirstButtonReturn

unsafe fn panel(message: &NSString, cancellable: bool) -> Retained<AnyObject> {
    let alert: Retained<AnyObject> = msg_send![class!(NSAlert), new];
    let _: () = msg_send![&*alert, setMessageText: message];
    let _: Retained<AnyObject> = msg_send![&*alert, addButtonWithTitle: &*NSString::from_str("OK")];
    if cancellable {
        // AppKit binds Escape to a button titled "Cancel".
        let _: Retained<AnyObject> =
            msg_send![&*alert, addButtonWithTitle: &*NSString::from_str("Cancel")];
    }
    alert
}

unsafe extern "C-unwind" fn alert_panel(
    _this: &AnyObject,
    _cmd: Sel,
    _webview: &AnyObject,
    message: &NSString,
    _frame: &AnyObject,
    done: &DynBlock<dyn Fn()>,
) {
    let alert = panel(message, false);
    let _: isize = msg_send![&*alert, runModal];
    done.call(());
}

unsafe extern "C-unwind" fn confirm_panel(
    _this: &AnyObject,
    _cmd: Sel,
    _webview: &AnyObject,
    message: &NSString,
    _frame: &AnyObject,
    done: &DynBlock<dyn Fn(objc2::runtime::Bool)>,
) {
    let alert = panel(message, true);
    let answer: isize = msg_send![&*alert, runModal];
    done.call(((answer == FIRST_BUTTON).into(),));
}

unsafe extern "C-unwind" fn prompt_panel(
    _this: &AnyObject,
    _cmd: Sel,
    _webview: &AnyObject,
    message: &NSString,
    default_text: Option<&NSString>,
    _frame: &AnyObject,
    done: &DynBlock<dyn Fn(*const NSString)>,
) {
    let alert = panel(message, true);
    let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(280.0, 24.0));
    let field: objc2::rc::Allocated<AnyObject> = msg_send![class!(NSTextField), alloc];
    let field: Retained<AnyObject> = msg_send![field, initWithFrame: frame];
    if let Some(text) = default_text {
        let _: () = msg_send![&*field, setStringValue: text];
    }
    let _: () = msg_send![&*alert, setAccessoryView: &*field];
    let window: Retained<AnyObject> = msg_send![&*alert, window];
    let _: () = msg_send![&*window, setInitialFirstResponder: &*field];
    let answer: isize = msg_send![&*alert, runModal];
    if answer == FIRST_BUTTON {
        let value: Retained<NSString> = msg_send![&*field, stringValue];
        done.call((Retained::as_ptr(&value),));
    } else {
        done.call((std::ptr::null(),));
    }
}

/// # Safety
/// `webview` must be a live `WKWebView`, and this must run on the main thread.
pub unsafe fn install(webview: *mut c_void) {
    let webview = &*(webview as *const AnyObject);
    let delegate: Option<Retained<AnyObject>> = msg_send![webview, UIDelegate];
    let Some(delegate) = delegate else {
        eprintln!("aivory: no UI delegate; JavaScript dialogs stay disabled");
        return;
    };
    let class = delegate.class() as *const _ as *mut _;
    let add = |sel: Sel, imp: *const (), types: &CStr| {
        let imp: Imp = std::mem::transmute::<*const (), Imp>(imp);
        class_addMethod(class, sel, imp, types.as_ptr());
    };
    add(
        sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:),
        alert_panel as *const (),
        c"v@:@@@@?",
    );
    add(
        sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:),
        confirm_panel as *const (),
        c"v@:@@@@?",
    );
    add(
        sel!(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:),
        prompt_panel as *const (),
        c"v@:@@@@@?",
    );
    // WebKit caches which methods a delegate has when it is assigned, so assign it again.
    let _: () = msg_send![webview, setUIDelegate: std::ptr::null::<AnyObject>()];
    let _: () = msg_send![webview, setUIDelegate: &*delegate];
}

// S-1 v2: what Spill asks of macOS itself: its own notifications, folder pickers and alerts. Nothing
// goes through AppleScript, so macOS knows them as Spill's.
use std::path::{Path, PathBuf};
use std::sync::mpsc::channel;
use std::sync::OnceLock;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, AnyThread, MainThreadMarker};
use objc2_app_kit::{NSAlert, NSAlertFirstButtonReturn, NSApplication, NSApplicationActivationPolicy, NSModalResponse, NSModalResponseOK, NSOpenPanel, NSWindow};
use objc2_foundation::{NSBundle, NSDictionary, NSError, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use tauri::AppHandle;

static APP: OnceLock<AppHandle> = OnceLock::new();
// Called with the project's folder and the spec when a notification is clicked.
type OnClick = fn(&AppHandle, PathBuf, String);
static ON_CLICK: OnceLock<OnClick> = OnceLock::new();

// Set up as the app finishes launching, so a click that starts Spill still arrives.
pub fn start(app: &AppHandle, on_click: OnClick) {
    let _ = APP.set(app.clone());
    let _ = ON_CLICK.set(on_click);
    if let Some(center) = center() {
        let delegate: Retained<Delegate> = unsafe { msg_send![Delegate::alloc(), init] };
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The center keeps no hold on its delegate; it lives as long as the app.
        std::mem::forget(delegate);
    }
}

// ---------- notifications ----------

// None outside an app bundle (a build run straight from cargo), where macOS has no app to show.
fn center() -> Option<Retained<UNUserNotificationCenter>> {
    let bundle = NSBundle::mainBundle();
    if bundle.bundleIdentifier().is_none() || !bundle.bundlePath().to_string().ends_with(".app") {
        return None;
    }
    Some(UNUserNotificationCenter::currentNotificationCenter())
}

// Asks macOS for permission first; it asks the user once and answers the same from then on.
pub fn notify(root: &Path, spec: &str, title: &str, body: &str, failed: impl Fn(String) + Send + Sync + 'static) {
    let Some(center) = center() else { return };
    let (root, spec, title, body) = (root.to_string_lossy().into_owned(), spec.to_string(), title.to_string(), body.to_string());
    let failed = std::sync::Arc::new(failed);
    let asked = RcBlock::new(move |yes: Bool, error: *mut NSError| {
        if !yes.as_bool() {
            // No error means the user said no, which is theirs to say.
            if let Some(e) = unsafe { error.as_ref() } {
                failed(e.localizedDescription().to_string());
            }
            return;
        }
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&title));
        content.setBody(&NSString::from_str(&body));
        let info = NSDictionary::from_slices(&[&*NSString::from_str("root"), &*NSString::from_str("spec")], &[&*NSString::from_str(&root), &*NSString::from_str(&spec)]);
        unsafe { content.setUserInfo(&Retained::cast_unchecked::<NSDictionary>(info)) };
        // Specs added together replace one notification instead of piling up.
        let id = NSString::from_str(&format!("{root} {spec}"));
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&id, &content, None);
        let failed = failed.clone();
        let added = RcBlock::new(move |error: *mut NSError| {
            if let Some(e) = unsafe { error.as_ref() } {
                failed(e.localizedDescription().to_string());
            }
        });
        UNUserNotificationCenter::currentNotificationCenter().addNotificationRequest_withCompletionHandler(&request, Some(&added));
    });
    center.requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert, &asked);
}

define_class!(
    // SAFETY: NSObject has no rules for its subclasses, and this one holds nothing.
    #[unsafe(super(NSObject))]
    #[name = "SpillNotificationDelegate"]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        // Another project's window can be in front, so it shows while Spill is the active app too.
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(&self, _center: &UNUserNotificationCenter, _n: &UNNotification, done: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>) {
            done.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List,));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn clicked(&self, _center: &UNUserNotificationCenter, response: &UNNotificationResponse, done: &block2::DynBlock<dyn Fn()>) {
            let info = response.notification().request().content().userInfo();
            let get = |key: &str| info.objectForKey(&NSString::from_str(key)).and_then(|v| v.downcast::<NSString>().ok()).map(|s| s.to_string());
            if let (Some(root), Some(spec), Some(app), Some(on)) = (get("root"), get("spec"), APP.get(), ON_CLICK.get()) {
                let (app, on) = (app.clone(), *on);
                std::thread::spawn(move || on(&app, PathBuf::from(root), spec));
            }
            done.call(());
        }
    }
);

// ---------- dialogs ----------

fn on_main(f: impl FnOnce(MainThreadMarker) + Send + 'static) {
    match (APP.get(), MainThreadMarker::new()) {
        // Before the app has started (main thread, no windows).
        (None, Some(mtm)) => f(mtm),
        (Some(app), _) => {
            let _ = app.run_on_main_thread(move || f(MainThreadMarker::new().expect("on the main thread")));
        }
        (None, None) => {}
    }
}

// Pick a folder. Waits for the answer, so never call it on the main thread; the panel itself holds
// up no board.
pub fn choose_folder(message: &str) -> Option<PathBuf> {
    let (tx, rx) = channel();
    let message = message.to_string();
    on_main(move |mtm| {
        let panel = NSOpenPanel::openPanel(mtm);
        panel.setCanChooseDirectories(true);
        panel.setCanChooseFiles(false);
        panel.setAllowsMultipleSelection(false);
        panel.setCanCreateDirectories(true);
        panel.setMessage(Some(&NSString::from_str(&message)));
        panel.setPrompt(Some(&NSString::from_str("Choose")));
        let shown = panel.clone();
        let answered = RcBlock::new(move |r: NSModalResponse| {
            let path = (r == NSModalResponseOK).then(|| shown.URL()).flatten().and_then(|u| u.path()).map(|p| PathBuf::from(p.to_string()));
            let _ = tx.send(path);
        });
        activate(mtm);
        panel.beginWithCompletionHandler(&answered);
    });
    rx.recv().ok().flatten()
}

pub fn alert(title: &str, message: &str) {
    show(title, message, &["OK"], |_| {});
}

// Ask with these buttons, the default one first; the last answers Esc. Waits for the answer, so
// never call it on the main thread.
pub fn ask(title: &str, message: &str, buttons: &'static [&'static str]) -> usize {
    let (tx, rx) = channel();
    show(title, message, buttons, move |i| {
        let _ = tx.send(i);
    });
    rx.recv().unwrap_or(buttons.len() - 1)
}

fn show(title: &str, message: &str, buttons: &'static [&'static str], answered: impl Fn(usize) + Send + 'static) {
    let (title, message) = (title.to_string(), message.to_string());
    on_main(move |mtm| {
        let alert = NSAlert::new(mtm);
        alert.setMessageText(&NSString::from_str(&title));
        alert.setInformativeText(&NSString::from_str(&message));
        for (i, b) in buttons.iter().enumerate() {
            let button = alert.addButtonWithTitle(&NSString::from_str(b));
            if i > 0 && i == buttons.len() - 1 {
                button.setKeyEquivalent(&NSString::from_str("\u{1b}"));
            }
        }
        activate(mtm);
        // On the front window, so only that window waits for the answer and every board keeps going.
        match front_window(mtm) {
            Some(w) => {
                let done = RcBlock::new(move |r: NSModalResponse| answered((r - NSAlertFirstButtonReturn).max(0) as usize));
                alert.beginSheetModalForWindow_completionHandler(&w, Some(&done));
            }
            None => answered((alert.runModal() - NSAlertFirstButtonReturn).max(0) as usize),
        }
    });
}

fn activate(mtm: MainThreadMarker) {
    let app = NSApplication::sharedApplication(mtm);
    if APP.get().is_none() {
        app.setActivationPolicy(NSApplicationActivationPolicy::Regular);
    }
    #[allow(deprecated)]
    app.activateIgnoringOtherApps(true);
}

fn front_window(mtm: MainThreadMarker) -> Option<Retained<NSWindow>> {
    let app = NSApplication::sharedApplication(mtm);
    let free = |w: &Retained<NSWindow>| w.isVisible() && w.canBecomeMainWindow() && w.attachedSheet().is_none();
    app.mainWindow().filter(free).or_else(|| app.windows().iter().find(free))
}

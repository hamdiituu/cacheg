//! The desktop window around the interface.
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult, MessageLevel};
use serde_json::{Value, json};
use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri::webview::{Color, NewWindowResponse};
use tauri::{
    AppHandle, Context, Emitter, LogicalPosition, LogicalSize, Manager, RunEvent, State, Theme, Url, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent, async_runtime,
};
use tokio::sync::{Notify, oneshot};

use crate::ipc::{Config, Ipc};
use crate::settings::normalize_settings;
use crate::storage::Database;
use crate::update::Feed;
use crate::vault::{OsKeyStore, SecretVault};

const WINDOW: &str = "main";
const WINDOW_STATE: &str = "window:state";
const WINDOW_SAVE_DELAY: Duration = Duration::from_millis(500);
/// Asks the page to save its last changes; it answers with `close_window`.
const CLOSING: &str = "cacheg:event:window-closing";
/// The wait before reloading a page that ended again shortly after a reload.
#[cfg(target_os = "macos")]
const RELOAD_PAUSE: Duration = Duration::from_secs(10);
/// A page that does not start must not keep the window hidden.
const SHOW_LIMIT: Duration = Duration::from_secs(3);

/// Whether to start again after closing.
#[derive(Default)]
struct Restart(AtomicBool);

type SetupResult<T> = Result<T, Box<dyn std::error::Error>>;

pub fn run(context: Context) {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = {
        use std::sync::Mutex;
        use std::time::Instant;

        let last_reload = Mutex::new(None::<Instant>);
        builder.on_web_content_process_terminate(move |webview| {
            if webview.label() != WINDOW {
                return;
            }
            let mut last = last_reload.lock().unwrap();
            let again = last.is_some_and(|previous| previous.elapsed() < RELOAD_PAUSE);
            *last = Some(Instant::now());
            drop(last);
            let webview = webview.clone();
            async_runtime::spawn(async move {
                // A page that dies at once must not reload in a tight loop, nor leave an empty window for good.
                if again {
                    tokio::time::sleep(RELOAD_PAUSE).await;
                }
                let _ = webview.reload();
            });
        })
    };
    builder
        .invoke_handler(tauri::generate_handler![ipc, confirm, show_window, close_window])
        .setup(|app| setup(app.handle()))
        .build(context)
        .expect("CacheG could not start")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, .. } => {
                if let Some(window) = app.get_webview_window(WINDOW) {
                    api.prevent_exit();
                    let _ = window.close();
                }
            }
            RunEvent::Exit => {
                if let Some(ipc) = app.try_state::<Arc<Ipc>>() {
                    ipc.close_connections();
                }
                if app.try_state::<Restart>().is_some_and(|state| state.0.load(Ordering::Relaxed)) {
                    tauri::process::restart(&app.env());
                }
            }
            _ => {}
        });
}

fn variable(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|value| value.trim().to_owned()).filter(|value| !value.is_empty())
}

fn setup(app: &AppHandle) -> SetupResult<()> {
    let directory = app.path().config_dir()?.join("CacheG");
    std::fs::create_dir_all(&directory)?;
    let db = match Database::open(&directory.join("cacheg.db")) {
        Ok(db) => Arc::new(db),
        Err(error) => {
            let app = app.clone();
            // Dispatch from a worker so the alert runs after the current readiness callback.
            async_runtime::spawn(async move {
                let closing = app.clone();
                if app
                    .run_on_main_thread(move || {
                        show_database_error(&error.message);
                        closing.exit(1);
                    })
                    .is_err()
                {
                    app.exit(1);
                }
            });
            return Ok(());
        }
    };

    let address =
        variable("CACHEG_UPDATE_FEED_URL").or_else(|| option_env!("CACHEG_UPDATE_FEED_URL").map(str::to_owned));
    // In-app Linux installation is for RPM packages.
    let update_source = if cfg!(target_os = "linux") && bundle_type() != Some(BundleType::Rpm) {
        None
    } else {
        Feed::configured(address.as_deref(), &db, app.path().cache_dir()?)
    };
    let updated = app.clone();
    let sender = app.clone();
    let config = Config {
        vault: SecretVault::new(db.clone(), Box::new(OsKeyStore)),
        db: db.clone(),
        emit: Arc::new(move |name, payload| {
            let _ = sender.emit_to(WINDOW, name, payload);
        }),
        update_source,
        restart: Box::new(move || {
            updated.state::<Restart>().0.store(true, Ordering::Relaxed);
            if let Some(window) = updated.get_webview_window(WINDOW) {
                let _ = window.close();
            }
        }),
        version: app.package_info().version.to_string(),
    };
    app.manage(Restart::default());
    // The services start tasks, which needs the runtime around them.
    app.manage(Arc::new(async_runtime::block_on(async { Ipc::new(config) })));
    #[cfg(target_os = "macos")]
    install_menu(app)?;
    open_window(app, db)
}

#[cfg(target_os = "macos")]
fn show_database_error(message: &str) {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSAlert, NSAlertStyle, NSApplication};
    use objc2_foundation::NSString;

    let Some(main) = MainThreadMarker::new() else { return };
    let alert = NSAlert::new(main);
    alert.setAlertStyle(NSAlertStyle::Critical);
    alert.setMessageText(&NSString::from_str("CacheG could not open its database"));
    alert.setInformativeText(&NSString::from_str(message));
    alert.addButtonWithTitle(&NSString::from_str("Quit"));
    alert.layout();
    // Put the alert in front even if Finder launched CacheG behind another app.
    #[allow(deprecated)]
    NSApplication::sharedApplication(main).activateIgnoringOtherApps(true);
    alert.window().orderFrontRegardless();
    alert.runModal();
}

#[cfg(not(target_os = "macos"))]
fn show_database_error(message: &str) {
    rfd::MessageDialog::new()
        .set_title("CacheG could not open its database")
        .set_description(message)
        .set_level(MessageLevel::Error)
        .show();
}

fn open_window(app: &AppHandle, db: Arc<Database>) -> SetupResult<()> {
    let state: Value =
        db.setting(WINDOW_STATE).ok().flatten().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
    let mut builder = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::default())
        .title("CacheG")
        .inner_size(1440.0, 900.0)
        .min_inner_size(900.0, 600.0)
        .zoom_hotkeys_enabled(true)
        .maximized(state["maximized"] == true)
        .visible(false)
        .background_color(background(&normalize_settings(&db.app_settings())["theme"], None))
        .on_navigation(is_own_page)
        .on_new_window(|url, _| {
            open_in_browser(url.as_str());
            NewWindowResponse::Deny
        });
    if let Some([x, y, width, height]) = visible_bounds(app, &state["bounds"]) {
        builder = builder.position(x, y).inner_size(width, height);
    }
    let window = builder.build()?;
    let theme = &normalize_settings(&db.app_settings())["theme"];
    let _ = window.set_theme(window_theme(theme));
    let _ = window.set_background_color(Some(background(theme, window.theme().ok())));
    let hidden = window.clone();
    async_runtime::spawn(async move {
        tokio::time::sleep(SHOW_LIMIT).await;
        let _ = hidden.show();
    });
    let closing = window.clone();
    let closing_db = db.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let window = closing.clone();
            if let Some(state) = window_state(&window) {
                let _ = closing_db.set_setting(WINDOW_STATE, &state.to_string());
            }
            let _ = window.emit_to(WINDOW, CLOSING, ());
        }
    });
    save_window_state(window, db);
    Ok(())
}

fn window_theme(theme: &Value) -> Option<Theme> {
    match theme.as_str() {
        Some("light") => Some(Theme::Light),
        Some("dark") => Some(Theme::Dark),
        _ => None,
    }
}

/// `--color-app` of the interface, which shows until the page has painted.
fn background(theme: &Value, system: Option<Theme>) -> Color {
    let light = theme == "light" || theme == "system" && system == Some(Theme::Light);
    if light { Color(0xf7, 0xf8, 0xfa, 0xff) } else { Color(0x17, 0x19, 0x1a, 0xff) }
}

/// The saved place of the window, if a connected screen still shows it whole.
fn visible_bounds(app: &AppHandle, bounds: &Value) -> Option<[f64; 4]> {
    let number = |name: &str| bounds[name].as_f64();
    let (x, y, width, height) = (number("x")?, number("y")?, number("width")?, number("height")?);
    let shown = app.available_monitors().ok()?.iter().any(|monitor| {
        let scale = monitor.scale_factor();
        let origin: LogicalPosition<f64> = monitor.position().to_logical(scale);
        let size: LogicalSize<f64> = monitor.size().to_logical(scale);
        x >= origin.x && y >= origin.y && x + width <= origin.x + size.width && y + height <= origin.y + size.height
    });
    shown.then_some([x, y, width, height])
}

/// Remember size and place shortly after the user stops changing them.
fn save_window_state(window: WebviewWindow, db: Arc<Database>) {
    let changed = Arc::new(Notify::new());
    let notify = changed.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Resized(_) | WindowEvent::Moved(_)) {
            notify.notify_one();
        }
    });
    async_runtime::spawn(async move {
        loop {
            changed.notified().await;
            while tokio::time::timeout(WINDOW_SAVE_DELAY, changed.notified()).await.is_ok() {}
            // Fails once the window is gone.
            let Some(state) = window_state(&window) else { return };
            let _ = db.set_setting(WINDOW_STATE, &state.to_string());
        }
    });
}

fn window_state(window: &WebviewWindow) -> Option<Value> {
    let scale = window.scale_factor().ok()?;
    let position: LogicalPosition<f64> = window.outer_position().ok()?.to_logical(scale);
    let size: LogicalSize<f64> = window.inner_size().ok()?.to_logical(scale);
    let bounds = json!({ "x": position.x, "y": position.y, "width": size.width, "height": size.height });
    Some(json!({ "bounds": bounds, "maximized": window.is_maximized().ok()? }))
}

/// The bundled page, which Windows serves over http, or the development server.
fn is_own_page(url: &Url) -> bool {
    match (url.scheme(), url.host_str()) {
        ("tauri", Some("localhost")) => true,
        ("http" | "https", Some("tauri.localhost")) => true,
        ("http", Some("localhost")) => tauri::is_dev() && url.port() == Some(5217),
        _ => false,
    }
}

fn assert_own_page(window: &WebviewWindow) -> Result<(), String> {
    let own = window.label() == WINDOW && window.url().is_ok_and(|url| is_own_page(&url));
    if own { Ok(()) } else { Err("IPC sender rejected.".into()) }
}

fn open_in_browser(url: &str) {
    if url.starts_with("https://") {
        let _ = open::that_detached(url);
    }
}

#[tauri::command]
async fn ipc(
    window: WebviewWindow,
    ipc: State<'_, Arc<Ipc>>,
    channel: String,
    payload: Value,
) -> Result<Value, String> {
    assert_own_page(&window)?;
    let appearance = (channel == "cacheg:settings:save").then(|| window_theme(&payload["settings"]["theme"]));
    let reply = ipc.call(&channel, payload).await;
    if reply["ok"] == true
        && let Some(theme) = appearance
    {
        let _ = window.set_theme(theme);
    }
    Ok(reply)
}

#[tauri::command]
async fn confirm(window: WebviewWindow, message: String) -> Result<bool, String> {
    assert_own_page(&window)?;
    let app = window.app_handle().clone();
    let answer = on_main_thread(&app, move || {
        let dialog = AsyncMessageDialog::new()
            .set_parent(&window)
            .set_title("CacheG")
            .set_description(message)
            .set_level(MessageLevel::Warning)
            .set_buttons(MessageButtons::OkCancel);
        dialog.show()
    });
    Ok(answer.await == Some(MessageDialogResult::Ok))
}

#[tauri::command]
fn show_window(window: WebviewWindow) -> Result<(), String> {
    assert_own_page(&window)?;
    window.show().map_err(|error| error.to_string())
}

#[tauri::command]
fn close_window(window: WebviewWindow) -> Result<(), String> {
    assert_own_page(&window)?;
    window.state::<Arc<Ipc>>().close_connections();
    window.destroy().map_err(|error| error.to_string())
}

/// Dialogs must be created on the main thread; their answer is awaited here.
async fn on_main_thread<T, F>(app: &AppHandle, show: impl FnOnce() -> F + Send + 'static) -> Option<T>
where
    T: Send + 'static,
    F: Future<Output = T> + Send + 'static,
{
    let (sender, receiver) = oneshot::channel();
    let start = move || {
        let _ = sender.send(show());
    };
    app.run_on_main_thread(start).ok()?;
    Some(receiver.await.ok()?.await)
}

#[cfg(target_os = "macos")]
fn install_menu(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};

    let action = |id, label, shortcut| MenuItem::with_id(app, id, label, true, shortcut);
    let application = Submenu::with_items(
        app,
        "CacheG",
        true,
        &[
            &action("settings", "Settings", Some("CmdOrCtrl+,"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &action("note", "New Note", Some("CmdOrCtrl+N"))?,
            &action("save", "Save Note", Some("CmdOrCtrl+S"))?,
            &action("save-as", "Save Note As…", Some("CmdOrCtrl+Shift+S"))?,
            &action("close-tab", "Close Tab", Some("CmdOrCtrl+W"))?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &action("palette", "Command Palette", Some("CmdOrCtrl+Shift+P"))?,
            &action("split", "Split Right", None)?,
            &action("welcome", "Welcome", None)?,
            &action("connections", "Connections", None)?,
            &action("activity", "Activity Log", None)?,
            &action("release-notes", "Release Notes", None)?,
        ],
    )?;
    app.set_menu(Menu::with_items(app, &[&application, &file, &edit, &view])?)?;
    app.on_menu_event(|app, event| {
        let _ = app.emit_to(WINDOW, "cacheg:event:menu", event.id().as_ref());
    });
    Ok(())
}

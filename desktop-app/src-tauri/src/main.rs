#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::fs;
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

struct AppState {
    service_child: Mutex<Option<Child>>,
    bin_dir: Mutex<PathBuf>,
    projector_display_id: Mutex<Option<usize>>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DisplayInfo {
    id: usize,
    label: String,
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    is_primary: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProjectorState {
    active: bool,
    display_id: Option<usize>,
}

fn hidden_cmd(program: &str) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

fn prepare_binaries(app: &AppHandle) -> PathBuf {
    let mut source_dir = PathBuf::from("../build/Release");
    if let Ok(res_dir) = app.path().resource_dir() {
        let candidate = res_dir.join("bin");
        if candidate.join("boulecam-desktop.exe").exists() {
            source_dir = candidate;
        }
    }
    if !source_dir.join("boulecam-desktop.exe").exists() {
        if let Ok(exe_path) = std::env::current_exe() {
            if let Some(exe_dir) = exe_path.parent() {
                for rel in ["../build/Release", "../../build/Release", "../../../build/Release", "bin"] {
                    let cand = exe_dir.join(rel);
                    if cand.join("boulecam-desktop.exe").exists() {
                        source_dir = cand;
                        break;
                    }
                }
            }
        }
    }

    let app_data = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join("AppData").join("Roaming")));

    let Some(app_data_dir) = app_data else {
        return source_dir;
    };

    let permanent_bin = app_data_dir.join("BouleCam").join("bin");
    let _ = fs::create_dir_all(&permanent_bin);

    // Stop lingering service before copying updated binaries
    let _ = hidden_cmd("taskkill")
        .args(["/F", "/IM", "boulecam-desktop.exe"])
        .output();

    for file in ["boulecam-desktop.exe", "boulecam-vcam.dll", "register_vcam.exe"] {
        let src = source_dir.join(file);
        let dst = permanent_bin.join(file);
        if src.exists() {
            let _ = fs::copy(&src, &dst);
        }
    }

    permanent_bin
}

fn ensure_firewall_rules(exe_path: PathBuf) {
    std::thread::spawn(move || {
        let exe_str = exe_path.to_string_lossy().to_string();
        let rules = [
            vec!["advfirewall", "firewall", "add", "rule", "name=BouleCam TCP 8088", "dir=in", "action=allow", "protocol=TCP", "localport=8088"],
            vec!["advfirewall", "firewall", "add", "rule", "name=BouleCam UDP 8089", "dir=in", "action=allow", "protocol=UDP", "localport=8089"],
            vec!["advfirewall", "firewall", "add", "rule", "name=BouleCam HTTP 8095", "dir=in", "action=allow", "protocol=TCP", "localport=8095"],
        ];
        for args in rules {
            let _ = hidden_cmd("netsh").args(&args).output();
        }
        let prog_arg = format!("program={}", exe_str);
        let _ = hidden_cmd("netsh")
            .args(["advfirewall", "firewall", "add", "rule", "name=BouleCam Desktop Service", "dir=in", "action=allow", &prog_arg, "enable=yes"])
            .output();
    });
}

fn spawn_service(bin_dir: &Path) -> Option<Child> {
    let exe = bin_dir.join("boulecam-desktop.exe");
    if !exe.exists() {
        return None;
    }
    let mut cmd = Command::new(&exe);
    cmd.current_dir(bin_dir);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.spawn().ok()
}

fn shutdown_service(state: &AppState) {
    let addr: SocketAddr = ([127, 0, 0, 1], 8095).into();
    if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) {
        let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
        let _ = stream.write_all(b"POST /api/shutdown HTTP/1.1\r\nHost: 127.0.0.1:8095\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        let _ = stream.flush();
        std::thread::sleep(Duration::from_millis(200));
    }
    if let Ok(mut guard) = state.service_child.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    let _ = hidden_cmd("taskkill")
        .args(["/F", "/IM", "boulecam-desktop.exe"])
        .output();
}

#[tauri::command]
fn get_displays(app: AppHandle) -> Vec<DisplayInfo> {
    let Ok(win) = app.get_webview_window("main").ok_or(()) else {
        return vec![];
    };
    let primary_name = win.primary_monitor().ok().flatten().and_then(|m| m.name().cloned());
    let Ok(monitors) = win.available_monitors() else {
        return vec![];
    };

    monitors
        .into_iter()
        .enumerate()
        .map(|(idx, m)| {
            let name = m.name().cloned().unwrap_or_default();
            let is_primary = primary_name.as_deref() == Some(name.as_str()) || idx == 0;
            let clean = name.trim().trim_start_matches(r"\\.\").to_string();
            let label = if clean.is_empty() {
                format!("Pantalla {}", idx + 1)
            } else {
                format!("Pantalla {} ({})", idx + 1, clean)
            };
            let pos = m.position();
            let size = m.size();
            DisplayInfo {
                id: idx + 1,
                label,
                width: size.width,
                height: size.height,
                x: pos.x,
                y: pos.y,
                is_primary,
            }
        })
        .collect()
}

#[tauri::command]
fn get_projector_state(state: State<'_, AppState>) -> ProjectorState {
    let display_id = state.projector_display_id.lock().ok().and_then(|g| *g);
    ProjectorState {
        active: display_id.is_some(),
        display_id,
    }
}

#[tauri::command]
async fn toggle_projector(
    app: AppHandle,
    state: State<'_, AppState>,
    display_id: usize,
    cam_id: Option<u32>,
) -> Result<ProjectorState, String> {
    let current = state.projector_display_id.lock().ok().and_then(|g| *g);
    if current == Some(display_id) {
        if let Some(proj) = app.get_webview_window("projector") {
            let _ = proj.destroy();
        }
        if let Ok(mut guard) = state.projector_display_id.lock() {
            *guard = None;
        }
        let st = ProjectorState { active: false, display_id: None };
        let _ = app.emit("projector-state-changed", st.clone());
        return Ok(st);
    }

    let displays = get_displays(app.clone());
    let target = displays
        .iter()
        .find(|d| d.id == display_id)
        .or_else(|| displays.first())
        .cloned();

    let Some(disp) = target else {
        return Ok(ProjectorState { active: false, display_id: None });
    };

    let cam = cam_id.unwrap_or(0);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let url_str = format!("http://127.0.0.1:8095/obs/{}?v={}", cam, ts);

    if let Some(proj) = app.get_webview_window("projector") {
        let _ = proj.set_fullscreen(false);
        let _ = proj.set_position(PhysicalPosition::new(disp.x, disp.y));
        let _ = proj.set_size(PhysicalSize::new(disp.width, disp.height));
        let _ = proj.set_fullscreen(true);
        let _ = proj.set_focus();
        let _ = proj.eval(&format!("window.location.replace({:?});", url_str));
    } else {
        let parsed: tauri::Url = url_str.parse().map_err(|e| format!("{}", e))?;
        let proj = WebviewWindowBuilder::new(&app, "projector", WebviewUrl::External(parsed))
            .title("BouleCam Projector")
            .decorations(false)
            .resizable(false)
            .position(disp.x as f64, disp.y as f64)
            .inner_size(disp.width as f64, disp.height as f64)
            .visible(false)
            .build()
            .map_err(|e| format!("{}", e))?;

        let _ = proj.set_position(PhysicalPosition::new(disp.x, disp.y));
        let _ = proj.set_size(PhysicalSize::new(disp.width, disp.height));
        let _ = proj.set_fullscreen(true);
        let _ = proj.show();
        let _ = proj.set_focus();

        let app_clone = app.clone();
        proj.on_window_event(move |event| {
            if let WindowEvent::Destroyed = event {
                let st_ref = app_clone.state::<AppState>();
                if let Ok(mut g) = st_ref.projector_display_id.lock() {
                    *g = None;
                }
                let _ = app_clone.emit(
                    "projector-state-changed",
                    ProjectorState { active: false, display_id: None },
                );
            }
        });
    }

    if let Ok(mut guard) = state.projector_display_id.lock() {
        *guard = Some(disp.id);
    }
    let st = ProjectorState {
        active: true,
        display_id: Some(disp.id),
    };
    let _ = app.emit("projector-state-changed", st.clone());
    Ok(st)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .manage(AppState {
            service_child: Mutex::new(None),
            bin_dir: Mutex::new(PathBuf::new()),
            projector_display_id: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            get_displays,
            get_projector_state,
            toggle_projector
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let bin_dir = prepare_binaries(&handle);
            ensure_firewall_rules(bin_dir.join("boulecam-desktop.exe"));
            let child = spawn_service(&bin_dir);

            let state = app.state::<AppState>();
            if let Ok(mut b) = state.bin_dir.lock() {
                *b = bin_dir;
            }
            if let Ok(mut c) = state.service_child.lock() {
                *c = child;
            }

            let show_i = MenuItem::with_id(app, "show", "Abrir BouleCam", true, None::<&str>)?;
            let site_i = MenuItem::with_id(app, "website", "Sitio Web Oficial", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Cerrar BouleCam por completo", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &site_i, &quit_i])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("BouleCam Studio Pro")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "website" => {
                        let _ = hidden_cmd("cmd")
                            .args(["/C", "start", "https://iglesiaboulevardguzman.com.ar"])
                            .spawn();
                    }
                    "quit" => {
                        let st = app.state::<AppState>();
                        shutdown_service(&st);
                        let _ = app.remove_tray_by_id("main-tray");
                        for (_, w) in app.webview_windows() {
                            let _ = w.destroy();
                        }
                        std::process::exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;

            if let Some(main_win) = app.get_webview_window("main") {
                let win_clone = main_win.clone();
                main_win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = win_clone.hide();
                    }
                });
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let st = app_handle.state::<AppState>();
                shutdown_service(&st);
            }
        });
}

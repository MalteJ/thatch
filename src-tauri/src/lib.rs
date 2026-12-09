// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Thatch, the Tauri app (ADR 0002). The backend reads the kubeconfigs and
//! makes every request to the clusters (crates/thatch-kube); the windows
//! ask for what they show through the commands in `commands`, and hold no
//! credential.

mod account;
mod agent;
mod bindings;
mod commands;
mod marketplace;
mod plugin_host;
mod state;
mod updater;
mod windows;

use tauri::{Emitter, Manager, RunEvent, Theme, WindowEvent};

use crate::state::AppState;
use crate::updater::Updater;

pub fn run() {
    thatch_kube::init_tls();
    let app = tauri::Builder::default()
        // First: a second start of the app shows the first one's main
        // window instead.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let _ = windows::show_start(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(AppState::default())
        .manage(agent::Agents::default())
        .register_asynchronous_uri_scheme_protocol(plugin_host::SCHEME, plugin_host::protocol)
        // No command runs for an invoke from a plugin's origin (plugin_host.rs).
        .invoke_handler(plugin_host::guard(tauri::generate_handler![
            commands::app_info,
            commands::window_info,
            commands::start_open,
            commands::window_set_theme,
            commands::contexts_list,
            commands::contexts_add_file,
            commands::contexts_add_text,
            commands::contexts_remove_source,
            commands::contexts_set_prefs,
            commands::contexts_open,
            commands::cluster_connect,
            commands::cluster_endpoint,
            commands::kube_request,
            commands::kube_stream,
            commands::kube_cancel,
            commands::exec_output_listen,
            commands::update_state,
            commands::update_check,
            commands::update_restart,
            commands::update_set_auto,
            commands::plugins_list,
            commands::plugins_install_file,
            commands::plugins_remove,
            commands::plugins_set_enabled,
            plugin_host::plugins_inspect_file,
            plugin_host::plugins_grant,
            plugin_host::plugin_kube_request,
            plugin_host::plugin_add_kubeconfig,
            plugin_host::plugin_describe_kubeconfig,
            plugin_host::plugin_add_linked_context,
            plugin_host::plugin_skills,
            agent::agent_status,
            agent::agent_set_key,
            agent::agent_forget_key,
            agent::agent_settings_set,
            agent::agent_check,
            agent::agent_start,
            agent::agent_send,
            agent::agent_decide,
            agent::agent_stop,
            agent::agent_terminal,
            agent::agent_terminal_revoke,
            agent::agent_skills,
            agent::agent_skills_write,
            plugin_host::plugin_kube_stream,
            marketplace::marketplace_index,
            marketplace::marketplace_inspect,
            marketplace::marketplace_install,
            account::account_status,
            account::account_sign_up,
            account::account_sign_in,
            account::account_unlock,
            account::account_sign_out,
            account::account_change_password,
            account::account_request_reset,
            account::account_sync,
            account::account_sessions,
            account::account_end_session,
            account::account_delete,
            account::account_set_server,
            account::account_upload,
        ]))
        .setup(|app| {
            let handle = app.handle().clone();
            let data_dir = app.path().app_data_dir()?;
            // The main window is made with the theme the windows last
            // applied; the settings are read again, with the rest, by Kube.
            let theme = match thatch_kube::settings::Settings::load(&data_dir).theme.as_deref() {
                Some("light") => Some(Theme::Light),
                Some("dark") => Some(Theme::Dark),
                _ => None,
            };
            let st = app.state::<AppState>();
            let version = app.package_info().version.to_string();
            // The marketplace's index and packages, and the updates it
            // brings (marketplace.rs).
            app.manage(marketplace::Market::new(data_dir.join("marketplace"), &version));
            // The Thatch account (account.rs): opened on first use, synced
            // once the kubeconfigs are read.
            app.manage(account::Accounts::new(data_dir.clone(), app.config().identifier.clone()));
            st.init(data_dir, app.config().identifier.clone(), version);
            st.set_theme(theme);
            windows::show_start(&handle)?;
            marketplace::start(&handle);
            // The kubeconfigs are read in the background; the start window
            // asks for them and waits. Each change goes to every window.
            tauri::async_runtime::spawn(async move {
                let st = handle.state::<AppState>();
                let kube = st.kube().await;
                Updater::start(&handle, kube.update_auto());
                account::start(&handle, kube.clone());
                let mut rx = kube.subscribe();
                let _ = handle.emit("contexts-changed", rx.borrow_and_update().clone());
                while rx.changed().await.is_ok() {
                    let s = rx.borrow_and_update().clone();
                    let _ = handle.emit("contexts-changed", s);
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                window.state::<AppState>().forget(window.label());
                agent::forget(window.app_handle(), window.label());
            }
        })
        .build(tauri::generate_context!())
        .expect("the app cannot start");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            app.state::<AppState>().updater.install_on_exit();
        }
    });
}

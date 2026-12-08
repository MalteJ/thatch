// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The app's commands are listed here so that tauri-build makes a
// permission for each (`allow-kube-request`, …). A window may call only
// the commands its capability in capabilities/ grants it.

const COMMANDS: &[&str] = &[
    "app_info",
    "window_info",
    "start_open",
    "window_set_theme",
    "contexts_list",
    "contexts_add_file",
    "contexts_add_text",
    "contexts_remove_source",
    "contexts_set_prefs",
    "contexts_open",
    "cluster_connect",
    "cluster_endpoint",
    "kube_request",
    "kube_stream",
    "kube_cancel",
    "exec_output_listen",
    "update_state",
    "update_check",
    "update_restart",
    "update_set_auto",
    "plugins_list",
    "plugins_install_file",
    "plugins_remove",
    "plugins_set_enabled",
    "plugins_inspect_file",
    "plugins_grant",
    "plugin_kube_request",
    "plugin_kube_stream",
    "plugin_add_kubeconfig",
    "plugin_describe_kubeconfig",
    "plugin_add_linked_context",
    "plugin_skills",
    "agent_status",
    "agent_set_key",
    "agent_forget_key",
    "agent_settings_set",
    "agent_check",
    "agent_start",
    "agent_send",
    "agent_decide",
    "agent_stop",
    "agent_terminal",
    "agent_terminal_revoke",
    "agent_skills",
    "agent_skills_write",
    "marketplace_index",
    "marketplace_inspect",
    "marketplace_install",
];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("tauri-build");
}

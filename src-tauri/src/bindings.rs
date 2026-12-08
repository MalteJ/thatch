// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Which context each window shows, and the streams each window runs
//! (docs/bridge.md, "Windows"). Nothing here knows Tauri, so that the
//! switching is tested on its own.
//!
//! - **A window's binding** is its context, or none, and a generation. The
//!   generation is new at every switch and at every page the window loads,
//!   so that what was started for an earlier one (a stream, an exec
//!   plugin's output) can tell it is stale and deliver nothing.
//! - **A switch** cancels the window's streams at once and binds the new
//!   context. Until the window's new page has loaded, the window is
//!   *switching*, and kube commands are refused: they come from the old
//!   page, which was made for the old context, and a write it sends late
//!   must not reach the new cluster.
//! - **A page** starts when it asks `window_info`, its first call. The
//!   streams of the page before it are cancelled then too, so that a
//!   reload the window did itself leaves none behind.

use std::collections::HashMap;

use thatch_kube::CancellationToken;

/// The start window's label. It shows the list of contexts or, after a
/// switch, a context.
pub const MAIN: &str = "main";

/// The prefix of the label of a window opened for a context on request.
pub const CONTEXT_PREFIX: &str = "ctx-";

pub fn is_context_window(label: &str) -> bool {
    label.strip_prefix(CONTEXT_PREFIX).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// title is the title of a window that shows this context, or the list.
pub fn title(context: Option<&str>) -> String {
    match context {
        Some(c) => format!("Thatch — {c}"),
        None => "Thatch".to_string(),
    }
}

#[derive(Debug)]
struct Binding {
    context: Option<String>,
    generation: u64,
    switching: bool,
}

#[derive(Debug)]
struct Stream {
    label: String,
    token: CancellationToken,
}

#[derive(Debug, Default)]
pub struct Bindings {
    windows: HashMap<String, Binding>,
    streams: HashMap<u64, Stream>,
    next_window: u64,
    last_generation: u64,
    next_stream: u64,
}

pub const NO_CONTEXT: &str = "This window has no context.";
pub const SWITCHING: &str = "This window is switching to another context.";

impl Bindings {
    fn next_generation(&mut self) -> u64 {
        self.last_generation += 1;
        self.last_generation
    }

    fn cancel_streams(&mut self, label: &str) {
        self.streams.retain(|_, s| {
            if s.label == label {
                s.token.cancel();
                false
            } else {
                true
            }
        });
    }

    /// context is what the window shows: its context, or none.
    #[cfg(test)]
    fn context(&self, label: &str) -> Option<String> {
        self.windows.get(label).and_then(|b| b.context.clone())
    }

    /// current is the window's context and generation, for a kube command.
    pub fn current(&self, label: &str) -> Result<(String, u64), String> {
        match self.windows.get(label) {
            Some(Binding { switching: true, .. }) => Err(SWITCHING.to_string()),
            Some(Binding { context: Some(c), generation, .. }) => Ok((c.clone(), *generation)),
            _ => Err(NO_CONTEXT.to_string()),
        }
    }

    /// is_current says whether what was started in this generation may
    /// still deliver into the window.
    pub fn is_current(&self, label: &str, generation: u64) -> bool {
        self.windows.get(label).is_some_and(|b| b.generation == generation && !b.switching && b.context.is_some())
    }

    /// page starts the window's page, which asked `window_info`: the streams
    /// of the page before it are cancelled, and its generation is new.
    /// Returns the window's context and generation.
    pub fn page(&mut self, label: &str) -> (Option<String>, u64) {
        self.cancel_streams(label);
        let generation = self.next_generation();
        let b = self.windows.entry(label.to_string()).or_insert(Binding { context: None, generation, switching: false });
        b.generation = generation;
        b.switching = false;
        (b.context.clone(), generation)
    }

    /// switch binds the window to another context, or to none (the list),
    /// and cancels its streams. Its page is to be loaded again.
    pub fn switch(&mut self, label: &str, context: Option<&str>) {
        self.cancel_streams(label);
        let generation = self.next_generation();
        self.windows.insert(label.to_string(), Binding { context: context.map(str::to_string), generation, switching: true });
    }

    /// new_window binds a new label, `ctx-<n>`, to a context, for a window
    /// about to be made.
    pub fn new_window(&mut self, context: &str) -> String {
        self.next_window += 1;
        let label = format!("{CONTEXT_PREFIX}{}", self.next_window);
        let generation = self.next_generation();
        self.windows.insert(label.clone(), Binding { context: Some(context.to_string()), generation, switching: false });
        label
    }

    /// window_of is the label of a window opened on request that shows
    /// this context, if one is open.
    pub fn window_of(&self, context: &str) -> Option<String> {
        let mut found: Vec<&String> = self
            .windows
            .iter()
            .filter(|(l, b)| is_context_window(l) && b.context.as_deref() == Some(context))
            .map(|(l, _)| l)
            .collect();
        found.sort();
        found.first().map(|l| (*l).clone())
    }

    /// forget forgets a window that is gone, and cancels its streams.
    pub fn forget(&mut self, label: &str) {
        self.cancel_streams(label);
        self.windows.remove(label);
    }

    /// add_stream registers a stream the window starts in this generation;
    /// none when the window has switched since.
    pub fn add_stream(&mut self, label: &str, generation: u64) -> Option<(u64, CancellationToken)> {
        if !self.is_current(label, generation) {
            return None;
        }
        self.next_stream += 1;
        let id = self.next_stream;
        let token = CancellationToken::new();
        self.streams.insert(id, Stream { label: label.to_string(), token: token.clone() });
        Some((id, token))
    }

    pub fn end_stream(&mut self, id: u64) {
        self.streams.remove(&id);
    }

    /// cancel_stream cancels a stream of the window's own; another
    /// window's id does nothing.
    pub fn cancel_stream(&mut self, label: &str, id: u64) {
        if self.streams.get(&id).is_some_and(|s| s.label == label)
            && let Some(s) = self.streams.remove(&id)
        {
            s.token.cancel();
        }
    }

    #[cfg(test)]
    fn streams_of(&self, label: &str) -> usize {
        self.streams.values().filter(|s| s.label == label).count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A window as the app makes it: its page loads and asks window_info.
    fn loaded(b: &mut Bindings, label: &str) -> u64 {
        b.page(label).1
    }

    #[test]
    fn the_start_window_has_no_context_until_it_switches() {
        let mut b = Bindings::default();
        let (ctx, _) = b.page(MAIN);
        assert_eq!(ctx, None);
        assert_eq!(b.current(MAIN).unwrap_err(), NO_CONTEXT);

        b.switch(MAIN, Some("prod"));
        assert_eq!(b.context(MAIN).as_deref(), Some("prod"));
        // Until its new page loads, the old page reaches no cluster.
        assert_eq!(b.current(MAIN).unwrap_err(), SWITCHING);

        let generation = loaded(&mut b, MAIN);
        assert_eq!(b.current(MAIN).unwrap(), ("prod".to_string(), generation));
        assert_eq!(b.window_of("prod"), None, "main is not a window opened on request");
    }

    #[test]
    fn a_switch_cancels_the_windows_streams_and_no_other() {
        let mut b = Bindings::default();
        b.switch(MAIN, Some("prod"));
        let generation = loaded(&mut b, MAIN);
        let other = b.new_window("dev");
        let ogen = loaded(&mut b, &other);

        let (_, t1) = b.add_stream(MAIN, generation).unwrap();
        let (_, t2) = b.add_stream(MAIN, generation).unwrap();
        let (_, t3) = b.add_stream(&other, ogen).unwrap();

        b.switch(MAIN, Some("dev"));
        assert!(t1.is_cancelled() && t2.is_cancelled());
        assert!(!t3.is_cancelled());
        assert_eq!(b.streams_of(MAIN), 0);
        assert_eq!(b.streams_of(&other), 1);
    }

    #[test]
    fn what_was_started_before_a_switch_is_stale_after_it() {
        let mut b = Bindings::default();
        b.switch(MAIN, Some("prod"));
        let old = loaded(&mut b, MAIN);
        assert!(b.is_current(MAIN, old));

        b.switch(MAIN, Some("dev"));
        assert!(!b.is_current(MAIN, old));
        // A stream the old page starts during the switch is refused.
        assert!(b.add_stream(MAIN, old).is_none());

        let new = loaded(&mut b, MAIN);
        assert_ne!(new, old);
        assert!(b.is_current(MAIN, new));
        assert!(!b.is_current(MAIN, old));
        assert_eq!(b.current(MAIN).unwrap().0, "dev");

        // Back to the list: nothing is current.
        b.switch(MAIN, None);
        let none = loaded(&mut b, MAIN);
        assert!(!b.is_current(MAIN, none));
        assert_eq!(b.current(MAIN).unwrap_err(), NO_CONTEXT);
        assert!(b.add_stream(MAIN, none).is_none());
    }

    #[test]
    fn a_reload_cancels_the_streams_of_the_page_before() {
        let mut b = Bindings::default();
        let label = b.new_window("prod");
        let generation = loaded(&mut b, &label);
        let (_, t) = b.add_stream(&label, generation).unwrap();

        let again = loaded(&mut b, &label);
        assert!(t.is_cancelled());
        assert!(!b.is_current(&label, generation));
        assert_eq!(b.current(&label).unwrap(), ("prod".to_string(), again));
    }

    #[test]
    fn new_windows_are_found_by_their_context() {
        let mut b = Bindings::default();
        let a = b.new_window("prod");
        let c = b.new_window("dev");
        assert_eq!((a.as_str(), c.as_str()), ("ctx-1", "ctx-2"));
        assert_eq!(b.window_of("prod").as_deref(), Some("ctx-1"));
        // A window opened on request may switch too; it is then found by
        // its new context.
        b.switch(&a, Some("dev"));
        assert_eq!(b.window_of("prod"), None);
        assert_eq!(b.window_of("dev").as_deref(), Some("ctx-1"));
        b.forget(&a);
        assert_eq!(b.window_of("dev").as_deref(), Some("ctx-2"));
    }

    #[test]
    fn a_window_cancels_only_its_own_streams() {
        let mut b = Bindings::default();
        let a = b.new_window("prod");
        let c = b.new_window("dev");
        let g_a = loaded(&mut b, &a);
        let (id, t) = b.add_stream(&a, g_a).unwrap();
        b.cancel_stream(&c, id);
        assert!(!t.is_cancelled());
        b.cancel_stream(&a, id);
        assert!(t.is_cancelled());
    }

    #[test]
    fn a_window_that_is_gone_is_forgotten_with_its_streams() {
        let mut b = Bindings::default();
        let a = b.new_window("prod");
        let g = loaded(&mut b, &a);
        let (_, t) = b.add_stream(&a, g).unwrap();
        b.forget(&a);
        assert!(t.is_cancelled());
        assert_eq!(b.current(&a).unwrap_err(), NO_CONTEXT);
        assert!(!b.is_current(&a, g));
    }

    #[test]
    fn labels_and_titles() {
        assert!(is_context_window("ctx-1") && is_context_window("ctx-42"));
        assert!(!is_context_window("main") && !is_context_window("ctx-") && !is_context_window("ctx-1a"));
        assert_eq!(title(Some("prod")), "Thatch — prod");
        assert_eq!(title(None), "Thatch");
    }
}

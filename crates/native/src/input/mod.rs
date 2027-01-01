//! Source consent and physical input share one process-owned desktop executor.
//! Room admission and selected-route validation happen before registration here.
mod cipher;
mod gamepad;
mod keyboard;
#[cfg(all(feature = "capture", target_os = "linux"))]
pub(crate) mod linux;
#[cfg(all(feature = "capture", target_os = "linux"))]
mod linux_shortcut;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) use tests::{held_input_fixture, HeldInputFixture};
#[cfg(all(test, any(feature = "capture", target_os = "windows")))]
pub(crate) use tests::lifecycle_fixture_desktop;
#[cfg(target_os = "windows")]
mod windows;

use crate::capture::{Target, TargetKind};
use anyhow::{anyhow, bail, ensure, Result};
use cipher::Cipher;
use futures_util::future::{AbortHandle, Abortable};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::sync::{mpsc, watch, Notify};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Off,
    Ask,
    Room,
    Password,
}

// Desktop system input can accept requests before OS consent. Linux needs the
// Portal-selected target when enabling control, even in Ask mode.
const ASK_BEFORE_PERMISSION: bool = cfg!(any(target_os = "windows", target_os = "macos"));

impl Mode {
    fn authorize_on_enable(self) -> bool {
        match self {
            Self::Off => false,
            Self::Ask => !ASK_BEFORE_PERMISSION,
            Self::Room | Self::Password => true,
        }
    }
}

/// Trusted domain registration, never accepted from an input relay.
pub struct Registration {
    pub controller: Uuid,
    pub flow: Uuid,
    pub secret: [u8; 32],
}

#[derive(Clone, Debug)]
pub struct Reply {
    pub publication: Uuid,
    pub controller: Uuid,
    pub flow: Uuid,
    /// The encrypted inner packet's `data`, with id=controller.simple()/epoch=flow.simple().
    pub data: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestView {
    pub id: String,
    pub peer_id: Uuid,
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

/// Matches the shared native remote-control state, without secret or grant tokens.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceView {
    pub mode: Mode,
    pub platform: &'static str,
    pub requests: Vec<RequestView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gamepad: Option<bool>,
    pub simultaneous: bool,
    pub can_set_stop_shortcut: bool,
    /// Ask can receive requests before OS consent and stop-key registration.
    pub ask_before_permission: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_shortcut: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    /// Omitted for a fixed chord; null for an unbound system-managed shortcut.
    pub stop_shortcut_label: Option<Option<String>>,
}

#[derive(Clone)]
pub struct Desktop(
    Arc<Mutex<Executor>>,
    #[cfg(target_os = "windows")] Arc<Mutex<Option<windows::Shortcut>>>,
    #[cfg(target_os = "macos")] Arc<Mutex<Option<macos::Shortcut>>>,
    #[cfg(all(feature = "capture", target_os = "linux"))] Arc<linux_shortcut::Shortcut>,
);

/// Clones refer to the same capture identity. Explicit close retires every clone.
#[derive(Clone)]
pub struct Source(Arc<SourceHandle>);
struct SourceHandle {
    desktop: Desktop,
    /// This registration alone. A retained picture is registered again under the same video.
    key: Uuid,
    video: Uuid,
    publication: Uuid,
}
impl Drop for SourceHandle {
    fn drop(&mut self) {
        self.desktop.0.lock().unwrap().close(self.key);
    }
}

impl Desktop {
    pub fn new() -> Self {
        let probe: GamepadProbe = Arc::new(gamepad::Backend::connect);
        let gamepad = cfg!(target_os = "windows").then_some(probe);
        #[cfg(target_os = "windows")]
        {
            Self::with_backend(Box::new(windows::System), gamepad)
        }
        #[cfg(target_os = "macos")]
        {
            Self::with_backend(
                Box::new(macos::System::default()),
                gamepad,
            )
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            Self::with_backend(Box::new(Unsupported), gamepad)
        }
    }

    #[cfg(test)]
    fn with_sink(sink: Box<dyn Sink>) -> Self {
        Self::with_backend(sink, None)
    }

    fn with_backend(sink: Box<dyn Sink>, gamepad_probe: Option<GamepadProbe>) -> Self {
        // The optional bus is opened outside the input executor lock.
        let gamepad = gamepad_probe.as_ref().and_then(|probe| probe().ok());
        let executor = Arc::new(Mutex::new(Executor {
            sink,
            sources: BTreeMap::new(),
            owner: None,
            releases: BTreeMap::new(),
            tick_wake: Arc::new(Notify::new()),
            gamepad,
            gamepad_probe,
        }));
        Self(
            executor.clone(),
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            Arc::new(Mutex::new(None)),
            #[cfg(all(feature = "capture", target_os = "linux"))]
            Arc::new(linux_shortcut::Shortcut::new(Arc::downgrade(&executor))),
        )
    }

    /// A shell reminder is valid only for an outstanding, local approval.
    #[cfg(target_os = "windows")]
    pub fn pending_control(&self, publication: Uuid, controller: Uuid, intent: Uuid) -> bool {
        let Ok(executor) = self.0.try_lock() else { return false };
        executor.sources.values().any(|source| {
            source.publication == publication && source.availability == Availability::Active
                && source.mode == Mode::Ask
                && source.controllers.get(&controller)
                    .is_some_and(|c| c.grant.is_none() && c.intent == Some(intent))
        })
    }

    pub fn shortcut_label(&self) -> Option<Option<String>> {
        #[cfg(all(feature = "capture", target_os = "linux"))]
        {
            Some(self.1.view().label)
        }
        #[cfg(not(all(feature = "capture", target_os = "linux")))]
        {
            None
        }
    }

    /// Browser preferences own the key; Native holds only this process binding.
    pub fn set_shortcut(&self, key: u8) -> Result<()> {
        self.bind_shortcut(key, true)
    }

    // Only a deliberate shortcut edit may replace another page's active binding.
    fn bind_shortcut(&self, key: u8, replace: bool) -> Result<()> {
        ensure!((1..=11).contains(&key), "invalid_input_shortcut");
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        {
            let mut current = self.1.lock().unwrap();
            if let Some(bound) = current.as_ref().and_then(|shortcut| shortcut.key()) {
                if !replace || key == bound {
                    return Ok(());
                }
            }
            #[cfg(target_os = "windows")]
            let next = windows::Shortcut::new(key, Arc::downgrade(&self.0))?;
            #[cfg(target_os = "macos")]
            let next = macos::Shortcut::new(key)?;
            *current = Some(next);
            let executor = self.0.lock().unwrap();
            let registered = current.as_ref().and_then(|shortcut| shortcut.key());
            for source in executor.sources.values() {
                source
                    .view
                    .send_modify(|view| view.stop_shortcut = registered);
            }
            #[cfg(target_os = "macos")]
            executor.tick_wake.notify_one();
            ensure!(registered.is_some(), "input_shortcut_unavailable");
            Ok(())
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let _ = replace;
            bail!("input_platform_unavailable")
        }
    }

    pub fn source(
        &self,
        publication: Uuid,
        video: Uuid,
        target: Target,
    ) -> Result<(Source, mpsc::Receiver<Reply>, watch::Receiver<SourceView>)> {
        self.source_replacing(publication, video, target, None, false)
    }

    pub(crate) fn source_replacing(
        &self,
        publication: Uuid,
        video: Uuid,
        target: Target,
        previous: Option<&Source>,
        control_off: bool,
    ) -> Result<(Source, mpsc::Receiver<Reply>, watch::Receiver<SourceView>)> {
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        let shortcut = self.1.lock().unwrap();

        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        let shortcut_view = None;
        let mut executor = self.0.lock().unwrap();
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        let shortcut_view = shortcut.as_ref().and_then(|s| s.key());
        #[cfg(all(feature = "capture", target_os = "linux"))]
        let shortcut = self.1.view();
        ensure!(
            !executor.sources.values().any(|source| source.video == video),
            "input_source_already_active"
        );
        let mut mode = if !control_off && ASK_BEFORE_PERMISSION
            && matches!(target.kind, TargetKind::Window | TargetKind::Display)
        {
            Mode::Ask
        } else {
            Mode::Off
        };
        let controllers = if let Some(previous) = previous {
            let previous = previous.0.key;
            ensure!(
                executor
                    .sources
                    .get(&previous)
                    .is_some_and(|source| source.publication == publication),
                "input_source_retired"
            );
            let mut previous = executor.retire_source(previous).unwrap();
            // Keep a share closed to requests, but never inherit automatic grants.
            if previous.mode == Mode::Off {
                mode = Mode::Off;
            }
            for controller in previous.controllers.values_mut() {
                // The retired output no longer owns the reply route.
                controller.reply_pending = true;
            }
            previous.controllers
        } else {
            BTreeMap::new()
        };
        let (replies, receiver) = mpsc::channel(64);
        let (view, changed) = watch::channel(SourceView {
            mode,
            platform: platform(),
            requests: vec![],
            gamepad: cfg!(target_os = "windows").then_some(executor.gamepad.is_some()),
            simultaneous: false,
            can_set_stop_shortcut: cfg!(any(target_os = "windows", target_os = "macos")),
            ask_before_permission: ASK_BEFORE_PERMISSION,
            stop_shortcut: shortcut_view,
            stop_shortcut_label: None,
        });
        #[cfg(all(feature = "capture", target_os = "linux"))]
        view.send_modify(|view| {
            view.can_set_stop_shortcut = shortcut.available;
            view.stop_shortcut = shortcut.key;
            view.stop_shortcut_label = Some(shortcut.label);
        });
        let key = Uuid::new_v4();
        executor.sources.insert(
            key,
            SourceState {
                video,
                publication,
                target,
                endpoint: Endpoint::default(),
                permission: None,
                mode,
                password: [0; 32],
                password_retry: None,
                simultaneous: false,
                availability: Availability::Active,
                controllers,
                reroutes: BTreeMap::new(),
                replies,
                view,
            },
        );
        executor.tick_wake.notify_one();
        Ok((
            Source(Arc::new(SourceHandle {
                desktop: self.clone(),
                key,
                video,
                publication,
            })),
            receiver,
            changed,
        ))
    }

    /// Wait for and perform one input observation and release retry tick.
    pub async fn tick_when_needed(&self, timer: &mut Option<tokio::time::Interval>) {
        let wake = self.0.lock().unwrap().tick_wake.clone();
        let period = Duration::from_millis(100);
        loop {
            if self.needs_tick() {
                let tick = timer.get_or_insert_with(|| {
                    let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
                    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                    tick
                });
                let wait = async {
                    #[cfg(target_os = "macos")]
                    if self.0.lock().unwrap().owner.is_some() {
                        let deadline = self.1.lock().unwrap().as_ref().map(|s| s.next_check);
                        if let Some(deadline) = deadline {
                            return tokio::time::timeout_at(deadline, tick.tick()).await.is_ok();
                        }
                    }
                    tick.tick().await;
                    true
                };
                tokio::select! {
                    _ = wake.notified() => {}
                    observed = wait => {
                        #[cfg(target_os = "macos")]
                        self.check_stop_shortcut();
                        if !observed {
                            continue;
                        }
                        self.tick();
                        return;
                    }
                }
            } else {
                *timer = None;
                wake.notified().await;
            }
        }
    }

    #[cfg(target_os = "macos")]
    fn check_stop_shortcut(&self) {
        let mut binding = self.1.lock().unwrap();
        let Some(shortcut) = binding.as_mut() else { return };
        // Track the release of a held chord without repeating the stop.
        if !shortcut.held && !self.0.lock().unwrap().stop_available() {
            return;
        }
        let stop = shortcut.pressed();
        drop(binding);
        if stop {
            self.revoke();
        }
    }

    fn needs_tick(&self) -> bool {
        // Finish the release edge even when the last capture just closed.
        #[cfg(target_os = "macos")]
        if self.1.lock().unwrap().as_ref().is_some_and(|s| s.held) {
            return true;
        }
        let executor = self.0.lock().unwrap();
        !executor.sources.is_empty() || !executor.releases.is_empty()
    }

    fn tick(&self) {
        let mut executor = self.0.lock().unwrap();
        executor.retry_releases();
        // Waiting decisions do not own the desktop. Still observe target loss and expiry.
        let waiting: Vec<_> = executor.sources.iter()
            .filter(|(key, source)| !source.reroutes.is_empty() && executor.owner != Some(**key))
            .map(|(key, _)| *key)
            .collect();
        for key in waiting {
            let _ = executor.with_source(key, None, |e, source| {
                e.observe(key, source);
                Ok(())
            });
        }
        if let Some(key) = executor.owner {
            let _ = executor.with_source(key, None, |e, source| {
                for c in source.controllers.values_mut() {
                    if c.pad.as_mut().is_some_and(|pad| pad.error().is_some()) {
                        c.fail_pad();
                    }
                }
                e.observe(key, source);
                Ok(())
            });
        }
    }

    pub fn revoke(&self) {
        self.0.lock().unwrap().revoke();
    }

    pub fn close(&self) {
        let mut executor = self.0.lock().unwrap();
        let ids: Vec<_> = executor.sources.keys().copied().collect();
        for id in ids {
            executor.close(id);
        }
        executor.retry_releases();
        let gamepad = executor.gamepad.take();
        drop(executor);
        if let Some(gamepad) = gamepad {
            gamepad.shutdown();
        }
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        self.1.lock().unwrap().take();
        #[cfg(target_os = "macos")]
        self.0.lock().unwrap().tick_wake.notify_one();
        #[cfg(all(feature = "capture", target_os = "linux"))]
        self.1.close();
    }
}

impl Source {
    /// Source consent owns pending system interaction; Desktop owns the binding.
    pub fn set_shortcut(
        &self,
        key: u8,
    ) -> Result<futures_util::future::BoxFuture<'static, Result<()>>> {
        ensure!((1..=11).contains(&key), "invalid_input_shortcut");
        #[cfg(all(feature = "capture", target_os = "linux"))]
        {
            let (request, registration) = AbortHandle::new_pair();
            let mut completed = None;
            self.run(|_, source| {
                source.cancel_permission();
                completed = Some(self.0.desktop.1.bind(key, request.clone(), registration)?);
                source.permission = Some(request.clone());
                Ok(())
            })?;
            let source = self.clone();
            Ok(Box::pin(async move {
                let result = completed
                    .unwrap()
                    .await
                    .map_err(|_| anyhow!("input_shortcut_unavailable"))
                    .and_then(|result| result);
                source.run(|_, source| {
                    ensure!(!request.is_aborted(), "input_authorization_cancelled");
                    source.permission.take();
                    result
                })
            }))
        }
        #[cfg(not(all(feature = "capture", target_os = "linux")))]
        {
            let result = self.0.desktop.set_shortcut(key);
            Ok(Box::pin(async move { result }))
        }
    }

    /// Called only on local approval. decide rechecks the intent after registration.
    pub fn ensure_decision_shortcut(&self, controller: Uuid, intent: Uuid, preferred: Option<u8>) -> Result<()> {
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        {
            let desktop = &self.0.desktop;
            {
                let executor = desktop.0.lock().unwrap();
                let source = executor
                    .sources
                    .get(&self.0.key)
                    .ok_or_else(|| anyhow!("input_source_retired"))?;
                let request = source
                    .controllers
                    .get(&controller)
                    .filter(|c| c.intent == Some(intent))
                    .ok_or_else(|| anyhow!("input_request_retired"))?;
                if request.grant.is_some() {
                    return Ok(());
                }
                ensure!(
                    source.availability == Availability::Active && source.mode == Mode::Ask,
                    "input_source_unavailable"
                );
            }
            // Registration publishes to every source and takes the executor lock.
            // Earlier pages omit the preference. F10 is the original stop key.
            desktop.bind_shortcut(preferred.unwrap_or(10), false)
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let _ = (controller, intent, preferred);
            Ok(())
        }
    }

    pub fn publication(&self) -> Uuid {
        self.0.publication
    }
    pub fn video(&self) -> Uuid {
        self.0.video
    }
    pub(crate) fn participants(&self) -> Vec<piik_core::input::InputParticipant> {
        let executor = self.0.desktop.0.lock().unwrap();
        executor.sources.get(&self.0.key).into_iter().flat_map(|source| {
            source.controllers.iter().filter(|(_, controller)| controller.grant.is_some())
                .map(|(id, controller)| piik_core::input::InputParticipant {
                    controller_session_id: *id, flow_id: controller.flow,
                })
        }).collect()
    }
    fn run(
        &self,
        action: impl FnOnce(&mut Executor, &mut SourceState) -> Result<()>,
    ) -> Result<()> {
        self.0
            .desktop
            .0
            .lock()
            .unwrap()
            .with_source(self.0.key, None, action)
    }
    pub(crate) fn reply_dequeued(&self) {
        let mut executor = self.0.desktop.0.lock().unwrap();
        let key = self.0.key;
        if executor.sources.get(&key).is_some_and(|source| {
            source.controllers.values().any(|controller| controller.reply_pending)
        }) {
            let _ = executor.with_source(key, None, |_, _| Ok(()));
        }
    }

    pub fn close(&self) {
        self.0.desktop.0.lock().unwrap().close(self.0.key);
    }

    /// Capture ended; its authenticated registration may still serve a replacement.
    /// Return just the opt-out for a retained capture, atomically with retiring consent.
    pub fn retire_capture(&self) -> bool {
        let key = self.0.key;
        let mut control_off = true;
        let _ = self.run(|executor, source| {
            control_off = source.mode == Mode::Off;
            executor.retire_capture(key, source);
            Ok(())
        });
        control_off
    }

    pub(crate) fn set_share_paused(&self, paused: bool) {
        let next = if paused {
            Availability::Paused
        } else {
            Availability::Active
        };
        let mut executor = self.0.desktop.0.lock().unwrap();
        let Some(current) = executor.sources.get(&self.0.key) else {
            return;
        };
        if current.availability == next || current.availability == Availability::Retired {
            return;
        }
        let _ = executor.with_source(self.0.key, None, |executor, source| {
            source.availability = next;
            if paused {
                source.cancel_permission();
                executor.revoke_all(source);
            }
            Ok(())
        });
    }

    /// Source consent ends at replacement; its still-registered encrypted route does not.
    pub fn replace(
        &self,
        video: Uuid,
        target: Target,
    ) -> Result<(Source, mpsc::Receiver<Reply>, watch::Receiver<SourceView>)> {
        self.0
            .desktop
            .source_replacing(self.0.publication, video, target, Some(self), false)
    }

    #[cfg(test)]
    pub(crate) fn set_mode(&self, mode: Mode) -> Result<()> {
        self.set_policy(mode, "")
    }
    #[cfg(test)]
    pub(crate) fn set_policy(&self, mode: Mode, password: &str) -> Result<()> {
        let password = policy_password(mode, password)?;
        self.run(|e, source| {
            source.cancel_permission();
            e.set_policy(source, mode, password)
        })
    }

    /// Begin in request order; an OS dialog never holds the desktop executor lock.
    pub(crate) fn configure<F: std::future::Future<Output = Result<()>> + Send + 'static>(
        &self,
        mode: Mode,
        password: Option<String>,
        simultaneous: Option<bool>,
        authorize: impl FnOnce(AbortHandle) -> F + Send + 'static,
    ) -> Result<impl std::future::Future<Output = Result<()>> + Send + 'static> {
        let (request, registration) = AbortHandle::new_pair();
        let mut changed_password = None;
        let mut probe = None;
        self.run(|e, source| {
            ensure!(
                source.availability == Availability::Active || mode == Mode::Off,
                "input_source_unavailable"
            );
            if password.is_some() || source.mode != mode {
                changed_password = Some(policy_password(mode, password.as_deref().unwrap_or(""))?);
            }
            if source.mode == Mode::Off && mode != Mode::Off && e.gamepad.is_none() {
                probe = e.gamepad_probe.clone();
            }
            source.cancel_permission();
            // Off needs no platform prompt. Revoke before returning the queued reply.
            if mode == Mode::Off {
                if let Some(password) = changed_password.take() {
                    e.set_policy(source, mode, password)?;
                }
            }
            source.permission = Some(request.clone());
            Ok(())
        })?;
        let source = self.clone();
        Ok(async move {
            let permit = request.clone();
            let mut discovered = None;
            let result = Abortable::new(
                async {
                    if mode.authorize_on_enable() {
                        authorize(permit).await?;
                    }
                    if let Some(connect) = probe {
                        discovered = tokio::task::spawn_blocking(move || connect().ok()).await.ok().flatten();
                    }
                    Ok(())
                },
                registration,
            )
            .await
            .unwrap_or_else(|_| Err(anyhow!("input_authorization_cancelled")));
            source
                .run(|e, source| {
                    ensure!(!request.is_aborted(), "input_authorization_cancelled");
                    source.permission.take();
                    result?;
                    if let Some(password) = changed_password {
                        e.set_policy(source, mode, password)?;
                    }
                    if let Some(enabled) = simultaneous {
                        e.set_simultaneous(source, enabled);
                    }
                    // Commit only for the current policy, never replace a live bus.
                    if e.gamepad.is_none() && discovered.is_some() {
                        e.gamepad = discovered.take();
                        for other in e.sources.values() {
                            other.view.send_modify(|view| view.gamepad = Some(true));
                        }
                    }
                    Ok(())
                })
                .map_err(|error| {
                    if request.is_aborted() {
                        anyhow!("input_authorization_cancelled")
                    } else {
                        error
                    }
                })
        })
    }

    #[cfg(all(feature = "capture", target_os = "linux"))]
    pub(crate) fn has_endpoint(&self) -> bool {
        self.0
            .desktop
            .0
            .lock()
            .unwrap()
            .sources
            .get(&self.0.key)
            .is_some_and(|source| matches!(source.endpoint, Endpoint::Portal(_)))
    }

    /// The capture owner commits the selected Portal and its input authority together.
    #[cfg(all(feature = "capture", target_os = "linux"))]
    pub(crate) fn bind_endpoint(
        &self,
        endpoint: linux::Endpoint,
        request: &AbortHandle,
    ) -> Result<()> {
        self.run(|e, source| {
            ensure!(!request.is_aborted(), "input_authorization_cancelled");
            ensure!(
                source.availability == Availability::Active,
                "input_source_unavailable"
            );
            e.revoke_all(source);
            source.endpoint = Endpoint::Portal(endpoint);
            Ok(())
        })
    }

    #[cfg(test)]
    pub(crate) fn set_simultaneous(&self, enabled: bool) -> Result<()> {
        self.run(|e, source| {
            source.cancel_permission();
            e.set_simultaneous(source, enabled);
            Ok(())
        })
    }

    pub fn register(&self, registration: Registration) -> Result<()> {
        self.run(|e, source| {
            if source
                .controllers
                .get(&registration.controller)
                .is_some_and(|c| c.flow == registration.flow && c.secret == registration.secret)
            {
                return Ok(());
            }
            if let Some(mut old) = source.controllers.remove(&registration.controller) {
                e.release(source, &mut old);
            }
            source.controllers.insert(
                registration.controller,
                Controller {
                    flow: registration.flow,
                    secret: registration.secret,
                    cipher: Cipher::new(&registration.secret),
                    intent: None,
                    grant: None,
                    held: BTreeSet::new(),
                    suspended: false,
                    failed: false,
                    reason: None,
                    last: None,
                    reply_pending: false,
                    pad: None,
                    pad_failed: false,
                },
            );
            Ok(())
        })
    }

    /// The peer owner has confirmed a route change for this same viewer and source.
    pub fn reroute(&self, controller: Uuid, flow: Uuid) -> Result<()> {
        self.remove_registration(controller, flow, true)
    }

    pub fn cancel_reroute(&self, controller: Uuid) -> Result<()> {
        self.run(|_, source| {
            source.reroutes.remove(&controller);
            Ok(())
        })
    }

    pub fn retire(&self, controller: Uuid, flow: Uuid) -> Result<()> {
        self.remove_registration(controller, flow, false)
    }

    fn remove_registration(&self, controller: Uuid, flow: Uuid, reroute: bool) -> Result<()> {
        self.run(|e, source| {
            if source
                .controllers
                .get(&controller)
                .is_some_and(|c| c.flow == flow)
            {
                let mut c = source.controllers.remove(&controller).unwrap();
                if !reroute {
                    source.reroutes.remove(&controller);
                } else if let (Some(intent), Some(_)) = (c.intent, &c.grant) {
                    source.reroutes.insert(controller, Reroute {
                        intent,
                        previous_flow: flow,
                        until: tokio::time::Instant::now() + Duration::from_millis(piik_core::input::INPUT_ROUTE_RESUME_MS),
                    });
                }
                log::info!(target: "piik.input", "Input registration retired publication={} video={} flow={flow} controller={controller}", source.publication, source.video);
                e.release(source, &mut c);
            }
            Ok(())
        })
    }

    pub(crate) fn signaling_lost(&self) {
        let _ = self.run(|e, source| {
            e.revoke_all(source);
            Ok(())
        });
    }

    /// Carrier loss ends consent, while the domain-owned registration and its
    /// replay counter survive until the selected flow/secret is actually retired.
    pub fn release(&self, controller: Uuid, flow: Uuid, reason: &'static str) -> Result<()> {
        self.run(|e, source| {
            if source
                .controllers
                .get(&controller)
                .is_some_and(|c| c.flow == flow)
            {
                let mut c = source.controllers.remove(&controller).unwrap();
                source.reroutes.remove(&controller);
                log::info!(target: "piik.input", "Input binding retired reason={reason} publication={} video={} flow={flow} controller={controller}", source.publication, source.video);
                e.release(source, &mut c);
                source.controllers.insert(controller, c);
            }
            Ok(())
        })
    }

    pub fn decide(&self, controller: Uuid, intent: Uuid, allow: bool) -> Result<()> {
        let key = self.0.key;
        self.run(|e, source| {
            if !allow && source.cancel_resume(controller, intent) {
                return Ok(());
            }
            let Some(current) = source.controllers.get(&controller).filter(|c| c.intent == Some(intent)) else {
                log::info!(target: "piik.input", "Input decision expired publication={} video={} controller={controller}", source.publication, source.video);
                bail!("input_request_retired");
            };
            // A denied OS prompt leaves both the request and the current owner intact.
            if ASK_BEFORE_PERMISSION && allow && current.grant.is_none() && source.mode == Mode::Ask {
                source.endpoint.authorize(e.sink.as_mut())?;
            }
            let mut c = source.controllers.remove(&controller).unwrap();
            if !allow {
                let decision = if c.grant.is_some() { "stopped" } else { "denied" };
                log::info!(target: "piik.input", "Input decision {decision} publication={} video={} flow={} controller={controller}", source.publication, source.video, c.flow);
            }
            let result = if allow && c.grant.is_none() {
                // Explicit handover may replace this source's exclusive controller.
                if !source.simultaneous {
                    e.revoke_all(source);
                }
                e.grant(key, source, &mut c)
            } else {
                if !allow {
                    e.release(source, &mut c);
                }
                Ok(())
            };
            source.controllers.insert(controller, c);
            result
        })
    }

    pub fn receive(&self, controller: Uuid, flow: Uuid, data: &str) -> Result<()> {
        let key = self.0.key;
        let mut executor = self.0.desktop.0.lock().unwrap();
        let command = {
            let source = executor
                .sources
                .get_mut(&key)
                .ok_or_else(|| anyhow!("input_source_retired"))?;
            let Some(c) = source
                .controllers
                .get_mut(&controller)
                .filter(|c| c.flow == flow)
            else {
                return Ok(());
            };
            // Relay garbage has no authority and must not revoke a legitimate grant.
            let Ok(plain) = c.cipher.open(data, flow) else {
                return Ok(());
            };
            let Ok(command) = serde_json::from_slice::<Command>(&plain) else {
                return Ok(());
            };
            command
        };
        let response = match &command {
            Command::Request { intent, .. } | Command::Resume { intent } => Some((controller, Some(*intent))),
            Command::Sync => Some((controller, None)),
            _ => None,
        };
        executor.with_source(key, response, |e, source| {
            let mut c = source.controllers.remove(&controller).unwrap();
            let result = e.command(key, source, controller, &mut c, command);
            source.controllers.insert(controller, c);
            result
        })
    }
}

fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else {
        std::env::consts::OS
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Bounds {
    left: i32,
    top: i32,
    width: i32,
    height: i32,
}
enum TargetState {
    Ready(Bounds),
    Suspended,
    Lost,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Held {
    #[cfg(target_os = "windows")]
    Unicode(u16),
    Key(u16),
    Button(u8),
}
#[derive(Clone, Debug, PartialEq)]
enum Action {
    Move(f64, f64),
    Relative(i32, i32),
    Held(Held, bool),
    Wheel(i32),
    Text(String),
}
trait Sink: Send {
    /// Called only by the source page enabling control, never by remote requests.
    fn authorize(&mut self) -> Result<()> {
        Ok(())
    }
    fn observe(&mut self, target: &Target) -> TargetState;
    fn apply(&mut self, bounds: Bounds, action: &Action) -> Result<()>;
}

#[derive(Clone, Default)]
enum Endpoint {
    #[default]
    System,
    #[cfg(all(feature = "capture", target_os = "linux"))]
    Portal(linux::Endpoint),
}
impl Endpoint {
    fn authorize(&self, sink: &mut dyn Sink) -> Result<()> {
        match self {
            Self::System => sink.authorize(),
            #[cfg(all(feature = "capture", target_os = "linux"))]
            Self::Portal(endpoint) => match endpoint.observe() {
                TargetState::Ready(_) => Ok(()),
                _ => bail!("input_source_unavailable"),
            },
        }
    }
    fn observe(&self, sink: &mut dyn Sink, target: &Target) -> TargetState {
        match self {
            Self::System => sink.observe(target),
            #[cfg(all(feature = "capture", target_os = "linux"))]
            Self::Portal(endpoint) => endpoint.observe(),
        }
    }
    fn apply(&self, sink: &mut dyn Sink, bounds: Bounds, action: &Action) -> Result<()> {
        let result = match self {
            Self::System => sink.apply(bounds, action),
            #[cfg(all(feature = "capture", target_os = "linux"))]
            Self::Portal(endpoint) => endpoint.apply(bounds, action),
        };
        if let Err(error) = &result {
            log::warn!(target: "piik.input", "Input execution failed: {error:#}");
        }
        result
    }
    fn has_text(&self) -> bool {
        match self {
            Self::System => cfg!(any(target_os = "windows", target_os = "macos")),
            #[cfg(all(feature = "capture", target_os = "linux"))]
            Self::Portal(endpoint) => endpoint.has_text(),
        }
    }
}
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
struct Unsupported;
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
impl Sink for Unsupported {
    fn authorize(&mut self) -> Result<()> {
        bail!("input_permission_required")
    }
    fn observe(&mut self, _: &Target) -> TargetState {
        TargetState::Lost
    }
    fn apply(&mut self, _: Bounds, _: &Action) -> Result<()> {
        bail!("input_platform_unavailable")
    }
}

type GamepadProbe = Arc<dyn Fn() -> Result<gamepad::Backend> + Send + Sync>;

struct Executor {
    sink: Box<dyn Sink>,
    sources: BTreeMap<Uuid, SourceState>,
    owner: Option<Uuid>,
    /// Only failed releases survive their grant; never replay presses or motion.
    releases: BTreeMap<Held, Endpoint>,
    tick_wake: Arc<Notify>,
    gamepad: Option<gamepad::Backend>,
    gamepad_probe: Option<GamepadProbe>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Availability {
    Active,
    Paused,
    Retired,
}

// Only the decision survives. The registered route, keys, grant and devices do not.
struct Reroute {
    intent: Uuid,
    previous_flow: Uuid,
    until: tokio::time::Instant,
}

struct SourceState {
    video: Uuid,
    publication: Uuid,
    target: Target,
    endpoint: Endpoint,
    permission: Option<AbortHandle>,
    mode: Mode,
    password: [u8; 32],
    password_retry: Option<Instant>,
    simultaneous: bool,
    availability: Availability,
    controllers: BTreeMap<Uuid, Controller>,
    reroutes: BTreeMap<Uuid, Reroute>,
    replies: mpsc::Sender<Reply>,
    view: watch::Sender<SourceView>,
}
impl SourceState {
    fn cancel_resume(&mut self, controller: Uuid, intent: Uuid) -> bool {
        if self.reroutes.get(&controller).is_some_and(|r| r.intent == intent) {
            self.reroutes.remove(&controller);
            return true;
        }
        false
    }

    fn cancel_permission(&mut self) {
        if let Some(request) = self.permission.take() {
            request.abort();
        }
    }
}

fn policy_password(mode: Mode, password: &str) -> Result<[u8; 32]> {
    ensure!(
        (mode == Mode::Password) == !password.is_empty(),
        "invalid_input_policy"
    );
    if mode == Mode::Password {
        let request = Command::Request { intent: Uuid::nil(), password: Some(password.to_owned()) };
        ensure!(
            serde_json::to_vec(&request)?.len() <= piik_core::input::INPUT_COMMAND_BYTES,
            "invalid_input_policy"
        );
    }
    Ok(Sha256::digest(password.as_bytes()).into())
}
struct Controller {
    flow: Uuid,
    secret: [u8; 32],
    cipher: Cipher,
    intent: Option<Uuid>,
    grant: Option<String>,
    held: BTreeSet<Held>,
    suspended: bool,
    failed: bool,
    reason: Option<&'static str>,
    // Latest reply snapshot; its intent can name a retired request, never consent.
    last: Option<RemoteState>,
    reply_pending: bool,
    pad: Option<gamepad::Pad>,
    pad_failed: bool,
}

impl Controller {
    fn fail_pad(&mut self) {
        self.pad.take();
        self.pad_failed = true;
        self.reason = Some("gamepad");
    }

    fn reset_pad(&mut self) {
        if self.pad.as_ref().is_some_and(|pad| pad.reset().is_err()) {
            self.fail_pad();
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteState {
    state: &'static str,
    mode: Mode,
    platform: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    intent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    grant: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
    capabilities: Vec<&'static str>,
    input_failed: bool,
}

impl Executor {
    #[cfg(any(test, target_os = "macos"))]
    fn stop_available(&self) -> bool {
        self.owner.is_some() || self.sources.values().any(|s| {
            s.availability != Availability::Retired
                && (!s.reroutes.is_empty() || matches!(s.mode, Mode::Room | Mode::Password)
                    || s.controllers.values().any(|c| c.intent.is_some()))
        })
    }

    fn set_policy(
        &mut self,
        source: &mut SourceState,
        mode: Mode,
        password: [u8; 32],
    ) -> Result<()> {
        ensure!(
            source.availability == Availability::Active || mode == Mode::Off,
            "input_source_unavailable"
        );
        if mode.authorize_on_enable() {
            source.endpoint.authorize(self.sink.as_mut())?;
        }
        self.revoke_all(source);
        source.mode = mode;
        source.password = password;
        Ok(())
    }

    fn set_simultaneous(&mut self, source: &mut SourceState, enabled: bool) {
        if source.simultaneous != enabled {
            self.revoke_all(source);
            source.simultaneous = enabled;
        }
    }

    fn revoke(&mut self) {
        let ids: Vec<_> = self.sources.keys().copied().collect();
        for id in ids {
            let _ = self.with_source(id, None, |e, source| {
                source.cancel_permission();
                e.revoke_all(source);
                // Local stop requires fresh consent, including automatic modes.
                if source.mode != Mode::Off {
                    source.mode = Mode::Ask;
                    source.password = [0; 32];
                }
                Ok(())
            });
        }
    }
    fn with_source(
        &mut self,
        key: Uuid,
        response: Option<(Uuid, Option<Uuid>)>,
        action: impl FnOnce(&mut Self, &mut SourceState) -> Result<()>,
    ) -> Result<()> {
        let mut source = self
            .sources
            .remove(&key)
            .ok_or_else(|| anyhow!("input_source_retired"))?;
        source.reroutes.retain(|_, r| tokio::time::Instant::now() < r.until);
        let result = action(self, &mut source);
        self.emit(&mut source, response);
        if self.owner == Some(key) && !source.controllers.values().any(|c| c.grant.is_some()) {
            self.owner = None;
        }
        self.sources.insert(key, source);
        result
    }

    fn close(&mut self, key: Uuid) {
        if self.retire_source(key).is_some() {
            self.tick_wake.notify_one();
        }
    }

    fn retire_source(&mut self, key: Uuid) -> Option<SourceState> {
        let mut source = self.sources.remove(&key)?;
        self.retire_capture(key, &mut source);
        self.emit(&mut source, None);
        Some(source)
    }

    fn retire_capture(&mut self, key: Uuid, source: &mut SourceState) {
        if source.availability != Availability::Retired {
            log::info!(target: "piik.input", "Input source retired publication={} video={}", source.publication, source.video);
        }
        source.cancel_permission();
        source.availability = Availability::Retired;
        self.revoke_all(source);
        source.endpoint = Endpoint::default();
        if self.owner == Some(key) {
            self.owner = None;
        }
    }

    fn retry_releases(&mut self) {
        let sink = self.sink.as_mut();
        self.releases.retain(|held, endpoint| {
            endpoint
                .apply(sink, Bounds::default(), &Action::Held(*held, false))
                .is_err()
        });
    }

    fn release_holds(&mut self, source: &SourceState, c: &mut Controller) {
        for held in std::mem::take(&mut c.held) {
            if !source
                .controllers
                .values()
                .any(|other| other.held.contains(&held))
                && source
                    .endpoint
                    .apply(
                        self.sink.as_mut(),
                        Bounds::default(),
                        &Action::Held(held, false),
                    )
                    .is_err()
            {
                self.releases.insert(held, source.endpoint.clone());
            }
        }
    }
    fn release(&mut self, source: &SourceState, c: &mut Controller) {
        if c.intent.is_some() {
            let outcome = if c.grant.is_some() { "control ended" } else { "request ended" };
            log::info!(target: "piik.input", "Input {outcome} publication={} video={} flow={}", source.publication, source.video, c.flow);
        }
        self.release_holds(source, c);
        c.pad.take();
        c.pad_failed = false;
        c.intent = None;
        c.grant = None;
        c.suspended = false;
        c.failed = false;
        c.reason = None;
    }
    fn revoke_all(&mut self, source: &mut SourceState) {
        source.reroutes.clear();
        let ids: Vec<_> = source.controllers.keys().copied().collect();
        for id in ids {
            let mut c = source.controllers.remove(&id).unwrap();
            self.release(source, &mut c);
            source.controllers.insert(id, c);
        }
    }

    fn suspend(&mut self, source: &SourceState, c: &mut Controller) {
        self.release_holds(source, c);
        if !c.suspended {
            c.reset_pad();
        }
        c.suspended = true;
    }

    fn suspend_all(&mut self, source: &mut SourceState) {
        let ids: Vec<_> = source.controllers.keys().copied().collect();
        for id in ids {
            let mut c = source.controllers.remove(&id).unwrap();
            if c.grant.is_some() {
                self.suspend(source, &mut c);
            }
            source.controllers.insert(id, c);
        }
    }

    fn observe(&mut self, key: Uuid, source: &mut SourceState) {
        match source.endpoint.observe(self.sink.as_mut(), &source.target) {
            TargetState::Ready(_) => {
                for c in source.controllers.values_mut() {
                    c.suspended = false;
                }
            }
            TargetState::Suspended => self.suspend_all(source),
            TargetState::Lost => self.retire_capture(key, source),
        }
    }

    fn grant(&mut self, key: Uuid, source: &mut SourceState, c: &mut Controller) -> Result<()> {
        ensure!(
            source.availability == Availability::Active && source.mode != Mode::Off,
            "input_source_unavailable"
        );
        if self.owner.is_some_and(|owner| owner != key)
            || (!source.simultaneous
                && source
                    .controllers
                    .values()
                    .any(|other| other.grant.is_some()))
        {
            c.reason = Some("busy");
            c.intent = None;
            bail!("input_busy");
        }
        let mut token = [0; 32];
        getrandom::fill(&mut token).map_err(|_| anyhow!("input_random_unavailable"))?;
        c.grant = Some(token.iter().map(|byte| format!("{byte:02x}")).collect());
        c.reason = None;
        // A different share taking the desktop ends any prior handover.
        if self.owner != Some(key) {
            let waiting: Vec<_> = self.sources.iter()
                .filter(|(_, s)| !s.reroutes.is_empty())
                .map(|(id, _)| *id)
                .collect();
            for id in waiting {
                let _ = self.with_source(id, None, |_, s| {
                    s.reroutes.clear();
                    Ok(())
                });
            }
        }
        if !source.simultaneous {
            source.reroutes.clear();
        }
        self.owner = Some(key);
        #[cfg(target_os = "macos")]
        self.tick_wake.notify_one();
        match source.endpoint.observe(self.sink.as_mut(), &source.target) {
            TargetState::Ready(_) => c.suspended = false,
            TargetState::Suspended => {
                c.suspended = true;
                self.suspend_all(source);
            }
            TargetState::Lost => {
                self.release(source, c);
                self.retire_capture(key, source);
            }
        }
        Ok(())
    }

    fn command(
        &mut self,
        key: Uuid,
        source: &mut SourceState,
        controller: Uuid,
        c: &mut Controller,
        command: Command,
    ) -> Result<()> {
        match command {
            Command::Sync => {}
            Command::Resume { intent } => {
                if c.intent.is_none() && source.reroutes.get(&controller).is_some_and(|r| {
                    r.intent == intent && r.previous_flow != c.flow && tokio::time::Instant::now() < r.until
                }) {
                    source.reroutes.remove(&controller);
                    c.intent = Some(intent);
                    if let Err(error) = self.grant(key, source, c) {
                        c.intent = None;
                        return Err(error);
                    }
                }
            }
            Command::Release { intent } => {
                source.cancel_resume(controller, intent);
                if c.intent == Some(intent) {
                    self.release(source, c);
                }
            }
            Command::Request { intent, password } => {
                if source.availability != Availability::Active || source.mode == Mode::Off {
                    return Ok(());
                }
                if c.intent == Some(intent) {
                    return Ok(());
                }
                source.reroutes.remove(&controller);
                self.release(source, c);
                c.intent = Some(intent);
                match source.mode {
                    Mode::Ask => {}
                    Mode::Room => self.grant(key, source, c)?,
                    Mode::Password => {
                        let now = Instant::now();
                        let digest: [u8; 32] =
                            Sha256::digest(password.as_deref().unwrap_or("").as_bytes()).into();
                        c.reason = if source.password_retry.is_some_and(|deadline| now < deadline) {
                            Some("retry")
                        } else {
                            source.password_retry = Some(now + Duration::from_secs(1));
                            (!bool::from(digest.ct_eq(&source.password))).then_some("password")
                        };
                        if c.reason.is_some() {
                            c.intent = None;
                        } else {
                            self.grant(key, source, c)?;
                        }
                    }
                    Mode::Off => {}
                }
            }
            Command::Input { grant, event } => {
                if c.grant.as_deref() != Some(&grant) || source.availability != Availability::Active
                {
                    return Ok(());
                }
                self.retry_releases();
                match &event {
                    InputEvent::Gamepad { gamepad } if !gamepad.valid() => return Ok(()),
                    InputEvent::GamepadStop => {
                        c.pad.take();
                        return Ok(());
                    }
                    InputEvent::GamepadReset => {
                        c.reset_pad();
                        return Ok(());
                    }
                    _ => {}
                }
                if matches!(event, InputEvent::Reset) {
                    self.release_holds(source, c);
                    c.reset_pad();
                    return Ok(());
                }
                let bounds = match source.endpoint.observe(self.sink.as_mut(), &source.target) {
                    TargetState::Ready(bounds) => {
                        c.suspended = false;
                        bounds
                    }
                    TargetState::Suspended => {
                        // receive temporarily removes this controller from the source.
                        self.suspend(source, c);
                        self.suspend_all(source);
                        return Ok(());
                    }
                    TargetState::Lost => {
                        self.release(source, c);
                        self.retire_capture(key, source);
                        return Ok(());
                    }
                };
                if let InputEvent::Gamepad { gamepad } = event {
                    if c.pad_failed || !self.releases.is_empty() {
                        return Ok(());
                    }
                    let result = (|| {
                        if c.pad.is_none() {
                            let backend = self
                                .gamepad
                                .as_ref()
                                .ok_or_else(|| anyhow!("gamepad_unavailable"))?;
                            c.pad = Some(backend.open()?);
                        }
                        c.pad.as_ref().unwrap().update(gamepad)
                    })();
                    if let Err(error) = result {
                        log::warn!(target: "piik.input", "Gamepad unavailable: {error:#}");
                        c.fail_pad();
                    }
                    return Ok(());
                }
                let key_down = matches!(&event, InputEvent::Key { down: true, .. });
                let Some(action) = event.action() else {
                    if key_down {
                        c.failed = true;
                    }
                    return Ok(());
                };
                let releasing = matches!(action, Action::Held(_, false));
                if !releasing && !self.releases.is_empty() {
                    c.failed = true;
                    return Ok(());
                }
                let result = match &action {
                    Action::Held(held, down) => {
                        if *down {
                            let shared = source
                                .controllers
                                .values()
                                .any(|other| other.held.contains(held));
                            let result = if c.held.contains(held) || !shared {
                                source.endpoint.apply(self.sink.as_mut(), bounds, &action)
                            } else {
                                Ok(())
                            };
                            if result.is_ok() {
                                c.held.insert(*held);
                            }
                            result
                        } else if c.held.remove(held)
                            && !source
                                .controllers
                                .values()
                                .any(|other| other.held.contains(held))
                        {
                            let result = source.endpoint.apply(self.sink.as_mut(), bounds, &action);
                            if result.is_err() {
                                self.releases.insert(*held, source.endpoint.clone());
                            }
                            result
                        } else {
                            Ok(())
                        }
                    }
                    Action::Text(_) => {
                        if source
                            .controllers
                            .values()
                            .any(|other| other.grant.is_some())
                        {
                            return Ok(());
                        }
                        self.release_holds(source, c);
                        if self.releases.is_empty() {
                            let result = source.endpoint.apply(self.sink.as_mut(), bounds, &action);
                            #[cfg(target_os = "windows")]
                            if let Some(pending) = result.as_ref().err().and_then(|error| {
                                error.downcast_ref::<windows::PendingUnicodeRelease>()
                            }) {
                                self.releases
                                    .insert(Held::Unicode(pending.0), source.endpoint.clone());
                            }
                            result
                        } else {
                            Err(anyhow!("input_cleanup_pending"))
                        }
                    }
                    _ => source.endpoint.apply(self.sink.as_mut(), bounds, &action),
                };
                // A rejected operation is not permission revocation and is never replayed.
                c.failed = result.is_err();
            }
        }
        Ok(())
    }

    fn emit(&mut self, source: &mut SourceState, response: Option<(Uuid, Option<Uuid>)>) {
        let count = source
            .controllers
            .values()
            .filter(|c| c.grant.is_some())
            .count();
        // Capability is independent of consent and pause. Retirement keeps the
        // route for replacement but no longer advertises a controllable source.
        let supported = source.availability != Availability::Retired;
        let ids: Vec<_> = source.controllers.keys().copied().collect();
        for id in ids {
            let mut c = source.controllers.remove(&id).unwrap();
            let mut capabilities = Vec::new();
            if supported {
                capabilities.push("remoteControl");
                if source.reroutes.get(&id).is_some_and(|r| r.previous_flow != c.flow) {
                    capabilities.push("route-resume");
                }
            }
            if count <= 1 && source.endpoint.has_text() {
                capabilities.push("text");
            }
            if self.gamepad.is_some() && !c.pad_failed {
                capabilities.push("gamepad");
            }
            let response = response.filter(|(controller, _)| *controller == id);
            let state = RemoteState {
                state: if source.availability != Availability::Active || source.mode == Mode::Off {
                    "unavailable"
                } else if c.grant.is_some() {
                    if c.suspended {
                        "suspended"
                    } else {
                        "active"
                    }
                } else if c.intent.is_some() {
                    "pending"
                } else {
                    "ready"
                },
                mode: if supported { source.mode } else { Mode::Off },
                platform: platform(),
                intent: c
                    .intent
                    .or(response.and_then(|(_, intent)| intent))
                    .map(|id| id.simple().to_string())
                    .or_else(|| c.last.as_ref().and_then(|last| last.intent.clone())),
                grant: c.grant.clone(),
                reason: c.reason,
                capabilities,
                input_failed: c.failed || (c.grant.is_some() && !self.releases.is_empty()),
            };
            if c.last.as_ref().is_none_or(|last| {
                last.state != state.state || last.mode != state.mode || last.reason != state.reason
                    || last.input_failed != state.input_failed || last.intent != state.intent
            }) {
                log::info!(target: "piik.input",
                    "Input state={} mode={:?} reason={} input_failed={} requestId={} publication={} video={} flow={} controller={id}",
                    state.state, state.mode, state.reason.unwrap_or("none"), state.input_failed,
                    state.intent.as_deref().unwrap_or("none"), source.publication, source.video, c.flow);
            }
            if response.is_some() || c.reply_pending || c.last.as_ref() != Some(&state) {
                let reply = serde_json::to_vec(&state)
                    .map_err(anyhow::Error::from)
                    .and_then(|bytes| c.cipher.seal(&bytes, c.flow));
                c.reply_pending = false;
                let sent = reply.is_ok_and(|data| {
                    let result = source.replies.try_send(Reply {
                        publication: source.publication,
                        controller: id,
                        flow: c.flow,
                        data,
                    });
                    c.reply_pending = matches!(result, Err(mpsc::error::TrySendError::Full(_)));
                    result.is_ok()
                });
                // Remember the intent even when capacity delays its terminal reply.
                c.last = Some(state);
                if !sent {
                    self.release(source, &mut c);
                }
            }
            source.controllers.insert(id, c);
        }
        let view = SourceView {
            mode: source.mode,
            platform: platform(),
            gamepad: cfg!(target_os = "windows").then_some(self.gamepad.is_some()),
            simultaneous: source.simultaneous,
            can_set_stop_shortcut: source.view.borrow().can_set_stop_shortcut,
            ask_before_permission: ASK_BEFORE_PERMISSION,
            stop_shortcut: source.view.borrow().stop_shortcut,
            stop_shortcut_label: source.view.borrow().stop_shortcut_label.clone(),
            requests: source
                .controllers
                .iter()
                .filter_map(|(id, c)| {
                    c.intent.map(|intent| RequestView {
                        id: intent.simple().to_string(),
                        peer_id: *id,
                        reason: None,
                        state: if c.grant.is_none() {
                            "pending"
                        } else if c.suspended {
                            "suspended"
                        } else {
                            "active"
                        },
                    })
                })
                .chain(source.reroutes.iter().map(|(id, r)| RequestView {
                    id: r.intent.simple().to_string(),
                    peer_id: *id,
                    state: "suspended",
                    reason: Some("route"),
                }))
                .collect(),
        };
        source.view.send_if_modified(|current| {
            if *current == view {
                false
            } else {
                *current = view;
                true
            }
        });
    }
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Command {
    Sync,
    Request {
        #[serde(serialize_with = "uuid::serde::simple::serialize")]
        intent: Uuid,
        password: Option<String>,
    },
    Resume {
        intent: Uuid,
    },
    Release {
        intent: Uuid,
    },
    #[serde(untagged)]
    Input {
        grant: String,
        #[serde(flatten)]
        event: InputEvent,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum InputEvent {
    Move {
        x: f64,
        y: f64,
    },
    Relative {
        dx: i32,
        dy: i32,
    },
    Key {
        code: String,
        down: bool,
    },
    Button {
        button: u8,
        down: bool,
    },
    Wheel {
        delta: i32,
    },
    Text {
        text: String,
    },
    Reset,
    Gamepad {
        gamepad: gamepad::Report,
    },
    #[serde(rename = "gamepad-reset")]
    GamepadReset,
    #[serde(rename = "gamepad-stop")]
    GamepadStop,
}
impl InputEvent {
    fn action(self) -> Option<Action> {
        match self {
            Self::Move { x, y }
                if x.is_finite()
                    && y.is_finite()
                    && (0.0..=1.0).contains(&x)
                    && (0.0..=1.0).contains(&y) =>
            {
                Some(Action::Move(x, y))
            }
            Self::Relative { dx, dy }
                if (-32767..=32767).contains(&dx) && (-32767..=32767).contains(&dy) =>
            {
                Some(Action::Relative(dx, dy))
            }
            Self::Key { code, down } => {
                keyboard::scan(&code).map(|scan| Action::Held(Held::Key(scan), down))
            }
            Self::Button { button, down } if button <= 4 => {
                Some(Action::Held(Held::Button(button), down))
            }
            Self::Wheel { delta } if (-1200..=1200).contains(&delta) => Some(Action::Wheel(delta)),
            Self::Text { text } if text.len() <= piik_core::input::INPUT_TEXT_BYTES && !text.contains('\0') => {
                Some(Action::Text(text))
            }
            _ => None,
        }
    }
}

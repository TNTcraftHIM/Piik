//! Last observations on existing media leases while a writer reconnects or is busy.
//! The original socket and grant must still be valid at delivery.
use super::{Binding, Channel, Command, Event, FlowState, RemoteRoom, RequestContext};
use crate::{identity::Identity, transport::TransportBook};
use std::collections::VecDeque;
use uuid::Uuid;

#[derive(Clone, Copy)]
enum State {
    Data(bool),
    Flow(Uuid, FlowState),
}

impl State {
    // A bandwidth recovery cannot clear a video failure. Keep both facts.
    fn replaces(self, previous: Self) -> bool {
        let bandwidth = |state| matches!(state, FlowState::Limited | FlowState::Clear);
        match (self, previous) {
            (Self::Data(_), Self::Data(_)) => true,
            (Self::Flow(id, state), Self::Flow(old, prior)) =>
                id == old && bandwidth(state) == bandwidth(prior),
            _ => false,
        }
    }
}

#[derive(Clone)]
struct Report {
    session: Uuid,
    pair: Uuid,
    connection: Uuid,
    other: Uuid,
    state: State,
}

impl Report {
    fn peer(&self, identity: &Identity, transports: &TransportBook) -> Option<Uuid> {
        let peer = transports.peer(self.session, self.pair)?;
        (identity.session_for_connection(self.connection) == Some(self.session)
            && identity.session_for_connection(self.other) == Some(peer)).then_some(peer)
    }
}

// A new binding cannot inherit the old writer's unsent observations.
#[derive(Clone)]
pub(super) struct Pending {
    binding: Uuid,
    reports: VecDeque<Report>,
}

impl Channel {
    pub(super) fn prune_media_reports(&mut self) {
        self.deferred_media.retain(|room, pending| {
            if self.remote.get(room).and_then(RemoteRoom::binding).map(Binding::id) != Some(pending.binding) {
                return false;
            }
            pending.reports.retain(|r| {
                r.peer(&self.identity, &self.transports).is_some() && match r.state {
                    State::Data(_) => self.transports.serves_room(r.pair, room),
                    State::Flow(id, _) => self.transports.flow(r.pair, id).is_some(),
                }
            });
            !pending.reports.is_empty()
        });
    }

    // Only unsolicited state belongs here. An explicit operation always has a caller.
    pub(crate) fn defer_media_report(&mut self, room: &str, context: &RequestContext, command: &Command) -> bool {
        if context.request_id.is_some() { return false; }
        let (pair, state) = match *command {
            Command::FlowState { pair_id, flow_id, state } => (pair_id, State::Flow(flow_id, state)),
            Command::RoomDataState { pair_id, ready, .. } => (pair_id, State::Data(ready)),
            _ => return false,
        };
        let Some((binding, _)) = self.remote.get(room).and_then(RemoteRoom::projected_binding) else { return false };
        if binding.read_policy_current() && binding.accepts_request()
            && self.room_online(room) && !self.deferred_media.contains_key(room)
        {
            return false;
        }
        let session = context.session_id;
        let Some(peer) = self.peer(session, pair) else { return false };
        let Some(other) = self.identity.sessions.get(&peer).and_then(|s| s.connection) else { return false };
        let pending = self.deferred_media.entry(room.to_owned()).or_insert_with(|| Pending {
            binding: binding.id(), reports: VecDeque::new(),
        });
        // Both ends influence the same lease. Preserve arrival order even
        // for notifications received within the same millisecond.
        pending.reports.retain(|r| r.session != session || r.pair != pair || !state.replaces(r.state));
        pending.reports.push_back(Report { session, pair, connection: context.connection, other, state });
        true
    }

    // Sync confirms the readers. Writer replies free further slots without
    // bypassing admission or dropping reports that did not fit the first batch.
    pub(crate) fn replay_media_reports(&mut self, room: &str, now: u64) -> Vec<(Uuid, Event)> {
        let mut events = Vec::new();
        if !self.deferred_media.contains_key(room) { return events; }
        let Some(binding) = self.remote.get(room).and_then(RemoteRoom::binding) else { return events };
        if !binding.read_policy_current() || !binding.accepts_request() || !self.room_online(room) {
            return events;
        }
        let mut pending = self.deferred_media.remove(room).unwrap();
        if pending.binding != binding.id() { return events; }
        let scope = self.remote[room].pair_sessions(self.service_transit, None);
        while let Some(report) = pending.reports.pop_front() {
            let Some(peer) = report.peer(&self.identity, &self.transports) else { continue };
            let session_id = report.session;
            if !scope.contains(&session_id) || !scope.contains(&peer) { continue; }
            let pair_id = report.pair;
            let command = match report.state {
                State::Data(ready) => Command::RoomDataState { room_id: room.into(), pair_id, ready },
                State::Flow(flow_id, state) => Command::FlowState { flow_id, pair_id, state },
            };
            if !self.current_report(session_id, &command)
                || self.command_room(session_id, &command).as_deref() != Some(room)
            {
                continue;
            }
            let context = RequestContext { session_id, connection: report.connection, request_id: None, now };
            match self.forward_room(room, context, command) {
                Ok(event) => events.push(event),
                Err("room_busy") => {
                    pending.reports.push_front(report);
                    self.deferred_media.insert(room.to_owned(), pending);
                    break;
                }
                Err(_) => continue,
            }
        }
        events
    }
}

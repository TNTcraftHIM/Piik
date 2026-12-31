use crate::wire::{Command, FlowState};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

/// The candidate policy requires six seconds of continuously covered limitation
/// before opening a route comparison. The loaded comparison decides the move.
const LIMITED_RUN_MS: u64 = 6_000;

/// What a sending runtime vouches for one selected screen copy: through the whole of
/// `from` to `to`, in milliseconds on its own clock, the network held the copy below its
/// source, or through the whole of it did not.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Window {
    pub from: u64,
    pub to: u64,
    pub limited: bool,
}

/// Which screen copies of one sending runtime the network holds below their source.
/// A copy is reported once limited windows that leave no gap cover the run, and withdrawn
/// at its first clear window.
#[derive(Default)]
pub struct LimitedCopies {
    /// The time each copy's unbroken limited windows cover.
    runs: BTreeMap<(Uuid, Uuid), (u64, u64)>,
    reported: BTreeSet<(Uuid, Uuid)>,
}

impl LimitedCopies {
    /// The last reported state, for a current copy after signaling resumes.
    pub fn reported(&self, pair: Uuid, flow: Uuid) -> bool {
        self.reported.contains(&(pair, flow))
    }

    /// A paused copy no longer owns a run or a report, even between sampling ticks.
    pub fn forget(&mut self, pair: Uuid, flow: Uuid) {
        self.runs.remove(&(pair, flow));
        self.reported.remove(&(pair, flow));
    }

    /// `copies` names every selected screen copy this runtime sends now by pair and flow, with
    /// the window its sender vouches for, or `None` where it can vouch for none. Only covered
    /// time counts: a limited window continues a run where it begins no later than the run
    /// ends, and begins another otherwise. An untold copy breaks a run and keeps a report.
    pub fn observe(&mut self, copies: &BTreeMap<(Uuid, Uuid), Option<Window>>) -> Vec<Command> {
        self.runs.retain(|key, _| copies.get(key).is_some_and(|window| window.is_some_and(|window| window.limited)));
        self.reported.retain(|key| copies.contains_key(key));
        let mut commands = Vec::new();
        for (&key, window) in copies {
            let Some(window) = window else { continue };
            let state = if window.limited {
                let run = self.runs.entry(key).or_insert((window.from, window.to));
                *run = if window.from > run.1 { (window.from, window.to) } else { (run.0, run.1.max(window.to)) };
                (run.1.saturating_sub(run.0) >= LIMITED_RUN_MS && self.reported.insert(key)).then_some(FlowState::Limited)
            } else {
                self.reported.remove(&key).then_some(FlowState::Clear)
            };
            if let Some(state) = state {
                commands.push(Command::FlowState { pair_id: key.0, flow_id: key.1, state });
            }
        }
        commands
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn states(commands: Vec<Command>) -> Vec<(Uuid, FlowState)> {
        commands
            .into_iter()
            .map(|command| match command {
                Command::FlowState { flow_id, state, .. } => (flow_id, state),
                _ => unreachable!(),
            })
            .collect()
    }

    fn window(from: u64, to: u64, limited: bool) -> Option<Window> {
        Some(Window { from, to, limited })
    }

    #[test]
    fn a_copy_is_reported_once_unbroken_limited_windows_cover_the_run_and_withdrawn_when_clear() {
        let [pair, held, brief] = [1, 2, 3].map(Uuid::from_u128);
        let both = |held_window, brief_window| BTreeMap::from([((pair, held), held_window), ((pair, brief), brief_window)]);
        let mut copies = LimitedCopies::default();
        assert!(copies.observe(&both(window(0, 2_000, true), window(0, 2_000, true))).is_empty());
        // A clear or an untold window breaks the run.
        assert!(copies.observe(&both(window(2_000, 4_000, true), None)).is_empty());
        assert!(copies.observe(&both(window(4_000, 5_999, true), window(4_000, 6_000, true))).is_empty());
        assert_eq!(
            states(copies.observe(&both(window(5_999, 6_000, true), window(6_000, 8_000, true)))),
            [(held, FlowState::Limited)]
        );
        // A report is sent once, and an untold window keeps it.
        assert!(copies.observe(&both(None, window(8_000, 10_000, false))).is_empty());
        assert_eq!(
            states(copies.observe(&both(window(10_000, 12_000, false), window(10_000, 12_000, false)))),
            [(held, FlowState::Clear)]
        );
        assert!(copies.observe(&both(window(12_000, 14_000, false), window(12_000, 14_000, false))).is_empty());
    }

    #[test]
    fn time_no_window_covers_is_not_counted() {
        let [pair, flow] = [1, 2].map(Uuid::from_u128);
        let limited = |from, to| BTreeMap::from([((pair, flow), window(from, to, true))]);
        let mut copies = LimitedCopies::default();
        // Two limited seconds a minute apart are two seconds.
        assert!(copies.observe(&limited(0, 1_000)).is_empty());
        assert!(copies.observe(&limited(60_000, 61_000)).is_empty());
        // A reading of one instant covers nothing, however often it is made.
        for at in [62_000, 64_000, 70_000] {
            assert!(copies.observe(&limited(at, at)).is_empty());
        }
        // One window that covers the run is enough.
        assert_eq!(states(copies.observe(&limited(70_000, 76_000))), [(flow, FlowState::Limited)]);
    }

    #[test]
    fn a_retired_copy_takes_its_run_and_its_report_with_it() {
        let [pair, flow] = [1, 2].map(Uuid::from_u128);
        let limited = |from, to| BTreeMap::from([((pair, flow), window(from, to, true))]);
        let mut copies = LimitedCopies::default();
        assert_eq!(states(copies.observe(&limited(0, 6_000))), [(flow, FlowState::Limited)]);
        assert!(copies.observe(&BTreeMap::new()).is_empty());
        // The same identity on a later copy starts again.
        assert!(copies.observe(&limited(7_000, 8_000)).is_empty());
        assert_eq!(states(copies.observe(&limited(8_000, 13_000))), [(flow, FlowState::Limited)]);
    }
}

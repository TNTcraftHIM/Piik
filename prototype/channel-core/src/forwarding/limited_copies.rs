use crate::wire::{Command, FlowState};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

/// Three two-second evidence windows: the run ADR-0005 required of a limited sender
/// before a viewer moved, long enough for the RTC controller's own recovery to show.
const LIMITED_RUN_MS: u64 = 6_000;

/// Which screen copies of one sending runtime the network holds below their source.
/// A copy is reported after an unbroken limited run and withdrawn at its first clear window.
#[derive(Default)]
pub struct LimitedCopies {
    since: BTreeMap<(Uuid, Uuid), u64>,
    reported: BTreeSet<(Uuid, Uuid)>,
}

impl LimitedCopies {
    /// A paused copy no longer owns a run or a report, even between sampling ticks.
    pub fn forget(&mut self, pair: Uuid, flow: Uuid) {
        self.since.remove(&(pair, flow));
        self.reported.remove(&(pair, flow));
    }

    /// `copies` names every selected screen copy this runtime sends now by pair and flow:
    /// whether the network held it below its source in this window, or `None` when the
    /// window could not tell. An untold window breaks a run and keeps a report.
    pub fn observe(&mut self, now: u64, copies: &BTreeMap<(Uuid, Uuid), Option<bool>>) -> Vec<Command> {
        self.since.retain(|key, _| copies.get(key) == Some(&Some(true)));
        self.reported.retain(|key| copies.contains_key(key));
        let mut commands = Vec::new();
        for (&key, &limited) in copies {
            let state = match limited {
                Some(true) => {
                    let since = *self.since.entry(key).or_insert(now);
                    (now.saturating_sub(since) >= LIMITED_RUN_MS && self.reported.insert(key))
                        .then_some(FlowState::Limited)
                }
                Some(false) => self.reported.remove(&key).then_some(FlowState::Clear),
                None => None,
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

    #[test]
    fn a_copy_is_reported_after_an_unbroken_run_and_withdrawn_when_clear() {
        let [pair, held, brief] = [1, 2, 3].map(Uuid::from_u128);
        let window = |held_state, brief_state| BTreeMap::from([((pair, held), held_state), ((pair, brief), brief_state)]);
        let mut copies = LimitedCopies::default();
        assert!(copies.observe(0, &window(Some(true), Some(true))).is_empty());
        // A clear or an untold window breaks the run.
        assert!(copies.observe(2_000, &window(Some(true), None)).is_empty());
        assert!(copies.observe(4_000, &window(Some(true), Some(true))).is_empty());
        assert_eq!(states(copies.observe(6_000, &window(Some(true), Some(true)))), [(held, FlowState::Limited)]);
        // A report is sent once, and an untold window keeps it.
        assert!(copies.observe(8_000, &window(None, Some(false))).is_empty());
        assert_eq!(states(copies.observe(10_000, &window(Some(false), Some(false)))), [(held, FlowState::Clear)]);
        assert!(copies.observe(12_000, &window(Some(false), Some(false))).is_empty());
    }

    #[test]
    fn a_retired_copy_takes_its_run_and_its_report_with_it() {
        let [pair, flow] = [1, 2].map(Uuid::from_u128);
        let limited = BTreeMap::from([((pair, flow), Some(true))]);
        let mut copies = LimitedCopies::default();
        copies.observe(0, &limited);
        assert_eq!(states(copies.observe(6_000, &limited)), [(flow, FlowState::Limited)]);
        assert!(copies.observe(7_000, &BTreeMap::new()).is_empty());
        // The same identity on a later copy starts again.
        assert!(copies.observe(8_000, &limited).is_empty());
        assert_eq!(states(copies.observe(14_000, &limited)), [(flow, FlowState::Limited)]);
    }
}

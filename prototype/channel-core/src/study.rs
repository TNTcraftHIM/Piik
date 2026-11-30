//! Policy switches for the offline placement study (`tests/topology_study.rs`).
//! Compiled only with the `study` feature, which no shipped build enables, and
//! every switch defaults to the shipped rule. Thread-local, so study tests that
//! run in parallel cannot see each other's settings.
use std::cell::{Cell, RefCell};
use std::collections::BTreeSet;
use uuid::Uuid;

thread_local! {
    /// P1 "race an alternative": once a waiting receiver's direct pair to the
    /// source has been pending this many milliseconds, repair may also choose
    /// and admit one alternative trial for it, as after a rejection.
    pub static RACE_DIRECT_AFTER_MS: Cell<Option<u64>> = const { Cell::new(None) };
    /// P2: choose the child a reduction moves by the offered parent's depth
    /// before identifiers. Discovery already uses this order for crossings.
    pub static DEPTH_BEFORE_ID: Cell<bool> = const { Cell::new(false) };
    /// P3 "second trial": a waiting receiver with a confirmed pair into the
    /// tree prefix (so every such member is full) may have a second repair
    /// trial in flight beside its first.
    pub static SECOND_TRIAL: Cell<bool> = const { Cell::new(false) };
    /// P4 "second trial for any waiting receiver": as P3 without the
    /// condition on confirmed pairs into the tree prefix.
    pub static SECOND_TRIAL_ANY: Cell<bool> = const { Cell::new(false) };
    /// Measurement only, written under P3 or P4: the pairs (low, high session
    /// id) the last channel reconcile asked for as second trials.
    pub static SECOND_TRIALS_ASKED: RefCell<BTreeSet<(Uuid, Uuid)>> =
        const { RefCell::new(BTreeSet::new()) };
    /// D1: try one extra picture output on unmet demand.
    pub static D1: Cell<bool> = const { Cell::new(false) };
    /// Measurement only: D1 generations started, proved and failed on this thread.
    pub static D1_TRIALS: Cell<(usize, usize, usize)> = const { Cell::new((0, 0, 0)) };
    /// D1: whether a trial that ends by its own newcomer, with no sibling failing, closes the
    /// sender for the publication. When false the sender is closed to that newcomer alone.
    pub static D1_NEWCOMER_CLOSES: Cell<bool> = const { Cell::new(true) };
}

pub(crate) fn race_direct_after() -> Option<u64> {
    RACE_DIRECT_AFTER_MS.with(Cell::get)
}

pub(crate) fn depth_before_id() -> bool {
    DEPTH_BEFORE_ID.with(Cell::get)
}

pub(crate) fn second_trial() -> bool {
    SECOND_TRIAL.with(Cell::get)
}

pub(crate) fn second_trial_any() -> bool {
    SECOND_TRIAL_ANY.with(Cell::get)
}

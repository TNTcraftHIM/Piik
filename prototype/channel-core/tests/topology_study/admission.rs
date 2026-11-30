//! Admission at one sender under different rules, as a model with no core in
//! it. The tables beside this one ask how the real planner builds a tree; this
//! one asks what a rule can know when the flows a sender carries do not cost
//! the same, which the planner's unit, a downstream connection, cannot say.
//!
//! ASSUMPTIONS, NOT MEASUREMENTS. A sender has one uplink in kbit/s and
//! nothing else limits it. A flow asks for a rate and sends that rate times
//! the activity of its picture's content. When the flows together want more
//! than the uplink, every flow of that sender is limited and none fails. A
//! limitation is seen after `DETECT` seconds of it, and never wrongly: the
//! model's one disturbance is an uplink that halves for a few seconds. Every
//! demand is a different peer, and a sender receives every picture it is asked
//! to forward. Voice is left out: it keeps its own count.
//!
//! The rules:
//! - `Count`: the room's number of children for a picture the sender shares,
//!   and the room's number of peers across the pictures it forwards
//!   (`RelayLimits`, and `screen_limits` in `room.rs`).
//! - `Trial`: `Count`, and on unmet demand one more child for `WINDOW`
//!   seconds, kept unless the sender's flows become limited. A failed trial
//!   closes the sender (ADR-0018, decision 5).
//! - `Rate`: one budget for the sender in kbit/s. A flow costs the rate it
//!   asks. The room's number of the largest picture the sender carries is
//!   granted as today; beyond it a flow is admitted when the sender has
//!   already sent that total unlimited, refused when the total exceeds what
//!   it sent while limited, and tried otherwise, by the same clocked trial.
//!   A limitation that carries less than the sender has already proved is a
//!   disturbance: it ends a trial and teaches nothing.
//! - `ByUseOne`: `Rate`, with a trial that ends on evidence and not on a
//!   clock: the newcomer stays provisional until the sender has sent the
//!   whole asked total unlimited, and leaves when a limitation appears first.
//! - `ByUseMany`: `ByUseOne` without the wait behind an open trial: several
//!   newcomers are provisional together, and a limitation withdraws them
//!   newest first, one each time it is read.
//! - `Fits`: the reference, which knows the uplink and admits what fits.

use super::model::Rng;

/// `RelayLimits::default`.
const ROOM_NUMBER: u32 = 2;
/// The rate the study's publication declares as its ceiling (`Driver::new`).
const PICTURE: u32 = 2_500;
/// A camera or a low layer.
const SMALL: u32 = 500;
/// How long a clocked trial lasts.
const WINDOW: u64 = 10;
/// How long a limitation lasts before anything reads it.
const DETECT: u64 = 3;
/// Content that is not moving sends this share of what it asks.
const QUIET_SHARE: f64 = 0.15;
/// Mean lengths of a quiet and an active stretch of content, in seconds.
const QUIET_MEAN: f64 = 60.0;
const ACTIVE_MEAN: f64 = 15.0;
/// An uplink in trouble carries this share of itself, for this long, and
/// trouble starts about once in this many seconds.
const DIP_SHARE: f64 = 0.5;
const DIP_SECONDS: u64 = 8;
const DIP_EVERY: f64 = 300.0;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Rule {
    Count,
    Trial,
    Rate,
    ByUseOne,
    ByUseMany,
    Fits,
}

#[derive(Clone, Copy)]
pub struct Demand {
    pub arrives: u64,
    pub leaves: u64,
    pub picture: usize,
    /// The sender shares this picture itself; otherwise it forwards it.
    pub own: bool,
    pub asked: u32,
}

#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Outcome {
    pub wanted: usize,
    pub placed: usize,
    pub unlimited: u64,
    /// Flow-seconds an incumbent spent limited while a trial was open.
    pub limited_trial: u64,
    /// Flow-seconds spent limited with no trial open: nothing will end it.
    pub limited_standing: u64,
    pub started: usize,
    pub failed: usize,
    /// Seconds between arrival and placement, over the demands placed at the end.
    pub waited: u64,
}

enum Decision {
    Admit,
    Try,
    Refuse,
}

struct Flow {
    demand: usize,
    placed: u64,
}

struct Sender<'a> {
    rule: Rule,
    uplink: u32,
    demands: &'a [Demand],
    flows: Vec<Flow>,
    /// `Trial`: the number each count has proved, above the room's.
    proved_own: Vec<u32>,
    proved_forward: u32,
    closed: bool,
    /// `Rate`: the most sent through `DETECT` seconds without limitation, and
    /// what was sent when a limitation was last read.
    floor: u32,
    ceiling: Option<u32>,
    /// What was sent in each of the latest seconds without limitation.
    unlimited: std::collections::VecDeque<u32>,
    /// The demands on trial, oldest first, and when each started.
    trials: Vec<(usize, u64)>,
    limited_for: u64,
    last_limited: Option<u64>,
}

impl Sender<'_> {
    fn asked(&self) -> u32 {
        self.flows.iter().map(|f| self.demands[f.demand].asked).sum()
    }

    fn used(&self, demand: &Demand) -> u32 {
        self.flows
            .iter()
            .map(|f| &self.demands[f.demand])
            .filter(|d| d.own == demand.own && (!d.own || d.picture == demand.picture))
            .count() as u32
    }

    fn proved(&mut self, demand: &Demand) -> &mut u32 {
        if demand.own {
            &mut self.proved_own[demand.picture]
        } else {
            &mut self.proved_forward
        }
    }

    /// A sender whose flows are already limited is not tried.
    fn may_try(&self, now: u64) -> bool {
        (self.rule == Rule::ByUseMany || self.trials.is_empty())
            && self.last_limited.is_none_or(|at| now >= at + WINDOW)
    }

    fn decide(&mut self, index: usize, now: u64) -> Decision {
        let demand = self.demands[index];
        let total = self.asked() + demand.asked;
        match self.rule {
            Rule::Fits if total <= self.uplink => Decision::Admit,
            Rule::Fits => Decision::Refuse,
            Rule::Count | Rule::Trial => {
                if self.used(&demand) < *self.proved(&demand) {
                    Decision::Admit
                } else if self.rule == Rule::Trial && !self.closed && self.may_try(now) {
                    Decision::Try
                } else {
                    Decision::Refuse
                }
            }
            Rule::Rate | Rule::ByUseOne | Rule::ByUseMany => {
                let largest = self
                    .flows
                    .iter()
                    .map(|f| self.demands[f.demand].asked)
                    .fold(demand.asked, u32::max);
                if total <= ROOM_NUMBER * largest || total <= self.floor {
                    Decision::Admit
                } else if self.ceiling.is_some_and(|ceiling| total > ceiling) {
                    Decision::Refuse
                } else if self.may_try(now) {
                    Decision::Try
                } else {
                    Decision::Refuse
                }
            }
        }
    }
}

/// `activity[picture][second]` is the share of its asked rate a picture sends,
/// and `dips[second]` says the uplink is in trouble; an empty slice is none.
pub fn run(
    rule: Rule,
    uplink: u32,
    demands: &[Demand],
    activity: &[Vec<f64>],
    dips: &[bool],
    seconds: u64,
) -> Outcome {
    let pictures = demands.iter().map(|d| d.picture).max().map_or(0, |p| p + 1);
    let mut sender = Sender {
        rule,
        uplink,
        demands,
        flows: Vec::new(),
        proved_own: vec![ROOM_NUMBER; pictures],
        proved_forward: ROOM_NUMBER,
        closed: false,
        floor: 0,
        ceiling: None,
        unlimited: Default::default(),
        trials: Vec::new(),
        limited_for: 0,
        last_limited: None,
    };
    let mut waiting: Vec<usize> = Vec::new();
    let mut out = Outcome::default();
    for now in 0..seconds {
        sender.flows.retain(|f| demands[f.demand].leaves > now);
        waiting.retain(|&d| demands[d].leaves > now);
        sender.trials.retain(|&(d, _)| demands[d].leaves > now);
        waiting.extend((0..demands.len()).filter(|&d| demands[d].arrives == now));
        let mut next = 0;
        while next < waiting.len() {
            let index = waiting[next];
            match sender.decide(index, now) {
                Decision::Refuse => {
                    next += 1;
                    continue;
                }
                Decision::Try => {
                    sender.trials.push((index, now));
                    out.started += 1;
                }
                Decision::Admit => {}
            }
            sender.flows.push(Flow { demand: index, placed: now });
            waiting.remove(next);
        }

        let wanted: f64 = sender
            .flows
            .iter()
            .map(|f| &demands[f.demand])
            .map(|d| f64::from(d.asked) * activity[d.picture][now as usize])
            .sum();
        let carried = match dips.get(now as usize) {
            Some(true) => f64::from(uplink) * DIP_SHARE,
            _ => f64::from(uplink),
        };
        let limited = wanted > carried;
        let sent = wanted.min(carried) as u32;
        let count = sender.flows.len() as u64;
        match (limited, sender.trials.len() as u64) {
            (false, _) => out.unlimited += count,
            (true, 0) => out.limited_standing += count,
            (true, tried) => out.limited_trial += count - tried,
        }

        if limited {
            sender.limited_for += 1;
            sender.last_limited = Some(now);
            sender.unlimited.clear();
        } else {
            sender.limited_for = 0;
            // A total counts once it has lasted as long as a limitation takes to show.
            sender.unlimited.push_back(sent);
            if sender.unlimited.len() as u64 > DETECT {
                sender.unlimited.pop_front();
            }
            if sender.unlimited.len() as u64 == DETECT {
                let sustained = sender.unlimited.iter().copied().min().unwrap_or(0);
                sender.floor = sender.floor.max(sustained);
                if sender.ceiling.is_some_and(|ceiling| sustained > ceiling) {
                    sender.ceiling = None;
                }
            }
        }
        if sender.limited_for >= DETECT {
            if matches!(rule, Rule::Rate | Rule::ByUseOne | Rule::ByUseMany) {
                // Less than it has proved it can send is trouble on the uplink, not its size.
                if sent >= sender.floor {
                    sender.ceiling = Some(sent);
                }
            }
            if let Some((index, _)) = sender.trials.pop() {
                // The newest newcomer alone is withdrawn, and its demand stays unmet.
                sender.flows.retain(|f| f.demand != index);
                waiting.push(index);
                out.failed += 1;
                sender.closed = true;
                sender.limited_for = 0;
            }
        }
        if let Some(&(index, started)) = sender.trials.first() {
            let over = match rule {
                Rule::ByUseOne | Rule::ByUseMany => sender.floor >= sender.asked(),
                _ => now + 1 >= started + WINDOW,
            };
            if over {
                // Sending the whole total unlimited proves every newcomer in it.
                sender.trials.clear();
                let demand = demands[index];
                let used = sender.used(&demand);
                let proved = sender.proved(&demand);
                *proved = used.max(*proved);
            }
        }
    }
    out.wanted = demands.iter().filter(|d| d.arrives < seconds && d.leaves >= seconds).count();
    out.placed = sender.flows.len();
    out.waited = sender.flows.iter().map(|f| f.placed - demands[f.demand].arrives).sum();
    out
}

/// Content that is always moving.
pub fn steady(pictures: usize, seconds: u64) -> Vec<Vec<f64>> {
    vec![vec![1.0; seconds as usize]; pictures]
}

/// Content that is mostly still: a two-state chain for each picture.
pub fn bursty(pictures: usize, seconds: u64, seed: u64) -> Vec<Vec<f64>> {
    let mut rng = Rng::new(seed);
    (0..pictures)
        .map(|_| {
            let mut active = false;
            (0..seconds)
                .map(|_| {
                    let mean = if active { ACTIVE_MEAN } else { QUIET_MEAN };
                    if rng.chance(1.0 / mean) {
                        active = !active;
                    }
                    if active { 1.0 } else { QUIET_SHARE }
                })
                .collect()
        })
        .collect()
}

/// An uplink that halves now and then.
pub fn dips(seconds: u64, seed: u64) -> Vec<bool> {
    let mut rng = Rng::new(seed);
    let mut left = 0;
    (0..seconds)
        .map(|_| {
            if left == 0 && rng.chance(1.0 / DIP_EVERY) {
                left = DIP_SECONDS;
            }
            let dipped = left > 0;
            left = left.saturating_sub(1);
            dipped
        })
        .collect()
}

/// `count` demands for one picture, `every` seconds apart from `start`.
pub fn arrivals(start: u64, every: u64, count: u64, leaves: u64, picture: usize, own: bool, asked: u32) -> Vec<Demand> {
    (0..count)
        .map(|n| Demand { arrives: start + n * every, leaves, picture, own, asked })
        .collect()
}

pub const RULES: [Rule; 6] =
    [Rule::Count, Rule::Trial, Rule::Rate, Rule::ByUseOne, Rule::ByUseMany, Rule::Fits];
pub const UPLINKS: [u32; 5] = [3_000, 6_000, 8_000, 13_000, 25_000];
pub const STAY: u64 = u64::MAX;

/// One picture, the sender's own: every flow costs the same.
pub fn one_picture() -> Vec<Demand> {
    arrivals(0, 20, 8, STAY, 0, true, PICTURE)
}

/// The sender shares one picture and forwards another.
pub fn two_pictures() -> Vec<Demand> {
    [arrivals(0, 20, 3, STAY, 0, true, PICTURE), arrivals(60, 20, 3, STAY, 1, false, PICTURE)].concat()
}

/// Four viewers of the sender's picture come and go, then ten small flows of
/// a forwarded picture arrive.
pub fn small_after_large() -> Vec<Demand> {
    [arrivals(0, 20, 4, 150, 0, true, PICTURE), arrivals(160, 5, 10, STAY, 1, false, SMALL)].concat()
}

/// The sender's own picture finds its number, then a forwarded picture arrives.
pub fn another_picture() -> Vec<Demand> {
    [arrivals(0, 20, 5, STAY, 0, true, PICTURE), arrivals(150, 20, 3, STAY, 1, false, PICTURE)].concat()
}

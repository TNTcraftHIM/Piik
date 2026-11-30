//! Admission under different rules, as a model with no core in it. The tables
//! beside this one ask how the real planner builds a tree; this one asks what
//! a rule can know when the flows a sender carries do not cost the same, which
//! the planner's unit, a downstream connection, cannot say.
//!
//! ASSUMPTIONS, NOT MEASUREMENTS. A sender has one uplink in kbit/s and
//! nothing else limits it. A flow asks for a rate and sends that rate times
//! the activity of its picture's content. When the flows together want more
//! than the uplink, every flow of that sender is limited and none fails. A
//! limitation is seen after `DETECT` seconds of it, and never wrongly: the
//! model's one disturbance is an uplink that halves for a few seconds. A
//! sender receives every picture it is asked to forward. Voice is left out:
//! it keeps its own count.
//!
//! The rules:
//! - `Count`: the room's number of children for a picture the sender shares,
//!   and the room's number of peers across the pictures it forwards, where a
//!   peer it already forwards to costs nothing more (`RelayLimits`, and
//!   `screen_limits` in `room.rs`).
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
//! - `RateOverCount`: `Rate`, but what is granted without a trial is what
//!   `Count` grants today.
//! - `RateThenCount`: `Rate`, and a demand that no sender admits or tries is
//!   granted where `Count` grants it today. In a room this prefers a sender
//!   with room and never leaves out anyone today's count would serve.
//! - `ByUseOne`: `Rate`, with a trial that ends on evidence and not on a
//!   clock: the newcomer stays provisional until the sender has sent the
//!   whole asked total unlimited, and leaves when a limitation appears first.
//! - `ByUseMany`: `ByUseOne` without the wait behind an open trial: several
//!   newcomers are provisional together, and a limitation withdraws them
//!   newest first, one each time it is read.
//! - `Fits`: the reference, which knows the uplink and admits what fits.
//!
//! `run` is one sender and a list of demands. `room` is several people, each
//! a sender of what it shares and of what it has received: a demand goes to
//! the nearest reachable sender that admits it, and to a trial only when none
//! does.

use super::model::{Connectivity, Rng};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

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
    RateOverCount,
    RateThenCount,
    ByUseOne,
    ByUseMany,
    Fits,
}

impl Rule {
    fn remembers_rate(self) -> bool {
        !matches!(self, Self::Count | Self::Trial | Self::Fits)
    }
    fn ends_by_use(self) -> bool {
        matches!(self, Self::ByUseOne | Self::ByUseMany)
    }
}

#[derive(Clone, Copy)]
pub struct Demand {
    pub arrives: u64,
    pub leaves: u64,
    pub picture: usize,
    /// The sender shares this picture itself; otherwise it forwards it.
    pub own: bool,
    pub asked: u32,
    pub peer: usize,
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

#[derive(PartialEq)]
enum Decision {
    Admit,
    Try,
    Refuse,
}

struct Flow {
    id: usize,
    demand: Demand,
    placed: u64,
}

/// What one second did at a sender.
struct Second {
    flows: u64,
    tried: u64,
    limited: bool,
    /// The newcomer a limitation withdrew.
    withdrawn: Option<usize>,
}

struct Sender {
    rule: Rule,
    uplink: u32,
    flows: Vec<Flow>,
    /// `Trial`: the number each count has proved, where it is above the room's.
    proved_own: BTreeMap<usize, u32>,
    proved_forward: u32,
    closed: bool,
    /// The rate rules: the most sent through `DETECT` seconds without
    /// limitation, and what was sent when a limitation was last read.
    floor: u32,
    ceiling: Option<u32>,
    /// What was sent in each of the latest seconds without limitation.
    unlimited: VecDeque<u32>,
    /// The flows on trial, oldest first, and when each started.
    trials: Vec<(usize, u64)>,
    limited_for: u64,
    last_limited: Option<u64>,
}

impl Sender {
    fn new(rule: Rule, uplink: u32) -> Self {
        Self {
            rule,
            uplink,
            flows: Vec::new(),
            proved_own: BTreeMap::new(),
            proved_forward: ROOM_NUMBER,
            closed: false,
            floor: 0,
            ceiling: None,
            unlimited: VecDeque::new(),
            trials: Vec::new(),
            limited_for: 0,
            last_limited: None,
        }
    }

    fn asked(&self) -> u32 {
        self.flows.iter().map(|f| f.demand.asked).sum()
    }

    /// What `Count` counts for this demand: the children of a picture the
    /// sender shares, or the peers it forwards anything to.
    fn used(&self, demand: &Demand) -> u32 {
        let flows = self.flows.iter().map(|f| &f.demand);
        if demand.own {
            flows.filter(|d| d.own && d.picture == demand.picture).count() as u32
        } else {
            flows.filter(|d| !d.own).map(|d| d.peer).collect::<BTreeSet<_>>().len() as u32
        }
    }

    fn proved(&self, demand: &Demand) -> u32 {
        if demand.own {
            self.proved_own.get(&demand.picture).copied().unwrap_or(ROOM_NUMBER)
        } else {
            self.proved_forward
        }
    }

    fn within_count(&self, demand: &Demand, limit: u32) -> bool {
        let shared = !demand.own && self.flows.iter().any(|f| !f.demand.own && f.demand.peer == demand.peer);
        shared || self.used(demand) < limit
    }

    /// A sender whose flows are already limited is not tried.
    fn may_try(&self, now: u64) -> bool {
        (self.rule == Rule::ByUseMany || self.trials.is_empty())
            && self.last_limited.is_none_or(|at| now >= at + WINDOW)
    }

    fn decide(&self, demand: &Demand, now: u64) -> Decision {
        let total = self.asked() + demand.asked;
        let tried = |open: bool| if open && self.may_try(now) { Decision::Try } else { Decision::Refuse };
        match self.rule {
            Rule::Fits if total <= self.uplink => Decision::Admit,
            Rule::Fits => Decision::Refuse,
            Rule::Count | Rule::Trial => {
                if self.within_count(demand, self.proved(demand)) {
                    Decision::Admit
                } else {
                    tried(self.rule == Rule::Trial && !self.closed)
                }
            }
            _ => {
                let granted = if self.rule == Rule::RateOverCount {
                    self.within_count(demand, ROOM_NUMBER)
                } else {
                    let largest = self.flows.iter().map(|f| f.demand.asked).fold(demand.asked, u32::max);
                    total <= ROOM_NUMBER * largest
                };
                if granted || total <= self.floor {
                    Decision::Admit
                } else {
                    tried(!self.ceiling.is_some_and(|ceiling| total > ceiling))
                }
            }
        }
    }

    fn place(&mut self, id: usize, demand: Demand, trial: bool, now: u64) {
        self.flows.push(Flow { id, demand, placed: now });
        if trial {
            self.trials.push((id, now));
        }
    }

    fn drop_flow(&mut self, id: usize) {
        self.flows.retain(|f| f.id != id);
        self.trials.retain(|&(trial, _)| trial != id);
    }

    /// Sends for one second and reads what happened.
    fn second(&mut self, now: u64, activity: impl Fn(usize) -> f64, dipped: bool) -> Second {
        let wanted: f64 = self
            .flows
            .iter()
            .map(|f| f64::from(f.demand.asked) * activity(f.demand.picture))
            .sum();
        let carried = f64::from(self.uplink) * if dipped { DIP_SHARE } else { 1.0 };
        let limited = wanted > carried;
        let sent = wanted.min(carried) as u32;
        let mut second = Second {
            flows: self.flows.len() as u64,
            tried: self.trials.len() as u64,
            limited,
            withdrawn: None,
        };

        if limited {
            self.limited_for += 1;
            self.last_limited = Some(now);
            self.unlimited.clear();
        } else {
            self.limited_for = 0;
            // A total counts once it has lasted as long as a limitation takes to show.
            self.unlimited.push_back(sent);
            if self.unlimited.len() as u64 > DETECT {
                self.unlimited.pop_front();
            }
            if self.unlimited.len() as u64 == DETECT {
                let sustained = self.unlimited.iter().copied().min().unwrap_or(0);
                self.floor = self.floor.max(sustained);
                if self.ceiling.is_some_and(|ceiling| sustained > ceiling) {
                    self.ceiling = None;
                }
            }
        }
        if self.limited_for >= DETECT {
            // Less than it has proved it can send is trouble on the uplink, not its size.
            if self.rule.remembers_rate() && sent >= self.floor {
                self.ceiling = Some(sent);
            }
            if let Some((id, _)) = self.trials.pop() {
                // The newest newcomer alone is withdrawn, and its demand stays unmet.
                self.flows.retain(|f| f.id != id);
                second.withdrawn = Some(id);
                self.closed = true;
                self.limited_for = 0;
            }
        }
        if let Some(&(id, started)) = self.trials.first() {
            let over = if self.rule.ends_by_use() {
                self.floor >= self.asked()
            } else {
                now + 1 >= started + WINDOW
            };
            if over {
                // Sending the whole total unlimited proves every newcomer in it.
                self.trials.clear();
                if let Some(demand) = self.flows.iter().find(|f| f.id == id).map(|f| f.demand) {
                    let used = self.used(&demand).max(self.proved(&demand));
                    if demand.own {
                        self.proved_own.insert(demand.picture, used);
                    } else {
                        self.proved_forward = used;
                    }
                }
            }
        }
        second
    }
}

/// One sender. `activity[picture][second]` is the share of its asked rate a
/// picture sends, and `dips[second]` says the uplink is in trouble; an empty
/// slice is none. Every demand is a different peer.
pub fn run(
    rule: Rule,
    uplink: u32,
    demands: &[Demand],
    activity: &[Vec<f64>],
    dips: &[bool],
    seconds: u64,
) -> Outcome {
    let mut sender = Sender::new(rule, uplink);
    let mut waiting: Vec<usize> = Vec::new();
    let mut out = Outcome::default();
    for now in 0..seconds {
        for gone in (0..demands.len()).filter(|&d| demands[d].leaves == now) {
            sender.drop_flow(gone);
        }
        waiting.retain(|&d| demands[d].leaves > now);
        waiting.extend((0..demands.len()).filter(|&d| demands[d].arrives == now));
        let mut next = 0;
        while next < waiting.len() {
            let index = waiting[next];
            let demand = Demand { peer: index, ..demands[index] };
            let decision = sender.decide(&demand, now);
            if decision == Decision::Refuse {
                next += 1;
                continue;
            }
            out.started += usize::from(decision == Decision::Try);
            sender.place(index, demand, decision == Decision::Try, now);
            waiting.remove(next);
        }
        let dipped = dips.get(now as usize).copied().unwrap_or(false);
        let second = sender.second(now, |picture| activity[picture][now as usize], dipped);
        match (second.limited, second.tried) {
            (false, _) => out.unlimited += second.flows,
            (true, 0) => out.limited_standing += second.flows,
            (true, tried) => out.limited_trial += second.flows - tried,
        }
        if let Some(index) = second.withdrawn {
            waiting.push(index);
            out.failed += 1;
        }
    }
    out.wanted = demands.iter().filter(|d| d.arrives < seconds && d.leaves >= seconds).count();
    out.placed = sender.flows.len();
    out.waited = sender.flows.iter().map(|f| f.placed - f.demand.arrives).sum();
    out
}

/// Several people and the pictures some of them share.
pub struct Room {
    pub uplinks: Vec<u32>,
    /// Whether two people can be connected at all.
    pub reach: Vec<Vec<bool>>,
    /// The person who shares each picture.
    pub sources: Vec<usize>,
    /// Who wants which picture, and from when.
    pub wants: Vec<(usize, usize, u64)>,
}

#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct RoomOutcome {
    pub wanted: usize,
    pub placed: usize,
    /// Seconds of a wanted picture: every sender on its path unlimited, some
    /// sender on its path limited, and no picture.
    pub clean: u64,
    pub limited: u64,
    pub none: u64,
    pub started: usize,
    pub failed: usize,
}

/// Content always moving, no uplink trouble. A demand goes to the nearest
/// reachable sender of its picture that admits it, lower numbers first among
/// equals, and to a trial only when none admits it.
pub fn room(rule: Rule, room: &Room, seconds: u64) -> RoomOutcome {
    room_with(rule, room, seconds, |_, _, _| {})
}

/// `room`, telling `missing` each second, viewer and picture that had none.
pub fn room_with(
    rule: Rule,
    room: &Room,
    seconds: u64,
    mut missing: impl FnMut(u64, usize, usize),
) -> RoomOutcome {
    let mut senders: Vec<_> = room.uplinks.iter().map(|&uplink| Sender::new(rule, uplink)).collect();
    // The sender each placed want takes its picture from.
    let mut parent: BTreeMap<usize, usize> = BTreeMap::new();
    let mut waiting: Vec<usize> = Vec::new();
    let mut out = RoomOutcome { wanted: room.wants.len(), ..Default::default() };
    let want_of = |person: usize, picture: usize| {
        room.wants.iter().position(|&(viewer, wanted, _)| viewer == person && wanted == picture)
    };
    // The senders between a person and the source of a picture, nearest first.
    let path = |parent: &BTreeMap<usize, usize>, mut person: usize, picture: usize| {
        let mut path = Vec::new();
        while person != room.sources[picture] {
            let Some(&sender) = want_of(person, picture).and_then(|want| parent.get(&want)) else {
                return None;
            };
            path.push(sender);
            person = sender;
        }
        Some(path)
    };
    for now in 0..seconds {
        waiting.extend((0..room.wants.len()).filter(|&want| room.wants[want].2 == now));
        let mut next = 0;
        while next < waiting.len() {
            let want = waiting[next];
            let (viewer, picture, arrives) = room.wants[want];
            let mut candidates: Vec<_> = (0..senders.len())
                .filter(|&sender| sender != viewer && room.reach[sender][viewer])
                .filter_map(|sender| Some((path(&parent, sender, picture)?.len(), sender)))
                .collect();
            candidates.sort_unstable();
            let demand = |sender: usize| Demand {
                arrives,
                leaves: STAY,
                picture,
                own: room.sources[picture] == sender,
                asked: PICTURE,
                peer: viewer,
            };
            let choice = [Decision::Admit, Decision::Try].into_iter().find_map(|wanted| {
                let mut nearest = candidates.iter().map(|&(_, sender)| sender);
                let sender = nearest.find(|&s| senders[s].decide(&demand(s), now) == wanted)?;
                Some((sender, wanted == Decision::Try))
            });
            // Rather a limited picture than none, where today's count would give one.
            let last_resort = || {
                let mut nearest = candidates.iter().map(|&(_, sender)| sender);
                let granted = |s: &usize| senders[*s].within_count(&demand(*s), ROOM_NUMBER);
                Some((nearest.find(granted).filter(|_| rule == Rule::RateThenCount)?, false))
            };
            let Some((sender, trial)) = choice.or_else(last_resort) else {
                next += 1;
                continue;
            };
            out.started += usize::from(trial);
            senders[sender].place(want, demand(sender), trial, now);
            parent.insert(want, sender);
            waiting.remove(next);
        }

        let mut limited = vec![false; senders.len()];
        let mut withdrawn = Vec::new();
        for (person, sender) in senders.iter_mut().enumerate() {
            let second = sender.second(now, |_| 1.0, false);
            limited[person] = second.limited;
            withdrawn.extend(second.withdrawn);
        }
        for (want, &(viewer, picture, arrives)) in room.wants.iter().enumerate() {
            if arrives > now {
                continue;
            }
            let _ = want;
            match path(&parent, viewer, picture) {
                None => {
                    out.none += 1;
                    missing(now, viewer, picture);
                }
                Some(path) if path.iter().any(|&sender| limited[sender]) => out.limited += 1,
                Some(_) => out.clean += 1,
            }
        }
        out.failed += withdrawn.len();
        // A withdrawn newcomer takes with it whoever it had begun to forward to.
        while let Some(want) = withdrawn.pop() {
            parent.remove(&want);
            waiting.push(want);
            let (viewer, picture, _) = room.wants[want];
            let below: Vec<_> = senders[viewer]
                .flows
                .iter()
                .filter(|f| f.demand.picture == picture)
                .map(|f| f.id)
                .collect();
            for child in below {
                senders[viewer].drop_flow(child);
                withdrawn.push(child);
            }
        }
    }
    out.placed = parent.len();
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
        .map(|n| Demand { arrives: start + n * every, leaves, picture, own, asked, peer: 0 })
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

/// `people` in one room, the first `pictures` of them sharing a picture each.
/// Everyone wants every picture that is not their own, the sharers from the
/// start and each other person `every` seconds after the one before. Uplinks
/// are drawn evenly from `uplinks`, which is an assumption like the rest.
pub fn drawn_room(
    seed: u64,
    people: usize,
    pictures: usize,
    every: u64,
    uplinks: &[u32],
    model: &Connectivity,
) -> Room {
    let mut rng = Rng::new(seed);
    let classes: Vec<_> = (0..people).map(|_| model.class(&mut rng)).collect();
    let mut reach = vec![vec![false; people]; people];
    for a in 0..people {
        for b in a + 1..people {
            reach[a][b] = model.pair(classes[a], classes[b], &mut rng);
            reach[b][a] = reach[a][b];
        }
    }
    let uplinks = (0..people).map(|_| uplinks[rng.below(uplinks.len())]).collect();
    let wants = (0..people)
        .flat_map(|person| {
            let arrives = person.saturating_sub(pictures - 1) as u64 * every;
            (0..pictures).filter(move |&picture| picture != person).map(move |picture| (person, picture, arrives))
        })
        .collect();
    Room { uplinks, reach, sources: (0..pictures).collect(), wants }
}

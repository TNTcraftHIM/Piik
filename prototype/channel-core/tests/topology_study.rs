#![cfg(feature = "sqlite")]
//! Offline study for ADR-0018 stage 0: how the present online planner places
//! viewers of one screen against the best tree attainable on the same
//! confirmed pairs, what a one-leaf move rule (stage 1) would do, and how often
//! one more child at a full parent (stage 2) would have helped.
//!
//! Every test here is `#[ignore]`d and runs only on request:
//! `cargo test --locked --features sqlite --test topology_study -- --ignored --nocapture`.
//! `STUDY_SCALE` multiplies the seed counts (default 1), `STUDY_SEEDS` replaces
//! them for a quick look. `STUDY_PART` selects
//! `base`, `sensitivity` or `all` (default). `released_pairs` asks whether
//! keeping every pair confirmed earlier would give leaf moves what attempting
//! one pair does; the published tables used `STUDY_SCALE=2`.
//!
//! `timed::time_model` gives endpoint answers a duration and measures each
//! viewer's first-picture delay (see `topology_study/timed.rs` for its
//! variables); with `--features sqlite,study` it can also run P1, P3 and P4,
//! whose switches live in `src/study.rs`, off by default and compiled only
//! with that feature. Its cost table counts pair attempts, attempts that never
//! carried a screen flow, and the peak attempts in flight per endpoint and
//! per channel.
//!
//! `admission_*` (`topology_study/admission.rs`) has no core in it: one sender,
//! flows that do not cost the same, and the count, the one-more-child trial
//! and a budget in kbit/s compared. Run it with `-- --ignored admission`.
//!
//! The core is driven through the same public command path as the other
//! integration tests. Inputs are drawn from a seed, and participants are
//! numbered in session-identifier order, so a seed reproduces a run (checked
//! by `runs_are_deterministic` and `timed::timed_runs_are_deterministic`).

#[path = "topology_study/admission.rs"]
mod admission;
#[path = "topology_study/driver.rs"]
mod driver;
#[path = "topology_study/model.rs"]
mod model;
#[path = "topology_study/solver.rs"]
mod solver;
#[path = "topology_study/study.rs"]
mod study;
mod support;
#[path = "topology_study/timed.rs"]
mod timed;
#[path = "topology_study/tree.rs"]
mod tree;
#[path = "topology_study/waits.rs"]
mod waits;

use model::{Connectivity, Rng, Script, BASE, OPTIMISTIC, PESSIMISTIC};
use solver::Graph;
use study::{Options, SecondTrial, Session};

/// Branch-and-bound budget per solve, by number of viewers.
fn budget(viewers: usize) -> u64 {
    match viewers {
        0..=8 => 50_000_000,
        9..=16 => 400_000,
        _ => 20_000,
    }
}

fn scale() -> usize {
    std::env::var("STUDY_SCALE")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1)
}

fn seeds(viewers: usize) -> usize {
    if let Some(count) = std::env::var("STUDY_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
    {
        return count;
    }
    scale()
        * match viewers {
            0..=4 => 120,
            5..=8 => 80,
            9..=16 => 40,
            _ => 24,
        }
}

fn seed_of(model: &Connectivity, viewers: usize, index: usize) -> u64 {
    let tag = match model.name {
        "pessimistic" => 1,
        "base" => 2,
        _ => 3,
    };
    (tag << 48) | ((viewers as u64) << 32) | index as u64
}

#[test]
#[ignore = "study: solver cross-check"]
fn solver_matches_brute_force_on_small_graphs() {
    let mut rng = Rng::new(7);
    for case in 0..6_000 {
        let n = 2 + rng.below(6);
        let limit = 1 + rng.below(3) as u32;
        let density = 0.15 + 0.7 * rng.unit();
        let mut adjacency = vec![0u64; n];
        for a in 0..n {
            for b in a + 1..n {
                if rng.chance(density) {
                    adjacency[a] |= 1 << b;
                    adjacency[b] |= 1 << a;
                }
            }
        }
        let graph = Graph {
            adjacency,
            limit: vec![limit; n],
        };
        let (expected, expected_max) = solver::checks::brute(&graph);
        let got = graph.solve(None, u64::MAX);
        assert!(got.exact, "case {case}");
        // Without search, the bounds must still hold for the optimum.
        let bounds = graph.solve(Some((expected, expected_max)), 0);
        assert!(
            bounds.cover_upper >= expected.cover
                && bounds.total_lower <= expected.total
                && bounds.max_lower <= expected_max,
            "bounds, case {case}"
        );
        assert_eq!(
            (got.cover, got.total, got.max_depth),
            (expected.cover, expected.total, expected_max),
            "case {case}: n {n} limit {limit} {:?}",
            graph.adjacency
        );
    }
    println!("solver agrees with brute force on 6000 random graphs of 2 to 7 nodes");
}

/// The limit-1 case of the repository's five-node comparison
/// (`confirmed_routes_on_five_nodes_match_simple_path_bounds` in `src/routes.rs`):
/// with one output per endpoint the best coverage is the longest simple path.
#[test]
#[ignore = "study: solver cross-check"]
fn solver_matches_longest_path_on_all_five_node_graphs() {
    fn longest(adjacency: &[u64], at: usize, used: u64) -> u32 {
        let mut best = 0;
        for next in 0..adjacency.len() {
            if adjacency[at] & (1 << next) != 0 && used & (1 << next) == 0 {
                best = best.max(1 + longest(adjacency, next, used | (1 << next)));
            }
        }
        best
    }
    let edges: Vec<(usize, usize)> = (0..5)
        .flat_map(|a| (a + 1..5).map(move |b| (a, b)))
        .collect();
    for mask in 0..(1u32 << edges.len()) {
        let mut adjacency = vec![0u64; 5];
        for (bit, &(a, b)) in edges.iter().enumerate() {
            if mask & (1 << bit) != 0 {
                adjacency[a] |= 1 << b;
                adjacency[b] |= 1 << a;
            }
        }
        let graph = Graph {
            adjacency: adjacency.clone(),
            limit: vec![1; 5],
        };
        assert_eq!(
            graph.solve(None, u64::MAX).cover,
            longest(&adjacency, 0, 1),
            "graph {mask}"
        );
    }
}

#[test]
#[ignore = "study: determinism"]
fn runs_are_deterministic() {
    for (viewers, limit) in [(8, 2), (16, 2), (8, 1), (16, 3)] {
        for index in 0..3 {
            let script = Script::draw(seed_of(&BASE, viewers, index), viewers, &BASE);
            let options = Options {
                limit,
                budget: 1_000,
                all_pairs: false,
                execute_stage1: index == 0,
                verbose: false,
                timing: None,
                race_ms: None,
                depth_first: false,
                second_trial: SecondTrial::Off,
                cold: false,
            };
            let first = study::run(&script, options);
            let second = study::run(&script, options);
            assert_eq!(
                first.trace, second.trace,
                "seed {} limit {limit}",
                script.seed
            );
        }
    }
    println!("twelve scripted sessions replayed identically");
}

fn source_only_script(viewers: usize) -> Script {
    let mut script = Script::draw(0, viewers, &BASE);
    for (a, row) in script.connectable.iter_mut().enumerate() {
        for (b, connected) in row.iter_mut().enumerate() {
            *connected = a != b && (a == script.source || b == script.source);
        }
    }
    script
}

#[test]
#[ignore = "study: unmet demand when only the source is reachable"]
fn source_only() {
    use piik_channel_core::wire::FlowState;

    let viewers = 19;
    let script = source_only_script(viewers);
    for limit in [None, Some(4)] {
        let mut driver = driver::Driver::new(&script, limit, None, false);
        for viewer in (0..script.people).filter(|&p| p != script.source) {
            driver.arrive(viewer);
        }
        let arrived = driver.now;
        for quiet in model::QUIET_STEPS_MS {
            driver.advance(arrived + quiet);
        }
        let tree = driver.observe();
        let publication = driver
            .net
            .state(driver.people[script.source].connection)
            .publications
            .iter()
            .find(|p| p.id == driver.screen)
            .expect("published screen");
        assert_eq!(publication.audience.len(), viewers);
        let served = tree.parent.len();
        let waiting = publication.audience.len() - served;
        let healthy = tree
            .edges
            .iter()
            .filter(|&&(sender, _, selected, proof)| {
                sender == script.source && selected && proof == Some(FlowState::Decoded)
            })
            .count();
        assert_eq!(healthy, served);
        assert_eq!((driver.errors, driver.unsettled), (0, 0));
        println!(
            "source-only, limit {}: {served} served, {waiting} waiting, {healthy} healthy source flows",
            driver.limit
        );
    }
}

#[cfg(feature = "study")]
fn d1_driver(
    script: &Script, capacity: usize, source_capacity: usize, d1: bool, harmful: bool,
    timing: Option<driver::Timing>,
) -> driver::Driver {
    piik_channel_core::study::D1.set(d1);
    piik_channel_core::study::D1_TRIALS.set((0, 0, 0));
    // `D1_PAIR=1` runs every D1 table with the sender closed only to the newcomer that failed at it.
    piik_channel_core::study::D1_NEWCOMER_CLOSES.set(std::env::var_os("D1_PAIR").is_none());
    let mut driver = driver::Driver::new(script, None, timing, false);
    driver.capacity = vec![capacity; script.people];
    driver.capacity[script.source] = source_capacity;
    driver.harmful = harmful;
    driver
}

#[cfg(feature = "study")]
#[test]
#[ignore = "study: D1 source-only demand, both overload models"]
fn d1_source_only() {
    let viewers = 19;
    let script = source_only_script(viewers);
    let timing = driver::Timing { success_ms: 500, failure_ms: 5_000, proof_ms: 500 };
    header("D1 source only, 19 simultaneous subscribers, 60 s observation", &[
        "source capacity", "policy", "served at end", "started", "proved", "failed",
        "picture losses", "last first picture (ms)", "all 19 active (ms)", "same end viewers as off",
    ]);
    for cap in [2, 4, 8, 19] {
        let mut baseline = None;
        for (arm, on, harmful) in [("off", false, false), ("quiet", true, false), ("harmful", true, true)] {
            let mut driver = d1_driver(&script, 2, cap, on, harmful, Some(timing));
            let start = driver.now;
            for viewer in (0..script.people).filter(|&p| p != script.source) {
                driver.arrive(viewer);
            }
            let mut ever = std::collections::BTreeSet::new();
            let mut last_first = 0;
            let mut all = None;
            driver.run_until(start + 60_000, |d| {
                let active = d.active_viewers();
                if !active.is_subset(&ever) {
                    last_first = d.now - start;
                    ever.extend(&active);
                }
                if active.len() == viewers {
                    all.get_or_insert(d.now - start);
                }
            });
            let tree = driver.observe();
            let served = tree.parent.len();
            let (started, proved, failed) = piik_channel_core::study::D1_TRIALS.get();
            let same = &tree.parent == baseline.get_or_insert_with(|| tree.parent.clone());
            let all = all.map_or_else(|| "open".into(), |t| t.to_string());
            println!("| {cap} | {arm} | {served} | {started} | {proved} | {failed} | {} | {last_first} | {all} | {same} |",
                driver.lost_pictures);
            assert_eq!((driver.errors, driver.unsettled, tree.doubled), (0, 0, 0));
            assert!(served <= cap);
            assert_eq!(proved, if on { cap - 2 } else { 0 });
            assert_eq!(served, if on { cap } else { 2 });
            assert_eq!(failed, usize::from(on && cap < viewers));
            assert_eq!(started, proved + failed);
            assert_eq!(driver.lost_pictures, if harmful { failed } else { 0 });
        }
    }
    piik_channel_core::study::D1.set(false);
}

#[cfg(feature = "study")]
#[test]
#[ignore = "study: D1, who a failed trial closes"]
fn d1_newcomer() {
    use piik_channel_core::study::{D1, D1_NEWCOMER_CLOSES, D1_TRIALS};
    let timing = driver::Timing { success_ms: 500, failure_ms: 5_000, proof_ms: 500 };
    header("D1 source only, who a failed trial closes, 300 s observation", &[
        "case", "a newcomer's own failure", "served at end", "started", "proved", "failed",
        "picture losses", "last first picture (ms)", "last trial ended (ms)",
    ]);
    for (case, viewers, cap, stuck, harmful) in [
        ("room for all 8, the third viewer cannot prove", 8, 19, true, false),
        ("capacity 4 of 8, quiet", 8, 4, false, false),
        ("capacity 4 of 8, harmful", 8, 4, false, true),
        ("capacity 2 of 19, quiet", 19, 2, false, false),
        ("capacity 2 of 19, harmful", 19, 2, false, true),
    ] {
        for (rule, closes) in [("closes the sender", true), ("closes the sender to that viewer", false)] {
            let script = source_only_script(viewers);
            let mut driver = d1_driver(&script, 2, cap, true, harmful, Some(timing));
            D1_NEWCOMER_CLOSES.set(closes);
            let arrivals: Vec<_> = (0..script.people).filter(|&p| p != script.source).collect();
            if stuck {
                driver.unprovable.insert(arrivals[2]);
            }
            let start = driver.now;
            for &viewer in &arrivals {
                driver.arrive(viewer);
            }
            let mut ever = std::collections::BTreeSet::new();
            let (mut last_first, mut last_trial, mut seen) = (0, 0, (0, 0, 0));
            driver.run_until(start + 300_000, |d| {
                let active = d.active_viewers();
                if !active.is_subset(&ever) {
                    last_first = d.now - start;
                    ever.extend(&active);
                }
                let trials = D1_TRIALS.get();
                if (trials.1, trials.2) != (seen.1, seen.2) {
                    last_trial = d.now - start;
                }
                seen = trials;
            });
            let served = driver.observe().parent.len();
            let (started, proved, failed) = D1_TRIALS.get();
            println!("| {case} | {rule} | {served} | {started} | {proved} | {failed} | {} | {last_first} | {last_trial} |",
                driver.lost_pictures);
            assert_eq!((driver.errors, driver.unsettled), (0, 0));
            assert!(served <= cap.min(viewers));
        }
    }
    D1_NEWCOMER_CLOSES.set(true);
    D1.set(false);
}

#[cfg(feature = "study")]
#[test]
#[ignore = "study: D1 proof, generation and retry boundaries"]
fn d1_rollback() {
    use piik_channel_core::study::D1_TRIALS;
    use serde_json::json;

    let script = source_only_script(6);
    let mut d = d1_driver(&script, 2, 2, true, false, None);
    let viewers: Vec<_> = (0..script.people).filter(|&v| v != d.source).collect();
    let limit = |d: &mut driver::Driver, n: Option<u8>| {
        d.send(d.source, json!({"type":"set_screen_direct_limit","publicationId":d.screen,"limit":n}));
        d.settle();
    };
    let pending = |d: &driver::Driver| {
        let active = d.active_viewers();
        let grants: Vec<_> = viewers.iter().filter(|&&v| !active.contains(&d.people[v].session))
            .flat_map(|&v| d.net.state(d.people[v].connection).pairs.iter().flat_map(move |p| {
                p.incoming.iter().filter(|f| f.selected && f.publication_id == d.screen)
                    .map(move |f| (v, p.id, f.id))
            })).collect();
        assert_eq!(grants.len(), 1, "only one waiter holds the extra slot");
        grants[0]
    };
    limit(&mut d, Some(2));
    for &viewer in &viewers { d.arrive(viewer); }
    assert_eq!(d.active_viewers().len(), 2);
    assert_eq!(D1_TRIALS.get(), (0, 0, 0));
    limit(&mut d, None);
    let (viewer, pair, stale) = pending(&d);
    d.send(viewer, json!({"type":"flow_state","pairId":pair,"flowId":stale,"state":"forwardable"}));
    assert_eq!(D1_TRIALS.get(), (1, 0, 0));
    limit(&mut d, Some(2));
    limit(&mut d, None);
    let (child, current_pair, current) = pending(&d);
    assert_eq!(child, viewer);
    assert_ne!(stale, current);
    for state in ["decoded", "failed"] {
        // The channel may reject a retired grant before the room sees it.
        d.net.command_at(d.people[viewer].connection,
            json!({"type":"flow_state","pairId":pair,"flowId":stale,"state":state}), d.now);
        assert_eq!(pending(&d).2, current);
    }
    d.send(child, json!({"type":"flow_state","pairId":current_pair,"flowId":current,"state":"failed"}));
    let incumbent = d.active_viewers();
    d.advance(d.now + 60_000);
    assert_eq!(D1_TRIALS.get(), (2, 0, 1));
    assert_eq!(d.active_viewers(), incumbent);
    d.capacity[d.source] = 3;
    let leaving = *viewers.iter().find(|&&v| incumbent.contains(&d.people[v].session)).unwrap();
    d.subscribe(leaving, false);
    d.advance(d.now + 60_000);
    assert_eq!(d.active_viewers().len(), 2, "ordinary repair fills the vacated slot");
    assert_eq!(D1_TRIALS.get(), (2, 0, 1), "a sender that refused keeps its number for this publication");
    assert_eq!((d.errors, d.unsettled), (0, 0));
    piik_channel_core::study::D1.set(false);
}

#[cfg(feature = "study")]
#[test]
#[ignore = "study: D1 honors relay overrides independently of the source limit"]
fn d1_relay_limits() {
    use serde_json::json;
    let mut script = source_only_script(5);
    let viewers: Vec<_> = (0..script.people).filter(|&v| v != script.source).collect();
    let relay = viewers[0];
    for &child in &viewers[1..] {
        script.connectable[relay][child] = true;
        script.connectable[child][relay] = true;
    }
    let mut d = d1_driver(&script, 4, 19, true, false, None);
    d.send(d.source, json!({"type":"set_screen_direct_limit","publicationId":d.screen,"limit":1}));
    let set_relay = |d: &mut driver::Driver, n: Option<u8>| {
        d.send(relay, json!({"type":"relay_capacity","roomId":d.room,"capacity":n}));
        d.settle();
    };
    set_relay(&mut d, Some(0));
    for &viewer in &viewers { d.arrive(viewer); }
    assert_eq!(d.active_viewers().len(), 1);
    // A separate voice from each leaf to the relay keeps all four pairs
    // confirmed even while the relay's explicit picture budget is full.
    for &viewer in &viewers {
        d.send(viewer, json!({"type":"voice","roomId":d.room,"joined":true,
            "muted":false,"deafened":viewer != relay}));
        if viewer != relay {
            d.send(viewer, json!({"type":"publish","publication":{"id":uuid::Uuid::new_v4(),
                "roomId":d.room,"kind":"voice"}}));
        }
    }
    d.settle();
    let voices = |d: &driver::Driver| d.net.state(d.people[relay].connection).pairs.iter()
        .flat_map(|p| &p.incoming).filter(|f| f.selected && f.publication_id != d.screen)
        .map(|f| f.id).collect::<std::collections::BTreeSet<_>>();
    let pinned = voices(&d);
    assert_eq!(pinned.len(), viewers.len() - 1);
    set_relay(&mut d, Some(2));
    d.advance(d.now + 11_000);
    assert_eq!(d.active_viewers().len(), 3);
    assert_eq!(piik_channel_core::study::D1_TRIALS.get(), (0, 0, 0));
    set_relay(&mut d, None);
    d.advance(d.now + 11_000);
    assert_eq!(d.active_viewers().len(), 5, "confirmed pairs {:?}", d.observe().confirmed);
    assert_eq!(piik_channel_core::study::D1_TRIALS.get(), (2, 2, 0));
    assert_eq!(voices(&d), pinned);
    assert_eq!((d.errors, d.unsettled), (0, 0));
    piik_channel_core::study::D1.set(false);
}

#[cfg(feature = "study")]
#[test]
#[ignore = "study: D1 base NAT comparisons"]
fn d1_base() {
    header("D1 base NAT, pooled viewer-instants and trials over paired scripts", &[
        "N", "true capacity", "policy", "seeds", "proved / requested", "mean depth planner / attainable / leaf moves",
        "mean max depth planner / attainable / leaf moves", "excess hops / before first departure",
        "started", "proved", "failed", "cancelled / open at last observation", "picture losses", "identical placement traces / seeds",
    ]);
    for viewers in [8, 16] {
        for cap in [2, 3, 4] {
            let options = Options {
                // The solver gets the physical capacity. The room starts at its own default.
                limit: cap as u8, budget: budget(viewers), all_pairs: false, execute_stage1: false,
                verbose: false, timing: None, race_ms: None, depth_first: false,
                second_trial: SecondTrial::Off, cold: false,
            };
            let mut baseline = Vec::new();
            for (arm, on, harmful) in [("off", false, false), ("quiet", true, false), ("harmful", true, true)] {
                let mut row = Row { sessions: Vec::new() };
                let (mut started, mut proved, mut failed, mut losses, mut same) = (0, 0, 0, 0, 0);
                let mut open = 0;
                for index in 0..seeds(viewers) {
                    let script = Script::draw(seed_of(&BASE, viewers, index), viewers, &BASE);
                    let mut driver = d1_driver(&script, cap, cap, on, harmful, None);
                    let session = study::run_session(&script, options, &mut driver);
                    if !on {
                        baseline.push(session.trace.clone());
                    }
                    same += usize::from(session.trace == baseline[index]);
                    let (s, p, f) = piik_channel_core::study::D1_TRIALS.get();
                    started += s;
                    proved += p;
                    failed += f;
                    losses += driver.lost_pictures;
                    let pending = driver.observe().edges.iter()
                        .filter(|(_, _, selected, proof)| *selected && proof.is_none()).count();
                    assert!(pending <= 1, "multiple unproved inputs after instant endpoint answers");
                    open += pending;
                    assert_eq!((session.errors, session.unsettled, session.doubled, session.infeasible), (0, 0, 0, 0),
                        "seed {} {arm} cap {cap}, trials {s}/{p}/{f}, last answers {:?}", script.seed,
                        &session.log[session.log.len().saturating_sub(8)..]);
                    if cap == 2 {
                        assert_eq!(p, 0, "no capacity above default");
                        if !harmful {
                            assert_eq!(session.trace, baseline[index], "quiet default-capacity seed {}", script.seed);
                        }
                    }
                    row.sessions.push(session);
                }
                let n = row.sessions.len();
                let placed = row.sum(|s| s.placed);
                let requested = row.sum(|s| s.viewer_instants);
                let instants = row.sum(|s| s.instants);
                let cancelled = started - proved - failed - open;
                println!("| {viewers} | {cap} | {arm} | {n} | {placed}/{requested} | {:.2} / {:.2} / {:.2} | {:.2} / {:.2} / {:.2} | {:.2} / {:.2} | {started} | {proved} | {failed} | {cancelled}/{open} | {losses} | {same}/{n} |",
                    ratio(row.sum(|s| s.total), placed), ratio(row.sum(|s| s.opt_total), row.sum(|s| s.opt_cover)),
                    ratio(row.sum(|s| s.s1_total), placed), ratio(row.sum(|s| s.max_sum), instants),
                    ratio(row.sum(|s| s.opt_max_sum), instants), ratio(row.sum(|s| s.s1_max_sum), instants),
                    ratio(row.sum(|s| s.depth_gap), row.sum(|s| s.equal_cover_placed)),
                    ratio(row.sum(|s| s.early_gap), row.sum(|s| s.early_placed)));
            }
        }
    }
    piik_channel_core::study::D1.set(false);
}

/// The values one table row reports for one seed.
struct Row {
    sessions: Vec<Session>,
}

fn ratio(a: u32, b: u32) -> f64 {
    if b == 0 {
        f64::NAN
    } else {
        f64::from(a) / f64::from(b)
    }
}

fn spread(mut values: Vec<f64>, digits: usize) -> String {
    values.retain(|v| v.is_finite());
    if values.is_empty() {
        return "n/a".into();
    }
    values.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let at = |q: f64| values[((values.len() - 1) as f64 * q).round() as usize];
    format!(
        "{:.d$} [{:.d$}–{:.d$}]",
        at(0.5),
        at(0.1),
        at(0.9),
        d = digits
    )
}

fn mean(values: &[f64]) -> f64 {
    let finite: Vec<_> = values.iter().copied().filter(|v| v.is_finite()).collect();
    finite.iter().sum::<f64>() / finite.len().max(1) as f64
}

impl Row {
    fn per(&self, f: impl Fn(&Session) -> f64) -> Vec<f64> {
        self.sessions.iter().map(f).collect()
    }
    fn sum(&self, f: impl Fn(&Session) -> u32) -> u32 {
        self.sessions.iter().map(f).sum()
    }
}

fn run_row(model: &Connectivity, viewers: usize, options: Options) -> Row {
    let count = seeds(viewers);
    let sessions = (0..count)
        .map(|index| {
            let script = Script::draw(seed_of(model, viewers, index), viewers, model);
            study::run(&script, options)
        })
        .collect();
    Row { sessions }
}

const SIZES: [usize; 4] = [4, 8, 16, 32];
const LIMITS: [u8; 3] = [1, 2, 3];

fn part(name: &str) -> bool {
    let wanted = std::env::var("STUDY_PART").unwrap_or_else(|_| "all".into());
    wanted == "all" || wanted == name
}

fn header(title: &str, columns: &[&str]) {
    println!("\n### {title}\n");
    println!("| {} |", columns.join(" | "));
    println!(
        "|{}|",
        columns
            .iter()
            .map(|_| " --- ")
            .collect::<Vec<_>>()
            .join("|")
    );
}

fn placement_table(model: &Connectivity, rows: &[(usize, u8, Row)]) {
    header(
        &format!(
            "Placement against the attainable tree ({} connectivity)",
            model.name
        ),
        &[
            "N",
            "L",
            "seeds",
            "pairs ok",
            "confirmed/viewer",
            "unplaced % planner",
            "unplaced % attainable",
            "unplaced with free parent",
            "mean depth planner",
            "mean depth attainable",
            "mean depth after stage 1",
            "max depth planner",
            "max depth attainable",
            "max depth after stage 1",
            "instants not optimal %",
            "excess hops per viewer at equal coverage",
            "same, before the first departure",
            "exact %",
        ],
    );
    for (viewers, limit, row) in rows {
        let pairs = row.per(|s| {
            ratio(
                s.pair_attempts.saturating_sub(s.pair_failures),
                s.pair_attempts,
            )
        });
        let confirmed = row.per(|s| ratio(s.confirmed, s.viewer_instants));
        let unplaced = row.per(|s| 100.0 * ratio(s.viewer_instants - s.placed, s.viewer_instants));
        let unplaced_opt =
            row.per(|s| 100.0 * ratio(s.viewer_instants - s.opt_cover, s.viewer_instants));
        let missed = row.sum(|s| s.unplaced_free);
        let depth = row.per(|s| ratio(s.total, s.placed));
        let depth_opt = row.per(|s| ratio(s.opt_total, s.opt_cover));
        let depth_s1 = row.per(|s| ratio(s.s1_total, s.placed));
        let max = row.per(|s| ratio(s.max_sum, s.instants));
        let max_opt = row.per(|s| ratio(s.opt_max_sum, s.instants));
        let max_s1 = row.per(|s| ratio(s.s1_max_sum, s.instants));
        let worse = row.per(|s| 100.0 * ratio(s.worse_cover + s.worse_total, s.instants));
        let excess = row.per(|s| ratio(s.depth_gap, s.equal_cover_placed));
        let early = row.per(|s| ratio(s.early_gap, s.early_placed));
        let exact = 100.0 * ratio(row.sum(|s| s.opt_exact), row.sum(|s| s.instants));
        println!(
            "| {viewers} | {limit} | {} | {} | {} | {} | {} | {missed} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {exact:.0} |",
            row.sessions.len(),
            spread(pairs, 2),
            spread(confirmed, 1),
            spread(unplaced, 1),
            spread(unplaced_opt, 1),
            spread(depth, 2),
            spread(depth_opt, 2),
            spread(depth_s1, 2),
            spread(max, 2),
            spread(max_opt, 2),
            spread(max_s1, 2),
            spread(worse, 0),
            spread(excess, 2),
            spread(early, 2),
        );
    }
}

fn bounds_table(model: &Connectivity, rows: &[(usize, u8, Row)]) {
    header(
        &format!(
            "Bounds where the search did not finish ({} connectivity)",
            model.name
        ),
        &[
            "N",
            "L",
            "exact %",
            "unplaced % lower bound",
            "mean depth lower bound",
            "max depth lower bound",
            "unplaced % if every connectable pair were confirmed",
            "mean depth then",
        ],
    );
    for (viewers, limit, row) in rows {
        let exact = 100.0 * ratio(row.sum(|s| s.opt_exact), row.sum(|s| s.instants));
        let unplaced_lb = row.per(|s| {
            100.0
                * ratio(
                    s.viewer_instants.saturating_sub(s.opt_cover_upper),
                    s.viewer_instants,
                )
        });
        let depth_lb = row.per(|s| ratio(s.opt_total_lower, s.opt_cover));
        let max_lb = row.per(|s| ratio(s.opt_max_lower_sum, s.instants));
        let all = row.sum(|s| s.instants) > 0 && row.sum(|s| s.all_cover) > 0;
        let (all_unplaced, all_depth) = if all {
            (
                spread(
                    row.per(|s| 100.0 * ratio(s.viewer_instants - s.all_cover, s.viewer_instants)),
                    1,
                ) + &format!(
                    " ({:.0}% exact)",
                    100.0 * ratio(row.sum(|s| s.all_exact), row.sum(|s| s.instants))
                ),
                spread(row.per(|s| ratio(s.all_total, s.all_cover)), 2),
            )
        } else {
            ("not run".into(), "not run".into())
        };
        println!(
            "| {viewers} | {limit} | {exact:.0} | {} | {} | {} | {all_unplaced} | {all_depth} |",
            spread(unplaced_lb, 1),
            spread(depth_lb, 2),
            spread(max_lb, 2),
        );
    }
}

fn closed(row: &Row, f: impl Fn(&Session) -> u32) -> String {
    let gap = row.sum(|s| s.depth_gap);
    if gap == 0 {
        "no gap".into()
    } else {
        format!("{:.0}", 100.0 * ratio(row.sum(f), gap))
    }
}

fn stage1_table(model: &Connectivity, rows: &[(usize, u8, Row)]) {
    header(
        &format!("Stage 1 rule as a what-if on the planner's trees ({} connectivity)", model.name),
        &[
            "N",
            "L",
            "moves per session",
            "instants with a move %",
            "opportunities per session",
            "recurring per session",
            "sessions with a recurring one %",
            "longest streak (instants)",
            "excess hops (all seeds)",
            "closed by leaf moves %",
            "closed by branch moves % (comparison)",
            "attempting a pair: closed % of the gap to the optimum on every connectable pair (comparison)",
            "pairs attempted per session (failed)",
            "max depth planner",
            "after leaf moves",
            "after branch moves",
            "after leaf moves attempting pairs",
            "attainable",
        ],
    );
    for (viewers, limit, row) in rows {
        let recurring_sessions = 100.0
            * row.sessions.iter().filter(|s| s.s1_recurring > 0).count() as f64
            / row.sessions.len() as f64;
        let longest = row.sessions.iter().map(|s| s.s1_longest).max().unwrap_or(0);
        println!(
            "| {viewers} | {limit} | {} | {} | {} | {} | {recurring_sessions:.0} | {longest} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} |",
            spread(row.per(|s| f64::from(s.s1_moves)), 1),
            spread(row.per(|s| 100.0 * ratio(s.s1_instants_with_move, s.instants)), 0),
            spread(row.per(|s| f64::from(s.s1_opportunities)), 1),
            spread(row.per(|s| f64::from(s.s1_recurring)), 1),
            row.sum(|s| s.depth_gap),
            closed(row, |s| s.s1_closed),
            closed(row, |s| s.branch_closed),
            {
                let gap = row.sum(|s| s.all_gap);
                if gap == 0 {
                    "no gap".to_string()
                } else {
                    format!("{:.0} (of {gap} hops)", 100.0 * ratio(row.sum(|s| s.pairs_closed), gap))
                }
            },
            format!(
                "{} ({})",
                spread(row.per(|s| s.whatif_attempted.len() as f64), 1),
                spread(row.per(|s| s.whatif_failed.len() as f64), 1)
            ),
            spread(row.per(|s| ratio(s.max_sum, s.instants)), 2),
            spread(row.per(|s| ratio(s.s1_max_sum, s.instants)), 2),
            spread(row.per(|s| ratio(s.branch_max_sum, s.instants)), 2),
            spread(row.per(|s| ratio(s.pairs_max_sum, s.instants)), 2),
            spread(row.per(|s| ratio(s.opt_max_sum, s.instants)), 2),
        );
    }
}

/// Pooled share of `part` in `whole`, in percent.
fn pooled(row: &Row, part: impl Fn(&Session) -> u32, whole: impl Fn(&Session) -> u32) -> String {
    let base = row.sum(whole);
    if base == 0 {
        "n/a".into()
    } else {
        format!("{:.0}", 100.0 * ratio(row.sum(part), base))
    }
}

/// Median, 90th percentile and maximum over every endpoint-instant of a row.
fn degrees(row: &Row, f: impl Fn(&Session) -> &Vec<u32>) -> String {
    let mut all: Vec<u32> = row
        .sessions
        .iter()
        .flat_map(|s| f(s).iter().copied())
        .collect();
    if all.is_empty() {
        return "n/a".into();
    }
    all.sort_unstable();
    let at = |q: f64| all[((all.len() - 1) as f64 * q).round() as usize];
    format!("{} [{}] max {}", at(0.5), at(0.9), all[all.len() - 1])
}

fn released_table(model: &Connectivity, rows: &[(usize, u8, Row)]) {
    header(
        &format!(
            "Leaf moves over released pairs: pairs confirmed earlier whose endpoints are still present ({} connectivity)",
            model.name
        ),
        &[
            "N",
            "L",
            "seeds",
            "released pairs per instant",
            "released / confirmed now %",
            "released pairs an earlier observation saw %",
            "untracked",
            "gap to confirmed optimum (hops)",
            "existing pairs: closed % of it",
            "existing + released: closed % of it",
            "gap to connectable optimum (hops)",
            "existing pairs: closed % of it",
            "existing + released: closed % of it",
            "one attempt: closed % of it",
            "existing + released / one attempt %",
            "successful attempts that were released pairs %",
            "pairs per endpoint now: median [p90] max",
            "pairs per endpoint keeping all: median [p90] max",
            "max depth: leaf moves / + released / attempting / attainable",
        ],
    );
    for (viewers, limit, row) in rows {
        println!(
            "| {viewers} | {limit} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} | {} / {} / {} / {} |",
            row.sessions.len(),
            spread(row.per(|s| ratio(s.released, s.instants)), 1),
            spread(row.per(|s| 100.0 * ratio(s.released, s.member_confirmed)), 0),
            pooled(row, |s| s.released_observed, |s| s.released),
            row.sum(|s| s.untracked),
            row.sum(|s| s.depth_gap),
            closed(row, |s| s.s1_closed),
            closed(row, |s| s.kept_closed),
            row.sum(|s| s.all_gap),
            pooled(row, |s| s.s1_closed_all, |s| s.all_gap),
            pooled(row, |s| s.kept_closed_all, |s| s.all_gap),
            pooled(row, |s| s.pairs_closed, |s| s.all_gap),
            pooled(row, |s| s.kept_closed_all, |s| s.pairs_closed),
            pooled(row, |s| s.attempts_released, |s| s.attempts_ok),
            degrees(row, |s| &s.degree_now),
            degrees(row, |s| &s.degree_kept),
            spread(row.per(|s| ratio(s.s1_max_sum, s.instants)), 2),
            spread(row.per(|s| ratio(s.kept_max_sum, s.instants)), 2),
            spread(row.per(|s| ratio(s.pairs_max_sum, s.instants)), 2),
            spread(row.per(|s| ratio(s.opt_max_sum, s.instants)), 2),
        );
    }
}

fn executed_table(model: &Connectivity, rows: &[(usize, u8, Row)], executed: &[(usize, u8, Row)]) {
    header(
        &format!("Stage 1 executed by the core's planner, one leaf re-placed at a time ({} connectivity)", model.name),
        &[
            "N",
            "L",
            "moves per session",
            "placed at the predicted depth %",
            "returned to a former parent",
            "exact reversals",
            "no gain / lost",
            "cap hits",
            "mean depth: planner arm / executed arm",
            "excess hops per viewer: planner arm / executed arm",
            "max depth: planner arm / executed arm",
            "unplaced %: planner arm / executed arm",
            "parent changes per viewer: planner arm / executed arm",
        ],
    );
    for (viewers, limit, e) in executed {
        let Some((_, _, row)) = rows.iter().find(|(v, l, _)| v == viewers && l == limit) else {
            continue;
        };
        let pair = |f: &dyn Fn(&Session) -> f64, digits| {
            format!(
                "{} / {}",
                spread(row.per(f), digits),
                spread(e.per(f), digits)
            )
        };
        let changes = |s: &Session| ratio(s.repairs + s.voluntary + s.exec_moves, s.viewers_seen);
        println!(
            "| {viewers} | {limit} | {} | {:.0} | {} | {} | {} / {} | {} | {} | {} | {} | {} | {} |",
            spread(e.per(|s| f64::from(s.exec_moves)), 1),
            100.0 * ratio(e.sum(|s| s.exec_as_predicted), e.sum(|s| s.exec_moves)),
            e.sum(|s| s.exec_moved_back),
            e.sum(|s| s.exec_reversed),
            e.sum(|s| s.exec_no_gain),
            e.sum(|s| s.exec_lost),
            e.sum(|s| s.exec_cap_hits),
            pair(&|s| ratio(s.total, s.placed), 2),
            pair(&|s| ratio(s.depth_gap, s.equal_cover_placed), 2),
            pair(&|s| ratio(s.max_sum, s.instants), 2),
            pair(&|s| 100.0 * ratio(s.viewer_instants - s.placed, s.viewer_instants), 1),
            pair(&changes, 2),
        );
    }
}

fn stage2_table(model: &Connectivity, rows: &[(usize, u8, Row)]) {
    header(
        &format!(
            "Stage 2 question: one more child at a full parent ({} connectivity)",
            model.name
        ),
        &[
            "N",
            "L",
            "refused viewer-instants per session",
            "deeper viewer-instants per session",
            "mean depth gain when deeper",
            "instants with a case %",
            "sessions with a case %",
            "cases persisting to the next instant",
            "unplaced, only full parents linked",
            "unplaced, no confirmed pair into the tree",
        ],
    );
    for (viewers, limit, row) in rows {
        let refused = row.per(|s| f64::from(s.unmet_refused));
        let deeper = row.per(|s| f64::from(s.unmet_deeper));
        let gain = ratio(row.sum(|s| s.unmet_gain), row.sum(|s| s.unmet_deeper));
        let instants = row.per(|s| 100.0 * ratio(s.unmet_instants, s.instants));
        let sessions = 100.0
            * row
                .sessions
                .iter()
                .filter(|s| s.unmet_refused + s.unmet_deeper > 0)
                .count() as f64
            / row.sessions.len() as f64;
        println!(
            "| {viewers} | {limit} | {} | {} | {gain:.2} | {} | {sessions:.0} | {} | {} | {} |",
            spread(refused, 1),
            spread(deeper, 1),
            spread(instants, 0),
            row.sum(|s| s.unmet_recurring),
            row.sum(|s| s.unplaced_full),
            row.sum(|s| s.unplaced_none),
        );
    }
}

fn behaviour_table(model: &Connectivity, rows: &[(usize, u8, Row)]) {
    header(
        &format!("Planner behaviour over time ({} connectivity)", model.name),
        &[
            "N",
            "L",
            "relay departures",
            "repair changes per session",
            "voluntary changes (all seeds; not to the sharer)",
            "lost placements (all seeds)",
            "most changes of one viewer",
            "forwarders at their limit %",
            "largest fan-out",
            "over limit",
            "harness: errors / unsettled / preparing / transit / infeasible",
        ],
    );
    for (viewers, limit, row) in rows {
        println!(
            "| {viewers} | {limit} | {} | {} | {} ({}) | {} | {} | {:.0} | {} | {} | {} / {} / {} / {} / {} |",
            row.sum(|s| s.relay_departures),
            spread(row.per(|s| f64::from(s.repairs)), 1),
            row.sum(|s| s.voluntary),
            row.sum(|s| s.voluntary_other),
            row.sum(|s| s.lost),
            row.sessions.iter().map(|s| s.most_changes).max().unwrap_or(0),
            100.0 * ratio(row.sum(|s| s.at_limit), row.sum(|s| s.forwarder_instants)),
            row.sessions.iter().map(|s| s.max_outdeg).max().unwrap_or(0),
            row.sum(|s| s.over_limit),
            row.sum(|s| s.errors),
            row.sum(|s| s.unsettled),
            row.sum(|s| s.preparing),
            row.sum(|s| s.transit),
            row.sum(|s| s.infeasible),
        );
    }
}

fn notes(rows: &[(usize, u8, Row)], label: &str) {
    let mut printed = 0;
    for (viewers, limit, row) in rows {
        let mut kinds: std::collections::BTreeMap<String, (usize, String)> = Default::default();
        for session in &row.sessions {
            for note in &session.notes {
                let kind: String = note.split(" seed ").next().unwrap_or("").to_string();
                let entry = kinds.entry(kind).or_insert((0, note.clone()));
                entry.0 += 1;
            }
        }
        for (kind, (count, example)) in kinds {
            println!("- {label} N={viewers} L={limit}: {kind}: {count} times; first: {example}");
            printed += 1;
        }
    }
    if printed == 0 {
        println!("- {label}: no notes");
    }
}

fn grid(model: &Connectivity, sizes: &[usize], limits: &[u8], execute_up_to: usize) {
    let started = std::time::Instant::now();
    let mut rows = Vec::new();
    let mut executed = Vec::new();
    for &viewers in sizes {
        for &limit in limits {
            let options = Options {
                limit,
                budget: budget(viewers),
                all_pairs: true,
                execute_stage1: false,
                verbose: false,
                timing: None,
                race_ms: None,
                depth_first: false,
                second_trial: SecondTrial::Off,
                cold: false,
            };
            rows.push((viewers, limit, run_row(model, viewers, options)));
            if viewers <= execute_up_to {
                let options = Options {
                    all_pairs: false,
                    execute_stage1: true,
                    ..options
                };
                executed.push((viewers, limit, run_row(model, viewers, options)));
            }
            eprintln!(
                "{} N={viewers} L={limit} done at {:?}",
                model.name,
                started.elapsed()
            );
        }
    }
    println!(
        "\n## {} connectivity (expected connectable pairs {:.0}%)",
        model.name,
        100.0 * model.expected_pair_success()
    );
    placement_table(model, &rows);
    bounds_table(model, &rows);
    stage1_table(model, &rows);
    executed_table(model, &rows, &executed);
    stage2_table(model, &rows);
    behaviour_table(model, &rows);
    println!("\n### Notes ({})\n", model.name);
    notes(&rows, "planner");
    notes(&executed, "stage 1 executed");
    let means: Vec<f64> = rows
        .iter()
        .map(|(_, _, row)| mean(&row.per(|s| ratio(s.total, s.placed))))
        .collect();
    eprintln!(
        "{} finished in {:?}; mean depths {means:?}",
        model.name,
        started.elapsed()
    );
}

/// Prints the first four-viewer base session by default.
/// Select another with `STUDY_TRACE=seed,viewers,limit[,execute]`.
#[test]
#[ignore = "study: one traced session"]
fn trace() {
    let spec = std::env::var("STUDY_TRACE")
        .unwrap_or_else(|_| format!("{},4,2", seed_of(&BASE, 4, 0)));
    let parts: Vec<u64> = spec.split(',').map(|p| p.trim().parse().unwrap()).collect();
    let (seed, viewers, limit) = (parts[0], parts[1] as usize, parts[2] as u8);
    let tag = seed >> 48;
    let model = [PESSIMISTIC, BASE, OPTIMISTIC][(tag.max(1) - 1) as usize];
    let script = Script::draw(seed, viewers, &model);
    println!(
        "{} seed {seed}: source {} classes {:?}",
        model.name, script.source, script.classes
    );
    let session = study::run(
        &script,
        Options {
            limit,
            budget: budget(viewers),
            all_pairs: false,
            execute_stage1: parts.get(3) == Some(&1),
            verbose: true,
            // Timed: `STUDY_TRACE_F` = failure ms (success and proof 500 ms);
            // `STUDY_TRACE_RACE` = P1 head start ms.
            timing: std::env::var("STUDY_TRACE_F").ok().map(|f| driver::Timing {
                success_ms: 500,
                failure_ms: f.parse().unwrap(),
                proof_ms: 500,
            }),
            race_ms: std::env::var("STUDY_TRACE_RACE")
                .ok()
                .map(|h| h.parse().unwrap()),
            depth_first: std::env::var_os("STUDY_TRACE_DEPTH").is_some(),
            second_trial: SecondTrial::Off,
            cold: std::env::var_os("STUDY_TRACE_COLD").is_some(),
        },
    );
    for note in &session.notes {
        println!("note: {note}");
    }
}

/// Would keeping every confirmed pair do what attempting one pair does? The
/// stage 1 rows at L = 2 with the same options as `study`, so its two
/// existing columns must reproduce, beside the released-pairs counterfactual.
#[test]
#[ignore = "study: released pairs, a few minutes"]
fn released_pairs() {
    for model in [PESSIMISTIC, BASE, OPTIMISTIC] {
        let rows: Vec<_> = [8, 16, 32]
            .into_iter()
            .map(|viewers| {
                let options = Options {
                    limit: 2,
                    budget: budget(viewers),
                    all_pairs: true,
                    execute_stage1: false,
                    verbose: false,
                    timing: None,
                    race_ms: None,
                    depth_first: false,
                    second_trial: SecondTrial::Off,
                    cold: false,
                };
                (viewers, 2, run_row(&model, viewers, options))
            })
            .collect();
        println!(
            "\n## {} connectivity (expected connectable pairs {:.0}%)",
            model.name,
            100.0 * model.expected_pair_success()
        );
        stage1_table(&model, &rows);
        released_table(&model, &rows);
        let harness: u32 = rows
            .iter()
            .map(|(_, _, row)| row.sum(|s| s.errors + s.unsettled + s.infeasible + s.transit))
            .sum();
        println!("\nharness errors / unsettled / infeasible / transit, all rows: {harness}");
    }
}

#[test]
#[ignore = "study: full run, several minutes"]
fn study() {
    if part("base") {
        grid(&BASE, &SIZES, &LIMITS, 32);
    }
    if part("sensitivity") {
        for model in [PESSIMISTIC, OPTIMISTIC] {
            grid(&model, &SIZES, &[2], 32);
        }
    }
}

fn admission_row(uplink: u32, rule: admission::Rule, o: [f64; 8]) {
    let [wanted, placed, unlimited, in_trial, standing, started, failed, waited] = o;
    println!(
        "| {uplink} | {rule:?} | {placed:.1} / {wanted:.0} | {unlimited:.0} | {in_trial:.0} | {standing:.0} | {started:.1} | {failed:.1} | {waited:.0} |"
    );
}

const ADMISSION_COLUMNS: [&str; 9] = [
    "uplink (kbit/s)", "rule", "placed at end / wanted", "flow-seconds unlimited",
    "limited, trial open", "limited, standing", "trials started", "failed", "seconds waited",
];

fn outcome_values(o: admission::Outcome) -> [f64; 8] {
    [o.wanted as f64, o.placed as f64, o.unlimited as f64, o.limited_trial as f64,
        o.limited_standing as f64, o.started as f64, o.failed as f64, o.waited as f64]
}

#[test]
#[ignore = "study: admission at one sender, a count against a rate"]
fn admission_units() {
    use admission::*;
    let seconds = 400;
    for (title, demands) in [
        ("its own picture, eight viewers twenty seconds apart", one_picture()),
        ("its own picture and a forwarded one, three viewers each", two_pictures()),
        ("four viewers of its own picture come and go, then ten small flows of a forwarded one", small_after_large()),
        ("five viewers of its own picture, then three of a forwarded one", another_picture()),
    ] {
        header(
            &format!("Admission at one sender: {title}. {seconds} s, content always moving"),
            &ADMISSION_COLUMNS,
        );
        for uplink in UPLINKS {
            for rule in RULES {
                admission_row(uplink, rule, outcome_values(run(rule, uplink, &demands, &steady(2, seconds), &[], seconds)));
            }
        }
    }
    // The control: where every flow costs the same, the rate rule is the trial rule.
    for uplink in UPLINKS {
        let run = |rule| run(rule, uplink, &one_picture(), &steady(1, seconds), &[], seconds);
        assert_eq!(run(Rule::Trial), run(Rule::Rate), "uplink {uplink}");
    }
}

#[test]
#[ignore = "study: admission at one sender, content mostly still"]
fn admission_quiet_content() {
    use admission::*;
    let seconds = 900;
    let seeds = seeds(8) as u64;
    header(
        &format!("Admission at one sender: its own picture, eight viewers twenty seconds apart. {seconds} s, content mostly still, mean of {seeds} seeds"),
        &ADMISSION_COLUMNS,
    );
    for uplink in UPLINKS {
        for rule in RULES {
            let mut sum = [0.0; 8];
            for seed in 0..seeds {
                let o = outcome_values(run(rule, uplink, &one_picture(), &bursty(1, seconds, seed), &[], seconds));
                for (total, value) in sum.iter_mut().zip(o) {
                    *total += value;
                }
            }
            admission_row(uplink, rule, sum.map(|total| total / seeds as f64));
        }
    }
}

#[test]
#[ignore = "study: admission at one sender, an uplink that halves now and then"]
fn admission_uplink_dips() {
    use admission::*;
    let seconds = 900;
    let seeds = seeds(8) as u64;
    header(
        &format!("Admission at one sender: its own picture, eight viewers twenty seconds apart. {seconds} s, content always moving, an uplink that halves for eight seconds about every five minutes, mean of {seeds} seeds"),
        &ADMISSION_COLUMNS,
    );
    for uplink in UPLINKS {
        for rule in RULES {
            let mut sum = [0.0; 8];
            for seed in 0..seeds {
                let o = outcome_values(run(rule, uplink, &one_picture(), &steady(1, seconds), &dips(seconds, seed), seconds));
                for (total, value) in sum.iter_mut().zip(o) {
                    *total += value;
                }
            }
            admission_row(uplink, rule, sum.map(|total| total / seeds as f64));
        }
    }
}

#[test]
#[ignore = "study: admission in a room of several senders"]
fn admission_room() {
    use admission::*;
    let (people, seconds, every) = (12, 300, 5);
    let seeds = seeds(8) as u64;
    let rules = [Rule::Count, Rule::Trial, Rule::RateOverCount, Rule::Rate, Rule::RateThenCount];
    for (name, uplinks, model) in [
        ("all five uplinks", &UPLINKS[..], BASE),
        ("the three smallest uplinks", &UPLINKS[..3], BASE),
        ("all five uplinks", &UPLINKS[..], PESSIMISTIC),
    ] {
        header(
            &format!("Admission in a room: {people} people, every sharer watched by all the others, one arrival every {every} s. {seconds} s, content always moving, {name}, {} connectivity, mean of {seeds} seeds", model.name),
            &["pictures", "rule", "placed at end / wanted", "picture-seconds clean", "limited", "none", "trials started", "failed"],
        );
        for pictures in [1, 2] {
            for rule in rules {
                let mut sum = [0.0; 7];
                for seed in 0..seeds {
                    let drawn = drawn_room(seed, people, pictures, every, uplinks, &model);
                    let o = room(rule, &drawn, seconds);
                    if pictures == 1 && rule != Rule::Count {
                        // The control: one picture, and every rule with a trial agrees.
                        assert_eq!(o, room(Rule::Trial, &drawn, seconds), "seed {seed} {rule:?}");
                    }
                    let values = [o.wanted, o.placed, o.clean as usize, o.limited as usize, o.none as usize, o.started, o.failed];
                    for (total, value) in sum.iter_mut().zip(values) {
                        *total += value as f64;
                    }
                }
                let [wanted, placed, clean, limited, none, started, failed] = sum.map(|total| total / seeds as f64);
                println!("| {pictures} | {rule:?} | {placed:.1} / {wanted:.0} | {clean:.0} | {limited:.0} | {none:.0} | {started:.1} | {failed:.1} |");
            }
        }
    }
}

/// Which viewer lacked which picture and when, for one drawn room: `STUDY_SEED` (default 19).
#[test]
#[ignore = "study: admission in one room, the seconds without a picture"]
fn admission_room_gaps() {
    use admission::*;
    let seed = std::env::var("STUDY_SEED").ok().and_then(|s| s.parse().ok()).unwrap_or(19);
    let drawn = drawn_room(seed, 12, 2, 5, &UPLINKS, &BASE);
    println!("
seed {seed}, uplinks {:?}", drawn.uplinks);
    for rule in [Rule::Count, Rule::Trial, Rule::Rate, Rule::RateThenCount] {
        let mut gaps = std::collections::BTreeMap::<(usize, usize), Vec<u64>>::new();
        let o = room_with(rule, &drawn, 300, |second, viewer, picture| {
            gaps.entry((viewer, picture)).or_default().push(second);
        });
        println!("{rule:?}: placed {} / {}, trials {} failed {}", o.placed, o.wanted, o.started, o.failed);
        for ((viewer, picture), seconds) in gaps {
            println!("  viewer {viewer} picture {picture}: {} s without, {}..={}", seconds.len(), seconds[0], seconds[seconds.len() - 1]);
        }
    }
}

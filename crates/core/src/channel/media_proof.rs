use crate::{host::RoomProjection, transport::Flow, wire::PublicationInfo};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

pub(super) fn validate<'a>(
    incoming: &[Flow],
    publications: &BTreeMap<Uuid, &PublicationInfo>,
    previous: Option<&RoomProjection>,
    others: impl Iterator<Item = &'a RoomProjection>,
    mut lease_allowed: impl FnMut(&Flow, bool) -> bool,
) -> Result<(), &'static str> {
    if publications.is_empty() && incoming.is_empty() {
        return Ok(());
    }
    let flows: BTreeMap<_, _> = incoming.iter()
        .map(|flow| (flow.id, flow))
        .collect();
    // Reuse the incoming lineage index instead of copying every other room's leases.
    if flows.len() != incoming.len() {
        return Err("invalid_room_projection");
    }
    for other in others {
        if other.publications.iter().any(|p| publications.contains_key(&p.id))
            || !flows.is_empty() && other.flows.iter().any(|flow| flows.contains_key(&flow.id))
        {
            return Err("invalid_room_projection");
        }
    }
    if flows.is_empty() {
        return Ok(());
    }
    let previous: BTreeMap<_, _> = previous.into_iter()
        .flat_map(|projection| &projection.flows)
        .map(|flow| (flow.id, flow))
        .collect();
    let mut inputs = BTreeSet::new();
    for flow in incoming {
        if !lease_allowed(flow, previous.contains_key(&flow.id))
            || !inputs.insert((flow.publication_id, flow.receiver, flow.selected))
            || !publications.contains_key(&flow.publication_id)
            || previous.get(&flow.id).is_some_and(|old| {
                old.publication_id != flow.publication_id
                    || old.sender != flow.sender
                    || old.receiver != flow.receiver
                    || old.input_flow_id != flow.input_flow_id
            })
        {
            return Err("invalid_room_projection");
        }
    }
    let mut shadow_roots = BTreeMap::new();
    for flow in incoming {
        let source = publications[&flow.publication_id].session_id;
        if flow.receiver == source {
            return Err("invalid_room_projection");
        }
        let root = match flow.input_flow_id {
            None if flow.sender == source => true,
            Some(input_id) => {
                let input = flows.get(&input_id).ok_or("invalid_room_projection")?;
                if input.publication_id != flow.publication_id
                    || input.receiver != flow.sender
                    || (flow.selected && !input.selected)
                {
                    return Err("invalid_room_projection");
                }
                input.selected
            }
            None => return Err("invalid_room_projection"),
        };
        // One prepared branch may introduce transit without an incumbent.
        // Its new leaves still replace selected inputs, and every root
        // attaches to the same unchanged input (or the publication source).
        if !flow.selected
            && ((!inputs.contains(&(flow.publication_id, flow.receiver, true))
                // The lease pass refused a reused id whose lineage changed.
                && !previous.get(&flow.id).is_some_and(|old| !old.selected)
                && !incoming.iter()
                    .any(|output| !output.selected && output.input_flow_id == Some(flow.id)))
                || (root
                    && shadow_roots
                        .insert(flow.publication_id, flow.input_flow_id)
                        .is_some_and(|anchor| anchor != flow.input_flow_id)))
        {
            return Err("invalid_room_projection");
        }
    }
    // Each flow has one input. Following that chain is enough to prove a
    // source path and reject cycles, including a shadow through its own old branch.
    for flow in incoming {
        let mut path = BTreeSet::new();
        let mut current = flow;
        loop {
            if !path.insert(current.receiver) {
                return Err("invalid_room_projection");
            }
            let Some(input_id) = current.input_flow_id else {
                break;
            };
            current = flows[&input_id];
        }
    }
    Ok(())
}

//! Request-scoped views of the room owner's accepted routing projection.
use crate::wire::FlowState;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomTopology {
    pub binding_id: Uuid,
    /// A current forwarding lease, not room Read permission or a separate participant role.
    pub transit_session: Option<Uuid>,
    pub session_ids: Vec<Uuid>,
    pub pairs: Vec<RoomPair>,
    pub screen: Option<ScreenTopology>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomPair {
    pub first: Uuid,
    pub second: Uuid,
    pub confirmed: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenTopology {
    pub publication_id: Uuid,
    pub source_session_id: Uuid,
    pub edges: Vec<ScreenEdge>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct ScreenEdge {
    pub sender: Uuid,
    pub receiver: Uuid,
    pub selected: bool,
    #[serde(default, deserialize_with = "FlowState::read_proof")]
    pub proof: Option<FlowState>,
    pub presentation: bool,
}

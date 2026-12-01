# ADR-0020: One Vocabulary For Extension

- Status: accepted

## Decision

A program joins as a participant through the same interface as a person's client.
An activity runs as a sandboxed webpage with a small message channel to its
host. The room writer checks participant requests against current room
permissions; an activity uses only operations its host exposes. The room
writer keeps control of room state and runs only Piik code, because other
people in the room are affected by code they never approved and stored
history cannot be undone.

## References

- [Matrix client-server API](https://spec.matrix.org/latest/client-server-api/)
- [Discord Activities](https://discord.com/developers/docs/activities/overview)

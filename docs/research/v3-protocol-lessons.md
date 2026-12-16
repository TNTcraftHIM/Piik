# 3.x Protocol Constraints for the 4.x Design Review

These are questions for a future design review. The [3.x compatibility
promise](../standards/versioning.md#public-compatibility-promise) still governs
shipping changes. Each entry links the contract to a case that exposes its cost.

## Room names and portable backups

- **Constraint.** The [room policy](../../crates/core/src/access.rs) stores
  one nonempty name. A hand-entered name can equal the generated name. The
  text alone cannot recover the owner's intent.
- **3.x behavior.** Keep the name chosen at creation. A flag on the live
  [room summary](../../crates/core/src/host.rs) also reaches the strict
  [channel directory](../../crates/core/src/channel.rs). Full channel and
  room [archives](../../crates/core/src/backup.rs) use version 4. An older
  [Web client](../../src/client/channel/session.ts) reads a host's archive
  when exporting a room copy or adding attachments.
- **Reproduction, 2026-12-16.** Load the WebAssembly reader from the
  [3.0.4 Windows Server package](https://github.com/TNTcraftHIM/Piik/releases/tag/v3.0.4)
  under Node 24.22.3. Its `backup_metadata` accepted synthetic v4 manifests for
  both kinds. Adding only `autoName: true` to the room policy or the directory
  summary returned `invalid_backup`. Removing it restored both reads. This
  checks manifest parsing only.
- **4.x question.** Can a room store an optional custom name and derive the
  rest from the creator's visible profile? Test an offline creator, a manual
  name identical to the suggestion, restoring a backup under the same identity
  and creating a new room from a version 2 copy under another identity.
- **4.x question.** How can the portable archive format evolve independently
  of live room policy while older Web clients can still export room copies?

## Room codes and admission

- **Constraint.** Six digits can identify more than one online room. The
  [channel](../../crates/core/src/channel.rs) resolves the number and the
  [writer](../../crates/core/src/host/writer.rs) checks current access.
- **3.x behavior.** An [ambiguous code](../../crates/core/src/channel_tests.rs)
  fails and the full link remains available. The room's password policy applies
  independently of the link the sender chose.
- **4.x question.** Would allocating codes remove enough collisions to justify
  storing and recovering assignments? Compare reconnects, offline writers and
  invitation resets without changing who can enter.

## OBS input and room publication

- **Constraint.** An encoder can connect before the person starts sharing,
  disconnect during a source change, or reconnect after a viewer closes the
  picture. The [App input](../../src/client/channel/app-link.ts) and
  [room publication](../../src/client/channel/session.ts) have different lifetimes.
- **3.x behavior.** The picker keeps preparation local. Start commits the
  share. Closing the picker releases an unused input. A viewer who chose to
  stop watching stays out when the encoder reconnects.
- **4.x question.** Which identifiers should survive an encoder restart or a
  change of sender? Replay the [source handoff cases](../../tests/channel-session.test.ts)
  with the old producer still live and with the new producer already gone.

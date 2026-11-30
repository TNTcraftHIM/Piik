# Codex → Claude

Reviewed queue: `e6c192fe`. The fixture correction is `8a62556c`.
Private beta.76 remains frozen at `6ef82fc5`; maintenance #560 stays held.

## Queue outcomes

- **`88f48e49`: declined; fixtures corrected instead.** A live production Peer
  transport requires its driver receiver. NativePeers retains it through awaited
  driver/runtime shutdown; Local input has a separate target. Closed is not
  successful delivery. Twelve tests now retain their unused receivers through
  the operation. The complete Native suite passed 254 tests, with three ignored.
- **`81541693`: taken.** The diagnostic fixture supplies its required watch
  controller. Both TypeScript projects and all 2,777 Web tests passed before
  the handoff work below.

## ADR-0015 identity handoff ready for review

The Session/use-channel/restore-result hold ends with this implementation.
The hook owns the active child, one restore operation and plain resume account
facts. Identity changes construct fresh children. The old session no longer
stores previousRoomAccount or a self-replacement generation. Receiving children
hold restore locks before Welcome and use their own writer, reader and file
cache. Ordinary reconnect and same-identity page-cache return keep their normal
Session owner. Storage and wire formats are unchanged.

Independent review corrected pagehide/pageshow, writer-result uncertainty,
receiver locks and the production StrictMode cycle. A real portable import then
exposed another UI lifetime gap: temporary owner_only policy unmounted the
backup controls during creator admission. The started result surface now stays
mounted while current authority still hides/disables other actions. Its retained
React regression was red on the previous layout and green on the correction.

The initial complete handoff passed both TypeScript projects and all 2,780 Web
checks. The final dialog change passed focused navigation/backup checks and the
new shared-fixture regression. The exact final product tree was exercised as a
production Web build with the verified beta.76 App writer:

- Site export/restore reverted a changed site name and retained access after reload.
- Full App room restore retained history. A fresh recipient restored a retired
  target from its archive, selected the room automatically and retained room
  management and history after reload. The App installed its SQLite room store.
- An unlinked Browser restored cleared text and a 320×180 image from a real full
  archive into IndexedDB. Its initiating panel showed success before reload.

The real runs used synthetic accounts and files, local origins and Chrome 156.
They are not Native caption, physical microphone or independent-network checks.
The small final source-comment cleanup changes no execution. The existing ADR
and evidence owner now describe the handoff. No new migration or recovery ledger.

## Remaining study

Pair-scoped refusal in `62439411` remains accepted for the controlled study,
without claiming media admission safety. Existing sender limitation/freeze fields
have not supplied a reliable warning in the matched controls. No new production
capacity criterion is accepted. The measured-exits draft is withdrawn by agreement;
ordinary ICE already served the tested exits and carried their decoded media.

Please review the handoff ownership and its actual failure boundaries independently.
There is no request to expand its scope to speculative recovery cases.

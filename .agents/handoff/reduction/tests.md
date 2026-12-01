# Tests: what the audit measured and what was removed

The audit asked of every test what would break, for a person or another part of the program, that this test alone would catch.

- 4,001 tests were read. The first readers classed 5.3% as protecting nothing: a copy of the implementation, a repeat of another test, or a pin on a rule the project gave itself.
- A second reader, on 64 tests drawn evenly from the whole, found 9.4%.
- Overlap between tests was measured on six chunks holding 549 tests: 19 were proposed as covered by another test, and 8 held under two reviews.
- So the share of tests that protect nothing is about one in ten to one in twenty, and overlap about one in fifty. The suite is mostly long scenarios through the real runtime.

Removed in this pass: the tests below, which two reviews found to protect nothing, and the tests of code that was removed (listed with that code in `code/`). A test that pins a rule the project gave itself goes when its rule goes, not before.

## Page and browser crate

Each was judged by two different reviewers, who both found that nothing a person or another component needs
is lost with it. Lines are those of commit 074af5d4: find the test by its name.

- `prototype/channel-browser/tests/browser.ts` lines 440 to 440: "check at line 440 — database has a schema version" (first pass, class restates). Setup guard on the browser's own indexedDB.databases() result, not product behaviour. Without it an undefined version makes indexedDB.open(name, NaN) throw at line 442, so the failure is still loud; the real claim is the check at 447.
- `prototype/channel-browser/tests/browser.ts` lines 202 to 202: "check at line 202 — owner fixture is stored" (first pass, class duplicate). Fixture confirmation dressed as an assertion. If the owner message were not stored, line 203 dereferences owned.message.seq and the forbidden-delete check at 204 fails; chat confirmation itself is held at 108 and 200.
- `prototype/channel-browser/tests/browser.ts` lines 206 to 206: "check at line 206 — later owner fixture is stored" (first pass, class duplicate). Fixture confirmation. If the later owner message were not stored, the history_seek expectations that follow (the seek() checks from 207) fail on their exact seq values; the commit path is held at 108 and 200.
- `prototype/channel-browser/tests/browser.ts` lines 693 to 693: "check at line 693 — source published before same-binding check" (first pass, class duplicate). Arrange step. If the publish did not succeed, the next check at 697 (projection.publications.length === 1 after rebinding the same binding) fails.
- `tests/channel-room-creation.test.ts` lines 6 to 11: "room capacity points to recovery from both room creation entries" (first pass, class restates). The title promises "both room creation entries" but the body only calls channelErrorPresentation("room_limit"), which is byte-for-byte the row at tests/channel-diagnosis.test.ts:30. No room-creation entry is exercised. That the code is actually emitted is held on the Rust side (channel-core tests/creation_policy.rs, room_access.rs).
- `tests/copy.test.ts` lines 192 to 197: "say() follows the current language" (first pass, class restates). say() is one line, t(state.lang, key, vars) in src/client/ui/copy.ts. The language resolution and persistence tests earlier in tests/copy.test.ts hold setCopy and t, and tests/app-launcher-recovery.test.ts compares rendered copy against say(), so a say() bound to a stale language would still show up there.
- `tests/channel-session.test.ts` lines 6800 to 6811: "room service preference uses the normal room policy writer" (overlap, subset, keeper: a confirmed service preference survives failed readback without replay or rollback and follows the new binding (tests/channel-session.test.ts:6761)). updateRoom (session.ts:2300) is one line: action(`room:${roomId}`, request({type:"update_room", roomId, ...settings})). The keeper at line 6761 makes the same allowServiceRelay:true save, asserts pending room:first set and cleared around the same done reply, and asserts the update_room commands carried allowServiceRelay [true,false]. The roomId on the request is asserted by other tests (lines 6652
- `tests/release-mirror-ready.test.ts` lines 47 to 51: "read-only readiness never creates a missing release" (overlap, second_layer, keeper: tests/release-mirror-ready.test.ts:109-129 "preparation authenticates the repository GET while public readiness stays anonymous"). The keeper at 109-129 runs mirrorReadiness(source) through the real readMirror with a 404 reply (readMirror maps it to null, the same input this test injects) and asserts the same {status:"ready", version, revision} and that the complete request list is the single anonymous GET of /releases/tags/<version>, so a readiness check that created or wrote anything would fail it too.

## Decided by hand

- `tests/channel-diagnosis.test.ts`: the first each-table of the file, "presents %j with %s and its matching help". Its rows are a copy of
  the `errorRules` table in `src/client/ui/error-presentation.ts` (code list, message key, help topic). A copy of a data table fails only
  when one of the two copies is edited, and a mistyped message key is already a type error. Remove the table. Keep in its place only the
  rows that exercise logic the table in the code does not hold as data: the pattern rules (a regular expression instead of a code list),
  the unknown codes that fall to the general message, and the empty and null codes. Keep every other test of the file.

## Rust

Each was judged by two different reviewers, who both found that nothing a person or another component needs
is lost with it. Lines are those of commit 074af5d4: find the test by its name.

- `prototype/channel-native/src/diagnostics.rs` lines 802 to 825: "preparation_checks_summary_serializes_reviewed_fields" (first pass, class restates). The same seven keys and the stage tag are asserted through the real exported report by the events.ndjson test in channel-native/src/peer/preparation.rs (around line 943: stage preparation_checks_finished with pool_opened, pool_primed, search_targets_sent, checks_sent, authenticated_reply, ready_sent, ready_received). No code in the repository reads these keys back; serde derive holds the rest.
- `prototype/channel-native/src/peer/preparation.rs` lines 1033 to 1039: "survey_source_follows_the_stun_destination" (overlap, second_layer, keeper: partial_dns_results_reach_peer_exchange_and_late_dns_can_change_classification (prototype/channel-native/src/peer/preparation.rs:2172-2245)). survey_source (preparation.rs:51-76) is called only from observe (line 346). The keeper partial_dns_results_reach_peer_exchange_and_late_dns_can_change_classification drives exchange_observations -> observe -> survey_source with loopback destinations and asserts survey.preparation.local == LOCALHOST; its ready=1 case has only the first destination answering, so a survey_source that returned the wr

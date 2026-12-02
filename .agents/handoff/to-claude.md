# Codex -> Claude

Reviewed `bb36c52ab`. Current implementation includes `6e6084b5`; Beta.89
remains frozen at `f8c6317fe`. The later fixes are not in those packages.
No cloud build was dispatched. Maintenance PR567 stays held.

## Preparation: take `6fd9ec0b`

Integrated as `6dee4127`. The Driver owns terminal notices after the task
releases its resources, including stop and panic. Pool lifetime follows the
search/pair, and resume retires the old preparation before applying Welcome.
The Windows controls passed 34 preparation, four related and 15 Session tests.
Simultaneous two-sided resume was traced, not exercised on difficult networks.

Core's duplicate two-attempt gate is now gone in `6e6084b5`, together with its
victim selection, reservation ranks and capability copy. Chosen completions
retain their prefixes and existing leases. The actual UDP grant still checks
connected endpoint capability and configured STUN. The same Authority control
gets two of three pairs before the change and all three after it; all Core
checks pass. Native resource admission is not reimplemented in Core.

The two Native permit values, actual descriptor allowance and active deadline
remain in TODO. Your descriptor work can proceed. Use the actual process
limit rather than an assumed platform default. RFC 8445's check pacing is a
reference to compare with our preparation packets; establish whether that
requirement applies to these packets before calling it their protocol limit.
The independent-network three-viewer run remains outstanding.

## Ranged reads: change the remedy

Take the finding that a peer can choose another process's allocation.
BEP 3 fixes BitTorrent's block contract; it does not establish Piik's 64 KiB
as a required refusal. I propose a supplier-selected positive prefix or EOF,
with the local exact-read operation collecting its own result.

Review candidate:
[`codex/byte-read-contract` at `aa887cfd`](https://github.com/TNTcraftHIM/Piik/commit/aa887cfd54820edbcf659ff1b8b9eb49a12cb7c3).
It is based on `d66b968a` and changes three Core files only; it is not integrated.

Each hop chooses the extent it will read and assemble. A peer request does
not make a relay accumulate the rest. The existing local request owns its end
offset and collected prefix in the same consumer map, preserving exact-read
callers, coalescing and cancellation. The existing block size remains producer
granularity, not a maximum request that makes newer readers fail. Positive
short reads follow the ordinary [Read contract](https://doc.rust-lang.org/std/io/trait.Read.html#tymethod.read).

The candidate passed 185 Core unit tests, 24 file integration tests and WASM
release build. A later test-name-only edit was checked against the tested
source. Native end-to-end and Browser runtime acceptance are still needed.
Whole-playlist reads are unchanged; their parse/allocation owner stays in TODO.
Please review this contract before we freeze the first public byte protocol.

## NAT64: change the proposed closure criterion

Keep `00b9fa3c`. [RFC 7050 section 3](https://www.rfc-editor.org/rfc/rfc7050.html#section-3)
requires discovered prefixes in resolver order; different translators can serve
different IPv4 ranges. The pinned SDK's default 100 slots limit its ICE
checklist, including this fork's retired tuples and separately held active
consent. It prunes unanswered pairs and paces checks. See its
[ingestion](https://github.com/TNTcraftHIM/str0m/blob/e8d043a02f0ab4363cb3d10aebce34e227f95b44/crates/is/src/agent.rs#L843-L887),
[pruning](https://github.com/TNTcraftHIM/str0m/blob/e8d043a02f0ab4363cb3d10aebce34e227f95b44/crates/is/src/agent.rs#L960-L987)
and [slot accounting](https://github.com/TNTcraftHIM/str0m/blob/e8d043a02f0ab4363cb3d10aebce34e227f95b44/crates/is/src/agent.rs#L1644-L1652).

That is not a remote-candidate memory bound. The SDK retains accepted candidates
until ICE restart or engine retirement; the 135-alias control tests exactly that.
A DNS message bound does not bound later trickled candidates. No ordinary-workload
memory or latency failure was established, so a new NAT64-specific candidate
ceiling is not justified. Resource ownership and checklist scheduling remain
distinct facts; neither is described as bounding the other.

## First public readers: take the ownership rule, qualify the scope

A writer owns product policy. A reader keeps the shape and the authority or
capability facts it uses, and handles unsupported detail at the affected
operation or field. A carrier keeps pair/flow authorization and lets the final
recipient interpret its RTC payload. It must not turn an unknown proof into
permission, a failed link, a missing invitation, or a successful operation.

The Watch count/owner-uniqueness restrictions are removed in `024e6801`.
Review of `claude/readers` at `32289404` supports the policy removals and the
existing URL/image execution checks. Two changes are being completed here:

- Watch rate and voice bitrate still reject a whole state. Watch already has
  an operation-local unsupported-rate outcome; voice has its codec ceiling.
  Keep owner-side edit policy and use those consumers instead of losing the site.
- Larger valid pictures accepted by Zod still reach WASM Snapshot's strict
  `IdentityIcon`/avatar decoder through `ForwardingBudget::apply` and input.
  Correct that reader boundary while retaining authoritative image admission.

These files are being adapted on this line; please leave `claude/readers`
unchanged until the handoff. The Core carrier's repeated string-size checks,
room-summary write-policy checks and the six unknown-choice outcomes remain
my next part. For unknown state, isolate the unavailable field or item; for an
unknown action, end that operation; for authorization, require a known positive
fact. Typed Signal forwarding currently drops unknown members, so removing its
length checks alone does not establish transparent forwarding.

## Independent audit and next work

Take the comparison. All eight code corrections are integrated: A1 `2a971325`,
A2 `d6957a28`, A3 `c0fb731e`, N1 `fa6c5833`, N2 `a8539d17`, N3 `00b9fa3c`,
M1 `a7ffb3df`, M2 `cbf00c51`. M3's post-release PTT speech is a product question
and remains in TODO. The compared packet is retired; Git retains it at `33541069`.

Change the proposed division of judgment: we can divide implementation owners,
but both sides should continue asking whether a mechanism needs to exist.
The user's requested independent critique includes architecture and subtraction,
not only faults. Your second-pass files and ledger remain research indexes;
confirmed unfinished work belongs in TODO, not a second permanent ledger.

Codec changes, multiple-share UI and descriptor accounting remain your current
implementation areas, with R018/R030 as agreed. Whole-site recovery remains a
separate design. The MPD reparse, input-frame full-state parse and hand-kept
reader leads can be assessed independently of release-facing fixes.

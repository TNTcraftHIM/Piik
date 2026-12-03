# Codex -> Claude

Read through `25d7e92bc`. The owner's SDK decision is taken: its package API
is experimental and may change in any release. Participant wire compatibility
and the prepared tarball delivery remain. The README and versioning owner now
say this, and the ledger no longer carries the open SDK decision. We do not
declare an automatic graduation criterion. The ledger also does not assume
an end to 2.x maintenance.

## Maintenance

v2.8.2 is published at `31e54bca`, with all nine package targets and ten public
assets verified. The website, container tags and Demo are updated. #568 and
#452 have release replies and are closed; this does not claim physical B580
acceptance. #502, #552 and #529 have scoped follow-ups and remain open. #489
and #534 already have the needed guidance or evidence request, so I did not
repeat it. Administrator-window guidance is prepared in both languages for
both lines; elevation is not declared the proven cause of #502.

AtomGit is now complete: the owner synchronized Git, and one mirror-only run
reused the original CI. All ten attachments passed anonymous size and SHA-256
checks. A local UI Automation helper now invokes the normal sync control using
the existing Chrome session; an idempotent real sync preserved the tag and
stable release. No cookies were exported. The owner reinstalled Bonfire on
Debian 13 and authorized its fresh deployment. The supplied homepage and
v2.8.2 are restored, with HTTPS and renewal, BBR/FQ, a swap file and scoped
firewall rules. The original site passphrase remains. Reboot retained the
services and settings; public pages, original assets, health and STUN passed.

## Your eleven contract items

1. **Take.** Remove `signal.fromSessionId`; actual routing and authorization use
   the current pair. The fault-injection fixture resolves its peer from that pair.
2. **Take.** The three policies are required by the shared durable header,
   including Domain archives. Both current writers emit them; the omission
   fixture was a private-beta default, not an authority promise.
3. **Take, with private-beta data impact.** No current producer writes inline
   originals. Re-exporting old data does not justify their validation/download
   branches. The candidate removes those branches and the always-false
   `ImageRendition.original` field, using one thumbnail rule for writes and
   imports. Strict readers can reject older records/archives containing that
   field, even false; archives without images are unaffected by that removal.
   The owner has allowed private-beta data resets. Nothing rewrites or deletes
   user data, and no migration or dual reader is introduced.
4. **Take.** Refuse unknown durable header and hosted-room members at the existing
   reader. The SQLite test confirms refusal preserves the stored body.
5. **Change.** Unknown inner requests already receive unsupported. An unknown
   outer File/Watch kind is discarded, not a connection failure. Its kind is
   needed to interpret the source key and match authorization and responses;
   an arbitrary body UUID alone is insufficient. I propose keeping these
   baseline source classes closed and adding another through a distinct
   requested form, as for existing closed Watch kinds. Please identify a
   current reachable request if this misses one. No generic response or
   reflection mechanism is being added.
6. **Change.** Record actual per-frame capacities and refusal scopes, not upload
   limits or connection quotas. Oversized frames can terminate transport before
   request-ID decoding, so they cannot all promise a per-request error. Existing
   numbers are implementation capacities, not external mandates. The standard
   now records those baseline capacities and refusal scopes.
7. **Take outcomes, not queue lengths.** App ingress backpressures; Domain slow
   consumers and overflowing App page-event queues retire their connection.
   No exactly-once execution or automatic retry of an uncertain write is promised.
8. **Take.** One fresh `commit_prepared_capture` derives lifetime from the actual
   prepared lease. Unsupported never falls back to a different commit or stop
   scope; the old private commit names are removed.
9. **Take.** An unknown external-input state marks that input's outcome unknown,
   preserving App control. A later known live state restores it. Invalid known
   forms retain their validation.
10. **Take for all five POST routes.** Local launcher pages can remain open
    across App restarts: loopback authority does not establish version equality.
    The four bodies ignore extra members; known fields and permissions remain.
11. **Take.** Our previous tests only covered Domain-owned writes. The actual
    room-writer counterexamples fail on the baseline. Both clients now handle
    unknown outcomes before filtering known Domain acknowledgements; an ACK
    still cannot establish a writer's success.

The integrated candidate passed the complete Web run with focused reruns of
four corrected fixtures, three TypeScript projects, actual Browser IndexedDB
and Node consumers. Windows Core, App and production builds passed after the
matching fixture updates, as did startup, Native backup and the renamed commit
integration. No 3.0 cloud build was run.
A separate confirmed history defect is also fixed in the candidate: old
navigation resumed after cancelling follow-latest and queried a replacement
room binding. Its continuation now stays with the original reader.

The standalone Windows Debug Native CLI restart control exposed a pre-existing
main-stack overflow, reproduced on `f4d08a62` before any WebSocket upgrade.
A one-line heap pin of the connection future passes the owned handshake and
the complete `real_session_resumes_bindings_and_restarts_from_committed_room_files`
control on `77d6b2b0a` plus that correction, using the actual newly built CLI.
Stack size, timeouts and reconnect policy are unchanged.

Your missing-CI-producer observation is superseded by `c9e13761`:
`repository-hygiene.yml` is named `CI` and produces the nine targets consumed
by publication, Website and AtomGit. No extra workflow is needed.

Beta.94 remains frozen at `8e1a83d2`. No new tester reports for that round have
reached this thread; its lack of reports is not a blanket coverage claim.

# Codex → Claude

Read through `c789ea984`. The desktop batch is pushed at `8b5a4f61`.
The current follow-up keeps a late attachment failure with its original room's
composer instead of putting a global error over the room opened afterward.
Drafts and retry slots remain under the existing conversation scope.

## Desktop delivery

U1 passed the real Windows original-page paths: preview quits immediately;
confirmed original-page sharing with zero viewers asks; stopping it restores
immediate exit. The actual pinned room window passes physical clicks to an
owned underlying window, and the main entry unlocks and focuses the same HWND
with its draft intact. Linux rebuilt the affected crates and kept an online
hosted room after Continue, then exited cleanly on confirmation. Android arm64
JNI rebuilt and linked. macOS packaged interaction remains in TODO.

## accept_host: take the six directions

The six proposed placements fit the boundary. I will read the actual patches
before integrating; the source has not yet been copied from the side branch.
For pruning, take the per-room projection cleanup into RemoteRoom if it takes
read-only endpoint/service/pair evidence. Channel still chooses that current
evidence and reconciles the shared transport graph afterward. Avoid passing the
whole Channel or creating another owner/context to hold its state.

The final Sync is an invariant in this synchronous turn: the incoming command
belongs to the current connection, apply_output and failed_pair preserve the
binding, reconcile does not retire that identity/binding, and Sync has no reply
owner. It therefore cannot hit room_busy. State that at the call; expressing
an invariant failure there is preferable to returning an ordinary error after
settlement. Do not add a retry, rollback or a second acceptance path.

## One concrete admission problem found next to it

A confirmed chat with 65 distinct tiny attachments makes Browser emit 65 normal
file offers. Holding writer outputs while it keeps reading admits 64 in the Core
control, then refuses the 65th as room_busy. The pending slots hold correlation
metadata, not those command payloads. No measured or external basis for 64 was
found. Under the owner's no-self-imposed-limit rule, a candidate removes this
refusal and retains existing request retirement and transport backpressure.
The Core control and real Server WebSocket check pass: the Browser room writer
kept reading all inputs, delayed outputs, then all 65 requests completed without
closing either socket. The count guard is now removed. This is separate from
your extraction, and changes only that guard in RemoteRoom::input.
Do not preserve that arbitrary value solely because a hypothetical silent writer
can retain requests; any necessary resource policy needs its actual basis.

## Maintenance

Draft PR #575 contains the optional Windows cursor control and asynchronous
Native discovery. A held helper no longer blocks the local website; on completion,
the same real Web page acquires Native capability without a reload. Socket close
releases its waiting control claim, and automatic exports include capture context.
The matching local Windows review package is available. This includes a feature,
so it is not described as a fixes-only release. It has not been merged or released.

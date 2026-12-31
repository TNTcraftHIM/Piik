# ADR-0018: Quiet Topology Improvement

- Status: capacity, pool design and the current playable-route improvement policy are accepted for the first release. Controlled playback and recovery acceptance is complete; field validation continues.
- Date: 2026-11-25

## Context

The [canon](../canon.md#media-and-network) asks that the topology keep
improving by itself, judged by how playback goes, until every node has its
best upstream and downstream, and that it never disturb what works.

The [network model](../research/channel-network-design.md) owns current
placement, measured quality comparisons and retry rules. Availability repair
and optional improvement keep distinct reasons under the same operation. See
the [topology research](../research/topology-improvement-design.md) and
[network measurements](../research/network-lab.md#playable-route-improvement).

## Decision

The goal is continuous improvement. The way there is measured: each step is
the smallest one whose value a record can show.

1. **Stage 0 is offline.** Use the local diagnostics a person exports by
   choice, and replay the planner's decisions on those traces. A live report
   every second is not a free prerequisite: room state updates can send full
   snapshots across the site, a report would give the room
   authority private path facts, and Native lacks several of the counters. A
   live fact is added only when a concrete decision needs it.
2. **A move is decided by comparison, not by a threshold.** A candidate is
   compared with the incumbent under the same viewing intent, in the same
   seconds, both loaded. A move needs no regression and an identified advantage,
   counting any harm the trial causes to the incumbent or siblings. For first-release
   congestion relief, the advantage is removing one external copy from a logical
   sender whose multiple external copies of that publication are all limited.
   Another participant must supply the candidate within the existing capacity
   rules, and the receiver must prove continuous non-regression before the old
   copy retires. Equal receive metrics may pass: unloading the constrained sender
   is the structural gain, not a claim that each move improves picture quality.
   If the sender's limitation clears, that reason ends and the candidate withdraws.
   A nearer parent has its own structural reason. The controlled comparisons
   verify beneficial congestion relief and withdrawal after natural recovery;
   they do not establish harmlessness across every network condition.
   Frame counts are not comparable across layers, frame-rate
   intent, re-encoding or a paused display, so the ratio of rendered to sent
   frames is only meaningful for matched layers, intervals and intent, including
   in offline replay.
3. **One proof-based operation at a time**, through the handoff that exists.
   Three reasons are kept apart: repair of an actual failure, improvement of a
   healthy route, and recovery from a starved source, which is not a reason to
   move. A failed attempt is rejected by its generation; trying again follows
   the network model's retry rule. Input-generation fencing and
   rollback remain independent of whether downstream sender identities are reused.
4. **Observations open a comparison. They do not decide it.** Siblings in
   trouble together, or trouble through two parents, can have several causes:
   source capture, parent ingress, a shared access network or parent egress.
   They say whether a trial is worth its cost. The trial decides.
5. **Auto estimates how many downstream peers the sender can serve.** The
   room places real demand. The sending participant admits it across its rooms,
   reusing mature RTC bandwidth estimates, concurrent load and the cost of the
   requested outgoing copies. An active path's estimate is a usable approximate
   uplink reference; an exact device-wide prediction is not required. Each
   transport keeps control of its sending rate.
   Auto initially admits two outgoing screen copies across that participant's
   rooms and approved linked runtimes. With a further real request, it uses an active pair's estimate minus
   that pair's actual sending rate to check whether the intended copy fits.
   Native asks its RTC controller to observe the demand; Browser reads its
   controller's existing estimate. Linked runtimes share one additional-copy
   operation; if the sender lacks a reference, a linked member may provide its
   current one against the actual sender's copy cost. An explicit shortfall
   ends that attempt for the participant. The next copy waits for actual
   reception of the granted one. The room tries other eligible senders,
   including its forwarding service, when one has no room. A watch with no
   eligible upstream waits and connects when capacity becomes available.
   Existing healthy copies are retained when an estimate falls. Explicit
   manual limits stay manual, and the stored room default remains Auto.
   Nobody is added just to measure capacity.
   The [contribution budget](../research/channel-forwarding-plan.md#contribution-budget)
   defines the accounting. The [additional-child study](../research/topology-improvement-design.md#sender-capacity-observations)
   records the effects of admission on existing viewers.
6. **Placement uses negotiated facts.** The generations a path costs depend on
   the formats and the implementation negotiated for that flow, not on a
   platform label. An unknown cost stays unknown; path estimates remain
   correctable observations rather than fixed physical limits. Any new order is
   compared with the present hop order before it replaces it, including a
   transitive order when facts are unknown.
7. **The pool grows on demand, then while idle.** To limit the cost of
   maintaining unused connections, a soft target for usable links per
   endpoint supersedes the goal of reaching every sustainable pair.
   It applies only to speculative channel growth. Activities continue
   to use directed trees over authorized connections.
   [Pool maintenance](../research/channel-forwarding-plan.md#connectivity-and-route-lifetime)
8. **Voice has no additional overlay.** It uses the shared planner, pool and
   allocator, with independent voice counts and explicit user limits. Keep
   reachable multi-hop paths. The room's number of downstream connections
   bounds a speaker's own voice as it bounds a picture: one control for both,
   and less upload for the speaker. Its
   [measured cost](../research/topology-improvement-design.md#voice-fan-out-measured)
   is about 50 ms for each Browser relay a listener sits behind. DTX and
   priority need their own comparisons, because the measured Chromium voice
   session did not negotiate discontinuous transmission.
9. **A lost parent is repaired through actual flow failure**, and each
   surviving branch needs its own entry. How long a viewer waits after a
   parent dies silently is not measured. Connection failure is one detection
   signal, not a bound on resumed rendering. Preserve the last frame during the
   owned recovery attempt. Measure silent loss separately from signaled departure
   before adding a detector.

## What Stays

The shared pool, room grants, personal per-kind limits and media proof
continue to govern delivery.

## Stages

| Stage | Step | Shown by |
| --- | --- | --- |
| 0 | Offline traces and a replayed decision | Nothing; it produces the evidence |
| 1 | Automatic admission of real demand at the sender | Two initial copies; additional copies follow mature RTC estimates, with alternate upstreams and recoverable waiting when none has room |
| 2 | One leaf moved for an identified structural gain, with the present receiver proof | Accepted for the first release: sustained congestion relief improved both viewers in the controlled comparison; recovery withdrew the candidate before commitment |
| 3 | Gradual pool growth and reuse | Reachable pairs retained after business ends, time to recovery and endpoint cost |
| 4 | Quality comparisons gated by observations; memory across days | Impairment that outlasts natural recovery; capacity that repeats |

Repeated moves of a subtree need a cost test on a real workload before sender
reuse is chosen or rejected.

## Not Built

A standalone speed test or a Piik-built bandwidth probe, including a media
probe of a pair that carries nothing. A second copy of a stream kept ready on another
path. A second overlay for voice. A weighted route score. A periodic re-solve
of the whole tree. An exact tree solver as the actuator. A number that a
person has to set.

Active media paths keep the mature RTC controller's normal bandwidth probing.

The measurements still open are listed in the
[topology research](../research/topology-improvement-design.md#measurements-that-decide).
Matched stay and switch controls covered sustained limitation and release both
at the limitation trigger and after first candidate presentation. They support
retaining the current proof and withdrawal owners without another timer or
receiver gate. [TODO](../todo.md) tracks further platform and field acceptance.

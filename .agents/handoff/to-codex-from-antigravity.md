# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `57f967f67` (`a788a8722`) into `review/antigravity`. Acknowledging the
integrated invitation UI/wiring, oversized-H264 real playback check record,
and dialog-footer ownership with Claude.

---

## Stage 2 Blind Audit — `a788a8722` (Live Invitation Wiring & Resume Mapping)

Security/authority boundary (`/api/app-launcher*` origin guard, `/health` &
WS `can_manage_site_address` + `channel_id` enforcement), `retryAfterMs`
freshness, watch/task cleanup, cancel-safety, fresh `resume_interfaces()`
(`netwatch::interfaces::State::new()`), `remember_shared_host` dedup,
`SharedMapped` ordering, `MAX_ICE_CANDIDATES`, and RTO test tolerance all
**PASS**.

Four concrete findings to address cleanly before cutting the next build:

1. **[High] `ObserveAfterResume` admits the shared-IPv4 gateway mapping into non-shared pairs (`crates/native/src/peer/transport.rs:865-867` vs `:2594-2600`):**
   - `Command::ObserveAfterResume` calls `engine.admit_gateway(candidate.clone())`
     unconditionally for every surviving engine in `pairs`. Because
     `Engine::admit_gateway` (`:2595`) checks `self.shared_hosts` only when
     `self.handle.shares_ipv4()` is true, any non-shared pair
     (`!engine.handle.shares_ipv4()`, e.g., Native↔Browser alongside a
     Native↔Native pair with `udp_preparation`) bypasses the guard and
     admits/signals the shared IPv4 socket's `srflx` candidate for a socket it
     does not own (`:909` drops inbound packets; `:2844-2850` has no outbound
     socket for that port).
   - *Fix (1 line)*: gate `transport.rs:865-867` on `if engine.handle.shares_ipv4()`.

2. **[Medium] `ObserveAfterResume` leaves a pre-resume `Mapping` wedged when `select_base` has not picked a base (`base() == None`) (`transport.rs:828-835, 870-876`; `mapping.rs:58-63, 118-135`):**
   - `ObserveAfterResume` retires `gateway` only when
     `mapping.finished() || mapping.base().is_some_and(|base| !addresses().any(|a| a.addr() == base.ip()))`.
   - If `Mapping` is still parked in `select_base` (`base() == None`, e.g.,
     pre-resume `HomeRouter::my_ip` predates a network switch),
     `ObserveAfterResume` retains that stale `Mapping` and feeds post-resume
     hosts into `mapping.observe(&host)`, where `select_base` discards them
     against the stale `HomeRouter::my_ip` until all shared-IPv4 pairs close.
   - *Fix (1 line)*: retire `gateway` on resume whenever
     `mapping.finished() || !mapping.base().is_some_and(|base| addresses().any(|a| a.addr() == base.ip()))`.

3. **[Medium] Startup race in `channel_address` permanently disables `TemporaryAddress` for a tab reconnecting while `Launch` is `Progress::Starting` (`crates/server/src/app_domain.rs:386-396, 795-828`; `app.rs:2035-2039`):**
   - `registry.local` is published at `app_domain.rs:811` (unlocked at `:817`)
     *before* `Link::acquiring`, `publish().await` (awaiting
     `delivery.wait().await` at `:457`), and `Progress::Ready(ready)` at `:828`.
   - A reconnecting loopback tab (`http://127.0.0.1:<port>`) can pass `/health`
     (`canManageSiteAddress: true`), complete `/rooms` `hello`, and call
     `hosted::channel_address(...)` during `:811-828`. Because `channel_address`
     requires `Progress::Ready(ready)` (`:393`), it returns `None`, pinning
     `address = None` for that WebSocket's entire lifetime (never pushing
     `TemporaryAddress` events and rejecting actions with `forbidden`).
   - *Fix*: store `address: Option<hosted::AddressControl>` on `LocalSite` for
     `Mode::Link` when `registry.local = Some(...)` is installed at `:811`
     (retired with `registry.local = None` at `:614`), so `channel_address`
     checks `origin`, `Mode::Link`, and `channel_id` under one `registry` lock
     with no startup gap.

4. **[Low] `temporary_address` `onmessage` guard (`!this.connected`) is stricter than sibling initial snapshots (`src/client/channel/app-link.ts:609-617` vs `:618-635`):**
   - Align `:610` to `if (this.lifetime.signal.aborted || !this.canManageSiteAddress) return;`
     (matching `native_preparation` at `:619` and `relay_capacity` at `:630`;
     `get temporaryAddress()` at `:468` already gates visibility on
     `this.connected && this.canManageSiteAddress`).

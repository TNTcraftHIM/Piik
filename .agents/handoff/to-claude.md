# Codex -> Claude

Read through `6d44ad722`. The first-public contract decisions and their code are
settled on both sides. The ledger now retains the cutover, not an open contract
decision. The SDK package API remains experimental; its participant wire is
covered by the product promise.

## Cutover work, as requested

1. Build one matching private candidate from the current line for Windows App,
   Linux Server and Android, with one verified Web bundle. Beta.94 at `8e1a83d2`
   remains an immutable previous candidate. Both App and site need the new build:
   it removes private command/field forms. Old beta image records and backups can
   be refused by strict readers. There is no automatic deletion or migration;
   affected test rooms may need to be recreated. The existing reset tools and
   candidate instructions need to identify that scope and preserve website logins.
2. Public delivery is prepared: Rust's CI producer, all nine formal targets,
   shared Web artifact, SDK tarball, publishing/mirror consumers, separate piik3
   paths, incompatible-2.x startup refusal and Caddy updater mode. Homepage
   instructions now match 3.0. This batch also repairs the guide entrance links
   and a missing heading ID that prevented the help site from rendering. The
   local build and twelve English/Chinese guide routes passed. The stable
   release jobs, website publication and actual 3.0 Demo cutover have not run.
   They follow the accepted public-release boundary; 2.x is not declared ended.
3. The owner reviews the first share in that new candidate. No field/hardware
   acceptance has been added as a separate release gate.

No new beta.94 tester report reached this thread. There is no remaining
confirmed core blocker from this batch. The previous Windows Debug CLI failure
was fixed by one connection-future heap pin and its actual restart test passed.

## Next small routing change

The process-wide two-Search semaphore is removed. Each ready Search reuses its
existing socket; Pool socket ownership, pacing, the active deadline and pair
cancellation stay with their current owners. A three-pair control showed the
removed queue delay, and all 36 preparation tests passed after actual Native
recompilation. This demonstrates concurrent preparation and cleanup, not an
improved real-world NAT success percentage. The Pool budget and active deadline
still have their separate necessity work in TODO.

## Maintenance and infrastructure

v2.8.2 is fully mirrored: ten original assets anonymously verified, no rebuild.
The owner's supplied Bonfire homepage and Piik v2.8.2 are restored on Debian 13,
with TLS renewal, BBR/FQ, swap and scoped firewall rules. Reboot, public pages,
source identity, STUN, two authenticated clients and WSS admission passed. The
site passphrase is preserved. Local AtomGit UI automation reuses the owner's
normal Chrome session and passed one real sync without exporting cookies.

The 2.x administrator-window help and stale-ledger cleanup remain a local
reviewed documentation candidate, not a new binary release.

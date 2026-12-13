# ADR-0021 — Open self-signed Piik invitations directly in the App

- Status: accepted
- Date: 2026-12-13

## Context

Friends on a LAN or virtual LAN often share an IP address. Piik generates
a certificate for that listener on startup. The browser needs a
[secure context](https://www.w3.org/TR/secure-contexts/) for capture.
In 3.0.2 the launcher could finish checking a site and Android WebView
could still cancel the page load. A new certificate on every restart also
made a manual fingerprint check a recurring step.

## Decision

Open a Piik invitation in the App without asking the person to compare
fingerprints. Try platform certificate validation first. For a self-signed
leaf with an unknown issuer, check its signature, server usage, host and
validity, then check the Piik health marker without sending credentials or
the invitation. Saving a bookmark alone grants no access.

For an opened site, the launcher, embedded page and Native connection
share the certificate for that origin in memory. Opening the site again
can replace it after a host restart. Piik's own LAN listener supplies
its certificate directly. Browser access to App capabilities and room
admission still have their own checks.

## Consequences

This provides encryption without independent proof of the host's
identity. A party controlling the network could impersonate the site
during opening. See [RFC 7435](https://www.rfc-editor.org/rfc/rfc7435)
for the distinction. External browsers control their own warnings.
For a stable public address, use a trusted certificate with the
[reverse proxy](../../crates/server/README.md#run).

import { afterEach, expect, it, vi } from "vitest";
import { pagesFallbackStatus, pagesOriginStatus } from "../scripts/release-pages-origin.mjs";

const hosts = ["site.example", "www.site.example"];
afterEach(() => { vi.unstubAllEnvs(); });
const now = new Date("2026-12-17T08:30:00Z");
const site = { cname: hosts[0], https_enforced: false,
  https_certificate: { state: "approved", expires_at: "2027-01-12", domains: hosts } };

it("keeps Pages certificate status independent of proxy redirects and public HTTPS", () => {
  expect(pagesOriginStatus(hosts, () => site, now)).toMatchObject({ passed: true, httpsEnforced: false });
  const check = (fields: object) => pagesOriginStatus(hosts, () => ({
    ...site, https_certificate: { ...site.https_certificate, ...fields },
  }), now);
  expect(check({ state: "bad_authz", expires_at: "2026-12-11" })).toMatchObject({
    passed: false, reason: "expired_or_due_today", state: "bad_authz",
  });
  expect(check({ expires_at: "2026-12-17" }).reason).toBe("expired_or_due_today");
  expect(check({ expires_at: "2027-02-30" }).reason).toBe("unknown_expiry");
  expect(check({ state: "bad_authz" }).reason).toBe("certificate_not_approved");
  expect(check({ domains: hosts.slice(0, 1) }).reason).toBe("missing_hostname");
  expect(pagesOriginStatus(hosts, () => ({ ...site, cname: "different.example" }), now).reason)
    .toBe("unexpected_pages_domain");
});

it("reports missing metadata without leaking a failed CLI call or its output", () => {
  expect(pagesOriginStatus(hosts, () => { throw new Error("private stderr"); }, now))
    .toEqual({ passed: false, reason: "pages_metadata_unavailable" });
  expect(pagesOriginStatus(hosts, () => ({ cname: hosts[0] }), now)).toMatchObject({
    passed: false, reason: "unknown_expiry",
  });
});

const base = "https://owner.github.io/Project/";
const fallback = { cname: null, html_url: base };
const publicAssets = ["https://site.example/app.js"];

it("requires an explicitly detached domain and the repository's own project URL before fetching", async () => {
  vi.stubEnv("GITHUB_REPOSITORY", "Owner/Project");
  const request = vi.fn();
  for (const metadata of [{ ...fallback, cname: hosts[0] }, { html_url: base },
    { ...fallback, html_url: "https://owner.github.io/Other/" }, { ...fallback, html_url: "https://other.github.io/Project/" }]) {
    expect(await pagesFallbackStatus(request, publicAssets, () => metadata)).toMatchObject({ passed: false });
  }
  expect(request).not.toHaveBeenCalled();
});

it("requires direct fallback pages and assets under the project and docs paths", async () => {
  vi.stubEnv("GITHUB_REPOSITORY", "Owner/Project");
  const docs = base + "docs/";
  const html = (src: string) => new Response(`<script src="${src}"></script>`, { headers: { "content-type": "text/html" } });
  const request = vi.fn((url: string, _options: RequestInit) => url.endsWith("/") ? html("./app.js")
    : new Response("app", { headers: { "content-type": "application/javascript" } }));
  const check = () => pagesFallbackStatus(request, publicAssets, () => fallback);
  expect(await check()).toEqual({ passed: true, url: base });
  expect(request.mock.calls).toEqual([base, base + "app.js", docs, docs + "app.js"].map(url => [url, { redirect: "error" }]));
  request.mockImplementationOnce(() => html("./previous.js"));
  expect(await check()).toMatchObject({ passed: false, reason: "pages_fallback_build_mismatch", page: base });
  expect(request).not.toHaveBeenCalledWith(base + "previous.js", expect.anything());
  request.mockImplementationOnce(() => Response.redirect("https://site.example/"));
  expect(await check()).toMatchObject({ passed: false, page: base });
  request.mockImplementation(url => url === docs ? html("/docs/app.js") : url === base ? html("./app.js")
    : new Response("app", { headers: { "content-type": "application/javascript" } }));
  expect(await check()).toMatchObject({ passed: false, page: docs });
  expect(request).not.toHaveBeenCalledWith("https://owner.github.io/docs/app.js", expect.anything());
});

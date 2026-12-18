import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

function pagesRepository() {
  const repository = process.env.GITHUB_REPOSITORY || "TNTcraftHIM/Piik";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || repository.split("/").some(part => part === "." || part === "..")) {
    throw new Error("Invalid repository");
  }
  return repository;
}

function readSite(repository = pagesRepository()) {
  return JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com", `repos/${repository}/pages`], {
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 15_000, windowsHide: true,
  }));
}

export function pageAssets(html, url) {
  const assets = [...html.matchAll(/\b(?:src|href)="([^"?#]+\.(?:js|css))"/g)].map(match => new URL(match[1], url).href);
  assert.ok(assets.length > 0, `${url}: no built stylesheet or script references.`);
  return assets;
}

export async function checkAssets(assets, request) {
  for (const asset of assets) {
    const resource = await request(asset);
    assert.equal(resource.status, 200, asset);
    assert.match(resource.headers.get("content-type") ?? "", /css|javascript/, asset);
    await resource.body.cancel();
  }
}

export async function pagesFallbackStatus(request, publicAssets, getSite = readSite) {
  let site, url;
  try {
    const repository = pagesRepository();
    const [owner, project] = repository.split("/");
    url = `https://${owner.toLowerCase()}.github.io/${project}/`;
    site = getSite(repository);
  } catch {
    return { passed: false, reason: "pages_metadata_unavailable" };
  }
  if (site?.cname !== null) return { passed: false, reason: "pages_domain_not_detached" };
  if (URL.parse(site.html_url)?.href !== url) return { passed: false, reason: "unexpected_pages_url" };

  const direct = target => request(target, { redirect: "error" });
  for (const page of [url, url + "docs/"]) {
    try {
      const response = await direct(page);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);
      const assets = pageAssets(await response.text(), page);
      assert.ok(assets.every(asset => asset.startsWith(page)));
      // Both homepages use the same hashed files. The docs are rebuilt at their own base.
      if (page === url) {
        const expected = publicAssets.map(asset => new URL(asset).pathname.slice(1));
        if (!isDeepStrictEqual(assets.map(asset => asset.slice(url.length)), expected)) {
          return { passed: false, reason: "pages_fallback_build_mismatch", page };
        }
      }
      await checkAssets(assets, direct);
    } catch {
      return { passed: false, reason: "pages_fallback_unavailable", page };
    }
  }
  return { passed: true, url };
}

/** GitHub reports an expiry day in UTC, without a time. Flag that day for verification. */
export function pagesOriginStatus(hosts, getSite = readSite, now = new Date()) {
  let site;
  try {
    site = getSite();
  } catch {
    return { passed: false, reason: "pages_metadata_unavailable" };
  }
  const cert = site?.https_certificate;
  const expires = cert?.expires_at;
  const status = { customDomain: site?.cname ?? null, httpsEnforced: site?.https_enforced ?? null,
    state: cert?.state ?? null, expires: expires ?? null };
  let reason;
  if (!hosts.includes(site?.cname)) reason = "unexpected_pages_domain";
  else if (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || !Number.isFinite(Date.parse(expires))
    || new Date(expires).toISOString().slice(0, 10) !== expires) reason = "unknown_expiry";
  else if (expires <= now.toISOString().slice(0, 10)) reason = "expired_or_due_today";
  else if (!hosts.every(host => cert.domains?.includes(host))) reason = "missing_hostname";
  else if (cert.state !== "approved") reason = "certificate_not_approved";
  return { ...status, passed: !reason, reason };
}

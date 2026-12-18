import { execFileSync } from "node:child_process";
import { cpSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resetBuildWorkspace } from "./build-workspace.mjs";

// Cloudflare serves the root build. GitHub can serve that site under /<repo>/,
// where VitePress needs a different base for its pages, search index and chunks.
export function prepareGitHubPages(root, baseUrl) {
  const site = new URL(baseUrl);
  const base = site.pathname.replace(/\/$/, "");
  const source = join(root, "build/site");
  const output = resetBuildWorkspace(root, "site-github");
  const excluded = new Set(["_headers", "404.html"]);
  if (base) excluded.add("docs");
  cpSync(source, output, { recursive: true, filter: path => !excluded.has(relative(source, path)) });
  if (base) {
    execFileSync(process.execPath, [join(root, "site/docs/build.mjs"), join(output, "docs")], {
      cwd: root, stdio: "inherit", windowsHide: true,
      env: { ...process.env, PIIK_DOCS_BASE: `${base}/docs/`, PIIK_WEBSITE_URL: `${site.origin}${base}/` },
    });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareGitHubPages(fileURLToPath(new URL("../", import.meta.url)), process.env.GITHUB_PAGES_URL);
}

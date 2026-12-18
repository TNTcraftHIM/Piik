import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { prepareGitHubPages } from "../scripts/release-website-targets.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "piik-pages-"));
  roots.push(root);
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  for (const path of ["index.html", "docs/index.html", "docs/404.html", "film/index.html",
    "assets/website.js", "_headers", "404.html"]) write("build/site/" + path, path);
  write("build/site-github/obsolete.js", "old");
  return { root, write, out: join(root, "build/site-github") };
}

it("reuses the root build on a custom domain and leaves Cloudflare rules and errors with their host", () => {
  const { root, out } = fixture();
  prepareGitHubPages(root, "https://site.example");
  for (const path of ["index.html", "docs/index.html", "docs/404.html", "film/index.html", "assets/website.js"]) {
    expect(readFileSync(join(out, path), "utf8")).toBe(path);
  }
  for (const path of ["_headers", "404.html", "obsolete.js"]) expect(existsSync(join(out, path))).toBe(false);
  expect(readFileSync(join(root, "build/site/_headers"), "utf8")).toBe("_headers");
});

it("regenerates only the guides for the configured project path, keeping the original site intact", () => {
  const { root, write, out } = fixture();
  write("site/docs/build.mjs", `
    import { mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    mkdirSync(process.argv[2]);
    writeFileSync(join(process.argv[2], "index.html"), process.env.PIIK_DOCS_BASE + " " + process.env.PIIK_WEBSITE_URL);
  `);
  prepareGitHubPages(root, "https://owner.github.io/project/");
  expect(readFileSync(join(out, "docs/index.html"), "utf8")).toBe("/project/docs/ https://owner.github.io/project/");
  expect(readFileSync(join(root, "build/site/docs/index.html"), "utf8")).toBe("docs/index.html");
  expect(readFileSync(join(out, "index.html"), "utf8")).toBe("index.html");
  expect(existsSync(join(out, "docs/404.html"))).toBe(false);
});

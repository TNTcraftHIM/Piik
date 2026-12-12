import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const paths = readFileSync("scripts/required-project-paths.txt", "utf8").split(/\r?\n/);
for (const path of paths.filter(path => path.trim())) {
  const tracked = spawnSync("git", ["ls-files", "--error-unmatch", "--", path], { stdio: "ignore" });
  if (tracked.error) throw tracked.error;
  if (tracked.status !== 0) throw new Error(`Required project artifact is not Git-tracked: ${path}`);
}

execFileSync("git", ["diff", "--check"], { stdio: "inherit" });
execFileSync("git", ["diff", "--cached", "--check"], { stdio: "inherit" });
const base = process.env.PIIK_BASE_SHA;
if (base && !/^0{40}$/.test(base)) {
  execFileSync("git", ["diff", "--check", `${base}...HEAD`], { stdio: "inherit" });
}
execFileSync(process.execPath, ["scripts/check-docs.mjs"], { stdio: "inherit" });
console.log("Repository hygiene checks passed.");

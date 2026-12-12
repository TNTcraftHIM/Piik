$ErrorActionPreference = "Stop"

$repoRoot = (git rev-parse --show-toplevel).Trim()
if ($LASTEXITCODE -ne 0) {
    throw "This command must run inside the Piik Git repository."
}
Set-Location $repoRoot

node scripts/check-project-state.mjs
if ($LASTEXITCODE -ne 0) { throw "Repository hygiene checks failed." }

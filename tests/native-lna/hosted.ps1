$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or ![Environment]::UserInteractive) {
    throw 'Expected the Windows Native job on an isolated interactive runner'
}
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$actual = git -C $repo rev-parse --show-toplevel
if ($LASTEXITCODE -ne 0 -or (Resolve-Path $actual).Path -ne $repo) { throw 'Unexpected source checkout' }
Set-Location -LiteralPath $repo
$base = 'afb074268fd7236e433e43e9b487b451b24b67da'
if ((git -C $repo rev-parse 'HEAD^') -ne $base) { throw 'Unexpected product parent' }
$revision = git -C $repo rev-parse HEAD
$changes = git -C $repo diff --name-only $base HEAD
$testOwners = @('.github/workflows/repository-hygiene.yml','prototype/channel-server/src/app_windows.rs',
    'prototype/channel-server/src/app_windows/tray.rs','prototype/channel-server/src/app_windows/tray_fixture.rs')
if ($LASTEXITCODE -ne 0 -or @($changes | Where-Object { $_ -notlike 'tests/native-lna/*' -and $_ -notin $testOwners }).Count) { throw 'Use the fixture-only commit on the frozen product source' }
$temp = (Resolve-Path $env:RUNNER_TEMP).Path
$work = Join-Path $temp ('lna-' + [guid]::NewGuid().ToString('N'))
$reports = Join-Path $temp 'native-lna-receipts'
New-Item -ItemType Directory -Path $work,$reports | Out-Null
$source = Join-Path $repo 'src/client/native/discovery.ts'
$saved = [IO.File]::ReadAllBytes($source)
$rootStore = $null
$ca = $null
function Check([string]$operation) { if ($LASTEXITCODE -ne 0) { throw "$operation failed ($LASTEXITCODE)" } }
try {
    $env:_LINK_ = '/DEBUG:NONE'
    $cargo = cargo +1.91.0 build --locked --manifest-path prototype/channel-server/Cargo.toml --features capture --bins --message-format=json-render-diagnostics
    Check 'Build App and Domain'
    $records = @($cargo | ForEach-Object { $_ | ConvertFrom-Json })
    $bins = @{}
    foreach ($record in $records) { if ($record.executable) { $bins[$record.target.name] = $record.executable } }
    $app = $bins['piik-channel-app']
    $domain = $bins['piik-channel-prototype']
    if (!(Test-Path -LiteralPath $app -PathType Leaf) -or !(Test-Path -LiteralPath $domain -PathType Leaf)) { throw 'Missing Cargo binary receipt' }
    rustup target add --toolchain 1.91.0 wasm32-unknown-unknown
    Check 'Install WASM target'
    cargo +1.91.0 install wasm-bindgen-cli --version 0.2.129 --locked
    Check 'Install matching wasm-bindgen'
    node prototype/channel-browser/build.mjs
    Check 'Build shared WASM'
    $address = Get-NetIPConfiguration | Where-Object IPv4DefaultGateway | ForEach-Object IPv4Address |
        ForEach-Object IPAddress | Where-Object { $_ -match '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)' } | Select-Object -First 1
    if (!$address) { throw 'No RFC1918 runner NIC with a default route' }
    $hash = [Security.Cryptography.HashAlgorithmName]::SHA256
    $padding = [Security.Cryptography.RSASignaturePadding]::Pkcs1
    $caKey = [Security.Cryptography.RSA]::Create(2048)
    $leafKey = [Security.Cryptography.RSA]::Create(2048)
    $caReq = [Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=Piik fixture $([guid]::NewGuid())",$caKey,$hash,$padding)
    $caReq.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true,$false,0,$true))
    $caReq.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('KeyCertSign, CrlSign',$true))
    $from = [DateTimeOffset]::UtcNow.AddMinutes(-3)
    $to = $from.AddHours(3)
    $ca = $caReq.CreateSelfSigned($from,$to)
    $leafReq = [Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=$address",$leafKey,$hash,$padding)
    $san = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $san.AddIpAddress([ipaddress]::Parse($address))
    $leafReq.CertificateExtensions.Add($san.Build())
    $leafReq.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
    $leafReq.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('DigitalSignature, KeyEncipherment',$true))
    $eku = [Security.Cryptography.OidCollection]::new()
    [void]$eku.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
    $leafReq.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($eku,$false))
    $leaf = $leafReq.Create($ca,$from,$to.AddMinutes(-1),[guid]::NewGuid().ToByteArray())
    $cert = Join-Path $work 'leaf.pem'
    $key = Join-Path $work 'leaf-key.pem'
    [IO.File]::WriteAllText($cert,$leaf.ExportCertificatePem())
    [IO.File]::WriteAllText($key,$leafKey.ExportPkcs8PrivateKeyPem())
    $trust = [Security.Cryptography.X509Certificates.X509Certificate2]::new($ca.RawData)
    $rootStore = [Security.Cryptography.X509Certificates.X509Store]::new('Root','LocalMachine')
    $rootStore.Open('ReadWrite')
    $rootStore.Add($trust)
    $summary = [ordered]@{ base=$base; harness=$revision; app=(Get-FileHash $app).Hash; domain=(Get-FileHash $domain).Hash; arms=@() }
    foreach ($arm in 'baseline','candidate') {
        if ($arm -eq 'baseline') {
            git -C $repo apply --check --reverse -- (Join-Path $PSScriptRoot 'candidate.patch')
            Check 'Baseline context'
            git -C $repo apply --reverse -- (Join-Path $PSScriptRoot 'candidate.patch')
            Check 'Remove only the reviewed discovery change'
        } else {
            [IO.File]::WriteAllBytes($source,$saved)
        }
        $web = Join-Path $work "web-$arm"
        node node_modules/vite/bin/vite.js build --outDir $web
        Check "Build $arm Site"
        $profile = Join-Path $work $arm
        $receipt = Join-Path $reports "$arm.json"
        node (Join-Path $PSScriptRoot 'run-arm.mjs') $app $domain $web $address $cert $key $profile $receipt
        $code = $LASTEXITCODE
        if (Test-Path "$profile/cleanup.json") { Copy-Item "$profile/cleanup.json" (Join-Path $reports "$arm-cleanup.json") }
        $summary.arms += @{label=$arm; source=(Get-FileHash $source).Hash; exit=$code}
        $summary | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $reports 'comparison.json')
        if ($code -ne 0 -and ($arm -eq 'candidate' -or $code -ne 10)) { throw "$arm fixture failed, exit $code" }
    }
    $summary['outcome'] = if ($summary.arms[0].exit -eq 0) { 'both-passed-no-baseline-reproduction' } else { 'baseline-reproduced-candidate-passed' }
    $summary | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 (Join-Path $reports 'comparison.json')
    Write-Host $summary.outcome
} finally {
    try {
        if ($rootStore) {
            try {
                $rootStore.Remove($trust)
                if ($rootStore.Certificates.Find('FindByThumbprint',$trust.Thumbprint,$false).Count) { throw 'Fixture CA is still installed' }
            } finally { $rootStore.Close() }
        }
    } finally {
        [IO.File]::WriteAllBytes($source,$saved)
        $ownWebViews = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
          Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($work,[StringComparison]::OrdinalIgnoreCase) -ge 0 })
        foreach ($owned in $ownWebViews) {
            $process = Get-Process -Id $owned.ProcessId -ErrorAction SilentlyContinue
            if ($process -and !$process.HasExited) { $process.Kill($true); if (!$process.WaitForExit(10000)) { throw 'Fixture WebView2 did not exit' } }
        }
        if ($caKey) { $caKey.Dispose() }
        if ($leafKey) { $leafKey.Dispose() }
        $target = (Resolve-Path -LiteralPath $work).Path
        if ((Split-Path $target -Parent) -ne $temp -or (Split-Path $target -Leaf) -notmatch '^lna-[0-9a-f]{32}$') { throw 'Unexpected cleanup directory' }
        Remove-Item -LiteralPath $target -Force -Recurse
    }
}

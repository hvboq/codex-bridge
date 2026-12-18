[CmdletBinding()]
param(
    [string]$Version = ""
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

if ($env:OS -ne "Windows_NT") {
    throw "The Windows portable release must be built on Windows."
}
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) {
    throw "node.exe was not found."
}
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    throw "npm.cmd was not found."
}

$packageJson = Get-Content -LiteralPath (Join-Path $root "package.json") -Raw | ConvertFrom-Json
$packageVersion = [string]$packageJson.version
if ($packageVersion -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') {
    throw "Invalid package version format in package.json: $packageVersion"
}
$releaseVersion = if ($Version) { $Version.TrimStart("v") } else { $packageVersion }
if ($releaseVersion -ne $packageVersion) {
    throw "Release version $releaseVersion does not match package.json version $packageVersion."
}
$nodeArchitecture = (& node.exe -p "process.arch").Trim()
if ($nodeArchitecture -ne "x64") {
    throw "Only Windows x64 release builds are currently supported. Found: $nodeArchitecture"
}

function Reset-SafeDirectory {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$AllowedParent
    )
    $fullPath = [IO.Path]::GetFullPath($Path)
    $fullParent = [IO.Path]::GetFullPath($AllowedParent).TrimEnd("\") + "\"
    if (-not $fullPath.StartsWith($fullParent, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to reset a directory outside ${fullParent}: $fullPath"
    }
    if (Test-Path -LiteralPath $fullPath) {
        Remove-Item -LiteralPath $fullPath -Recurse -Force
    }
    New-Item -ItemType Directory -Path $fullPath -Force | Out-Null
    return $fullPath
}

Write-Host "Building TypeScript application..."
npm.cmd run build
if ($LASTEXITCODE -ne 0) {
    throw "npm run build failed with exit code $LASTEXITCODE."
}

$distRoot = Join-Path $root "dist"
$releaseRoot = Reset-SafeDirectory -Path (Join-Path $distRoot "release") -AllowedParent $distRoot
$stageRoot = Join-Path $releaseRoot "stage"
$packageRoot = Join-Path $stageRoot "CodexBridge"
$appRoot = Join-Path $packageRoot "app"
$runtimeRoot = Join-Path $packageRoot "runtime"
$licenseRoot = Join-Path $packageRoot "licenses"
New-Item -ItemType Directory -Path $appRoot, $runtimeRoot, $licenseRoot -Force | Out-Null

Copy-Item -LiteralPath (Join-Path $root "package.json") -Destination $appRoot
Copy-Item -LiteralPath (Join-Path $root "package-lock.json") -Destination $appRoot
New-Item -ItemType Directory -Path (Join-Path $appRoot "dist") -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $root "dist\src") -Destination (Join-Path $appRoot "dist\src") -Recurse

Write-Host "Installing production Codex runtime..."
npm.cmd ci --prefix $appRoot --omit=dev --ignore-scripts
if ($LASTEXITCODE -ne 0) {
    throw "Production dependency installation failed with exit code $LASTEXITCODE."
}

$nodeVersion = (& node.exe -p "process.versions.node").Trim()
if ($nodeVersion -notmatch '^\d+\.\d+\.\d+$') {
    throw "Invalid Node.js version string: $nodeVersion"
}
$nodeArchiveName = "node-v$nodeVersion-win-x64.zip"
$nodeBaseUrl = "https://nodejs.org/dist/v$nodeVersion"
$nodeArchive = Join-Path $releaseRoot $nodeArchiveName
$nodeChecksums = Join-Path $releaseRoot "SHASUMS256.txt"
$tlsProtocols = [Net.SecurityProtocolType]::Tls12
if ([Enum]::GetNames([Net.SecurityProtocolType]) -contains "Tls13") {
    $tlsProtocols = $tlsProtocols -bor [Net.SecurityProtocolType]::Tls13
}
[Net.ServicePointManager]::SecurityProtocol = $tlsProtocols
Write-Host "Downloading Node.js $nodeVersion portable runtime..."
Invoke-WebRequest -UseBasicParsing -Uri "$nodeBaseUrl/$nodeArchiveName" -OutFile $nodeArchive
Invoke-WebRequest -UseBasicParsing -Uri "$nodeBaseUrl/SHASUMS256.txt" -OutFile $nodeChecksums
$checksumLine = Get-Content -LiteralPath $nodeChecksums | Where-Object { $_ -match "^[0-9a-fA-F]{64}\s+\*?$([regex]::Escape($nodeArchiveName))$" } | Select-Object -First 1
if (-not $checksumLine) {
    throw "Node.js checksum was not found for $nodeArchiveName."
}
$expectedNodeHash = ($checksumLine -split "\s+")[0].ToLowerInvariant()
if ($expectedNodeHash -notmatch '^[0-9a-f]{64}$') {
    throw "Invalid Node.js SHA-256 checksum format."
}
$actualNodeHash = (Get-FileHash -LiteralPath $nodeArchive -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualNodeHash -ne $expectedNodeHash) {
    throw "Node.js archive checksum mismatch."
}

$nodeExtractRoot = Join-Path $releaseRoot "node-extracted"
Expand-Archive -LiteralPath $nodeArchive -DestinationPath $nodeExtractRoot -Force
$nodeDistribution = Get-ChildItem -LiteralPath $nodeExtractRoot -Directory | Select-Object -First 1
if (-not $nodeDistribution) {
    throw "The Node.js archive did not contain a distribution directory."
}
$nodeExtractPrefix = [IO.Path]::GetFullPath($nodeExtractRoot).TrimEnd("\") + "\"
$nodeDistributionFull = [IO.Path]::GetFullPath($nodeDistribution.FullName)
if (-not $nodeDistributionFull.StartsWith($nodeExtractPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Extracted Node.js directory escaped extraction root."
}
$extractedNodeExe = Join-Path $nodeDistributionFull "node.exe"
if (-not (Test-Path -LiteralPath $extractedNodeExe -PathType Leaf)) {
    throw "Extracted Node.js executable was not found."
}
Copy-Item -LiteralPath $extractedNodeExe -Destination $runtimeRoot
Copy-Item -LiteralPath (Join-Path $nodeDistributionFull "LICENSE") -Destination (Join-Path $licenseRoot "Node.js-LICENSE.txt")

Get-ChildItem -LiteralPath (Join-Path $root "packaging\windows") | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $packageRoot -Recurse
}
Copy-Item -LiteralPath (Join-Path $root "config.example.ps1") -Destination $packageRoot
Copy-Item -LiteralPath (Join-Path $root "LICENSE") -Destination $packageRoot
Copy-Item -LiteralPath (Join-Path $root "THIRD_PARTY_NOTICES.md") -Destination $packageRoot
Copy-Item -LiteralPath (Join-Path $root "third_party_licenses\openai-codex-Apache-2.0.txt") -Destination (Join-Path $licenseRoot "OpenAI-Codex-Apache-2.0.txt")

$previousErrorAction = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
    $commitOutput = & git rev-parse HEAD 2>$null
} finally {
    $ErrorActionPreference = $previousErrorAction
}
$commit = if ($LASTEXITCODE -eq 0 -and $commitOutput) {
    (@($commitOutput) -join "`n").Trim()
} else {
    ""
}
$manifest = [ordered]@{
    name = "Codex Bridge"
    version = $releaseVersion
    architecture = "windows-x64"
    nodeVersion = $nodeVersion
    codexVersion = [string]$packageJson.dependencies."@openai/codex"
    commit = $commit
    builtAtUtc = [DateTime]::UtcNow.ToString("o")
}
$manifest | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $packageRoot "RELEASE-MANIFEST.json") -Encoding UTF8

$bundledNode = Join-Path $runtimeRoot "node.exe"
$bundledCodex = Join-Path $appRoot "node_modules\@openai\codex\bin\codex.js"
$codexVersionOutput = & $bundledNode $bundledCodex --version
$codexVersionText = (@($codexVersionOutput) -join "`n").Trim()
if ($LASTEXITCODE -ne 0 -or $codexVersionText -notmatch [regex]::Escape([string]$packageJson.dependencies."@openai/codex")) {
    throw "Bundled Codex runtime verification failed: $codexVersionText"
}
Push-Location -LiteralPath $packageRoot
try {
    $importCheck = "await import('./app/dist/src/http-server.js'); await import('./app/dist/src/generation-service.js'); await import('./app/dist/src/translation-service.js');"
    & $bundledNode --input-type=module -e $importCheck
    if ($LASTEXITCODE -ne 0) {
        throw "Bundled application import verification failed with exit code $LASTEXITCODE."
    }
} finally {
    Pop-Location
}

$zipName = "CodexBridge-v$releaseVersion-windows-x64.zip"
$zipPath = Join-Path $releaseRoot $zipName
Compress-Archive -LiteralPath $packageRoot -DestinationPath $zipPath -CompressionLevel Optimal
$zipHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
$checksumPath = "$zipPath.sha256"
Set-Content -LiteralPath $checksumPath -Value "$zipHash  $zipName" -Encoding Ascii

Remove-Item -LiteralPath $stageRoot, $nodeExtractRoot, $nodeArchive, $nodeChecksums -Recurse -Force

Write-Host "Release package created:" -ForegroundColor Green
Write-Host $zipPath
Write-Host "SHA-256: $zipHash"

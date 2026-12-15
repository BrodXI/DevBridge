$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$root = (Get-Location).Path
$stage = Join-Path $root 'installer-stage'
$dist = Join-Path $root 'dist'
if (Test-Path -LiteralPath $stage) { throw 'Build stage already exists; use a clean checkout.' }
New-Item -ItemType Directory -Path $stage,$dist -Force | Out-Null
& npm.cmd ci --omit=dev --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
$node = (Get-Command node.exe -ErrorAction Stop).Source
Copy-Item -LiteralPath $node -Destination (Join-Path $stage 'node.exe')
$license = Join-Path (Split-Path $node) 'LICENSE'
if (!(Test-Path -LiteralPath $license)) { throw 'Node distribution LICENSE missing' }
Copy-Item -LiteralPath $license -Destination (Join-Path $stage 'NODE-LICENSE.txt')
Copy-Item -Path src,docs,node_modules,package.json,package-lock.json,README.md,AGENTS.md,CLAUDE.md -Destination $stage -Recurse
& dotnet build (Join-Path $root 'desktop\DevBridge.Desktop.csproj') -c Release -p:Platform=x64 -o $stage
if ($LASTEXITCODE -ne 0 -or !(Test-Path (Join-Path $stage 'DevBridge.exe'))) { throw 'Desktop build failed' }
& (Join-Path $stage 'node.exe') (Join-Path $stage 'src\windows-wizard.mjs') --self-test
if ($LASTEXITCODE -ne 0) { throw 'Bundled runtime smoke test failed' }
$compiler = Join-Path "${env:ProgramFiles(x86)}" 'Inno Setup 6\ISCC.exe'
if (!(Test-Path -LiteralPath $compiler)) { throw 'Inno Setup 6 compiler missing' }
& $compiler (Join-Path $PSScriptRoot 'DevBridge.iss')
if ($LASTEXITCODE -ne 0) { throw 'Installer compile failed' }
$exe = Join-Path $dist 'DevBridge-Setup-x64.exe'
if (!(Test-Path -LiteralPath $exe)) { throw 'Installer missing' }
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLowerInvariant()
Set-Content -LiteralPath (Join-Path $dist 'SHA256SUMS.txt') -Encoding ascii -Value "$hash  DevBridge-Setup-x64.exe"
Write-Host "Installer SHA256: $hash"

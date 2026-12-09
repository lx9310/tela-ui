# Tela UI bootstrap: finds (or installs) Node.js, then runs the local server.
# The server exits with code 42 when it has replaced its own source, which means
# "restart me" - the loop below handles that without the user doing anything.
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $PSCommandPath
$dataDir = Join-Path $env:LOCALAPPDATA 'TelaUI'
$nodeDir = Join-Path $dataDir 'node'
$NODE_VER = 'v22.12.0'

New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

function Find-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  $local = Join-Path $nodeDir 'node.exe'
  if (Test-Path $local) { return $local }
  return $null
}

function Install-Node {
  Write-Host ''
  Write-Host '  Node.js not found - downloading a portable copy (about 30 MB, one time only).'
  $zip = Join-Path $dataDir 'node.zip'
  $url = "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-win-x64.zip"
  $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
  if (Test-Path $curl) {
    & $curl -sS -L --retry 3 --retry-delay 2 -o $zip $url
  } else {
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
  }
  if (-not (Test-Path $zip)) { throw "could not download $url" }
  if (Test-Path $nodeDir) { Remove-Item $nodeDir -Recurse -Force }
  Expand-Archive -Path $zip -DestinationPath $dataDir -Force
  $inner = Join-Path $dataDir "node-$NODE_VER-win-x64"
  if (-not (Test-Path $inner)) { throw 'unexpected Node.js archive layout' }
  Move-Item $inner $nodeDir
  Remove-Item $zip -Force
  Write-Host '  Node.js installed.'
  return (Join-Path $nodeDir 'node.exe')
}

try {
  while ($true) {
    $node = Find-Node
    if (-not $node) { $node = Install-Node }

    Push-Location $here
    & $node 'app\server.js' --open
    $code = $LASTEXITCODE
    Pop-Location

    if ($code -eq 42) {
      Write-Host '  applying UI update, restarting ...'
      Start-Sleep -Milliseconds 400
      continue
    }
    if ($code -ne 0) { Write-Host "  server exited (code $code)" }
    break
  }
} catch {
  Write-Host ''
  Write-Host "  [x] $($_.Exception.Message)"
  Write-Host '      Check your network, or install Node.js 18+ from https://nodejs.org'
}
if ($env:TELA_UI_NO_PAUSE -ne '1' -and -not [Console]::IsInputRedirected) {
  Write-Host ''
  Write-Host 'Press any key to close ...'
  try { $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown') } catch { }
}

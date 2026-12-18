[CmdletBinding()]
param(
  [string]$OutputDir = (Join-Path ([System.IO.Path]::GetTempPath()) "CodingLightsDiagnostics"),
  [string]$DaemonUrl = "http://127.0.0.1:18765",
  [switch]$NoZip
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "../packages/platform/scripts/windows-daemon.ps1")

function ConvertTo-SafeObject {
  param($Value)

  if ($null -eq $Value) {
    return $null
  }

  if ($Value -is [string]) {
    return ConvertTo-RedactedText $Value
  }

  if ($Value -is [System.Collections.IDictionary]) {
    $table = [ordered]@{}
    foreach ($key in $Value.Keys) {
      $table[$key] = ConvertTo-SafeObject $Value[$key]
    }
    return $table
  }

  if ($Value -is [System.Collections.IEnumerable] -and $Value -isnot [string]) {
    $items = @()
    foreach ($item in $Value) {
      $items += ConvertTo-SafeObject $item
    }
    return $items
  }

  return $Value
}

function Write-JsonFile {
  param(
    [string]$Path,
    $Value
  )

  $safe = ConvertTo-SafeObject $Value
  $safe | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Path -Encoding UTF8
}

function Invoke-OptionalCommand {
  param(
    [string]$Command,
    [string[]]$Arguments = @()
  )

  $name = [System.IO.Path]::GetFileName($Command)
  $resolved = Get-Command $Command -ErrorAction SilentlyContinue
  if (-not $resolved) {
    return [ordered]@{
      command = $name
      available = $false
    }
  }

  try {
    $output = & $Command @Arguments 2>&1 | Out-String
    return [ordered]@{
      command = $name
      available = $true
      exitCode = $LASTEXITCODE
      output = if ($LASTEXITCODE -eq 0) { ConvertTo-RedactedText $output.Trim() } else { $null }
    }
  } catch {
    return [ordered]@{
      command = $name
      available = $true
      error = $_.Exception.GetType().Name
    }
  }
}

function Get-DaemonSummary {
  param([string]$BaseUrl)

  $summary = [ordered]@{
    baseUrl = $BaseUrl
    health = Get-CodingLightsHealth $BaseUrl 2
    projects = $null
  }

  try {
    $projectsResponse = Invoke-CodingLightsRestMethod -Uri "$BaseUrl/projects" -TimeoutSec 2
    $summary.projects = Get-CodingLightsProjectCounts $projectsResponse
  } catch {
    $summary.projects = [ordered]@{
      ok = $false
      error = $_.Exception.GetType().Name
    }
  }

  return $summary
}

function Get-ProcessSummary {
  $names = @(
    "Coding Lights",
    "coding-lights",
    "Claude",
    "claude",
    "Codex",
    "codex",
    "Cursor",
    "cursor",
    "cursor-agent",
    "node",
    "pnpm",
    "powershell",
    "pwsh"
  )

  $rows = @()
  Get-Process -Name $names -ErrorAction SilentlyContinue |
    Sort-Object Id -Unique |
    Select-Object -First 64 |
    ForEach-Object {
      $row = [ordered]@{
        name = $_.ProcessName
        id = $_.Id
        startTime = $null
      }

      try {
        $row.startTime = $_.StartTime.ToUniversalTime().ToString("o")
      } catch {
        $row.startTime = $null
      }

      $rows += $row
    }

  return $rows
}

Assert-CodingLightsLoopbackBaseUrl $DaemonUrl
try {
  $script:CodingLightsAccessToken = Resolve-CodingLightsAccessToken
  $script:CodingLightsAuthHeaders = @{ Authorization = "Bearer $script:CodingLightsAccessToken" }
} catch {
  # Diagnostics must remain usable when the daemon or token file is missing.
  # API helpers stay fail closed and their caught error is recorded in the report.
  $script:CodingLightsAccessToken = $null
  $script:CodingLightsAuthHeaders = $null
}

$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$outputRoot = Join-Path $OutputDir "coding-lights-windows-$timestamp"
# Never reuse another report's directory or replace its archive.
if ((Test-Path -LiteralPath $outputRoot) -or (Test-Path -LiteralPath "$outputRoot.zip")) {
  $outputRoot += "-" + [guid]::NewGuid().ToString("N")
}
New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
New-Item -ItemType Directory -Path $outputRoot | Out-Null

$systemInfo = [ordered]@{
  generatedAt = (Get-Date).ToUniversalTime().ToString("o")
  osVersion = [System.Environment]::OSVersion.VersionString
  osArchitecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
  processArchitecture = [System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString()
  powerShellVersion = $PSVersionTable.PSVersion.ToString()
}

try {
  $computerInfo = Get-ComputerInfo -Property WindowsProductName, OsVersion, OsArchitecture -ErrorAction Stop
  $systemInfo.windowsProductName = $computerInfo.WindowsProductName
  $systemInfo.windowsOsVersion = $computerInfo.OsVersion
  $systemInfo.windowsOsArchitecture = $computerInfo.OsArchitecture
} catch {
  $systemInfo.computerInfoError = $_.Exception.GetType().Name
}

$nodeBin = if ($env:CODING_LIGHT_NODE_BIN) { $env:CODING_LIGHT_NODE_BIN } else { "node" }
$pnpmBin = "pnpm"
$gitBin = if ($env:CODING_LIGHT_GIT_BIN) { $env:CODING_LIGHT_GIT_BIN } else { "git" }
$rustcBin = if ($env:CODING_LIGHT_RUSTC_BIN) { $env:CODING_LIGHT_RUSTC_BIN } else { "rustc" }
$cargoBin = if ($env:CODING_LIGHT_CARGO_BIN) { $env:CODING_LIGHT_CARGO_BIN } else { "cargo" }

$toolInfo = [ordered]@{
  node = Invoke-OptionalCommand $nodeBin @("--version")
  pnpm = Invoke-OptionalCommand $pnpmBin @("--version")
  git = Invoke-OptionalCommand $gitBin @("--version")
  rustc = Invoke-OptionalCommand $rustcBin @("--version")
  cargo = Invoke-OptionalCommand $cargoBin @("--version")
}

$repoInfo = [ordered]@{
  branch = Invoke-OptionalCommand $gitBin @("branch", "--show-current")
  head = Invoke-OptionalCommand $gitBin @("rev-parse", "--short", "HEAD")
}

Write-JsonFile (Join-Path $outputRoot "system.json") $systemInfo
Write-JsonFile (Join-Path $outputRoot "tools.json") $toolInfo
Write-JsonFile (Join-Path $outputRoot "repo.json") $repoInfo
Write-JsonFile (Join-Path $outputRoot "processes.json") (Get-ProcessSummary)
Write-JsonFile (Join-Path $outputRoot "daemon-summary.json") (Get-DaemonSummary $DaemonUrl)

$readme = @"
Coding Lights Windows diagnostic bundle

Generated: $((Get-Date).ToUniversalTime().ToString("o"))

Privacy policy:
- Does not collect prompt, transcript, token, cookie, auth, or source file contents.
- Does not dump environment variables.
- Does not collect git status or local file names from the working tree.
- Does not enumerate legacy Coding Lights databases, WebKit storage, logs, or application-data files.
- Redacts common user profile paths.
- /projects data is aggregated by agent/status/color only; project names, cwd, task ids, and messages are not exported.
- Process summaries never collect or export process arguments.
"@

Set-Content -LiteralPath (Join-Path $outputRoot "README.txt") -Value $readme -Encoding UTF8

if (-not $NoZip) {
  $zipPath = "$outputRoot.zip"
  $files = "system.json", "tools.json", "repo.json", "processes.json", "daemon-summary.json", "README.txt"
  Compress-Archive -LiteralPath ($files | ForEach-Object { Join-Path $outputRoot $_ }) -DestinationPath $zipPath
  Write-Host "Diagnostic bundle written to $zipPath"
} else {
  Write-Host "Diagnostic files written to $outputRoot"
}

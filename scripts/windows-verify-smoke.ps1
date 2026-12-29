param(
  [string]$OutputDir = (Join-Path ([System.IO.Path]::GetTempPath()) "CodingLightsWindowsSmoke"),
  [string]$DaemonUrl = "http://127.0.0.1:18765",
  [switch]$SkipBuild,
  [switch]$SkipDesktopBuild,
  [switch]$FixtureOnly,
  [switch]$ExpectDesktopWindow
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ProjectNode = if ($env:CODING_LIGHT_NODE_BIN) { $env:CODING_LIGHT_NODE_BIN } else { (Get-Command node -ErrorAction Stop).Source }
$ProjectPnpm = (Get-Command pnpm -ErrorAction Stop).Source
$ProjectCargo = if ($env:CODING_LIGHT_CARGO_BIN) { $env:CODING_LIGHT_CARGO_BIN } else { (Get-Command cargo -ErrorAction Stop).Source }
$Failures = New-Object System.Collections.Generic.List[string]
$Steps = New-Object System.Collections.Generic.List[object]
. (Join-Path $PSScriptRoot "windows-daemon.ps1")

function Invoke-StepCommand {
  param(
    [string]$Name,
    [string]$Command,
    [string[]]$Arguments = @()
  )

  $started = Get-Date
  $output = ""
  $exitCode = 0
  $ok = $true

  $prevErrorAction = $ErrorActionPreference
  try {
    Push-Location $RepoRoot
    # Windows PowerShell 5.1 turns native stderr into terminating errors under
    # $ErrorActionPreference = "Stop" when merged with 2>&1; cargo writes
    # normal progress lines to stderr, so rely on $LASTEXITCODE instead.
    $ErrorActionPreference = "Continue"
    $output = & $Command @Arguments 2>&1 | Out-String
    $exitCode = $LASTEXITCODE
    if ($null -eq $exitCode) {
      $exitCode = 0
    }
    $ok = ($exitCode -eq 0)
  } catch {
    $exitCode = 1
    $ok = $false
  } finally {
    $ErrorActionPreference = $prevErrorAction
    Pop-Location
  }

  # Output can include local paths or watcher rows. Only the caller may inspect it.
  $row = [ordered]@{
    name = $Name
    command = [System.IO.Path]::GetFileName($Command)
    ok = $ok
    exitCode = $exitCode
    durationMs = [int]((Get-Date) - $started).TotalMilliseconds
  }

  $Steps.Add($row) | Out-Null
  if (-not $ok) {
    $Failures.Add("$Name failed") | Out-Null
  }

  return [ordered]@{
    ok = $ok
    output = $output
    exitCode = $exitCode
  }
}

function Invoke-StepScript {
  param(
    [string]$Name,
    [scriptblock]$ScriptBlock,
    [switch]$IncludeSummary
  )

  $started = Get-Date
  try {
    $data = & $ScriptBlock
    $row = [ordered]@{
      name = $Name
      ok = $true
      durationMs = [int]((Get-Date) - $started).TotalMilliseconds
    }
    if ($IncludeSummary) { $row.data = $data }
    $Steps.Add($row) | Out-Null
    return $data
  } catch {
    $Steps.Add([ordered]@{
      name = $Name
      ok = $false
      durationMs = [int]((Get-Date) - $started).TotalMilliseconds
      error = $_.Exception.GetType().Name
    }) | Out-Null
    $Failures.Add("$Name failed") | Out-Null
    return $null
  }
}

function Assert-ProjectToolchains {
  $versionResult = Invoke-StepCommand "node version" $ProjectNode @("--version")
  $version = ($versionResult.output | Out-String).Trim()
  if ($version -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) {
    $Failures.Add("Node 24+ is required (found $version)") | Out-Null
  }

  $pnpmResult = Invoke-StepCommand "pnpm version" $ProjectPnpm @("--version")
  if (-not $pnpmResult.ok) {
    $Failures.Add("pnpm is required") | Out-Null
  }

  $cargoResult = Invoke-StepCommand "cargo version" $ProjectCargo @("--version")
  if (-not $cargoResult.ok) {
    $Failures.Add("cargo is required") | Out-Null
  }
}

function Get-DaemonSummary {
  param([string]$BaseUrl)

  $summary = [ordered]@{
    baseUrl = $BaseUrl
    health = Get-CodingLightsHealth $BaseUrl 3
    projectsOk = $false
    projectCount = 0
    taskCount = $null
    globalColor = $null
    monitoringReady = $null
    byAgentStatusColor = @()
  }

  try {
    $projectsResponse = Invoke-CodingLightsRestMethod -Uri "$BaseUrl/projects" -TimeoutSec 3
    $counts = Get-CodingLightsProjectCounts $projectsResponse
    foreach ($key in $counts.Keys) { $summary[$key] = $counts[$key] }
  } catch {
    $summary.projectsError = $_.Exception.GetType().Name
  }

  return $summary
}

function Get-CodingLightsDesktopWindows {
  $rows = @()
  Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessName -match "coding|signal|lights" } |
    Select-Object -First 64 |
    ForEach-Object {
      $rows += [ordered]@{
        processName = $_.ProcessName
        id = $_.Id
        hasMainWindow = ($_.MainWindowHandle -ne 0)
      }
    }

  return $rows
}

function Write-JsonFile {
  param(
    [string]$Path,
    $Value
  )

  $Value | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $Path -Encoding UTF8
}

Assert-CodingLightsLoopbackBaseUrl $DaemonUrl
if (-not $FixtureOnly) {
  $script:CodingLightsAccessToken = Resolve-CodingLightsAccessToken
  $script:CodingLightsAuthHeaders = @{ Authorization = "Bearer $script:CodingLightsAccessToken" }
}

$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$outputRoot = Join-Path $OutputDir "coding-lights-windows-smoke-$timestamp"
if (Test-Path -LiteralPath $outputRoot) { $outputRoot += "-" + [guid]::NewGuid().ToString("N") }
New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
New-Item -ItemType Directory -Path $outputRoot | Out-Null

Assert-ProjectToolchains

if (-not $SkipBuild -and -not $SkipDesktopBuild) {
  Invoke-StepCommand "build desktop frontend" $ProjectPnpm @("--filter", "@coding-lights/desktop", "build") | Out-Null
}

Invoke-StepCommand "verify generated TypeScript protocol" $ProjectCargo @(
  "run", "--locked", "-p", "coding-lights-engine", "--bin", "coding-lights-engine",
  "--", "--check-ts-protocol", "apps/desktop/src/generated/protocol.ts"
) | Out-Null
Invoke-StepCommand "rust protocol oracle and loopback contract" $ProjectCargo @(
  "test", "--locked", "-p", "coding-lights-engine",
  "--test", "protocol_oracle", "--test", "loopback_http_compat"
) | Out-Null
Invoke-StepCommand "rust os-lite Windows classifier unit tests" $ProjectCargo @(
  "test", "--locked", "-p", "coding-lights-os-lite", "--lib"
) | Out-Null
Invoke-StepCommand "rust windows collector mock fixture" $ProjectCargo @(
  "test", "--locked", "-p", "coding-lights-collector",
  "--test", "monitoring_and_collectors", "windows_startup_order"
) | Out-Null
Invoke-StepCommand "rust connect CLI contract" $ProjectCargo @(
  "test", "--locked", "-p", "coding-lights-connect", "--test", "connect_cli"
) | Out-Null

$daemonSummary = $null
$desktopWindows = $null

if (-not $FixtureOnly) {
  $desktopWindows = Invoke-StepScript -IncludeSummary "summarize desktop windows" {
    Get-CodingLightsDesktopWindows
  }

  $daemonSummary = Invoke-StepScript -IncludeSummary "summarize local loopback engine" {
    Get-DaemonSummary $DaemonUrl
  }
  $healthReady = (
    $null -ne $daemonSummary `
    -and ($daemonSummary.health.ok -is [bool]) -and $daemonSummary.health.ok `
    -and ($daemonSummary.health.data.status -is [string]) -and ($daemonSummary.health.data.status -ceq "running") `
    -and ($daemonSummary.health.data.server_ready -is [bool]) -and $daemonSummary.health.data.server_ready `
    -and ($daemonSummary.health.data.monitoring_ready -is [bool]) -and $daemonSummary.health.data.monitoring_ready
  )
  if (-not $healthReady) {
    $Failures.Add("Local loopback engine /health check failed (must report ok, running, server_ready, and monitoring_ready)") | Out-Null
  }
  if ($null -ne $daemonSummary -and $daemonSummary.Contains("projectsError")) {
    $Failures.Add("Local loopback engine /projects check failed ($($daemonSummary.projectsError))") | Out-Null
  } elseif (
    $null -eq $daemonSummary `
    -or -not (($daemonSummary.projectsOk -is [bool]) -and $daemonSummary.projectsOk) `
    -or -not (($daemonSummary.monitoringReady -is [bool]) -and $daemonSummary.monitoringReady)
  ) {
    $Failures.Add("Local loopback engine /projects contract or monitoring_ready check failed") | Out-Null
  }

  if ($ExpectDesktopWindow -and (($null -eq $desktopWindows) -or (@($desktopWindows | Where-Object { $_.hasMainWindow }).Count -le 0))) {
    $Failures.Add("Expected a Coding Lights desktop process with a main window") | Out-Null
  }
}

$report = [ordered]@{}
$report.generatedAt = (Get-Date).ToUniversalTime().ToString("o")
$report.fixtureOnly = [bool]$FixtureOnly
$report.expectDesktopWindow = [bool]$ExpectDesktopWindow
$report.daemonSummary = $daemonSummary
$report.desktopWindows = $desktopWindows
$report.steps = $Steps.ToArray()
$report.ok = ($Failures.Count -eq 0)
$report.failures = $Failures.ToArray()

Write-JsonFile (Join-Path $outputRoot "smoke-report.json") $report

$readme = @"
Coding Lights Windows smoke report

Generated: $($report.generatedAt)

Privacy policy:
- Does not collect prompt, transcript, token, cookie, auth, or source file contents.
- Does not dump environment variables.
- Does not export raw /projects rows, project names, cwd, task ids, or messages.
- Common user profile paths are redacted.

Run ./run smoke from the repository root in the controlled Windows profile.
This fixture does not verify desktop focus, read receipts or installation.
See docs/windows/README.md for the scope of real-machine acceptance.
"@

Set-Content -LiteralPath (Join-Path $outputRoot "README.txt") -Value $readme -Encoding UTF8

if ($Failures.Count -gt 0) {
  Write-Host "Windows smoke report written to $outputRoot"
  [Console]::Error.WriteLine("Windows smoke failed: $($Failures -join '; ')")
  exit 1
}

Write-Host "Windows smoke passed. Report written to $outputRoot"

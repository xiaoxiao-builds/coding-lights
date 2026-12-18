param(
  [string]$OutputDir = (Join-Path ([System.IO.Path]::GetTempPath()) "CodingLightsWindowsSmoke"),
  [string]$DaemonUrl = "http://127.0.0.1:18765",
  [switch]$SkipBuild,
  [switch]$SkipDesktopBuild,
  [switch]$FixtureOnly,
  [switch]$PostRealWatcher,
  [switch]$ExpectProjectRows,
  [switch]$ExpectDesktopWindow
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ProjectNode = if ($env:CODING_LIGHT_NODE_BIN) { $env:CODING_LIGHT_NODE_BIN } else { (Get-Command node -ErrorAction Stop).Source }
$ProjectPnpm = (Get-Command pnpm -ErrorAction Stop).Source
$Failures = New-Object System.Collections.Generic.List[string]
$Steps = New-Object System.Collections.Generic.List[object]
. (Join-Path $PSScriptRoot "../packages/platform/scripts/windows-daemon.ps1")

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

  try {
    Push-Location $RepoRoot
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

function Assert-ProjectJavaScriptRuntime {
  $versionResult = Invoke-StepCommand "node version" $ProjectNode @("--version")
  $version = ($versionResult.output | Out-String).Trim()
  if ($version -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) {
    $Failures.Add("Node 24+ is required (found $version)") | Out-Null
  }

  $pnpmResult = Invoke-StepCommand "pnpm version" $ProjectPnpm @("--version")
  if (-not $pnpmResult.ok) {
    $Failures.Add("pnpm is required") | Out-Null
  }
}

function Get-DaemonSummary {
  param([string]$BaseUrl)

  $summary = [ordered]@{
    baseUrl = $BaseUrl
    health = Get-CodingLightsHealth $BaseUrl 3
    projectCount = 0
    taskCount = 0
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

function Get-DaemonProjects {
  param([string]$BaseUrl)

  $projectsResponse = Invoke-CodingLightsRestMethod -Uri "$BaseUrl/projects" -TimeoutSec 3
  return Get-ProjectsFromResponse $projectsResponse
}

function Assert-ProjectsContainExpectedEvents {
  param(
    [object[]]$Projects,
    [object[]]$ExpectedEvents
  )

  if ($ExpectedEvents.Count -eq 0) {
    $Failures.Add("Expected real watcher dry-run to produce at least one project event") | Out-Null
    return
  }

  $missing = @()
  foreach ($event in $ExpectedEvents) {
    $project = @($Projects | Where-Object { $_.project_id -eq $event.project_id } | Select-Object -First 1)
    $task = @($project.tasks | Where-Object {
        $_.task_id -eq $event.task_id -and
        $_.agent -eq $event.agent -and
        $_.current_status -eq $event.status
      } | Select-Object -First 1)
    if ($task.Count -eq 0) {
      $missing += "$($event.agent)/$($event.status)"
    }
  }

  if ($missing.Count -gt 0) {
    $Failures.Add("Expected daemon /projects to contain current watcher rows for: $($missing -join ', ')") | Out-Null
  }
}

function Get-WatcherDryRunResult {
  $result = Invoke-StepCommand "windows watcher dry-run json" $ProjectNode @("packages/platform/src/windows/runner.mjs", "--once", "--dry-run", "--json")
  if (-not $result.ok) {
    return [ordered]@{
      summary = [ordered]@{
        ok = $false
        error = "Watcher dry run failed"
      }
      runningEvents = @()
    }
  }

  $payload = $result.output | ConvertFrom-Json
  $runningEvents = @($payload.running_events)
  $inactiveEvents = @($payload.inactive_events)

  return [ordered]@{
    summary = [ordered]@{
      ok = $true
      platform = $payload.platform
      collectedAt = $payload.collected_at
      processSummary = @($payload.process_summary)
      runningEventCount = $runningEvents.Count
      inactiveEventCount = $inactiveEvents.Count
      runningByAgentStatus = @(
        $runningEvents |
          Group-Object agent, status |
          ForEach-Object {
            [ordered]@{
              key = ($_.Name -replace "\s*,\s*", " / ")
              count = $_.Count
            }
          }
      )
    }
    runningEvents = $runningEvents
  }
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

Assert-ProjectJavaScriptRuntime

if (-not $SkipBuild) {
  Invoke-StepCommand "build shared" $ProjectPnpm @("--filter", "@coding-lights/shared", "build") | Out-Null
  Invoke-StepCommand "build daemon" $ProjectPnpm @("--filter", "@coding-lights/daemon", "build") | Out-Null
  if (-not $SkipDesktopBuild) {
    Invoke-StepCommand "build desktop frontend" $ProjectPnpm @("--filter", "@coding-lights/desktop", "build") | Out-Null
  }
}

Invoke-StepCommand "fixture daemon loop" $ProjectNode @("packages/platform/scripts/verify-windows-daemon-loop.mjs") | Out-Null

$watcherDryRun = $null
$expectedRunningEvents = @()
$daemonBefore = $null
$daemonAfter = $null
$desktopWindows = $null

if (-not $FixtureOnly) {
  $watcherDryRunResult = Get-WatcherDryRunResult
  $watcherDryRun = $watcherDryRunResult.summary
  $expectedRunningEvents = @($watcherDryRunResult.runningEvents)
  $Steps.Add([ordered]@{
    name = "summarize real watcher dry-run"
    ok = [bool]$watcherDryRun.ok
    data = $watcherDryRun
  }) | Out-Null
  if (-not $watcherDryRun.ok) {
    $Failures.Add("summarize real watcher dry-run failed") | Out-Null
  }

  $desktopWindows = Invoke-StepScript -IncludeSummary "summarize desktop windows" {
    Get-CodingLightsDesktopWindows
  }

  $daemonBefore = Invoke-StepScript -IncludeSummary "summarize daemon before real watcher post" {
    Get-DaemonSummary $DaemonUrl
  }

  if ($PostRealWatcher) {
    $previousEventUrl = $env:CODING_LIGHT_DAEMON_EVENT_URL
    $previousAccessToken = $env:CODING_LIGHT_ACCESS_TOKEN
    $env:CODING_LIGHT_DAEMON_EVENT_URL = "$DaemonUrl/event"
    $env:CODING_LIGHT_ACCESS_TOKEN = $script:CodingLightsAccessToken
    try {
      Invoke-StepCommand "post real watcher events" $ProjectNode @("packages/platform/src/windows/runner.mjs", "--once") | Out-Null
    } finally {
      $env:CODING_LIGHT_DAEMON_EVENT_URL = $previousEventUrl
      $env:CODING_LIGHT_ACCESS_TOKEN = $previousAccessToken
    }
  }

  $daemonAfter = Invoke-StepScript -IncludeSummary "summarize daemon after real watcher post" {
    Get-DaemonSummary $DaemonUrl
  }

  if ($PostRealWatcher -or $ExpectProjectRows) {
    $daemonProjectsAfter = Invoke-StepScript "read daemon projects after real watcher post" {
      Get-DaemonProjects $DaemonUrl
    }
    if ($null -ne $daemonProjectsAfter) {
      Assert-ProjectsContainExpectedEvents $daemonProjectsAfter $expectedRunningEvents
    }
  }

  if ($ExpectDesktopWindow -and (($null -eq $desktopWindows) -or (@($desktopWindows | Where-Object { $_.hasMainWindow }).Count -le 0))) {
    $Failures.Add("Expected a Coding Lights desktop process with a main window") | Out-Null
  }
}

$report = [ordered]@{}
$report.generatedAt = (Get-Date).ToUniversalTime().ToString("o")
$report.fixtureOnly = [bool]$FixtureOnly
$report.postRealWatcher = [bool]$PostRealWatcher
$report.expectProjectRows = [bool]$ExpectProjectRows
$report.expectDesktopWindow = [bool]$ExpectDesktopWindow
$report.watcherDryRun = $watcherDryRun
$report.daemonBefore = $daemonBefore
$report.daemonAfter = $daemonAfter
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
- Real watcher dry-run output is summarized by candidate/event counts only.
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

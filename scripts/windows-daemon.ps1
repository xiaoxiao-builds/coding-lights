$script:CodingLightsAccessToken = $null
$script:CodingLightsAuthHeaders = $null
$script:CodingLightsDaemonResponseMaxBytes = 262144

function Assert-CodingLightsLoopbackBaseUrl {
  param([AllowNull()][string]$Value)

  $match = [regex]::Match([string]$Value, '^http://(127\.0\.0\.1|localhost):([0-9]{1,5})\z')
  if (-not $match.Success) {
    throw "Coding Lights daemon URL must be an exact loopback base URL."
  }
  $port = [int]$match.Groups[2].Value
  if ($port -lt 1 -or $port -gt 65535) {
    throw "Coding Lights daemon URL port is invalid."
  }
}

function Test-CodingLightsAccessToken {
  param([AllowNull()][string]$Value)

  return (
    -not [string]::IsNullOrWhiteSpace($Value) -and
    $Value -match '^[A-Za-z0-9_-]{43,128}\z'
  )
}

function Get-DefaultCodingLightsAccessTokenFile {
  if ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT) {
    $appData = if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
      $env:LOCALAPPDATA
    } elseif (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
      $env:APPDATA
    } else {
      throw "Coding Lights access token location is unavailable."
    }
    return Join-Path (Join-Path $appData "CodingLightsSource") "daemon-access-token"
  }

  if ((Get-Variable -Name IsMacOS -ErrorAction SilentlyContinue) -and $IsMacOS) {
    return Join-Path (Join-Path (Join-Path $env:HOME "Library") "Application Support/CodingLightsSource") "daemon-access-token"
  }
  return Join-Path (Join-Path $env:HOME ".coding-lights-source") "daemon-access-token"
}

function Resolve-CodingLightsAccessToken {
  $direct = $env:CODING_LIGHT_ACCESS_TOKEN
  if (-not [string]::IsNullOrEmpty($direct)) {
    if (-not (Test-CodingLightsAccessToken $direct)) {
      throw "Coding Lights access token environment value is invalid."
    }
    return $direct
  }

  $configuredFile = $env:CODING_LIGHT_ACCESS_TOKEN_FILE
  if (-not [string]::IsNullOrEmpty($configuredFile)) {
    $tokenFile = $configuredFile
  } else {
    $tokenFile = Get-DefaultCodingLightsAccessTokenFile
  }
  if ([string]::IsNullOrWhiteSpace($tokenFile) -or -not (Test-Path -LiteralPath $tokenFile -PathType Leaf)) {
    throw "Coding Lights access token file is unavailable."
  }

  try {
    $token = Get-Content -LiteralPath $tokenFile -Raw -ErrorAction Stop
  } catch {
    throw "Coding Lights access token file is unavailable."
  }
  if ($token.EndsWith("`r`n")) {
    $token = $token.Substring(0, $token.Length - 2)
  } elseif ($token.EndsWith("`n")) {
    $token = $token.Substring(0, $token.Length - 1)
  }
  if (-not (Test-CodingLightsAccessToken $token)) {
    throw "Coding Lights access token file is invalid."
  }
  return $token
}

function Invoke-CodingLightsRestMethod {
  param(
    [string]$Uri,
    [int]$TimeoutSec
  )

  if ($null -eq $script:CodingLightsAuthHeaders) {
    throw "Coding Lights access token has not been resolved."
  }
  Add-Type -AssemblyName System.Net.Http
  $handler = [System.Net.Http.HttpClientHandler]::new()
  $handler.UseProxy = $false
  $handler.AllowAutoRedirect = $false
  $client = [System.Net.Http.HttpClient]::new($handler)
  $request = $null
  $response = $null
  try {
    $client.MaxResponseContentBufferSize = $script:CodingLightsDaemonResponseMaxBytes
    $client.Timeout = [TimeSpan]::FromSeconds($TimeoutSec)
    $request = [System.Net.Http.HttpRequestMessage]::new(
      [System.Net.Http.HttpMethod]::Get,
      [Uri]$Uri
    )
    $null = $request.Headers.TryAddWithoutValidation(
      "Authorization",
      [string]$script:CodingLightsAuthHeaders.Authorization
    )
    $response = $client.SendAsync($request).GetAwaiter().GetResult()
    if (-not $response.IsSuccessStatusCode) {
      throw "Coding Lights daemon returned HTTP $([int]$response.StatusCode)."
    }
    $contentLength = $response.Content.Headers.ContentLength
    if ($null -ne $contentLength -and $contentLength -gt $script:CodingLightsDaemonResponseMaxBytes) {
      throw "Coding Lights daemon response exceeded the bounded response limit."
    }
    $response.Content.LoadIntoBufferAsync(
      [long]$script:CodingLightsDaemonResponseMaxBytes
    ).GetAwaiter().GetResult()
    $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    return $body | ConvertFrom-Json
  } finally {
    if ($null -ne $response) { $response.Dispose() }
    if ($null -ne $request) { $request.Dispose() }
    $client.Dispose()
    $handler.Dispose()
  }
}

function Get-CodingLightsHealth {
  param([string]$BaseUrl, [int]$TimeoutSec)

  try {
    $health = Invoke-CodingLightsRestMethod -Uri "$BaseUrl/health" -TimeoutSec $TimeoutSec
    return [ordered]@{
      ok = (($health.ok -is [bool]) -and $health.ok)
      status = $health.status
      data = [ordered]@{
        status = $health.data.status
        state_store = $health.data.state_store
        server_ready = if ($health.data.server_ready -is [bool]) { $health.data.server_ready } else { $null }
        monitoring_ready = if ($health.data.monitoring_ready -is [bool]) { $health.data.monitoring_ready } else { $null }
      }
    }
  } catch {
    return [ordered]@{ ok = $false; error = $_.Exception.GetType().Name }
  }
}

function ConvertTo-RedactedText {
  param([AllowNull()][string]$Text)

  if ($null -eq $Text) {
    return $null
  }

  $result = $Text
  if (-not [string]::IsNullOrEmpty($script:CodingLightsAccessToken)) {
    $result = $result.Replace($script:CodingLightsAccessToken, "<redacted-token>")
  }
  $redactions = @(
    $env:USERPROFILE,
    $env:HOME,
    $env:APPDATA,
    $env:LOCALAPPDATA,
    $env:TEMP,
    $env:TMP
  ) | Where-Object { $_ -and $_.Trim().Length -gt 0 } | Select-Object -Unique

  foreach ($item in $redactions) {
    $escaped = [regex]::Escape($item)
    $result = [regex]::Replace($result, $escaped, "<redacted-path>", "IgnoreCase")
  }

  return $result
}

function Get-ProjectsFromResponse {
  param($Response)

  if ($null -eq $Response) {
    return @()
  }

  if ($null -ne $Response.data) {
    return @($Response.data)
  }

  if ($null -ne $Response.projects) {
    return @($Response.projects)
  }

  return @()
}

function Get-CodingLightsProjectCounts {
  param($projectsResponse)

  $projects = Get-ProjectsFromResponse $projectsResponse
  $rows = @()
  foreach ($project in @($projects | Select-Object -First 256)) {
    foreach ($task in @($project.tasks | Select-Object -First 256)) {
      if ($rows.Count -ge 256) { break }
      $rows += [ordered]@{
        agent = $task.agent
        status = $task.current_status
        color = $task.current_color
        platform = $task.platform
      }
    }
    if ($rows.Count -ge 256) { break }
  }

  # Embedded pure-Rust /projects exposes aggregate `project_count` with `data: []`
  # to keep project paths and titles out of loopback HTTP; do not report `0` when
  # task rows are intentionally omitted from the aggregate response.
  $isAggregateOnly = ($null -ne $projectsResponse -and $null -ne $projectsResponse.project_count -and @($projects).Count -eq 0)
  $projectCount = if ($null -ne $projectsResponse -and $null -ne $projectsResponse.project_count) {
    [int]$projectsResponse.project_count
  } else {
    @($projects).Count
  }
  $taskCount = if ($isAggregateOnly) { $null } else { $rows.Count }
  $validColors = @("green", "yellow", "red")
  $projectsOk = (
    $null -ne $projectsResponse `
    -and ($projectsResponse.ok -is [bool]) -and $projectsResponse.ok `
    -and ($projectsResponse.monitoring_ready -is [bool]) `
    -and ($null -ne $projectsResponse.project_count -or $null -ne $projectsResponse.data) `
    -and ($projectsResponse.global_color -is [string]) `
    -and ($validColors -ccontains $projectsResponse.global_color)
  )

  return [ordered]@{
    projectsOk = $projectsOk
    projectCount = $projectCount
    taskCount = $taskCount
    globalColor = if ($null -ne $projectsResponse) { $projectsResponse.global_color } else { $null }
    monitoringReady = if ($null -ne $projectsResponse) { $projectsResponse.monitoring_ready } else { $null }
    byAgentStatusColor = @(
      $rows |
        Group-Object agent, status, color |
        ForEach-Object {
          [ordered]@{
            key = ($_.Name -replace "\s*,\s*", " / ")
            count = $_.Count
          }
        }
    )
  }
}

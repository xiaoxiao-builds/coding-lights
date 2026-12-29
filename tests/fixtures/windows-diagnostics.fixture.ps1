$ErrorActionPreference = "Stop"
if ([IO.Path]::GetTempPath().TrimEnd('\') -ne $PWD.Path -or $env:CODING_LIGHT_ACCESS_TOKEN_FILE -ne (Join-Path $PWD "absent")) {
  throw "Run only in the isolated diagnostic fixture"
}
$collector = Join-Path $PSScriptRoot "../../scripts/windows-diagnostics.ps1"
$global:collections = 0
function Get-Process {
  $global:collections++
  [pscustomobject]@{ ProcessName = "node"; Id = 42; CommandLine = "fixture-argument"; Path = "fixture-path"; MainWindowTitle = "fixture-title" }
}
function Get-CimInstance { throw "Unexpected process query" }
function Get-ComputerInfo { [pscustomobject]@{ WindowsProductName = "Fixture" } }
function Get-FixtureResponse {
  param($Uri, $TimeoutSec)
  if ($Uri.EndsWith("/health")) { return @{ ok = $true; extra = "fixture-unknown"; data = @{ status = "running"; server_ready = $true; monitoring_ready = $true; extra = "fixture-unknown" } } }
  return @{ ok = $true; data = @(); project_count = 2; global_color = "green"; monitoring_ready = $true }
}
# An alias takes precedence over the collector's HTTP function. No daemon or user credentials are used.
Set-Alias -Name Invoke-CodingLightsRestMethod -Value Get-FixtureResponse
try {
  & $collector -OutputDir rejected -IncludeCommandLine
  throw "Retired option accepted"
} catch [System.Management.Automation.ParameterBindingException] {
  if ($_.FullyQualifiedErrorId -notlike "NamedParameterNotFound*") { throw }
}
if ($global:collections -or (Test-Path -LiteralPath rejected)) { throw "Rejected request performed work" }
& $collector -OutputDir plain -NoZip
# Force a collision with a previous report in the same second.
function Get-Date {
  param($Format)
  if ($Format -eq "yyyyMMdd-HHmmss") { return "20000101-000000" }
  return [datetime]::Now
}
$old = New-Item -ItemType Directory -Path "CodingLightsDiagnostics/coding-lights-windows-20000101-000000" -Force
Set-Content -LiteralPath (Join-Path $old.FullName "previous.txt") -Value "fixture-argument"
& $collector
if ($global:collections -ne 2) { throw "Expected two synthetic collections" }
Expand-Archive -LiteralPath (Get-Item -Path "CodingLightsDiagnostics/*.zip").FullName -DestinationPath unpacked

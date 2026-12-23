# Shared by the scripts in this folder. Dot-source it; do not run it.
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

function Get-AzPath {
  $cmd = Get-Command az -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $path = 'C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin\az.cmd'
  if (Test-Path $path) { return $path }
  throw 'Azure CLI is not installed.'
}

# Runs az and stops on failure. Arguments are not echoed: some of them are secrets.
function Invoke-Az {
  $ErrorActionPreference = 'Continue'
  $out = & (Get-AzPath) @args
  if ($LASTEXITCODE -ne 0) { throw "az $($args[0]) $($args[1]) $($args[2]) failed (exit $LASTEXITCODE)" }
  $out
}

function Read-EnvFile([string]$Name) {
  $file = Join-Path $Root ".env.$Name"
  if (-not (Test-Path $file)) { throw "$file is missing. Copy .env.$Name.example and fill it in." }
  $cfg = @{}
  foreach ($line in Get-Content $file) {
    if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*?)\s*$') { $cfg[$Matches[1]] = $Matches[2] }
  }
  # A production file pointing at the test group (or the reverse) is the mistake worth catching before anything runs.
  $isUatGroup = $cfg.RESOURCE_GROUP -like '*-uat'
  if (($Name -eq 'uat') -ne $isUatGroup) { throw "RESOURCE_GROUP '$($cfg.RESOURCE_GROUP)' does not belong in .env.$Name" }
  Invoke-Az account set --subscription $cfg.SUBSCRIPTION_ID | Out-Null
  $cfg
}

function Get-AppSettings($cfg) {
  $map = @{}
  $json = Invoke-Az webapp config appsettings list -g $cfg.RESOURCE_GROUP -n $cfg.APP_NAME -o json
  foreach ($item in ($json -join "`n" | ConvertFrom-Json)) { $map[$item.name] = $item.value }
  $map
}

function New-Secret([int]$Length = 40) {
  $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  $bytes = New-Object byte[] $Length
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
}

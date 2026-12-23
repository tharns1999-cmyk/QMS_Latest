# Creates the tables and copies data into an EMPTY Azure database (see apps/api/scripts/migrate-data-to-pg.js).
# UAT: use the local test data. Production: use the export of the real Cloudflare database.
#   .\scripts\azure\load-data.ps1 -Env uat -Source <file.sqlite | d1-export.sql>
param(
  [Parameter(Mandatory)][ValidateSet('uat', 'prod')][string]$Env,
  [Parameter(Mandatory)][string]$Source,
  [switch]$ConfirmProduction
)
. "$PSScriptRoot\common.ps1"
$c = Read-EnvFile $Env
if ($Env -eq 'prod' -and -not $ConfirmProduction) { throw 'Production needs -ConfirmProduction.' }
$file = (Resolve-Path $Source).Path
$g = $c.RESOURCE_GROUP
$myIp = (Invoke-RestMethod 'https://api.ipify.org').Trim()
# This PC may reach the database only while the copy runs.
Invoke-Az postgres flexible-server firewall-rule create -g $g -s $c.PG_SERVER -n data-load --start-ip-address $myIp --end-ip-address $myIp -o none
try {
  $env:DATABASE_URL = (Get-AppSettings $c).DATABASE_URL
  Push-Location (Join-Path $Root 'apps\api')
  try {
    $ErrorActionPreference = 'Continue'
    & node scripts/migrate-data-to-pg.js --source $file --report "$env:TEMP\qms-$Env-data-report.json"
    if ($LASTEXITCODE -ne 0) { throw 'Data was not moved.' }
  } finally { Pop-Location }
} finally {
  Remove-Item Env:\DATABASE_URL -ErrorAction SilentlyContinue
  Invoke-Az postgres flexible-server firewall-rule delete -g $g -s $c.PG_SERVER -n data-load --yes -o none
}
Invoke-Az webapp restart -g $g -n $c.APP_NAME -o none
Write-Host "Report: $env:TEMP\qms-$Env-data-report.json"

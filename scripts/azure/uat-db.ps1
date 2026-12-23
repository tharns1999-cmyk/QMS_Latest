# Switches the TEST database on or off to save money. Production has no switch on purpose.
# Azure turns a stopped server back on by itself after 7 days.
#   .\scripts\azure\uat-db.ps1 start | stop | status
param([Parameter(Mandatory)][ValidateSet('start', 'stop', 'status')][string]$Action)
. "$PSScriptRoot\common.ps1"
$c = Read-EnvFile uat
if ($Action -ne 'status') {
  Invoke-Az postgres flexible-server $Action -g $c.RESOURCE_GROUP -n $c.PG_SERVER -o none
}
Invoke-Az postgres flexible-server show -g $c.RESOURCE_GROUP -n $c.PG_SERVER --query state -o tsv

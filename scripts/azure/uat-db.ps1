# Switches the TEST system on or off to save money. Production has no switch on purpose.
# The web server goes off together with the database: without a database it restarts over and over, which uses up the
# free plan's daily processor time and leaves the site closed until the next day.
# Azure turns a stopped database back on by itself after 7 days (the web server stays off).
#   .\scripts\azure\uat-db.ps1 start | stop | status
param([Parameter(Mandatory)][ValidateSet('start', 'stop', 'status')][string]$Action)
. "$PSScriptRoot\common.ps1"
$c = Read-EnvFile uat
if ($Action -eq 'stop') { Invoke-Az webapp stop -g $c.RESOURCE_GROUP -n $c.APP_NAME -o none }
if ($Action -ne 'status') {
  Invoke-Az postgres flexible-server $Action -g $c.RESOURCE_GROUP -n $c.PG_SERVER -o none
}
if ($Action -eq 'start') { Invoke-Az webapp start -g $c.RESOURCE_GROUP -n $c.APP_NAME -o none }
Invoke-Az postgres flexible-server show -g $c.RESOURCE_GROUP -n $c.PG_SERVER --query state -o tsv
Invoke-Az webapp show -g $c.RESOURCE_GROUP -n $c.APP_NAME --query state -o tsv

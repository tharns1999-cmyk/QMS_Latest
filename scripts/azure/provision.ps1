# Creates one environment (uat or prod). Safe to run again: what exists is kept. THIS COSTS MONEY.
#   .\scripts\azure\provision.ps1 -Env uat
#   .\scripts\azure\provision.ps1 -Env prod -ConfirmProduction
#   add -PlanOnly to see what would be created without creating it
param(
  [Parameter(Mandatory)][ValidateSet('uat', 'prod')][string]$Env,
  [switch]$PlanOnly,
  [switch]$ConfirmProduction
)
. "$PSScriptRoot\common.ps1"
$c = Read-EnvFile $Env
$g = $c.RESOURCE_GROUP
if ($PlanOnly) {
  $c.GetEnumerator() | Sort-Object Name | Format-Table -AutoSize
  return
}
if ($Env -eq 'prod' -and -not $ConfirmProduction) { throw 'Production needs -ConfirmProduction.' }

foreach ($p in 'Microsoft.Web', 'Microsoft.DBforPostgreSQL', 'Microsoft.Storage', 'Microsoft.Consumption') {
  Write-Host "Registering $p"
  Invoke-Az provider register -n $p --wait | Out-Null
}
if ((Invoke-Az group exists -n $g) -ne 'true') { Invoke-Az group create -n $g -l $c.LOCATION -o none }

Write-Host 'Budget alert'
$me = Invoke-Az account show --query user.name -o tsv
$start = (Get-Date -Day 1).ToString('yyyy-MM-01')
$notify = { param($pct) @{ enabled = $true; operator = 'GreaterThanOrEqualTo'; threshold = $pct; contactEmails = @($me) } }
$budget = @{ properties = @{ category = 'Cost'; amount = [int]$c.BUDGET_AMOUNT; timeGrain = 'Monthly'
    timePeriod = @{ startDate = $start; endDate = (Get-Date).AddYears(3).ToString('yyyy-MM-01') }
    notifications = @{ at80 = (& $notify 80); at100 = (& $notify 100) } } }
$body = New-TemporaryFile
$budget | ConvertTo-Json -Depth 6 | Set-Content $body -Encoding ascii
try {
  Invoke-Az rest --method put --url "https://management.azure.com/subscriptions/$($c.SUBSCRIPTION_ID)/providers/Microsoft.Consumption/budgets/qms-monthly?api-version=2023-05-01" --body "@$body" -o none
} catch {
  Write-Warning "Budget alert was NOT created ($_). Create it in the portal under Cost Management > Budgets."
}
Remove-Item $body

Write-Host 'Web app'
if (-not (Invoke-Az appservice plan list -g $g --query "[?name=='$($c.PLAN_NAME)'].name" -o tsv)) {
  Invoke-Az appservice plan create -g $g -n $c.PLAN_NAME -l $c.LOCATION --is-linux --sku $c.PLAN_SKU -o none
}
if (-not (Invoke-Az webapp list -g $g --query "[?name=='$($c.APP_NAME)'].name" -o tsv)) {
  Invoke-Az webapp create -g $g -p $c.PLAN_NAME -n $c.APP_NAME --runtime 'NODE:24-lts' -o none
}
Invoke-Az webapp update -g $g -n $c.APP_NAME --https-only true -o none
$alwaysOn = if ($c.PLAN_SKU -eq 'F1') { 'false' } else { 'true' }
Invoke-Az webapp config set -g $g -n $c.APP_NAME --startup-file 'node api/src/node/main.js' --always-on $alwaysOn --min-tls-version 1.2 -o none
$principal = Invoke-Az webapp identity assign -g $g -n $c.APP_NAME --query principalId -o tsv
$hostName = Invoke-Az webapp show -g $g -n $c.APP_NAME --query defaultHostName -o tsv
$site = "https://$hostName"

Write-Host 'File storage'
if (-not (Invoke-Az storage account list -g $g --query "[?name=='$($c.STORAGE_ACCOUNT)'].name" -o tsv)) {
  Invoke-Az storage account create -g $g -n $c.STORAGE_ACCOUNT -l $c.LOCATION --sku Standard_LRS --kind StorageV2 --https-only true --min-tls-version TLS1_2 --allow-blob-public-access false -o none
}
Invoke-Az storage account blob-service-properties update -g $g -n $c.STORAGE_ACCOUNT --enable-delete-retention true --delete-retention-days $c.DELETE_RETENTION_DAYS --enable-container-delete-retention true --container-delete-retention-days $c.DELETE_RETENTION_DAYS -o none
Invoke-Az storage container-rm create -g $g --storage-account $c.STORAGE_ACCOUNT -n qms-files -o none
$storageId = Invoke-Az storage account show -g $g -n $c.STORAGE_ACCOUNT --query id -o tsv
Invoke-Az role assignment create --assignee-object-id $principal --assignee-principal-type ServicePrincipal --role 'Storage Blob Data Contributor' --scope $storageId -o none

Write-Host 'Database'
$settings = Get-AppSettings $c
$exists = Invoke-Az postgres flexible-server list -g $g --query "[?name=='$($c.PG_SERVER)'].name" -o tsv
$password = $null
if (-not $exists) {
  $password = 'Q1' + (New-Secret 30)
  Invoke-Az postgres flexible-server create -g $g -n $c.PG_SERVER -l $c.LOCATION --tier Burstable --sku-name $c.PG_SKU --storage-size $c.PG_STORAGE_GB --version 17 --admin-user qmsadmin --admin-password $password --backup-retention $c.PG_BACKUP_DAYS --public-access None --yes -o none
} elseif (-not $settings.DATABASE_URL) {
  # An earlier run stopped before the password was saved anywhere.
  $password = 'Q1' + (New-Secret 30)
  Invoke-Az postgres flexible-server update -g $g -n $c.PG_SERVER --admin-password $password -o none
}
if ($password) {
  $url = "postgres://qmsadmin:$password@$($c.PG_SERVER).postgres.database.azure.com:5432/qms?sslmode=require"
  Invoke-Az webapp config appsettings set -g $g -n $c.APP_NAME --settings "DATABASE_URL=$url" -o none
}
Invoke-Az postgres flexible-server parameter set -g $g -s $c.PG_SERVER -n azure.extensions --value CITEXT -o none
if (-not (Invoke-Az postgres flexible-server db list -g $g -s $c.PG_SERVER --query "[?name=='qms'].name" -o tsv)) {
  # The API refuses to start on a database that is not C / UTF8, and this cannot be changed afterwards.
  Invoke-Az postgres flexible-server db create -g $g -s $c.PG_SERVER -n qms --charset UTF8 --collation C -o none
}
# "--public-access None" can leave public access off, and then no rule can be added. Switch it on; only the rules below let anyone in.
Invoke-Az postgres flexible-server update -g $g -n $c.PG_SERVER --public-access Enabled -o none
# Only this web app's own outgoing addresses may reach the database.
$ips = (Invoke-Az webapp show -g $g -n $c.APP_NAME --query possibleOutboundIpAddresses -o tsv) -split ','
$i = 0
foreach ($ip in $ips) {
  $i++
  Invoke-Az postgres flexible-server firewall-rule create -g $g -s $c.PG_SERVER -n "app-$i" --start-ip-address $ip --end-ip-address $ip -o none
}

Write-Host 'Microsoft sign-in'
$redirect = "$site/api/auth/entra/callback"
$appId = Invoke-Az ad app list --filter "displayName eq '$($c.ENTRA_APP_NAME)'" --query "[0].appId" -o tsv
if (-not $appId) {
  $appId = Invoke-Az ad app create --display-name $c.ENTRA_APP_NAME --sign-in-audience AzureADMyOrg --web-redirect-uris $redirect --query appId -o tsv
}
$claims = New-TemporaryFile
'{"idToken":[{"name":"email"},{"name":"upn"}]}' | Set-Content $claims -Encoding ascii
Invoke-Az ad app update --id $appId --web-redirect-uris $redirect --optional-claims "@$claims" -o none
Remove-Item $claims
$values = @(
  'SCM_DO_BUILD_DURING_DEPLOYMENT=false', 'WEBSITES_PORT=8080', 'WEB_DIST_DIR=/home/site/wwwroot/web',
  "ALLOWED_ORIGIN=$site", "AZURE_STORAGE_ACCOUNT=$($c.STORAGE_ACCOUNT)", 'AZURE_STORAGE_CONTAINER=qms-files',
  'CLIENT_IP_HEADER=X-Forwarded-For', "AUTH_MODE=$($c.AUTH_MODE)", "LOGIN_DEFAULT_DOMAIN=$($c.LOGIN_DEFAULT_DOMAIN)",
  "ENTRA_TENANT_ID=$(Invoke-Az account show --query tenantId -o tsv)", "ENTRA_CLIENT_ID=$appId", "ENTRA_REDIRECT_URI=$redirect"
)
if (-not $settings.JWT_SECRET) { $values += "JWT_SECRET=$(New-Secret 48)" }
if (-not $settings.ENTRA_CLIENT_SECRET) {
  $secret = Invoke-Az ad app credential reset --id $appId --append --years 1 --display-name appservice --query password -o tsv
  $values += "ENTRA_CLIENT_SECRET=$secret"
  Write-Host "The sign-in secret expires on $((Get-Date).AddYears(1).ToString('yyyy-MM-dd')). Put a reminder in the calendar."
}
Invoke-Az webapp config appsettings set -g $g -n $c.APP_NAME --settings @values -o none

Write-Host "`nDone: $site"
Write-Host "Next: load-data.ps1 (creates the tables), then deploy-$Env.ps1"

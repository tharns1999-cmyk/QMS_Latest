# Builds the web app and the API into one package and sends it to the environment's App Service.
#   -PackageOnly builds the package and stops (nothing is sent to Azure)
param(
  [Parameter(Mandatory)][ValidateSet('uat', 'prod')][string]$Env,
  [switch]$PackageOnly,
  [switch]$ConfirmProduction
)
. "$PSScriptRoot\common.ps1"
$c = Read-EnvFile $Env
if ($Env -eq 'prod' -and -not $PackageOnly -and -not $ConfirmProduction) { throw 'Production needs -ConfirmProduction.' }
$site = if ($PackageOnly) { "https://$($c.APP_NAME).azurewebsites.net" } else {
  "https://$(Invoke-Az webapp show -g $c.RESOURCE_GROUP -n $c.APP_NAME --query defaultHostName -o tsv)"
}

$stage = Join-Path $env:TEMP "qms-deploy-$Env"
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory "$stage\api", "$stage\web" | Out-Null

function Invoke-Pnpm {
  $ErrorActionPreference = 'Continue'
  & pnpm @args
  if ($LASTEXITCODE -ne 0) { throw "pnpm $args failed" }
}

# The build needs this environment's address in the browser's allow-list; both files are put back afterwards.
$headers = Join-Path $Root 'apps\web\public\_headers'
$lock = Join-Path $Root 'pnpm-lock.yaml'
$headersBefore = [IO.File]::ReadAllBytes($headers)
$lockBefore = [IO.File]::ReadAllBytes($lock)
try {
  $text = [IO.File]::ReadAllText($headers).Replace('https://qms-api.qms-api.workers.dev', $site)
  [IO.File]::WriteAllText($headers, $text)
  $env:VITE_API_URL = $site
  Push-Location (Join-Path $Root 'apps\web')
  try {
    Invoke-Pnpm install --frozen-lockfile
    Invoke-Pnpm run build:production
  } finally { Pop-Location }
  Copy-Item "$Root\apps\web\dist\*" "$stage\web" -Recurse

  foreach ($item in 'src', 'migrations-pg', 'scripts', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml') {
    Copy-Item "$Root\apps\api\$item" "$stage\api" -Recurse
  }
  Push-Location "$stage\api"
  # Hoisted = real folders: a zip with links does not unpack safely on App Service.
  try { Invoke-Pnpm install --frozen-lockfile --prod --config.node-linker=hoisted } finally { Pop-Location }
} finally {
  [IO.File]::WriteAllBytes($headers, $headersBefore)
  [IO.File]::WriteAllBytes($lock, $lockBefore)
  Remove-Item Env:\VITE_API_URL -ErrorAction SilentlyContinue
}
foreach ($must in 'api\node_modules\pg\package.json', 'api\src\node\main.js', 'web\index.html') {
  if (-not (Test-Path (Join-Path $stage $must))) { throw "Package is incomplete: $must" }
}

# tar, not Compress-Archive: Windows PowerShell writes backslashes into zip names, which Linux cannot unpack.
$zip = "$stage.zip"
if (Test-Path $zip) { Remove-Item $zip }
& "$env:SystemRoot\System32\tar.exe" -a -c -f $zip -C $stage api web
if ($LASTEXITCODE -ne 0) { throw 'Could not zip the package.' }
Write-Host "Package: $zip ($([math]::Round((Get-Item $zip).Length / 1MB, 1)) MB)"
if ($PackageOnly) { return }

Invoke-Az webapp deploy -g $c.RESOURCE_GROUP -n $c.APP_NAME --src-path $zip --type zip --clean true -o none
for ($n = 0; $n -lt 30; $n++) {
  try {
    if ((Invoke-WebRequest "$site/healthz" -UseBasicParsing -TimeoutSec 20).StatusCode -eq 200) {
      Write-Host "OK: $site"
      return
    }
  } catch { Start-Sleep -Seconds 10 }
}
throw "Sent, but $site/healthz does not answer. Look at the Log stream of the App Service."

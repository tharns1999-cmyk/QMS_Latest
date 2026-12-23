# Run with -ConfirmProduction.
param([switch]$ConfirmProduction, [switch]$PackageOnly)
& "$PSScriptRoot\deploy.ps1" -Env prod -ConfirmProduction:$ConfirmProduction -PackageOnly:$PackageOnly

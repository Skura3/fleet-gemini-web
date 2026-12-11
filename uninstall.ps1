param(
  [switch]$Purge,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments
)
& (Join-Path $PSScriptRoot 'install.ps1') -Mode Uninstall -Purge:$Purge @Arguments
exit $LASTEXITCODE

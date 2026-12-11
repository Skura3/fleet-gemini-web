param(
  [ValidateSet('Install', 'Uninstall')][string]$Mode = 'Install',
  [switch]$Purge,
  [string]$MemoryNest = '',
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Arguments
)

$ErrorActionPreference = 'Stop'

function Test-NodeCandidate([string]$Candidate) {
  if (-not $Candidate -or -not (Test-Path -LiteralPath $Candidate)) { return $null }
  try {
    $ver = & $Candidate --version 2>$null
    if ($LASTEXITCODE -eq 0 -and "$ver".Trim() -match '^v(\d+)\.(\d+)\.\d+') {
      $maj = [int]$Matches[1]
      $min = [int]$Matches[2]
      if ($maj -gt 22 -or ($maj -eq 22 -and $min -ge 13)) {
        return $Candidate
      }
    }
  } catch {}
  return $null
}

$candidates = @()
if ($env:FLEET_BIN_NODE) { $candidates += $env:FLEET_BIN_NODE }

$appData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $env:USERPROFILE 'AppData\Roaming' }
$localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }

# fnm permanent installations & default aliases on Windows
foreach ($fnmRoot in @(
  $env:FNM_DIR,
  (Join-Path $appData 'fnm'),
  (Join-Path $localAppData 'fnm'),
  (Join-Path $env:USERPROFILE '.fnm'),
  (Join-Path $env:USERPROFILE '.local\share\fnm')
)) {
  if ($fnmRoot) {
    $candidates += (Join-Path $fnmRoot 'aliases\default\node.exe')
    if (Test-Path -LiteralPath (Join-Path $fnmRoot 'node-versions')) {
      $vers = Get-ChildItem -LiteralPath (Join-Path $fnmRoot 'node-versions') -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
      foreach ($v in $vers) {
        $candidates += (Join-Path $v.FullName 'installation\node.exe')
      }
    }
  }
}

# nvm-windows installations
if ($env:NVM_SYMLINK) { $candidates += (Join-Path $env:NVM_SYMLINK 'node.exe') }
$nvmHome = if ($env:NVM_HOME) { $env:NVM_HOME } else { Join-Path $appData 'nvm' }
if ($nvmHome -and (Test-Path -LiteralPath $nvmHome)) {
  $nvmVers = Get-ChildItem -LiteralPath $nvmHome -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
  foreach ($v in $nvmVers) {
    $candidates += (Join-Path $v.FullName 'node.exe')
  }
}

# All node binaries on PATH (handles older system node earlier in PATH)
$cmdNodes = Get-Command node -CommandType Application -All -ErrorAction SilentlyContinue
if ($cmdNodes) {
  foreach ($cn in $cmdNodes) { $candidates += $cn.Source }
}

# Standard Windows Node.js, Volta, Scoop, and Antigravity bundled node
$candidates += @(
  (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
  $(if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe' }),
  (Join-Path $localAppData 'Volta\bin\node.exe'),
  (Join-Path $env:USERPROFILE 'scoop\shims\node.exe'),
  (Join-Path $appData 'Antigravity\bin\agy-node.cmd')
)

$nodeRuntime = $null
foreach ($c in $candidates) {
  $ok = Test-NodeCandidate $c
  if ($ok) { $nodeRuntime = $ok; break }
}

if (-not $nodeRuntime) {
  throw '未检测到 Node.js >= 22.13。请先安装 Node.js v22.13+（推荐 v22 LTS 或 v24），或确认 node 已加入系统 PATH。'
}

$extraArgs = @()
if ($Purge) { $extraArgs += '--purge' }
if ($MemoryNest) { $extraArgs += @('--memory-nest', $MemoryNest) }
if ($Arguments) { $extraArgs += $Arguments }

if ($Mode -eq 'Uninstall') {
  $uninstallScript = Join-Path $PSScriptRoot 'scripts\uninstall.mjs'
  $tmpDir = if ($env:TEMP) { $env:TEMP } else { $env:USERPROFILE }
  Push-Location -LiteralPath $tmpDir
  try {
    & $nodeRuntime --no-warnings $uninstallScript @extraArgs
    exit $LASTEXITCODE
  } finally {
    Pop-Location
  }
} else {
  $installScript = Join-Path $PSScriptRoot 'scripts\install.mjs'
  & $nodeRuntime --no-warnings $installScript @extraArgs
  exit $LASTEXITCODE
}

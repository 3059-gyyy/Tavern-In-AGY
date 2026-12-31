$ErrorActionPreference = 'Stop'

$scriptDir = $PSScriptRoot
$bootstrapDir = Split-Path -Parent $scriptDir
$jobDir = Split-Path -Parent $bootstrapDir
$jobsDir = Split-Path -Parent $jobDir
$dataDir = Split-Path -Parent $jobsDir

$workerPath = Join-Path $scriptDir 'update-worker.mjs'
$planPath = Join-Path $jobDir 'plan.json'
$nodeHintPath = Join-Path $jobDir 'node-path.txt'
$logPath = Join-Path $dataDir 'update-worker.log'

function Write-UpdateLog([string]$message) {
  try {
    $dir = Split-Path -Parent $logPath
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
      New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    $ts = [DateTimeOffset]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    $line = "[$ts] $message`n"
    [IO.File]::AppendAllText($logPath, $line, (New-Object Text.UTF8Encoding($false)))
  } catch {
    # Logging must never break worker launch.
  }
}

function Test-Node20([string]$candidate) {
  if (-not $candidate -or -not (Test-Path -LiteralPath $candidate)) { return $false }
  try {
    $ver = & $candidate --version 2>$null
    if ($LASTEXITCODE -eq 0 -and "$ver".Trim() -match '^v(\d+)\.') {
      return ([int]$Matches[1] -ge 20)
    }
  } catch {
    return $false
  }
  return $false
}

function Format-WinArg([string]$value) {
  if ($value -eq '') { return '""' }
  if ($value -notmatch '[\s"]') { return $value }
  $escaped = $value -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

$candidates = New-Object System.Collections.Generic.List[string]
if (Test-Path -LiteralPath $nodeHintPath) {
  try {
    $hint = [IO.File]::ReadAllText($nodeHintPath, (New-Object Text.UTF8Encoding($false))).Trim()
    if ($hint) { $candidates.Add($hint) }
  } catch {}
}
$cmdNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
if ($cmdNode -and $cmdNode.Source) { $candidates.Add($cmdNode.Source) }
$cmdNodeGeneric = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
if ($cmdNodeGeneric -and $cmdNodeGeneric.Source) { $candidates.Add($cmdNodeGeneric.Source) }
if ($env:ProgramFiles) {
  $candidates.Add((Join-Path $env:ProgramFiles 'nodejs\node.exe'))
}
$appData = if ($env:APPDATA) { $env:APPDATA } elseif ($env:USERPROFILE) { Join-Path $env:USERPROFILE 'AppData\Roaming' } else { '' }
if ($appData) {
  $candidates.Add((Join-Path $appData 'Antigravity\bin\agy-node.exe'))
  $candidates.Add((Join-Path $appData 'Antigravity\bin\agy-node.cmd'))
}

$nodeBin = $null
$seen = @{}
foreach ($candidate in $candidates) {
  if (-not $candidate) { continue }
  $key = $candidate.ToLowerInvariant()
  if ($seen.ContainsKey($key)) { continue }
  $seen[$key] = $true
  if (Test-Node20 $candidate) {
    $nodeBin = $candidate
    break
  }
}

if (-not $nodeBin) {
  Write-UpdateLog 'launcher 未找到可用的 Node.js 20+ 运行时'
  exit 1
}

$workDir = if ($env:TEMP -and (Test-Path -LiteralPath $env:TEMP)) {
  $env:TEMP
} elseif ($env:TMP -and (Test-Path -LiteralPath $env:TMP)) {
  $env:TMP
} else {
  $jobDir
}

try {
  $argLine = (Format-WinArg $workerPath) + ' ' + (Format-WinArg $planPath)
  if ($nodeBin.ToLowerInvariant().EndsWith('.cmd') -or $nodeBin.ToLowerInvariant().EndsWith('.bat')) {
    $cmdExe = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' }
    $wrapped = '/d /s /c "' + (Format-WinArg $nodeBin) + ' ' + $argLine + '"'
    Start-Process -FilePath $cmdExe -ArgumentList $wrapped -WorkingDirectory $workDir -WindowStyle Hidden | Out-Null
  } else {
    Start-Process -FilePath $nodeBin -ArgumentList $argLine -WorkingDirectory $workDir -WindowStyle Hidden | Out-Null
  }
} catch {
  Write-UpdateLog ("launcher 启动更新 worker 失败: " + $_.Exception.Message)
  exit 1
}

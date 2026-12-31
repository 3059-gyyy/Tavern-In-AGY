$ErrorActionPreference = 'Stop'

$jobDir = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$planPath = Join-Path $jobDir 'plan.json'
$workerPath = Join-Path $PSScriptRoot 'update-worker.mjs'
try {
  # 启动计划由正在运行的 MCP 服务生成。沿用同一个 Node 可执行文件，
  # 避免桌面环境的 PATH 指向另一份运行时或需要二次解析参数的批处理。
  $plan = [IO.File]::ReadAllText($planPath) | ConvertFrom-Json
  $node = [string]$plan.nodePath
  if ($plan.format -ne 1 -or $plan.job -ne $jobDir -or $plan.requireGrant -ne $true -or !$plan.lockNonce) {
    throw '更新任务与启动目录不匹配'
  }
  if ($node -notmatch '^(?:[a-z]:\\|\\\\).+\.exe$' -or !(Test-Path -LiteralPath $node -PathType Leaf)) {
    throw '当前 Node 运行时不可用'
  }

  # 两个参数均为绝对文件名，Windows 文件名不含双引号、也不会以反斜杠结尾。
  $arguments = '"{0}" "{1}"' -f $workerPath, $planPath
  Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory ([IO.Path]::GetTempPath()) -WindowStyle Hidden
} catch {
  # 启动失败时由主进程处理超时与回退，不能自行启动第二个更新任务。
  $logPath = Join-Path (Split-Path -Parent (Split-Path -Parent $jobDir)) 'update-worker.log'
  $message = '[{0:O}] 启动更新进程失败 {1}' -f [DateTime]::UtcNow, $_.Exception.Message
  try { [IO.File]::AppendAllText($logPath, $message + [Environment]::NewLine) } catch {}
  exit 1
}

# 登录 Windows 后自动启动 Docker Desktop 和微信 Bot。
# 由计划任务 WeChatBotAutoStart 调用；手动运行也可。
$ErrorActionPreference = "Continue"

$BotDir = Split-Path -Parent $PSScriptRoot
$StateDir = if ($env:WEIXIN_CLAUDE_BOT_HOME) { $env:WEIXIN_CLAUDE_BOT_HOME } else { Join-Path $env:USERPROFILE ".weixin-claude-bot" }
$LogDir = Join-Path $StateDir "logs"
$Log = Join-Path $LogDir "autostart.log"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Write-Log([string]$Message) {
  $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Add-Content -Path $Log -Value $line -Encoding UTF8
}

function Test-DockerEngine {
  $old = $ErrorActionPreference
  $ErrorActionPreference = "SilentlyContinue"
  docker info --format "{{.ServerVersion}}" 2>$null | Out-Null
  $ok = ($LASTEXITCODE -eq 0)
  $ErrorActionPreference = $old
  return $ok
}

Write-Log "=== autostart begin ==="

# 给桌面和 Docker 的登录启动项一点时间，避免同时拉起两个实例。
Start-Sleep -Seconds 15

# 1. 确认 Docker 引擎；没起来就启动 Docker Desktop 并等待。
$dockerExe = "C:\Program Files\Docker\Docker\Docker Desktop.exe"
$engineReady = $false
if (Test-DockerEngine) {
  $engineReady = $true
  Write-Log "Docker engine already running"
}

if (-not $engineReady) {
  if (-not (Get-Process -Name "Docker Desktop" -ErrorAction SilentlyContinue)) {
    Write-Log "Starting Docker Desktop"
    Start-Process -FilePath $dockerExe -WindowStyle Minimized
  } else {
    Write-Log "Docker Desktop process exists; waiting for engine"
  }

  $deadline = (Get-Date).AddMinutes(5)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 5
    if (Test-DockerEngine) {
      $engineReady = $true
      Write-Log "Docker engine ready"
      break
    }
  }
}

if (-not $engineReady) {
  Write-Log "ERROR: Docker engine not ready after 5 minutes; starting Bot anyway"
}

# 2. Bot 已经在运行就不重复启动。
$existing = Get-CimInstance Win32_Process | Where-Object {
  $_.Name -eq "node.exe" -and $_.CommandLine -like "*src/index.ts*"
}
if ($existing) {
  $pids = ($existing | ForEach-Object { $_.ProcessId }) -join ","
  Write-Log "Bot already running (PID $pids); skip start"
  exit 0
}

# 3. 隐藏窗口启动 Bot；输出写到单独的日志，方便启动失败时排查。
$batch = Join-Path $BotDir "启动机器人.bat"
$botLog = Join-Path $LogDir "autostart-bot.log"
$botErr = Join-Path $LogDir "autostart-bot.err.log"
Write-Log "Starting WeChat bot"
Start-Process -FilePath "cmd.exe" `
  -ArgumentList @("/c", "`"`"$batch`" >> `"$botLog`" 2>&1`"") `
  -WorkingDirectory $BotDir `
  -WindowStyle Hidden
Write-Log "Bot start command issued"

# 4. 20 秒后记录一次心跳，便于确认启动结果。
Start-Sleep -Seconds 20
$heartbeat = Join-Path $StateDir "telemetry\heartbeat.json"
if (Test-Path $heartbeat) {
  try {
    $beat = Get-Content $heartbeat -Raw | ConvertFrom-Json
    Write-Log ("Heartbeat ts={0} pid={1} accounts={2}" -f $beat.ts, $beat.pid, $beat.accounts)
  } catch {
    Write-Log "Heartbeat exists but could not be parsed"
  }
} else {
  Write-Log "Heartbeat file not found after start"
}

Write-Log "=== autostart end ==="

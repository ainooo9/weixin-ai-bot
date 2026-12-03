# 注册/更新 Windows 计划任务 WeChatBotWatchdog：
# 每天全天每 15 分钟后台无感巡检微信 Bot（主账号 + 全部附加账号），离线自动重启并校验恢复。
param(
  [int]$IntervalMinutes = 15
)

$ErrorActionPreference = "Stop"

$TaskName = "WeChatBotWatchdog"
$BotDir = Split-Path -Parent $PSScriptRoot
$VbsPath = Join-Path $PSScriptRoot "run-watchdog-hidden.vbs"
$WscriptExe = Join-Path $env:WINDIR "System32\wscript.exe"

if (-not (Test-Path $VbsPath)) {
  throw "找不到隐藏启动脚本: $VbsPath"
}

$action = New-ScheduledTaskAction `
  -Execute $WscriptExe `
  -Argument "//B //NoLogo `"$VbsPath`"" `
  -WorkingDirectory $BotDir

# 从今日 00:00 起，每天无限期按固定间隔重复巡检（默认每 15 分钟一次）
$trigger = New-ScheduledTaskTrigger `
  -Once `
  -At (Get-Date).Date `
  -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 10) `
  -DontStopOnIdleEnd

$principal = New-ScheduledTaskPrincipal `
  -UserId "$env:USERDOMAIN\$env:USERNAME" `
  -LogonType Interactive `
  -RunLevel Highest

Register-ScheduledTask `
  -TaskName $TaskName `
  -Description "每天定时（每 $IntervalMinutes 分钟）后台无感巡检微信 Bot（主账号及全部附加账号），离线自动重启并验证恢复" `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Principal $principal `
  -Force | Out-Null

$info = Get-ScheduledTaskInfo -TaskName $TaskName
Write-Output ("已注册计划任务 {0}：间隔每 {1} 分钟，下次执行时间 {2}" -f $TaskName, $IntervalMinutes, $info.NextRunTime)

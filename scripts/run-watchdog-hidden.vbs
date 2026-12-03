' 无窗口后台运行微信 Bot 定时巡检脚本，绝不弹黑框、不抢窗口焦点。
Option Explicit

Dim shell, fso, scriptDir, watchdogScript, nodeExe, cmd, exitCode
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
watchdogScript = fso.BuildPath(scriptDir, "bot-watchdog.mjs")

nodeExe = "node.exe"

cmd = """" & nodeExe & """ """ & watchdogScript & """"
' 第二个参数 0 = SW_HIDE（完全隐藏窗口），第三个参数 True = 等待完成并透传退出码
exitCode = shell.Run(cmd, 0, True)
WScript.Quit exitCode

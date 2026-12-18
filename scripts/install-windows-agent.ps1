param(
  [string]$ConfigPath = "$env:LOCALAPPDATA\dsh-remote-exec\windows-agent.json",
  [string]$TaskName = "DshRemoteExecAgent"
)

$ErrorActionPreference = "Stop"

$node = Get-Command node.exe -ErrorAction Stop
$packageRoot = Split-Path -Parent $PSScriptRoot
$agentEntry = Join-Path $packageRoot "lib\windows-agent.js"
if (-not (Test-Path -LiteralPath $agentEntry -PathType Leaf)) {
  throw "Windows Agent entry was not built: $agentEntry"
}
if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
  throw "Create the Windows Agent config first: $ConfigPath"
}

$ConfigPath = (Resolve-Path -LiteralPath $ConfigPath).Path
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace($config.endpoint) -or [string]::IsNullOrWhiteSpace($config.deviceId) -or
    [string]::IsNullOrWhiteSpace($config.token) -or $config.token.Length -lt 32) {
  throw "The Windows Agent config is missing endpoint, deviceId, or a 32-character device token."
}

$currentUser = "$env:USERDOMAIN\$env:USERNAME"
icacls $ConfigPath /inheritance:r /grant:r "${currentUser}:(R,W)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Unable to restrict the Windows Agent config ACL." }

$agentDirectory = Join-Path $env:LOCALAPPDATA "dsh-remote-exec"
New-Item -ItemType Directory -Path $agentDirectory -Force | Out-Null
$runnerPath = Join-Path $agentDirectory "run-agent.vbs"
$nodePath = $node.Source.Replace('"', '""')
$entryPath = $agentEntry.Replace('"', '""')
$resolvedConfig = $ConfigPath.Replace('"', '""')
$runner = @"
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = "$($packageRoot.Replace('"', '""'))"
shell.Environment("PROCESS")("SESSIONNAME") = "interactive-user"
WScript.Quit shell.Run("""$nodePath"" ""$entryPath"" --config ""$resolvedConfig""", 0, True)
"@
Set-Content -LiteralPath $runnerPath -Value $runner -Encoding ASCII

$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wscript.exe" -Argument "`"$runnerPath`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
  -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Description "Starts the dsh-remote-exec typed Agent in the current Windows user session." -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Output "Installed and started scheduled task $TaskName for $currentUser."

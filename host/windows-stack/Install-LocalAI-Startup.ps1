[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$InstallDir = 'C:\LocalAI',
    [string]$StartupDir = [Environment]::GetFolderPath('Startup'),
    [string]$ShortcutName = 'Local AI Stack.lnk',
    [switch]$SkipShortcut,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$SourceScript = Join-Path $PSScriptRoot 'Start-LocalAI.ps1'
$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$TargetScript = Join-Path $InstallDir 'Start-LocalAI.ps1'
$StateDir = Join-Path $InstallDir '.deploy'
$ManifestPath = Join-Path $StateDir 'startup-script.json'
$ShortcutPath = Join-Path $StartupDir $ShortcutName

if ($Uninstall) {
    if ((Test-Path -LiteralPath $ShortcutPath) -and $PSCmdlet.ShouldProcess($ShortcutPath, 'Remove startup shortcut')) {
        Remove-Item -LiteralPath $ShortcutPath -Force
    }
    if ((Test-Path -LiteralPath $ManifestPath) -and $PSCmdlet.ShouldProcess($ManifestPath, 'Remove startup manifest')) {
        Remove-Item -LiteralPath $ManifestPath -Force
    }
    Write-Host "Uninstalled Local AI startup registration from $StartupDir"
    return
}

if (-not (Test-Path -LiteralPath $SourceScript)) {
    throw "Source startup script not found: $SourceScript"
}

if ($PSCmdlet.ShouldProcess($TargetScript, 'Install Start-LocalAI.ps1')) {
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    Copy-Item -LiteralPath $SourceScript -Destination $TargetScript -Force

    New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
    $commit = ''
    try {
        $pref = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        $commit = ([string](git -C $RepoRoot rev-parse HEAD 2>$null)).Trim()
        $ErrorActionPreference = $pref
    }
    catch {
        $commit = ''
    }

    $hash = (Get-FileHash -LiteralPath $TargetScript -Algorithm SHA256).Hash
    $manifest = [ordered]@{
        sourcePath   = 'host/windows-stack/Start-LocalAI.ps1'
        sourceCommit = $(if ($commit) { $commit } else { $null })
        installedAt  = (Get-Date).ToString('o')
        sha256       = $hash
    } | ConvertTo-Json -Depth 3

    [System.IO.File]::WriteAllText($ManifestPath, $manifest, [System.Text.UTF8Encoding]::new($false))
    Write-Host "Installed $TargetScript (SHA256: $hash)"
}

if (-not $SkipShortcut -and $PSCmdlet.ShouldProcess($ShortcutPath, 'Create Startup shortcut')) {
    New-Item -ItemType Directory -Force -Path $StartupDir | Out-Null
    $wsh = New-Object -ComObject WScript.Shell
    $sc = $wsh.CreateShortcut($ShortcutPath)
    $sc.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $sc.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$TargetScript`""
    $sc.WorkingDirectory = $InstallDir
    $sc.Save()
    Write-Host "Configured shortcut: $ShortcutPath"
}

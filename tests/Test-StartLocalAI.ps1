$ErrorActionPreference = 'Stop'

$ScriptPath = Join-Path $PSScriptRoot '..\host\windows-stack\Start-LocalAI.ps1'
$InstallerPath = Join-Path $PSScriptRoot '..\host\windows-stack\Install-LocalAI-Startup.ps1'

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

function Assert-Throws {
    param([scriptblock]$Block, [string]$Pattern, [string]$Message)
    $threw = $false
    try {
        & $Block
    }
    catch {
        $threw = $true
        if ($Pattern -and ($_.Exception.Message -notmatch $Pattern)) {
            throw "ASSERTION FAILED: $Message (error '$($_.Exception.Message)' did not match '$Pattern')"
        }
    }
    if (-not $threw) {
        throw "ASSERTION FAILED: $Message (expected exception was not thrown)"
    }
}

# 1. Static AST and portability/safety invariants
foreach ($file in @($ScriptPath, $InstallerPath)) {
    $tokens = $null
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
    Assert-True ($errors.Count -eq 0) "$file must parse without syntax errors"
}

$raw = Get-Content -LiteralPath $ScriptPath -Raw -Encoding UTF8
Assert-True ($raw -notmatch "ArgumentList\s*'serve'|ollama\.exe\s+serve") "Start-LocalAI.ps1 must never launch raw ollama serve"
Assert-True ($raw -notmatch "atlas_intelligence\.py|--host\s+0\.0\.0\.0") "Start-LocalAI.ps1 must never launch atlas_intelligence.py or bind 0.0.0.0"
Assert-True ($raw -notmatch "C:\\Users\\") "Start-LocalAI.ps1 must not hardcode personal profile paths"

# Dot-source functions without running startup
. $ScriptPath -NoRun

function Write-StackLog { param([string]$Message, [string]$Level = 'INFO') }
function Start-Sleep { param([int]$Milliseconds = 0, [int]$Seconds = 0) }

$passed = 0

# Test 1: Ollama already healthy -> 0 launches
$script:launchCalls = @()
function Test-Http { param([string]$Url) return $true }
function Get-RunningOllamaProcesses { return @() }
function Start-Process { param($FilePath, $WorkingDirectory) $script:launchCalls += $FilePath }
Ensure-OllamaReady -Url 'http://127.0.0.1:11434' -GraceSeconds 2 -ReadyTimeoutSeconds 2
Assert-True ($script:launchCalls.Count -eq 0) "Test 1: Ollama healthy must not spawn process"
$passed++

# Test 2: Ollama delayed startup (ready on 3rd probe) -> 0 launches
$script:probes = 0
$script:launchCalls = @()
function Test-Http { param([string]$Url) $script:probes++; return ($script:probes -ge 3) }
Ensure-OllamaReady -Url 'http://127.0.0.1:11434' -GraceSeconds 5 -ReadyTimeoutSeconds 5
Assert-True ($script:launchCalls.Count -eq 0) "Test 2: Delayed Ollama startup must wait without spawning duplicate"
$passed++

# Test 3: Ollama process running but slow beyond grace -> 0 launches, succeeds in extended wait
$script:probes = 0
$script:launchCalls = @()
function Wait-Http {
    param([string]$Url, [int]$TimeoutSeconds)
    $script:probes++
    return ($script:probes -ge 2)
}
function Get-RunningOllamaProcesses { return @([pscustomobject]@{ ProcessName = 'ollama app'; Id = 9999 }) }
Ensure-OllamaReady -Url 'http://127.0.0.1:11434' -GraceSeconds 1 -ReadyTimeoutSeconds 2
Assert-True ($script:launchCalls.Count -eq 0) "Test 3: Running Ollama process must never trigger duplicate launch"
$passed++

# Test 4: Ollama process running and stays down -> throws predictably, 0 launches
$script:launchCalls = @()
function Wait-Http { param([string]$Url, [int]$TimeoutSeconds) return $false }
Assert-Throws { Ensure-OllamaReady -Url 'http://127.0.0.1:11434' -GraceSeconds 1 -ReadyTimeoutSeconds 2 } 'did not become ready' "Test 4: Stuck Ollama process must fail predictably"
Assert-True ($script:launchCalls.Count -eq 0) "Test 4: Must not spawn duplicate when existing process is stuck"
$passed++

# Test 5: Ollama stopped -> launches authoritative ollama app.exe once and becomes ready
$script:launchCalls = @()
$script:waitCalls = 0
function Get-RunningOllamaProcesses { return @() }
function Resolve-OllamaAppPath { return 'C:\Fake\Ollama\ollama app.exe' }
function Test-Http { param([string]$Url) return $false }
function Wait-Http {
    param([string]$Url, [int]$TimeoutSeconds)
    $script:waitCalls++
    return ($script:waitCalls -ge 2)
}
Ensure-OllamaReady -Url 'http://127.0.0.1:11434' -GraceSeconds 1 -ReadyTimeoutSeconds 2 -Recover
Assert-True ($script:launchCalls.Count -eq 1 -and $script:launchCalls[0] -eq 'C:\Fake\Ollama\ollama app.exe') "Test 5: Must launch authoritative ollama app.exe exactly once"
$passed++

# Test 6: Ollama stopped and stays down after launch -> throws predictably
$script:launchCalls = @()
function Wait-Http { param([string]$Url, [int]$TimeoutSeconds) return $false }
Assert-Throws { Ensure-OllamaReady -Url 'http://127.0.0.1:11434' -GraceSeconds 1 -ReadyTimeoutSeconds 2 -Recover } 'did not become ready' "Test 6: Launch timeout must fail predictably"
Assert-True ($script:launchCalls.Count -eq 1) "Test 6: Should only attempt launch once"
$passed++

# Normal startup never races a delayed or missing Ollama.lnk.
$script:launchCalls = @()
Assert-Throws { Ensure-OllamaReady -Url 'http://127.0.0.1:11434' -GraceSeconds 1 -ReadyTimeoutSeconds 2 } 'did not become ready' "Logon without Ollama must fail, not launch"
Assert-True ($script:launchCalls.Count -eq 0) "Normal startup must not start the independent owner"
$passed++

# Test 7: Atlas already healthy -> 0 task starts
$script:taskStarts = @()
function Wait-Http { param([string]$Url, [int]$TimeoutSeconds) return $true }
function Get-ScheduledTask { param([string]$TaskName) return [pscustomobject]@{ State = 'Running' } }
function Start-ScheduledTask { param([string]$TaskName) $script:taskStarts += $TaskName }
Ensure-AtlasReady -Url 'http://127.0.0.1:8765' -TaskName 'LocalAI Atlas' -GraceSeconds 1 -ReadyTimeoutSeconds 2
Assert-True ($script:taskStarts.Count -eq 0) "Test 7: Healthy Atlas must not restart task"
$passed++

# Test 8: Atlas stopped -> starts LocalAI Atlas scheduled task and succeeds
$script:taskStarts = @()
$script:atlasWaits = 0
function Wait-Http {
    param([string]$Url, [int]$TimeoutSeconds)
    $script:atlasWaits++
    return ($script:atlasWaits -ge 2)
}
function Get-ScheduledTask { param([string]$TaskName) return [pscustomobject]@{ State = 'Ready' } }
Ensure-AtlasReady -Url 'http://127.0.0.1:8765' -TaskName 'LocalAI Atlas' -GraceSeconds 1 -ReadyTimeoutSeconds 2
Assert-True ($script:taskStarts.Count -eq 1 -and $script:taskStarts[0] -eq 'LocalAI Atlas') "Test 8: Stopped Atlas must recover via scheduled task"
$passed++

# Test 9: Atlas task unhealthy -> throws predictably
$script:taskStarts = @()
function Wait-Http { param([string]$Url, [int]$TimeoutSeconds) return $false }
Assert-Throws { Ensure-AtlasReady -Url 'http://127.0.0.1:8765' -TaskName 'LocalAI Atlas' -GraceSeconds 1 -ReadyTimeoutSeconds 2 } 'did not become healthy' "Test 9: Unhealthy Atlas must fail predictably"
$passed++

# A degraded LocalAI endpoint is a failed startup, even if Ollama and Atlas are ready.
function Ensure-OllamaReady { param([switch]$Recover) }
function Ensure-AtlasReady {}
function Wait-Http { param([string]$Url, [int]$TimeoutSeconds) return $false }
Assert-Throws { Invoke-LocalAIStackStartup } 'Local AI is not responding' "LocalAI health failure must not return success"
$passed++

# Test 10: Installer idempotency, partial-install recovery, and uninstall preservation
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("localai-startup-test-" + [Guid]::NewGuid().ToString('N'))
$tempInstall = Join-Path $tempRoot 'install'
$tempStartup = Join-Path $tempRoot 'startup'
try {
    New-Item -ItemType Directory -Force -Path $tempInstall, $tempStartup | Out-Null
    # Seed unrelated host configuration that must never be touched by install or uninstall
    $unrelatedLog = Join-Path $tempInstall 'logs\keep.txt'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $unrelatedLog) | Out-Null
    [System.IO.File]::WriteAllText($unrelatedLog, 'unrelated-log', [System.Text.UTF8Encoding]::new($false))
    $unrelatedLink = Join-Path $tempStartup 'Ollama.lnk'
    [System.IO.File]::WriteAllText($unrelatedLink, 'unrelated-shortcut', [System.Text.UTF8Encoding]::new($false))

    # Fresh install
    & $InstallerPath -InstallDir $tempInstall -StartupDir $tempStartup
    $installedScript = Join-Path $tempInstall 'Start-LocalAI.ps1'
    $manifestFile = Join-Path $tempInstall '.deploy\startup-script.json'
    $shortcutFile = Join-Path $tempStartup 'Local AI Stack.lnk'
    Assert-True (Test-Path -LiteralPath $installedScript) "Test 10: Installer must copy Start-LocalAI.ps1"
    Assert-True (Test-Path -LiteralPath $manifestFile) "Test 10: Installer must write startup-script.json"
    Assert-True (Test-Path -LiteralPath $shortcutFile) "Test 10: Installer must create Startup shortcut"
    $manifest = Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json
    $actualHash = (Get-FileHash -LiteralPath $installedScript -Algorithm SHA256).Hash
    Assert-True ($manifest.sha256 -eq $actualHash) "Test 10: Manifest SHA-256 must match installed script"

    Assert-True ($manifest.sourceState -in 'verified', 'modified', 'unverified') "Manifest must disclose source provenance"
    if ($manifest.sourceState -ne 'verified') {
        Assert-True ($null -eq $manifest.sourceCommit) "Unverified source cannot claim a commit"
    }

    # Idempotent re-run
    & $InstallerPath -InstallDir $tempInstall -StartupDir $tempStartup
    $actualHash2 = (Get-FileHash -LiteralPath $installedScript -Algorithm SHA256).Hash
    $manifest2 = Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json
    Assert-True ($actualHash2 -eq $actualHash -and $manifest2.sha256 -eq $actualHash2) "Test 10: Re-running installer must be idempotent"

    # Partial installation recovery (deleted script + corrupt manifest + missing shortcut)
    Remove-Item -LiteralPath $installedScript, $shortcutFile -Force
    [System.IO.File]::WriteAllText($manifestFile, '{corrupt', [System.Text.UTF8Encoding]::new($false))
    & $InstallerPath -InstallDir $tempInstall -StartupDir $tempStartup
    Assert-True (Test-Path -LiteralPath $installedScript) "Test 10: Installer must recover deleted Start-LocalAI.ps1"
    Assert-True (Test-Path -LiteralPath $shortcutFile) "Test 10: Installer must recover missing shortcut"
    $manifest3 = Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json
    Assert-True ($manifest3.sha256 -eq $actualHash) "Test 10: Installer must repair corrupt manifest"

    # A copied source outside Git must not claim any commit.
    $fixtureRepo = Join-Path $tempRoot 'fixture-repo'
    $fixtureSource = Join-Path $fixtureRepo 'host\windows-stack'
    New-Item -ItemType Directory -Force -Path $fixtureSource | Out-Null
    Copy-Item -LiteralPath $ScriptPath, $InstallerPath -Destination $fixtureSource
    $fixtureInstaller = Join-Path $fixtureSource 'Install-LocalAI-Startup.ps1'
    $fixtureScript = Join-Path $fixtureSource 'Start-LocalAI.ps1'
    & $fixtureInstaller -InstallDir $tempInstall -StartupDir $tempStartup -SkipShortcut
    $unverified = Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json
    Assert-True ($unverified.sourceState -eq 'unverified' -and $null -eq $unverified.sourceCommit) "Source without Git must not claim a commit"

    $gitPref = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        & git -C $fixtureRepo init --quiet
        Assert-True ($LASTEXITCODE -eq 0) "Fixture Git initialization"
        & git -C $fixtureRepo -c core.autocrlf=false add host
        Assert-True ($LASTEXITCODE -eq 0) "Fixture Git add"
        & git -C $fixtureRepo -c core.autocrlf=false -c user.name=LocalAI-Test -c user.email=localai-test@example.invalid -c commit.gpgsign=false commit --quiet -m fixture
        Assert-True ($LASTEXITCODE -eq 0) "Fixture Git commit"
    }
    finally { $ErrorActionPreference = $gitPref }
    & $fixtureInstaller -InstallDir $tempInstall -StartupDir $tempStartup -SkipShortcut
    $verified = Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json
    Assert-True ($verified.sourceState -eq 'verified' -and $verified.sourceCommit -match '^[0-9a-f]{40}$') "Committed bytes must be attributed to their commit"
    Add-Content -LiteralPath $fixtureScript -Value '# local test modification'
    & $fixtureInstaller -InstallDir $tempInstall -StartupDir $tempStartup -SkipShortcut
    $modified = Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json
    Assert-True ($modified.sourceState -eq 'modified' -and $null -eq $modified.sourceCommit) "Modified bytes must not claim the old commit"

    # Uninstall removes only startup registration and preserves unrelated host files
    & $InstallerPath -InstallDir $tempInstall -StartupDir $tempStartup -Uninstall
    Assert-True (-not (Test-Path -LiteralPath $shortcutFile)) "Test 10: Uninstall must remove shortcut"
    Assert-True (-not (Test-Path -LiteralPath $manifestFile)) "Test 10: Uninstall must remove manifest"
    Assert-True (Test-Path -LiteralPath $unrelatedLink) "Test 10: Uninstall must preserve unrelated startup shortcuts (Ollama.lnk)"
    Assert-True (Test-Path -LiteralPath $unrelatedLog) "Test 10: Uninstall must preserve unrelated host logs/config"
    $passed++
}
finally {
    if (Test-Path -LiteralPath $tempRoot) {
        Remove-Item -LiteralPath $tempRoot -Recurse -Force
    }
}

Write-Host "ALL $passed Start-LocalAI and installer regression tests PASSED."

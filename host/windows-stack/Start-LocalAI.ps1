[CmdletBinding()]
param(
    [switch]$NoRun,
    [switch]$RecoverOllama,
    [string]$OllamaUrl = 'http://127.0.0.1:11434',
    [string]$AtlasUrl = 'http://127.0.0.1:8765',
    [string]$LocalAIUrl = 'http://127.0.0.1:3080',
    [string]$AtlasTaskName = 'LocalAI Atlas',
    [string]$LogDir = (Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'logs'),
    [string]$OllamaAppPath = '',
    [int]$OllamaGraceSeconds = 15,
    [int]$OllamaTimeoutSeconds = 45,
    [int]$AtlasGraceSeconds = 20,
    [int]$AtlasTimeoutSeconds = 25,
    [int]$LocalAITimeoutSeconds = 60
)

$ErrorActionPreference = 'Stop'

$StartupLog = Join-Path $LogDir 'start-localai.log'
$MaxStartupLogBytes = 524288

function Write-StackLog {
    param(
        [Parameter(Mandatory)]
        [string]$Message,

        [ValidateSet('INFO', 'WARN', 'ERROR')]
        [string]$Level = 'INFO'
    )

    if ($Level -eq 'WARN') {
        Write-Warning $Message
    }
    else {
        Write-Host $Message
    }

    try {
        New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
        if (Test-Path -LiteralPath $StartupLog) {
            $len = (Get-Item -LiteralPath $StartupLog).Length
            if ($len -gt $MaxStartupLogBytes) {
                $prev = "$StartupLog.1"
                if (Test-Path -LiteralPath $prev) {
                    Remove-Item -LiteralPath $prev -Force
                }
                Move-Item -LiteralPath $StartupLog -Destination $prev -Force
            }
        }
        $stamp = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ssK')
        [System.IO.File]::AppendAllText(
            $StartupLog,
            "[$stamp] [$Level] $Message`r`n",
            [System.Text.UTF8Encoding]::new($false)
        )
    }
    catch {
        # Logging must never break startup readiness checks.
    }
}

function Test-Http {
    param(
        [Parameter(Mandatory)]
        [string]$Url
    )

    try {
        $response = Invoke-WebRequest `
            -Uri $Url `
            -UseBasicParsing `
            -TimeoutSec 2

        return ($response.StatusCode -ge 200 -and $response.StatusCode -lt 300)
    }
    catch {
        return $false
    }
}

function Wait-Http {
    param(
        [Parameter(Mandatory)]
        [string]$Url,

        [int]$TimeoutSeconds = 30
    )

    $deadline = (Get-Date).AddSeconds([Math]::Max(0, $TimeoutSeconds))

    while ($true) {
        if (Test-Http -Url $Url) {
            return $true
        }

        if ((Get-Date) -ge $deadline) {
            return $false
        }

        Start-Sleep -Milliseconds 500
    }
}

function Resolve-OllamaAppPath {
    $candidates = @()
    if ($OllamaAppPath) {
        $candidates += $OllamaAppPath
    }
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama app.exe')
    }

    $cmd = Get-Command 'ollama' -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
        $candidates += (Join-Path (Split-Path -Parent $cmd.Source) 'ollama app.exe')
    }

    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return $candidate
        }
    }

    return $null
}

function Get-RunningOllamaProcesses {
    return @(Get-Process -Name 'ollama app', 'ollama' -ErrorAction SilentlyContinue)
}

function Ensure-OllamaReady {
    param(
        [string]$Url = $OllamaUrl,
        [int]$GraceSeconds = $OllamaGraceSeconds,
        [int]$ReadyTimeoutSeconds = $OllamaTimeoutSeconds,
        [switch]$Recover
    )

    $tagsUrl = "$Url/api/tags"

    # Wait briefly first so concurrent logon startup (Ollama.lnk) finishes without duplicate launches.
    if (Wait-Http -Url $tagsUrl -TimeoutSeconds $GraceSeconds) {
        Write-StackLog 'Ollama     READY'
        return
    }

    # The independent Ollama.lnk owns normal logon startup. Never race a delayed shortcut.
    if (-not $Recover) {
        if (Wait-Http -Url $tagsUrl -TimeoutSeconds $ReadyTimeoutSeconds) {
            Write-StackLog 'Ollama     READY'
            return
        }
        $msg = "Ollama did not become ready within $($GraceSeconds + $ReadyTimeoutSeconds)s. Check Ollama.lnk; use -RecoverOllama only after coordinated recovery."
        Write-StackLog $msg -Level ERROR
        throw $msg
    }

    # Explicit manual recovery only, after logon and workload ownership are settled.
    $mutex = [System.Threading.Mutex]::new($false, 'Local\LocalAI.OllamaStartup')
    $locked = $false
    try {
        try { $locked = $mutex.WaitOne([TimeSpan]::FromSeconds([Math]::Max(1, $ReadyTimeoutSeconds))) }
        catch [System.Threading.AbandonedMutexException] { $locked = $true }
        if (-not $locked) { throw 'Another Ollama recovery invocation still owns the startup lock.' }
        if (Test-Http -Url $tagsUrl) {
            Write-StackLog 'Ollama     READY'
            return
        }
        $running = @(Get-RunningOllamaProcesses)
        if ($running.Count -gt 0) {
            $pids = ($running | ForEach-Object { "$($_.ProcessName):$($_.Id)" }) -join ', '
            Write-StackLog "Ollama process already present ($pids); waiting up to ${ReadyTimeoutSeconds}s for $tagsUrl..."

            if (Wait-Http -Url $tagsUrl -TimeoutSeconds $ReadyTimeoutSeconds) {
                Write-StackLog 'Ollama     READY'
                return
            }

            $msg = "Ollama process is running ($pids) but $tagsUrl did not become ready within $($GraceSeconds + $ReadyTimeoutSeconds)s."
            Write-StackLog $msg -Level ERROR
            throw $msg
        }

        $ollamaApp = Resolve-OllamaAppPath
        if (-not $ollamaApp) {
            $msg = "Authoritative Ollama launcher ('ollama app.exe') was not found."
            Write-StackLog $msg -Level ERROR
            throw $msg
        }

        Write-StackLog "Starting authoritative Ollama owner ($ollamaApp)..."
        Start-Process `
            -FilePath $ollamaApp `
            -WorkingDirectory (Split-Path -Parent $ollamaApp) | Out-Null

        if (-not (Wait-Http -Url $tagsUrl -TimeoutSeconds $ReadyTimeoutSeconds)) {
            $msg = "Ollama ($ollamaApp) did not become ready at $tagsUrl within ${ReadyTimeoutSeconds}s."
            Write-StackLog $msg -Level ERROR
            throw $msg
        }

        Write-StackLog 'Ollama     READY'
    }
    finally {
        if ($locked) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

function Ensure-AtlasReady {
    param(
        [string]$Url = $AtlasUrl,
        [string]$TaskName = $AtlasTaskName,
        [int]$GraceSeconds = $AtlasGraceSeconds,
        [int]$ReadyTimeoutSeconds = $AtlasTimeoutSeconds
    )

    $healthUrl = "$Url/health"

    # LocalAI Atlas scheduled task owns 127.0.0.1:8765; wait for it rather than launching a second process.
    if (Wait-Http -Url $healthUrl -TimeoutSeconds $GraceSeconds) {
        Write-StackLog 'Atlas      READY'
        return
    }

    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) {
        $msg = "Atlas Intelligence is not responding at $healthUrl and scheduled task '$TaskName' was not found."
        Write-StackLog $msg -Level ERROR
        throw $msg
    }

    if ([string]$task.State -ne 'Running') {
        Write-StackLog "Starting scheduled task '$TaskName' (current state: $($task.State))..."
        Start-ScheduledTask -TaskName $TaskName
    }
    else {
        Write-StackLog "Scheduled task '$TaskName' is already Running; waiting up to ${ReadyTimeoutSeconds}s for $healthUrl..."
    }

    if (-not (Wait-Http -Url $healthUrl -TimeoutSeconds $ReadyTimeoutSeconds)) {
        $msg = "Atlas Intelligence ('$TaskName') did not become healthy at $healthUrl within ${ReadyTimeoutSeconds}s."
        Write-StackLog $msg -Level ERROR
        throw $msg
    }

    Write-StackLog 'Atlas      READY'
}

function Invoke-LocalAIStackStartup {
    Write-StackLog 'Local AI stack startup'
    Write-StackLog '======================'

    Ensure-OllamaReady -Recover:$RecoverOllama
    Ensure-AtlasReady

    if (Wait-Http -Url "$LocalAIUrl/healthz" -TimeoutSeconds $LocalAITimeoutSeconds) {
        Write-StackLog 'Local AI   READY'
    }
    else {
        $msg = 'Local AI is not responding on :3080. Check Docker Desktop.'
        Write-StackLog $msg -Level ERROR
        throw $msg
    }

    Write-StackLog 'Startup check complete.'
}

if (-not $NoRun) {
    Invoke-LocalAIStackStartup
}

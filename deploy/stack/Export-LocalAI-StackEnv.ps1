param(
    [string]$Out = 'C:\LocalAI\stack\stack.env',
    # The names stack.env may hold come from this file, and a merged stack.env must pass its `config` before it is used.
    [string]$Compose = (Join-Path $PSScriptRoot 'compose.yml'),
    # Names whose value in an existing stack.env is replaced by the one the containers run with.
    [string[]]$TakeRunning = @(),
    # Print the report and write nothing.
    [switch]$DryRun
)
# Writes the running stack's secrets and host values to stack.env (readable only by you), so the stack can be rebuilt
# from deploy\stack\compose.yml with the same keys. An existing stack.env is merged, never rebuilt: every line stays
# as it is, a name it lacks is added when a container holds a value for it, and a value that differs from the running
# one is reported and kept unless -TakeRunning names it. Prints names, never values.
$ErrorActionPreference = 'Stop'
$Out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out)
$envs = @{}
function EnvOf([string]$Container) {
    if ($envs.ContainsKey($Container)) { return $envs[$Container] }
    $h = @{}
    $lines = & docker inspect $Container --format '{{range .Config.Env}}{{println .}}{{end}}' 2>$null
    if ($LASTEXITCODE -ne 0) { throw "Container $Container is not there" }
    foreach ($line in $lines) { if ($line) { $k, $v = $line -split '=', 2; $h[$k] = $v } }
    $envs[$Container] = $h
    return $h
}
$app = EnvOf 'local-ai-appliance'; $https = EnvOf 'local-ai-https'; $n8n = EnvOf 'local-ai-n8n'
$search = EnvOf 'local-ai-searxng'; $sandbox = EnvOf 'local-ai-sandbox-api'
$sandboxImage = & docker inspect local-ai-sandbox-api --format '{{.Config.Image}}'
if ($LASTEXITCODE -ne 0) { throw 'Container local-ai-sandbox-api is not there' }
$values = [ordered]@{
    LOCALAI_HOST_IP = $https['LOCALAI_HOST_IP']; LOCALAI_NAME = $https['LOCALAI_NAME']; TZ = $n8n['TZ']
    LOCALAI_REMOTE_NAME = $(if ($https['LOCALAI_REMOTE_NAME'] -and $https['LOCALAI_REMOTE_NAME'] -notlike '*.invalid') { $https['LOCALAI_REMOTE_NAME'] } else { '' })
    LOCALAI_ALLOWED_HOSTS = $app['LOCALAI_ALLOWED_HOSTS']
    LOCALAI_GPU_EXCLUSIVE = $(if ($app['LOCALAI_GPU_EXCLUSIVE'] -eq 'on') { 'on' } else { 'off' })
    LOCALAI_KEEP_ALIVE = $app['LOCALAI_KEEP_ALIVE']
    MAC_AI_HOME_URL = $app['MAC_AI_HOME_URL']; MAC_DSH_URL = $app['MAC_DSH_URL']
    LOCALAI_WORKSHOP_URL = $app['LOCALAI_WORKSHOP_URL']; LOCALAI_WORKSHOP_STATUS_TOKEN = $app['LOCALAI_WORKSHOP_STATUS_TOKEN']
    LOCALAI_WORKSHOP_CODE_TOKEN = $app['LOCALAI_WORKSHOP_CODE_TOKEN']
    LOCALAI_PI_HUB_TOKEN = $app['LOCALAI_PI_HUB_TOKEN']
    POWERSHELL_UI_TOKEN = $app['POWERSHELL_UI_TOKEN']; POWERSHELL_BRIDGE_TOKEN = $app['POWERSHELL_BRIDGE_TOKEN']
    N8N_ENCRYPTION_KEY = $n8n['N8N_ENCRYPTION_KEY']; SEARXNG_SECRET = $search['SEARXNG_SECRET']
    N8N_SANDBOX_VERSION = ($sandboxImage -split ':')[-1]
    SANDBOX_API_KEYS = $sandbox['SANDBOX_API_KEYS']; SANDBOX_API_RUNNER_REGISTRATION_TOKEN = $sandbox['SANDBOX_API_RUNNER_REGISTRATION_TOKEN']
    SANDBOX_API_RUNNER_API_KEY = $sandbox['SANDBOX_API_RUNNER_API_KEY']
}
# Names compose.yml reads that no container holds as a value: LOCALAI_ROOT is only the folder its mounts start from.
$notExported = @('LOCALAI_ROOT')

# Every ${NAME} compose.yml reads, its default (${NAME:-default}), whether compose refuses to start without it
# (${NAME:?...}), and the service whose environment has an entry of the same name set straight from it. Only such a
# same-name entry is read from a container, so nothing else in a container's environment is ever copied.
$names = [System.Collections.Generic.List[string]]::new(); $default = @{}; $required = @{}; $passedTo = @{}; $containerOf = @{}
$section = ''; $service = ''; $inEnvironment = $false
foreach ($line in (Get-Content -LiteralPath $Compose)) {
    if ($line -match '^\s*(#|$)') { continue }
    if ($line -match '^(\S[^:]*):') { $section = $Matches[1]; $service = ''; $inEnvironment = $false }
    elseif ($section -eq 'services' -and $line -match '^  ([\w.-]+):\s*$') { $service = $Matches[1]; $inEnvironment = $false }
    elseif ($service -and $line -match '^    (\S[^:]*):\s*(\S*)') {
        $inEnvironment = $Matches[1] -eq 'environment'
        if ($Matches[1] -eq 'container_name') { $containerOf[$service] = $Matches[2] }
    }
    foreach ($m in [regex]::Matches($line, '\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?\?)|:?-([^}]*))?')) {
        $name = $m.Groups[1].Value
        if (-not $names.Contains($name)) { $names.Add($name) }
        if ($m.Groups[2].Success) { $required[$name] = $true }
        if ($m.Groups[3].Success -and -not $default.ContainsKey($name)) { $default[$name] = $m.Groups[3].Value }
    }
    if ($inEnvironment -and $line -cmatch '^      ([A-Za-z_][A-Za-z0-9_]*):\s*\$\{([A-Za-z_][A-Za-z0-9_]*)[}:?-]' -and $Matches[1] -ceq $Matches[2] -and -not $passedTo.ContainsKey($Matches[1])) { $passedTo[$Matches[1]] = $service }
}
$running = [ordered]@{}; foreach ($name in $values.Keys) { $running[$name] = [string]$values[$name] }
$noRule = @()
foreach ($name in $names) {
    if ($running.Contains($name) -or $notExported -contains $name) { continue }
    $from = $containerOf[[string]$passedTo[$name]]
    if ($from) { $running[$name] = [string](EnvOf $from)[$name] } else { $noRule += $name }
}

# The stack.env line for a value, as compose reads it back: bare when it is plain, in single quotes (taken literally)
# when it has a space, #, $ or double quote. A value with a single quote, backslash or line break is not written.
function LineFor([string]$Name, [string]$Value) {
    if ($Value -notmatch '[\s#$"''\\]') { return "$Name=$Value" }
    if ($Value -notmatch '[''\\\r\n]') { return "$Name='$Value'" }
    return $null
}
# Only this account (and SYSTEM, for backups) can read it. The file is restricted while empty, then filled.
function New-Restricted([string]$Path) {
    [IO.File]::WriteAllBytes($Path, (New-Object byte[] 0))
    & icacls $Path /inheritance:r /grant:r "${env:USERNAME}:F" /grant:r 'SYSTEM:F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls could not restrict $Path" }
}
function Say([string]$Label, $Names) { if (@($Names).Count) { "${Label}: $(@($Names) -join ', ')" } }
function Say-Skipped {
    Say 'Not read from containers by design' @($notExported | Where-Object { $names.Contains($_) })
    Say 'WARNING: compose.yml names these and this script has no rule for them, so they are not read from containers' $noRule
}

if (-not (Test-Path -LiteralPath $Out)) {
    $missing = @($values.Keys | Where-Object { [string]::IsNullOrEmpty($values[$_]) -and $_ -notlike 'MAC_*' -and $_ -notin 'LOCALAI_REMOTE_NAME', 'LOCALAI_ALLOWED_HOSTS', 'LOCALAI_KEEP_ALIVE', 'LOCALAI_WORKSHOP_URL', 'LOCALAI_WORKSHOP_STATUS_TOKEN', 'LOCALAI_WORKSHOP_CODE_TOKEN', 'LOCALAI_PI_HUB_TOKEN' })
    if ($missing) { throw "Not found in the running containers: $($missing -join ', ')" }
    $written = @(); $unwritable = @(); $lines = @()
    foreach ($name in $running.Keys) { $line = LineFor $name $running[$name]; if ($null -eq $line) { $unwritable += $name } else { $written += $name; $lines += $line } }
    Say 'WARNING: not written, the running value has a quote or backslash to add by hand' $unwritable
    Say-Skipped
    if ($DryRun) { "Dry run: would write $Out with: $($written -join ', ')"; return }
    New-Item -ItemType Directory -Force (Split-Path $Out) | Out-Null
    $text = "# Exported $(Get-Date -Format s) from the running containers by Export-LocalAI-StackEnv.ps1. Secret: never commit.`r`n" + ($lines -join "`r`n") + "`r`n"
    try { New-Restricted $Out; [IO.File]::WriteAllText($Out, $text, (New-Object Text.UTF8Encoding($false))) }
    catch { Remove-Item -LiteralPath $Out -Force -ErrorAction SilentlyContinue; throw }
    "Wrote $Out with: $($written -join ', ')"
    return
}

# Merge. The file is handled as bytes (one character per byte), so a line this script does not change comes back
# exactly as it was, whatever its encoding, line ending or BOM; what it adds is UTF-8.
$bytewise = [Text.Encoding]::GetEncoding(28591); $utf8 = New-Object Text.UTF8Encoding($false)
function AsBytes([string]$Text) { $bytewise.GetString($utf8.GetBytes($Text)) }
$original = [IO.File]::ReadAllBytes($Out)
# UTF-16 (what Windows PowerShell's > and Out-File write) has a NUL in every character: compose can't read it, and UTF-8
# lines added to it would spoil it for good.
if ([Array]::IndexOf($original, [byte]0) -ge 0) { throw "$Out is not UTF-8 text (it holds a NUL byte, as a UTF-16 file does); nothing was changed. Save it as UTF-8 and run this again" }
$text = $bytewise.GetString($original)
$bom = if ($text.StartsWith("$([char]0xEF)$([char]0xBB)$([char]0xBF)", [StringComparison]::Ordinal)) { 3 } else { 0 }
$segments = [System.Collections.Generic.List[string]]::new()
foreach ($segment in [regex]::Split($text.Substring($bom), '(?<=\n)')) { if ($segment -ne '') { $segments.Add($segment) } }
# Compose's rule for a name assigned twice is that the last one counts: $at is that line. A line that is not blank, a
# comment or NAME=value is kept and never read; a name it starts with counts as present, so it is not added again.
$ordinal = [StringComparer]::Ordinal
$at = [Collections.Hashtable]::new($ordinal); $inFile = [Collections.Hashtable]::new($ordinal); $times = [Collections.Hashtable]::new($ordinal)
$elsewhere = [Collections.Hashtable]::new($ordinal); $notUnderstood = @(); $eol = "`r`n"
for ($i = 0; $i -lt $segments.Count; $i++) {
    $body = $segments[$i] -replace '\r?\n\z', ''
    if ($body.Length -lt $segments[$i].Length) { $eol = $segments[$i].Substring($body.Length) }
    if ($body -match '^\s*(#|$)') { continue }
    if ($body -match '^([A-Za-z_][A-Za-z0-9_]*)=(.*)$') { $at[$Matches[1]] = $i; $inFile[$Matches[1]] = $Matches[2]; $times[$Matches[1]] = 1 + [int]$times[$Matches[1]] }
    else { $notUnderstood += ($i + 1); if ($body -match '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)') { $elsewhere[$Matches[1]] = $true } }
}
$take = @($TakeRunning | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
foreach ($name in $take) { if (@($running.Keys) -cnotcontains $name) { throw "-TakeRunning ${name}: not a name this script reads from the containers" } }
$kept = @(); $differs = @(); $added = @(); $adopted = @(); $unset = @(); $unwritable = @(); $append = @()
foreach ($name in @($running.Keys)) {
    $value = $running[$name]; $wanted = $take -ccontains $name
    # Compose reads an indented or `export` line as an assignment too, and a later one would win over the line changed here.
    if ($wanted -and $elsewhere.ContainsKey($name)) { throw "-TakeRunning ${name}: it is also on a line this script does not understand; edit that line by hand" }
    if ($wanted -and $value -eq '') { throw "-TakeRunning ${name}: the running containers hold no value for it" }
    $line = LineFor $name $value
    if ($wanted -and $null -eq $line) { throw "-TakeRunning ${name}: its running value has a quote or backslash; set it by hand" }
    if ($at.ContainsKey($name)) {
        # Compared as compose would use it: without surrounding quotes, and an empty value as compose's default.
        $mine = $inFile[$name].Trim(); if ($mine -match '^"(.*)"$' -or $mine -match "^'(.*)'$") { $mine = $Matches[1] }
        if ($mine -eq '' -and $default.ContainsKey($name)) { $mine = $default[$name] }
        if ($mine -ceq (AsBytes $value)) { $kept += $name }
        elseif ($wanted) { $segments[$at[$name]] = (AsBytes $line) + ($segments[$at[$name]] -replace '^[^\r\n]*', ''); $adopted += $name }
        else { $kept += $name; $differs += $name }
    }
    elseif ($elsewhere.ContainsKey($name)) { }
    elseif ($value -eq '' -or (-not $wanted -and $default.ContainsKey($name) -and $value -ceq $default[$name])) { $unset += $name }
    elseif ($null -eq $line) { $unwritable += $name }
    else { $append += (AsBytes $line); if ($wanted) { $adopted += $name } else { $added += $name } }
}
Say 'Kept as in the file' $kept
Say 'Differs from the running containers (the file''s value is kept; -TakeRunning NAME takes the running one)' $differs
Say 'Added from the running containers' $added
Say 'Adopted from the running containers' $adopted
Say 'Left unset (not in the file, and the containers hold nothing but compose.yml''s default)' $unset
Say 'Other names kept, not read from containers' @($at.Keys | Where-Object { @($running.Keys) -cnotcontains $_ } | Sort-Object)
Say 'WARNING: assigned more than once (the last one counts; every line is kept)' @($times.Keys | Where-Object { $times[$_] -gt 1 } | Sort-Object)
if ($notUnderstood) { "WARNING: $($notUnderstood.Count) line(s) not understood, kept as written: line $($notUnderstood -join ', ')" }
Say 'WARNING: not written, the running value has a quote or backslash to add by hand' $unwritable
Say 'WARNING: required by compose.yml, in neither the file nor the containers' @($unset | Where-Object { $required.ContainsKey($_) })
Say-Skipped
if (-not $append -and -not $adopted) { "No change: $Out already has every name the containers hold a value for."; return }
if ($DryRun) { "Dry run: nothing written to $Out, and the result was not checked with docker compose."; return }

if ($segments.Count -and $segments[$segments.Count - 1] -notmatch '\n\z') { $segments[$segments.Count - 1] += $eol }
foreach ($line in $append) { $segments.Add($line + $eol) }
$candidate = "$Out.$([Guid]::NewGuid().ToString('N')).tmp"; $backup = "$Out.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
try {
    if (Test-Path -LiteralPath $backup) { throw "$backup is already there; run this again" }
    New-Restricted $candidate
    [IO.File]::WriteAllBytes($candidate, $bytewise.GetBytes($text.Substring(0, $bom) + ($segments -join '')))
    # Compose quotes the file when it rejects it, so its output is dropped. Windows PowerShell 5.1 would also turn its
    # stderr into a terminating error under 'Stop'.
    $verdict = & {
        $ErrorActionPreference = 'Continue'
        try { & docker compose --env-file $candidate -f $Compose config --quiet *> $null } catch { return 'could not be run' }
        if ($LASTEXITCODE -ne 0) { return "exited $LASTEXITCODE" }
    }
    if ($verdict) { throw "docker compose config $verdict for the merged file, so $Out is unchanged. Check the file with: docker compose --env-file `"$Out`" -f `"$Compose`" config --quiet" }
    if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($Out)) -ne [Convert]::ToBase64String($original)) { throw "$Out changed while this ran; nothing was replaced. Run it again" }
    # One step: the original becomes the backup (keeping its permissions) and the candidate takes its name.
    [IO.File]::Replace($candidate, $Out, $backup)
} catch { Remove-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue; throw }
# The swap can leave the replaced file's permissions on the new one, so they are set again rather than assumed.
& icacls $Out /inheritance:r /grant:r "${env:USERNAME}:F" /grant:r 'SYSTEM:F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "$Out was written (the file as it was is $backup), but icacls could not restrict it: check who can read it" }
"Wrote $Out; the file as it was is $backup"

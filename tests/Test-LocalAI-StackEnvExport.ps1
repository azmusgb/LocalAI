$ErrorActionPreference = 'Stop'
# deploy\stack\Export-LocalAI-StackEnv.ps1 against a stand-in docker and icacls: an existing stack.env is merged, never
# rebuilt. The script, its compose.yml reading and the file handling are real. Runs under Windows PowerShell 5.1 and
# pwsh 7 (deploy\Test-LocalAI-Candidate.ps1 runs it); keep this file ASCII and free of pwsh-only syntax.
$repository = Split-Path -Parent $PSScriptRoot
$exporter = Join-Path $repository 'deploy/stack/Export-LocalAI-StackEnv.ps1'
$realCompose = Join-Path $repository 'deploy/stack/compose.yml'
$temporary = Join-Path ([System.IO.Path]::GetTempPath()) ('localai-stackenv-tests-' + [Guid]::NewGuid().ToString('N'))
[System.IO.Directory]::CreateDirectory($temporary) | Out-Null
$script:failures = [System.Collections.Generic.List[string]]::new()
$script:passed = 0
$utf8 = New-Object Text.UTF8Encoding($false)

function Assert-True([bool]$Value, [string]$Message) { if (-not $Value) { throw $Message } }
function Assert-Throws([scriptblock]$Action, [string]$Pattern) {
    try { & $Action } catch { if ($_.Exception.Message -match $Pattern) { return }; throw }
    throw "Expected failure matching $Pattern"
}
function Test-Case([string]$Name, [scriptblock]$Action) {
    try { & $Action; $script:passed++; Write-Host "PASS: $Name" }
    catch { $script:failures.Add("${Name}: $($_.Exception.Message)"); Write-Host "FAIL: ${Name}: $($_.Exception.Message)`n$($_.ScriptStackTrace)" }
}
function Same-Bytes([byte[]]$A, [byte[]]$B) { [Convert]::ToBase64String($A) -eq [Convert]::ToBase64String($B) }

# Every value a fixture holds carries 'zzv' (or is listed in $otherValues), so one check proves none was printed.
$otherValues = @('10.9.8.7', 'tail.example.ts.net', 'Europe/Madrid')

# Fixture state is global: inside the stand-ins below, $script: is the exporter's scope, not this file's.
function New-Fixture {
    $root = Join-Path $temporary ([Guid]::NewGuid().ToString('N'))
    [System.IO.Directory]::CreateDirectory($root) | Out-Null
    $global:StackEnvFixture = [pscustomobject]@{
        Root = $root; Out = (Join-Path $root 'stack.env')
        Image = 'n8nio/n8n-sandbox-service-api:1.5.0'
        Containers = @{
            # PATH and NODE_OPTIONS are in every container: the exporter must never copy what compose.yml does not name.
            'local-ai-appliance' = @('PATH=/zzv/bin', 'NODE_OPTIONS=--zzv', 'LOCALAI_ALLOWED_HOSTS=', 'LOCALAI_GPU_EXCLUSIVE=off', 'LOCALAI_KEEP_ALIVE=30m',
                'LOCALAI_NAME=localai.home.arpa', 'LOCALAI_PUBLIC_HOST=assistant.rahe-home.duckdns.org', 'LOCALAI_ATLAS_URL=http://host.docker.internal:8765',
                'LOCALAI_ATLAS_ALLOW_REMOTE=0', 'LOCALAI_ATLAS_TOKEN=zzv a #b$c"d', 'LOCALAI_RESEARCH=zzv-on', 'LOCALAI_MATERIALS_KEY=zzv-materials',
                'LOCALAI_GROQ_API_KEY=zzv-groq', 'LOCALAI_PI_HUB_TOKEN=zzv-hub-running', 'POWERSHELL_UI_TOKEN=zzv-ui', 'POWERSHELL_BRIDGE_TOKEN=zzv-bridge=')
            'local-ai-https' = @('LOCALAI_HOST_IP=10.9.8.7', 'LOCALAI_NAME=localai.home.arpa', 'LOCALAI_REMOTE_NAME=localai.remote.invalid')
            'local-ai-n8n' = @('TZ=America/New_York', 'N8N_ENCRYPTION_KEY=zzv-n8n')
            'local-ai-searxng' = @('SEARXNG_SECRET=zzv-searx')
            'local-ai-sandbox-api' = @('SANDBOX_API_KEYS=zzv-sandbox-keys', 'SANDBOX_API_RUNNER_REGISTRATION_TOKEN=zzv-sandbox-reg', 'SANDBOX_API_RUNNER_API_KEY=zzv-sandbox-runner')
        }
        InspectFails = @(); ComposeExit = 0; ComposeMissing = $false; ChangeDuringCompose = $false
        ComposeCalls = [System.Collections.Generic.List[object]]::new(); Acl = [System.Collections.Generic.List[object]]::new()
        Output = ''
    }
    return $global:StackEnvFixture
}
function docker {
    $a = [string[]]$args; $s = $global:StackEnvFixture; $global:LASTEXITCODE = 0
    if ($a[0] -eq 'inspect') {
        if ($s.InspectFails -contains $a[1] -or -not $s.Containers.ContainsKey($a[1])) { $global:LASTEXITCODE = 1; return }
        if ($a[3] -like '*Config.Image*') { return $s.Image }
        return $s.Containers[$a[1]]
    }
    if ($a[0] -eq 'compose') {
        if ($s.ComposeMissing) { throw 'The term docker is not recognized' }
        $file = $a[2]
        $s.ComposeCalls.Add([pscustomobject]@{ Arguments = $a; Bytes = $(if (Test-Path -LiteralPath $file) { [IO.File]::ReadAllBytes($file) } else { $null }) })
        if ($s.ChangeDuringCompose) { [IO.File]::AppendAllText($s.Out, "OTHER_WRITER=zzv-other`n") }
        $global:LASTEXITCODE = $s.ComposeExit
        # Compose quotes the file when it rejects it: the exporter must not pass that on.
        if ($s.ComposeExit -ne 0) { return 'failed to read candidate: line 3: unexpected character near "zzv-from-compose"' }
        return
    }
    throw "Unexpected docker call: $($a -join ' ')"
}
# Records what was restricted and how large it was then (the secrets are written after the file is restricted).
function icacls {
    $global:LASTEXITCODE = 0
    $global:StackEnvFixture.Acl.Add([pscustomobject]@{ Path = [string]$args[0]; Length = (Get-Item -LiteralPath ([string]$args[0])).Length; Arguments = ([string[]]$args -join ' ') })
}
function Invoke-Export([hashtable]$With = @{}) {
    $s = $global:StackEnvFixture
    $said = [System.Collections.Generic.List[string]]::new()
    try { & $exporter -Out $s.Out @With *>&1 | ForEach-Object { $said.Add("$_") } }
    catch { $said.Add("$($_.Exception.Message)"); throw }
    finally {
        $s.Output = $said -join "`n"
        if ($s.Output -match 'zzv') { throw "A value was printed: $($s.Output)" }
        foreach ($value in $otherValues) { if ($s.Output.Contains($value)) { throw "A value was printed: $value" } }
    }
    return $s.Output
}
# The names a report line lists: 'Label ...: A, B'.
function Get-Listed([string]$Text, [string]$Label) {
    $line = @($Text -split "\r?\n" | Where-Object { $_.StartsWith($Label) })
    if ($line.Count -eq 0) { return @() }
    if ($line.Count -gt 1) { throw "More than one report line starts with '$Label'" }
    return @($line[0].Substring($line[0].LastIndexOf(': ') + 2) -split ', ' | Where-Object { $_ })
}
function Assert-Listed([string]$Text, [string]$Label, [string[]]$Expected) {
    $got = @(Get-Listed $Text $Label | Sort-Object); $want = @($Expected | Sort-Object)
    Assert-True (($got -join ',') -ceq ($want -join ',')) "${Label}: expected '$($want -join ',')', got '$($got -join ',')'"
}
# An existing stack.env with what a real one holds: comments, a blank line, names nothing here manages, an empty
# assignment, a duplicate, a line that is no assignment, values with = # spaces quotes and $, and bytes that are not
# UTF-8 text. $Eol is its line ending; -NoFinalEol leaves the last line unterminated; -Bom starts it with a UTF-8 BOM.
function Set-ExistingFile([string]$Eol = "`r`n", [switch]$NoFinalEol, [switch]$Bom) {
    $lines = @(
        '# Kept by hand: zzv-comment',
        'LOCALAI_HOST_IP=10.9.8.7',
        '',
        'FUTURE_NAME=zzv-future',
        'LOCALAI_CEREBRAS_API_KEY=zzv-cerebras',
        'LOCALAI_GROQ_API_KEY=',
        'LOCALAI_PI_HUB_TOKEN=zzv-hub-file',
        'ODD_VALUE=zzv a=b #c "d" ''e'' $f ',
        'SEARXNG_SECRET=zzv-searx-first',
        'this line is no assignment zzv-odd',
        '  # an indented comment zzv',
        'SEARXNG_SECRET=zzv-searx',
        'POWERSHELL_UI_TOKEN="zzv-ui"',
        'LOCALAI_REMOTE_NAME=',
        'N8N_ENCRYPTION_KEY=zzv-n8n'
    )
    $text = ($lines -join $Eol); if (-not $NoFinalEol) { $text += $Eol }
    $bytes = [System.Collections.Generic.List[byte]]::new()
    if ($Bom) { $bytes.AddRange([byte[]](0xEF, 0xBB, 0xBF)) }
    # A comment in another encoding (0xE9 0xFF is not UTF-8): it must come back as the same bytes.
    $bytes.AddRange([byte[]](0x23, 0x20, 0xE9, 0xFF)); $bytes.AddRange($utf8.GetBytes($Eol))
    $bytes.AddRange($utf8.GetBytes($text))
    [IO.File]::WriteAllBytes($global:StackEnvFixture.Out, $bytes.ToArray())
    return ,$bytes.ToArray()
}
# What the exporter appended: the result must start with the original bytes; returns the lines after them.
function Get-Appended([byte[]]$Original, [string]$Eol) {
    $now = [IO.File]::ReadAllBytes($global:StackEnvFixture.Out)
    Assert-True ($now.Length -ge $Original.Length) 'The file got shorter'
    $head = New-Object byte[] $Original.Length; [Array]::Copy($now, $head, $Original.Length)
    Assert-True (Same-Bytes $head $Original) 'An existing byte changed'
    $tail = $utf8.GetString($now, $Original.Length, $now.Length - $Original.Length)
    if ($tail -eq '') { return @() }
    Assert-True ($tail.EndsWith($Eol)) 'The appended lines do not end with the file''s line ending'
    $body = $tail.Substring(0, $tail.Length - $Eol.Length)
    Assert-True (($body -replace [regex]::Escape($Eol), '') -notmatch '[\r\n]') 'Appended lines use another line ending'
    return @($body -split [regex]::Escape($Eol))
}
function Get-Leftovers { @(Get-ChildItem -LiteralPath $global:StackEnvFixture.Root -Force | Where-Object { $_.Name -ne 'stack.env' } | ForEach-Object { $_.Name }) }
$expectedAdded = @('POWERSHELL_BRIDGE_TOKEN=zzv-bridge=', 'SANDBOX_API_KEYS=zzv-sandbox-keys', 'SANDBOX_API_RUNNER_REGISTRATION_TOKEN=zzv-sandbox-reg',
    'SANDBOX_API_RUNNER_API_KEY=zzv-sandbox-runner', 'LOCALAI_ATLAS_TOKEN=''zzv a #b$c"d''', 'LOCALAI_RESEARCH=zzv-on', 'LOCALAI_MATERIALS_KEY=zzv-materials')

try {
    foreach ($shape in @(
        @{ Name = 'CRLF'; Eol = "`r`n"; NoFinalEol = $false; Bom = $false },
        @{ Name = 'LF'; Eol = "`n"; NoFinalEol = $false; Bom = $false },
        @{ Name = 'LF, a BOM and no final line ending'; Eol = "`n"; NoFinalEol = $true; Bom = $true }
    )) {
        Test-Case "merge ($($shape.Name)): every existing byte is kept and only absent names with a running value are added" {
            $f = New-Fixture
            $original = Set-ExistingFile -Eol $shape.Eol -NoFinalEol:$shape.NoFinalEol -Bom:$shape.Bom
            $report = Invoke-Export
            # With no final line ending the first appended line starts by ending the last existing one.
            $appended = @(Get-Appended $original $shape.Eol)
            if ($shape.NoFinalEol) { Assert-True ($appended[0] -eq '') 'The unterminated last line was not ended first'; $appended = @($appended | Select-Object -Skip 1) }
            Assert-True ((($appended | Sort-Object) -join '|') -ceq (($expectedAdded | Sort-Object) -join '|')) "Appended: $($appended.Count) line(s), expected $($expectedAdded.Count)"
            Assert-Listed $report 'Added' @($expectedAdded | ForEach-Object { ($_ -split '=', 2)[0] })
            $now = [IO.File]::ReadAllBytes($f.Out)
            Assert-True (($now[0] -eq 0xEF -and $now[1] -eq 0xBB -and $now[2] -eq 0xBF) -eq [bool]$shape.Bom) 'The BOM was added or dropped'
        }
    }
    Test-Case 'merge: an empty assignment stays empty, and a name with no running value or only compose''s default stays unset' {
        $f = New-Fixture; $original = Set-ExistingFile
        $report = Invoke-Export
        $text = $utf8.GetString([IO.File]::ReadAllBytes($f.Out))
        Assert-True ($text -match '(?m)^LOCALAI_GROQ_API_KEY=\r$') 'The empty assignment was filled in'
        Assert-True (@([regex]::Matches($text, '(?m)^LOCALAI_GROQ_API_KEY=')).Count -eq 1) 'The empty name was added again'
        # Nothing running: LOCALAI_WORKSHOP_URL. Only compose's default running: the rest.
        foreach ($name in @('LOCALAI_WORKSHOP_URL', 'LOCALAI_KEEP_ALIVE', 'LOCALAI_PUBLIC_HOST', 'LOCALAI_ATLAS_URL', 'LOCALAI_ATLAS_ALLOW_REMOTE', 'TZ', 'LOCALAI_NAME', 'N8N_SANDBOX_VERSION', 'LOCALAI_GPU_EXCLUSIVE', 'PATH', 'NODE_OPTIONS')) {
            Assert-True ($text -notmatch "(?m)^$name=") "$name was added"
        }
        $unset = Get-Listed $report 'Left unset'
        foreach ($name in @('LOCALAI_WORKSHOP_URL', 'LOCALAI_KEEP_ALIVE', 'LOCALAI_PUBLIC_HOST', 'TZ')) { Assert-True ($unset -ccontains $name) "$name not reported as left unset" }
        Assert-True ($report -cnotmatch '\b(PATH|NODE_OPTIONS)\b') 'A name compose.yml does not use was read'
    }
    Test-Case 'merge: a differing value is kept and reported by name; the report names duplicates, other names and lines not understood' {
        $f = New-Fixture; $original = Set-ExistingFile
        $report = Invoke-Export @{ DryRun = $true }
        # The file is empty where a key runs, holds a key no container has, and holds another value than the one running.
        Assert-Listed $report 'Differs' @('LOCALAI_GROQ_API_KEY', 'LOCALAI_CEREBRAS_API_KEY', 'LOCALAI_PI_HUB_TOKEN')
        # A quoted value equal to the running one, the placeholder remote name and the last of a duplicate are the same.
        Assert-Listed $report 'Kept' @('LOCALAI_HOST_IP', 'LOCALAI_CEREBRAS_API_KEY', 'LOCALAI_GROQ_API_KEY', 'LOCALAI_PI_HUB_TOKEN', 'SEARXNG_SECRET', 'POWERSHELL_UI_TOKEN', 'LOCALAI_REMOTE_NAME', 'N8N_ENCRYPTION_KEY')
        Assert-Listed $report 'WARNING: assigned more than once' @('SEARXNG_SECRET')
        Assert-Listed $report 'Other names kept' @('FUTURE_NAME', 'ODD_VALUE')
        Assert-True ($report -match '(?m)^WARNING: 1 line\(s\) not understood, kept as written: line 11\r?$') "Not-understood line missing from: $report"
        Assert-Listed $report 'Not read from containers by design' @('LOCALAI_ROOT')
    }
    Test-Case 'merge: -TakeRunning adopts the running value for the named key only, in place' {
        $f = New-Fixture; $original = Set-ExistingFile
        $report = Invoke-Export @{ TakeRunning = @('LOCALAI_PI_HUB_TOKEN') }
        Assert-Listed $report 'Adopted' @('LOCALAI_PI_HUB_TOKEN')
        Assert-Listed $report 'Differs' @('LOCALAI_GROQ_API_KEY', 'LOCALAI_CEREBRAS_API_KEY')
        $before = @($utf8.GetString($original) -split "`r`n"); $after = @($utf8.GetString([IO.File]::ReadAllBytes($f.Out)) -split "`r`n")
        for ($i = 0; $i -lt $before.Count - 1; $i++) {
            if ($before[$i] -ceq 'LOCALAI_PI_HUB_TOKEN=zzv-hub-file') { Assert-True ($after[$i] -ceq 'LOCALAI_PI_HUB_TOKEN=zzv-hub-running') 'Not adopted in place' }
            elseif ($i -gt 0) { Assert-True ($after[$i] -ceq $before[$i]) "Line $($i + 1) changed" }
        }
        # The first line holds bytes that are not UTF-8: compare it as bytes.
        $head = New-Object byte[] 6; [Array]::Copy([IO.File]::ReadAllBytes($f.Out), $head, 6)
        Assert-True (Same-Bytes $head ([byte[]]($original[0..5]))) 'The first line changed'
    }
    Test-Case 'merge: -TakeRunning takes NAME,NAME, changes only the last of a duplicate, and refuses a name it cannot adopt' {
        $f = New-Fixture; $original = Set-ExistingFile
        $f.Containers['local-ai-searxng'] = @('SEARXNG_SECRET=zzv-searx-running')
        Invoke-Export @{ TakeRunning = @('SEARXNG_SECRET,LOCALAI_GROQ_API_KEY') } | Out-Null
        $text = $utf8.GetString([IO.File]::ReadAllBytes($f.Out))
        Assert-True ($text -match '(?m)^SEARXNG_SECRET=zzv-searx-first\r$') 'The earlier duplicate was changed or removed'
        Assert-True ($text -match '(?m)^SEARXNG_SECRET=zzv-searx-running\r$' -and $text -notmatch '(?m)^SEARXNG_SECRET=zzv-searx\r$') 'The last duplicate was not adopted'
        Assert-True ($text -match '(?m)^LOCALAI_GROQ_API_KEY=zzv-groq\r$') 'The second named key was not adopted'
        Assert-True ($text.IndexOf('SEARXNG_SECRET=zzv-searx-first') -lt $text.IndexOf('this line is no assignment')) 'Order changed'
        foreach ($bad in @('NOT_A_STACK_NAME', 'LOCALAI_ROOT', 'LOCALAI_CEREBRAS_API_KEY')) {
            $g = New-Fixture; $originalG = Set-ExistingFile
            Assert-Throws { Invoke-Export @{ TakeRunning = @($bad) } } '-TakeRunning'
            Assert-True (Same-Bytes $originalG ([IO.File]::ReadAllBytes($g.Out))) "$bad changed the file"
            Assert-True ((Get-Leftovers).Count -eq 0) "$bad left a file behind"
        }
    }
    Test-Case 'merge: a name on a line that is not understood is never added a second time' {
        $f = New-Fixture
        [IO.File]::WriteAllBytes($f.Out, $utf8.GetBytes("LOCALAI_HOST_IP=10.9.8.7`n  SANDBOX_API_KEYS = zzv-spaced`nexport LOCALAI_MATERIALS_KEY=zzv-exported`n"))
        $report = Invoke-Export
        $text = $utf8.GetString([IO.File]::ReadAllBytes($f.Out))
        Assert-True ($text.StartsWith("LOCALAI_HOST_IP=10.9.8.7`n  SANDBOX_API_KEYS = zzv-spaced`nexport LOCALAI_MATERIALS_KEY=zzv-exported`n")) 'An existing line changed'
        Assert-True (@([regex]::Matches($text, 'SANDBOX_API_KEYS')).Count -eq 1 -and @([regex]::Matches($text, 'LOCALAI_MATERIALS_KEY')).Count -eq 1) 'A name was added beside its own line'
        Assert-True ($report -match 'WARNING: 2 line\(s\) not understood, kept as written: line 2, 3') "Report: $report"
        Assert-Throws { Invoke-Export @{ TakeRunning = @('SANDBOX_API_KEYS') } } 'not understand'
    }
    Test-Case 'merge: a running value that cannot be written safely is named, not written' {
        $f = New-Fixture; $original = Set-ExistingFile
        $f.Containers['local-ai-appliance'] += "LOCALAI_HUB_KEY_SHA256=zzv it's"
        $report = Invoke-Export
        Assert-Listed $report 'WARNING: not written' @('LOCALAI_HUB_KEY_SHA256')
        Assert-True ($utf8.GetString([IO.File]::ReadAllBytes($f.Out)) -notmatch 'LOCALAI_HUB_KEY_SHA256') 'It was written'
    }
    Test-Case 'merge: -DryRun reports and writes nothing' {
        $f = New-Fixture; $original = Set-ExistingFile
        $report = Invoke-Export @{ DryRun = $true; TakeRunning = @('LOCALAI_PI_HUB_TOKEN') }
        Assert-Listed $report 'Added' @($expectedAdded | ForEach-Object { ($_ -split '=', 2)[0] })
        Assert-Listed $report 'Adopted' @('LOCALAI_PI_HUB_TOKEN')
        Assert-True ($report -match 'Dry run') 'Not marked as a dry run'
        Assert-True (Same-Bytes $original ([IO.File]::ReadAllBytes($f.Out))) 'The file changed'
        Assert-True ((Get-Leftovers).Count -eq 0) "Left behind: $(Get-Leftovers)"
        Assert-True ($f.ComposeCalls.Count -eq 0 -and $f.Acl.Count -eq 0) 'A dry run made a candidate'
    }
    Test-Case 'merge: the candidate is restricted, validated by compose and swapped in, with a backup of the original' {
        $f = New-Fixture; $original = Set-ExistingFile
        Invoke-Export | Out-Null
        $now = [IO.File]::ReadAllBytes($f.Out)
        Assert-True ($f.ComposeCalls.Count -eq 1) "compose ran $($f.ComposeCalls.Count) time(s)"
        $call = $f.ComposeCalls[0]; $a = $call.Arguments
        Assert-True ($a[1] -eq '--env-file' -and $a[3] -eq '-f' -and [IO.Path]::GetFullPath($a[4]) -eq [IO.Path]::GetFullPath($realCompose) -and $a[5] -eq 'config' -and $a[6] -eq '--quiet' -and $a.Count -eq 7) "compose arguments: $($a -join ' ')"
        Assert-True ((Split-Path -Parent $a[2]) -eq $f.Root -and $a[2] -ne $f.Out) 'The candidate is not a separate file in the same folder'
        Assert-True (Same-Bytes $call.Bytes $now) 'Compose validated something other than what was written'
        Assert-True ($f.Acl.Count -ge 1 -and $f.Acl[0].Path -eq $a[2] -and $f.Acl[0].Length -eq 0) 'The candidate held secrets before it was restricted'
        Assert-True ($f.Acl[0].Arguments -match '/inheritance:r' -and $f.Acl[0].Arguments -match 'SYSTEM:F') "icacls arguments: $($f.Acl[0].Arguments)"
        $left = @(Get-Leftovers)
        Assert-True ($left.Count -eq 1 -and $left[0] -match '^stack\.env\.bak-\d{8}-\d{6}$') "Beside the file: $($left -join ', ')"
        Assert-True (Same-Bytes $original ([IO.File]::ReadAllBytes((Join-Path $f.Root $left[0])))) 'The backup is not the original'
    }
    Test-Case 'merge: nothing to add writes nothing' {
        $f = New-Fixture; $original = Set-ExistingFile
        Invoke-Export | Out-Null
        $merged = [IO.File]::ReadAllBytes($f.Out); $beside = (Get-Leftovers).Count; $calls = $f.ComposeCalls.Count
        $report = Invoke-Export
        Assert-True (Same-Bytes $merged ([IO.File]::ReadAllBytes($f.Out))) 'A second run changed the file'
        Assert-True ((Get-Leftovers).Count -eq $beside -and $f.ComposeCalls.Count -eq $calls) 'A second run made a candidate or a backup'
        Assert-True ($report -match 'No change') "Report: $report"
    }
    Test-Case 'merge: a candidate compose rejects, or cannot check, leaves the original and no other file' {
        foreach ($failure in @('rejected', 'missing')) {
            $f = New-Fixture; $original = Set-ExistingFile
            if ($failure -eq 'rejected') { $f.ComposeExit = 15 } else { $f.ComposeMissing = $true }
            Assert-Throws { Invoke-Export } 'docker compose'
            Assert-True (Same-Bytes $original ([IO.File]::ReadAllBytes($f.Out))) "$failure`: the file changed"
            Assert-True ((Get-Leftovers).Count -eq 0) "$failure`: left behind $(Get-Leftovers)"
        }
    }
    Test-Case 'merge: a file another writer changed meanwhile is not replaced' {
        $f = New-Fixture; Set-ExistingFile | Out-Null; $f.ChangeDuringCompose = $true
        Assert-Throws { Invoke-Export } 'changed while'
        Assert-True ($utf8.GetString([IO.File]::ReadAllBytes($f.Out)).EndsWith("OTHER_WRITER=zzv-other`n")) 'The other writer''s line was lost'
        Assert-True ((Get-Leftovers).Count -eq 0) "Left behind: $(Get-Leftovers)"
    }
    Test-Case 'merge: a UTF-16 file is refused, an empty value equal to compose''s default is not a difference, and the result is restricted again' {
        $f = New-Fixture
        $utf16 = [byte[]](0xFF, 0xFE) + [Text.Encoding]::Unicode.GetBytes("LOCALAI_HOST_IP=10.9.8.7`r`nN8N_ENCRYPTION_KEY=zzv-n8n`r`n")
        [IO.File]::WriteAllBytes($f.Out, $utf16)
        Assert-Throws { Invoke-Export } 'NUL byte'
        Assert-True (Same-Bytes $utf16 ([IO.File]::ReadAllBytes($f.Out))) 'The UTF-16 file changed'
        Assert-True ((Get-Leftovers).Count -eq 0 -and $f.ComposeCalls.Count -eq 0) "Left behind: $(Get-Leftovers)"
        # The containers run LOCALAI_KEEP_ALIVE=30m, compose's default: an empty line in the file means the same.
        $g = New-Fixture; Set-ExistingFile | Out-Null; [IO.File]::AppendAllText($g.Out, "LOCALAI_KEEP_ALIVE=`r`n")
        $report = Invoke-Export @{ DryRun = $true }
        Assert-True ((Get-Listed $report 'Kept') -ccontains 'LOCALAI_KEEP_ALIVE' -and (Get-Listed $report 'Differs') -cnotcontains 'LOCALAI_KEEP_ALIVE') 'An empty value was reported as differing from the default it stands for'
        $h = New-Fixture; Set-ExistingFile | Out-Null
        Invoke-Export | Out-Null
        $last = $h.Acl[$h.Acl.Count - 1]
        Assert-True ($last.Path -eq $h.Out -and $last.Length -gt 0 -and $last.Arguments -match '/inheritance:r') 'The merged file was not restricted after the swap'
    }
    Test-Case 'merge: an existing backup is never overwritten, and -TakeRunning refuses a name that is also on a line not understood' {
        $f = New-Fixture; $original = Set-ExistingFile
        $stamp = Get-Date
        foreach ($s in 0..5) { [IO.File]::WriteAllText("$($f.Out).bak-$($stamp.AddSeconds($s).ToString('yyyyMMdd-HHmmss'))", 'earlier backup') }
        Assert-Throws { Invoke-Export } 'already there'
        Assert-True (Same-Bytes $original ([IO.File]::ReadAllBytes($f.Out))) 'The file changed'
        Assert-True (@(Get-Leftovers | Where-Object { $_ -notmatch '\.bak-' }).Count -eq 0) "Left behind: $(Get-Leftovers)"
        foreach ($s in 0..5) { Assert-True ([IO.File]::ReadAllText("$($f.Out).bak-$($stamp.AddSeconds($s).ToString('yyyyMMdd-HHmmss'))") -ceq 'earlier backup') 'An earlier backup was overwritten' }
        # Compose reads the indented line as the last assignment, so changing the first one would do nothing.
        $g = New-Fixture; Set-ExistingFile | Out-Null; [IO.File]::AppendAllText($g.Out, "  SEARXNG_SECRET=zzv-indented`r`n")
        $g.Containers['local-ai-searxng'] = @('SEARXNG_SECRET=zzv-searx-running'); $originalG = [IO.File]::ReadAllBytes($g.Out)
        Assert-Throws { Invoke-Export @{ TakeRunning = @('SEARXNG_SECRET') } } '-TakeRunning SEARXNG_SECRET'
        Assert-True (Same-Bytes $originalG ([IO.File]::ReadAllBytes($g.Out))) 'The file changed'
        Assert-True ((Get-Leftovers).Count -eq 0) "Left behind: $(Get-Leftovers)"
    }
    Test-Case 'a container that cannot be read fails the export and leaves the file' {
        foreach ($container in @('local-ai-appliance', 'local-ai-sandbox-api')) {
            $f = New-Fixture; $original = Set-ExistingFile; $f.InspectFails = @($container)
            Assert-Throws { Invoke-Export } $container
            Assert-True (Same-Bytes $original ([IO.File]::ReadAllBytes($f.Out))) 'The file changed'
            Assert-True ((Get-Leftovers).Count -eq 0) "Left behind: $(Get-Leftovers)"
            $g = New-Fixture; $g.InspectFails = @($container)
            Assert-Throws { Invoke-Export } $container
            Assert-True (-not (Test-Path -LiteralPath $g.Out)) 'A fresh export wrote a file without that container'
        }
    }
    Test-Case 'merge: a name compose requires that is in neither the file nor the containers is named in the report (real compose then refuses the file)' {
        $f = New-Fixture; Set-ExistingFile | Out-Null; $f.Containers['local-ai-sandbox-api'] = @('SANDBOX_API_KEYS=zzv-sandbox-keys')
        $report = Invoke-Export @{ DryRun = $true }
        Assert-Listed $report 'WARNING: required by compose.yml' @('SANDBOX_API_RUNNER_REGISTRATION_TOKEN', 'SANDBOX_API_RUNNER_API_KEY')
    }
    Test-Case 'fresh export: no file yet writes every name compose.yml uses that a container holds' {
        $f = New-Fixture
        $f.Containers['local-ai-https'] = @('LOCALAI_HOST_IP=10.9.8.7', 'LOCALAI_NAME=localai.home.arpa', 'LOCALAI_REMOTE_NAME=tail.example.ts.net')
        $f.Containers['local-ai-n8n'] = @('TZ=Europe/Madrid', 'N8N_ENCRYPTION_KEY=zzv-n8n')
        $dry = Invoke-Export @{ DryRun = $true }
        Assert-True (-not (Test-Path -LiteralPath $f.Out) -and (Get-Leftovers).Count -eq 0 -and $dry -match 'Dry run') 'A dry run wrote a file'
        $report = Invoke-Export
        $lines = @($utf8.GetString([IO.File]::ReadAllBytes($f.Out)) -split "`r`n")
        Assert-True ($lines[0] -match '^# Exported .* Secret: never commit\.$' -and $lines[-1] -eq '') 'Header or final line ending missing'
        foreach ($line in @('LOCALAI_HOST_IP=10.9.8.7', 'LOCALAI_REMOTE_NAME=tail.example.ts.net', 'TZ=Europe/Madrid', 'LOCALAI_GPU_EXCLUSIVE=off', 'LOCALAI_KEEP_ALIVE=30m',
                'MAC_AI_HOME_URL=', 'N8N_SANDBOX_VERSION=1.5.0', 'N8N_ENCRYPTION_KEY=zzv-n8n', 'POWERSHELL_BRIDGE_TOKEN=zzv-bridge=', 'LOCALAI_MATERIALS_KEY=zzv-materials',
                'LOCALAI_ATLAS_TOKEN=''zzv a #b$c"d''', 'LOCALAI_RESEARCH=zzv-on', 'LOCALAI_GROQ_API_KEY=zzv-groq', 'LOCALAI_CEREBRAS_API_KEY=', 'LOCALAI_PUBLIC_HOST=assistant.rahe-home.duckdns.org')) {
            Assert-True ($lines -ccontains $line) "Missing line for $(($line -split '=', 2)[0])"
        }
        Assert-True (-not @($lines | Where-Object { $_ -match '^(PATH|NODE_OPTIONS|LOCALAI_ROOT)=' })) 'A name that is not exported was written'
        Assert-True ($report -match 'Wrote .*LOCALAI_MATERIALS_KEY') "Report: $report"
        Assert-True ($f.Acl.Count -eq 1 -and $f.Acl[0].Path -eq $f.Out -and $f.Acl[0].Length -eq 0) 'The file held secrets before it was restricted'
        Assert-True ((Get-Leftovers).Count -eq 0) "Left behind: $(Get-Leftovers)"
    }
    Test-Case 'fresh export: a required name no container holds fails and writes nothing' {
        $f = New-Fixture; $f.Containers['local-ai-n8n'] = @('TZ=America/New_York')
        Assert-Throws { Invoke-Export } 'Not found in the running containers: N8N_ENCRYPTION_KEY'
        Assert-True (-not (Test-Path -LiteralPath $f.Out)) 'A file was written'
    }
    # The guard for compose.yml: a ${NAME} it gains must be mapped, a same-name pass-through, or listed as skipped in
    # the exporter. This fails when it is none of them.
    Test-Case 'compose.yml: every ${NAME} is mapped, read as a same-name pass-through, or deliberately skipped' {
        $f = New-Fixture
        $report = Invoke-Export @{ DryRun = $true }
        Assert-True ($report -notmatch 'no rule') "compose.yml names something the exporter has no rule for: $report"
        Assert-Listed $report 'Not read from containers by design' @('LOCALAI_ROOT')
        $referenced = @([regex]::Matches((Get-Content -LiteralPath $realCompose -Raw), '\$\{([A-Za-z_][A-Za-z0-9_]*)') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
        $exported = @(Get-Listed $report 'Dry run: would write')
        foreach ($name in $referenced) { if ($name -ne 'LOCALAI_ROOT') { Assert-True ($exported -ccontains $name) "$name is in compose.yml and not exported" } }
        Assert-True ($referenced.Count -ge 33) "Only $($referenced.Count) names found in compose.yml"
    }
    Test-Case 'compose.yml: a new same-name pass-through is exported, and a name with no rule is reported' {
        $f = New-Fixture; Set-ExistingFile | Out-Null
        $compose = Join-Path $f.Root 'compose-next.yml'
        $next = (Get-Content -LiteralPath $realCompose -Raw) -replace '(?m)^(      SEARXNG_SECRET: .*)$', "`$1`n      NEXT_PASSED: `${NEXT_PASSED:-}`n      RENAMED_INSIDE: `${NEXT_RENAMED:-}"
        [IO.File]::WriteAllText($compose, $next)
        $f.Containers['local-ai-searxng'] += @('NEXT_PASSED=zzv-next', 'RENAMED_INSIDE=zzv-renamed', 'NEXT_RENAMED=zzv-never')
        $report = Invoke-Export @{ DryRun = $true; Compose = $compose }
        Assert-True ((Get-Listed $report 'Added') -ccontains 'NEXT_PASSED') 'The new pass-through was not read'
        Assert-Listed $report 'WARNING: compose.yml names these and this script has no rule' @('NEXT_RENAMED')
    }
    if ($failures.Count) { throw "$($failures.Count) stack.env export failure(s):`n$($failures -join "`n")" }
    Write-Host "PASS: $passed stack.env export contracts (docker and icacls simulated)."
} finally { Remove-Item -LiteralPath $temporary -Recurse -Force -ErrorAction SilentlyContinue }

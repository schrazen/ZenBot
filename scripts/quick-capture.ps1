<#
.SYNOPSIS
    ZenBot Daily JARVIS quick-capture prompt (Windows).

.DESCRIPTION
    Lightweight zero-dependency inbox capture for ZenBot's POST /api/capture.
    Bind a desktop shortcut to Ctrl+Alt+Z (do NOT use Alt+Space; Windows owns it).

    - With -Text: sends directly without a dialog (useful for automations).
    - Without -Text: opens a small dark Windows Forms dialog.
    - On network/HTTP failure: appends the JSON payload to data\capture-queue.jsonl.
    - Before and after a new capture: flushes queued items, rewriting only failures.

    Endpoint/token come from -Endpoint / -Token, or environment variables
    CAPTURE_ENDPOINT (default http://127.0.0.1:3000/api/capture) and
    CAPTURE_API_TOKEN. This script never reads .env files.
#>
[CmdletBinding()]
param(
    [string]$Text,
    [ValidateSet('commitment', 'unanswered', 'routine_done')]
    [string]$Type = 'commitment',
    [string]$Sender,
    [string]$App = 'QuickCapture',
    [string]$RoutineId,
    [string]$Endpoint,
    [string]$Token,
    [switch]$FlushOnly
)

$ErrorActionPreference = 'Stop'

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch { }

$repoRoot = Split-Path -Parent $PSScriptRoot
$queueDir = Join-Path $repoRoot 'data'
$queuePath = Join-Path $queueDir 'capture-queue.jsonl'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:LastSendError = ''

# Resolve endpoint/token from args first, then environment (never .env files).
if ([string]::IsNullOrWhiteSpace($Endpoint)) { $Endpoint = $env:CAPTURE_ENDPOINT }
if ([string]::IsNullOrWhiteSpace($Endpoint)) { $Endpoint = 'http://127.0.0.1:3000/api/capture' }
if ([string]::IsNullOrWhiteSpace($Token)) { $Token = $env:CAPTURE_API_TOKEN }

if ([string]::IsNullOrWhiteSpace($Token)) {
    Write-Error 'CAPTURE_API_TOKEN is not set. Set the environment variable or pass -Token (use the token part after "device:" from CAPTURE_API_TOKENS).'
    exit 1
}

function Limit-Field {
    param(
        [string]$Value,
        [int]$MaxLength
    )
    if ($null -eq $Value) { return '' }
    $trimmed = $Value.Trim()
    if ($trimmed.Length -gt $MaxLength) { return $trimmed.Substring(0, $MaxLength) }
    return $trimmed
}

function Show-CaptureDialog {
    param(
        [string]$InitialType = 'commitment',
        [string]$InitialText = '',
        [string]$InitialSender = '',
        [string]$InitialRoutineId = ''
    )

    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing

    $dialogResult = @{ Value = $null }

    $bg = [System.Drawing.Color]::FromArgb(24, 24, 27)
    $panel = [System.Drawing.Color]::FromArgb(39, 39, 42)
    $fg = [System.Drawing.Color]::FromArgb(244, 244, 245)
    $muted = [System.Drawing.Color]::FromArgb(161, 161, 170)
    $accent = [System.Drawing.Color]::FromArgb(99, 102, 241)

    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'ZenBot Quick Capture'
    $form.ClientSize = [System.Drawing.Size]::new(400, 292)
    $form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
    $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.TopMost = $true
    $form.KeyPreview = $true
    $form.BackColor = $bg
    $form.ForeColor = $fg
    $form.Font = [System.Drawing.Font]::new('Segoe UI', 10)

    $typeLabel = New-Object System.Windows.Forms.Label
    $typeLabel.Text = 'Capture type'
    $typeLabel.ForeColor = $muted
    $typeLabel.AutoSize = $true
    $typeLabel.Location = [System.Drawing.Point]::new(12, 12)
    $form.Controls.Add($typeLabel)

    $typeBox = New-Object System.Windows.Forms.ComboBox
    $typeBox.Location = [System.Drawing.Point]::new(12, 34)
    $typeBox.Size = [System.Drawing.Size]::new(376, 28)
    $typeBox.DropDownStyle = [System.Windows.Forms.ComboBoxStyle]::DropDownList
    $typeBox.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
    $typeBox.BackColor = $panel
    $typeBox.ForeColor = $fg
    [void]$typeBox.Items.AddRange([object[]]@('commitment', 'unanswered', 'routine_done'))
    $typeIndex = [Array]::IndexOf(@('commitment', 'unanswered', 'routine_done'), $InitialType)
    if ($typeIndex -lt 0) { $typeIndex = 0 }
    $typeBox.SelectedIndex = $typeIndex
    $form.Controls.Add($typeBox)

    $textLabel = New-Object System.Windows.Forms.Label
    $textLabel.Text = 'Note'
    $textLabel.ForeColor = $muted
    $textLabel.AutoSize = $true
    $textLabel.Location = [System.Drawing.Point]::new(12, 68)
    $form.Controls.Add($textLabel)

    $textBox = New-Object System.Windows.Forms.TextBox
    $textBox.Location = [System.Drawing.Point]::new(12, 90)
    $textBox.Size = [System.Drawing.Size]::new(376, 64)
    $textBox.Multiline = $true
    $textBox.AcceptsReturn = $true
    $textBox.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
    $textBox.BackColor = $panel
    $textBox.ForeColor = $fg
    $textBox.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
    $textBox.Text = $InitialText
    $form.Controls.Add($textBox)

    $senderLabel = New-Object System.Windows.Forms.Label
    $senderLabel.Text = 'Sender (Messenger VIP contact)'
    $senderLabel.ForeColor = $muted
    $senderLabel.AutoSize = $true
    $senderLabel.Location = [System.Drawing.Point]::new(12, 164)
    $form.Controls.Add($senderLabel)

    $senderBox = New-Object System.Windows.Forms.TextBox
    $senderBox.Location = [System.Drawing.Point]::new(12, 186)
    $senderBox.Size = [System.Drawing.Size]::new(376, 26)
    $senderBox.BackColor = $panel
    $senderBox.ForeColor = $fg
    $senderBox.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
    $senderBox.Text = $InitialSender
    $form.Controls.Add($senderBox)

    $routineLabel = New-Object System.Windows.Forms.Label
    $routineLabel.Text = 'Routine ID (e.g. ojt_daily, genshin_daily)'
    $routineLabel.ForeColor = $muted
    $routineLabel.AutoSize = $true
    $routineLabel.Location = [System.Drawing.Point]::new(12, 164)
    $form.Controls.Add($routineLabel)

    $routineBox = New-Object System.Windows.Forms.TextBox
    $routineBox.Location = [System.Drawing.Point]::new(12, 186)
    $routineBox.Size = [System.Drawing.Size]::new(376, 26)
    $routineBox.BackColor = $panel
    $routineBox.ForeColor = $fg
    $routineBox.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
    $routineBox.Text = $InitialRoutineId
    $form.Controls.Add($routineBox)

    $hintLabel = New-Object System.Windows.Forms.Label
    $hintLabel.Text = 'Ctrl+Enter saves  •  Esc cancels'
    $hintLabel.ForeColor = $muted
    $hintLabel.AutoSize = $true
    $hintLabel.Location = [System.Drawing.Point]::new(12, 232)
    $form.Controls.Add($hintLabel)

    $captureBtn = New-Object System.Windows.Forms.Button
    $captureBtn.Text = 'Capture'
    $captureBtn.Location = [System.Drawing.Point]::new(202, 252)
    $captureBtn.Size = [System.Drawing.Size]::new(90, 30)
    $captureBtn.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
    $captureBtn.BackColor = $accent
    $captureBtn.ForeColor = [System.Drawing.Color]::White
    $captureBtn.FlatAppearance.BorderSize = 0
    $form.Controls.Add($captureBtn)

    $cancelBtn = New-Object System.Windows.Forms.Button
    $cancelBtn.Text = 'Cancel'
    $cancelBtn.Location = [System.Drawing.Point]::new(298, 252)
    $cancelBtn.Size = [System.Drawing.Size]::new(90, 30)
    $cancelBtn.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
    $cancelBtn.BackColor = $panel
    $cancelBtn.ForeColor = $fg
    $cancelBtn.FlatAppearance.BorderSize = 0
    $form.Controls.Add($cancelBtn)

    $applyVisibility = {
        $selected = [string]$typeBox.SelectedItem
        $isUnanswered = ($selected -eq 'unanswered')
        $isRoutine = ($selected -eq 'routine_done')
        $senderLabel.Visible = $isUnanswered
        $senderBox.Visible = $isUnanswered
        $routineLabel.Visible = $isRoutine
        $routineBox.Visible = $isRoutine
    }.GetNewClosure()
    & $applyVisibility

    $typeBox.Add_SelectedIndexChanged({
        & $applyVisibility
    }.GetNewClosure())

    $captureBtn.Add_Click({
        $selected = [string]$typeBox.SelectedItem
        $note = $textBox.Text.Trim()
        $senderVal = $senderBox.Text.Trim()
        $routineVal = $routineBox.Text.Trim()

        if ($selected -eq 'unanswered') {
            if (-not $senderVal) {
                [void][System.Windows.Forms.MessageBox]::Show($form, 'Enter the sender/contact name.', 'Quick Capture', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning)
                $senderBox.Focus()
                return
            }
            if (-not $note) {
                [void][System.Windows.Forms.MessageBox]::Show($form, 'Enter the unanswered message text.', 'Quick Capture', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning)
                $textBox.Focus()
                return
            }
        } elseif ($selected -eq 'routine_done') {
            if (-not $routineVal) {
                [void][System.Windows.Forms.MessageBox]::Show($form, 'Enter the routine ID.', 'Quick Capture', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning)
                $routineBox.Focus()
                return
            }
        } elseif (-not $note) {
            [void][System.Windows.Forms.MessageBox]::Show($form, 'Enter a note to capture.', 'Quick Capture', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning)
            $textBox.Focus()
            return
        }

        $dialogResult.Value = @{
            Type = $selected
            Text = $note
            Sender = $senderVal
            RoutineId = $routineVal
        }
        $form.Close()
    }.GetNewClosure())

    $cancelBtn.Add_Click({ $form.Close() }.GetNewClosure())

    $form.Add_KeyDown({
        param($s, $e)
        if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Escape) {
            $e.SuppressKeyPress = $true
            $form.Close()
        } elseif ($e.Control -and $e.KeyCode -eq [System.Windows.Forms.Keys]::Enter) {
            $e.SuppressKeyPress = $true
            $captureBtn.PerformClick()
        }
    }.GetNewClosure())

    $form.Add_Shown({ $textBox.Focus() }.GetNewClosure())

    [void]$form.ShowDialog()
    $form.Dispose()

    return $dialogResult.Value
}

function Send-CapturePayload {
    param(
        [hashtable]$Payload,
        [string]$SendEndpoint,
        [string]$SendToken
    )
    $script:LastSendError = ''
    try {
        $json = $Payload | ConvertTo-Json -Compress -Depth 4
        $body = [System.Text.Encoding]::UTF8.GetBytes($json)
        $headers = @{ Authorization = "Bearer $SendToken" }
        $response = Invoke-RestMethod -Uri $SendEndpoint -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $body -TimeoutSec 8 -ErrorAction Stop
        if ($null -ne $response -and $response.ok -eq $false) {
            $script:LastSendError = 'Server rejected capture.'
            return $false
        }
        return $true
    } catch {
        $msg = $_.Exception.Message
        try {
            if ($_.Exception.Response) {
                $stream = $_.Exception.Response.GetResponseStream()
                if ($stream) {
                    $reader = New-Object System.IO.StreamReader($stream)
                    $bodyText = $reader.ReadToEnd()
                    $reader.Close()
                    if (-not [string]::IsNullOrWhiteSpace($bodyText)) {
                        $msg = "$msg $($bodyText.Trim())"
                    }
                }
            }
        } catch { }
        $script:LastSendError = $msg
        return $false
    }
}

function Read-QueueLines {
    if (-not (Test-Path -LiteralPath $queuePath)) { return @() }
    try {
        $all = [System.IO.File]::ReadAllLines($queuePath, [System.Text.Encoding]::UTF8)
        return @($all | Where-Object { $_.Trim().Length -gt 0 })
    } catch {
        return @()
    }
}

function Write-QueueLines {
    param(
        [AllowEmptyCollection()]
        [string[]]$Lines = @()
    )
    if ($null -eq $Lines -or $Lines.Count -eq 0) {
        if (Test-Path -LiteralPath $queuePath) {
            Remove-Item -LiteralPath $queuePath -Force
        }
        return
    }
    if (-not (Test-Path -LiteralPath $queueDir)) {
        New-Item -ItemType Directory -Path $queueDir -Force | Out-Null
    }
    $tmpPath = "$queuePath.tmp"
    [System.IO.File]::WriteAllLines($tmpPath, [string[]]$Lines, $utf8NoBom)
    Move-Item -LiteralPath $tmpPath -Destination $queuePath -Force
}

function Add-QueuePayload {
    param([hashtable]$Payload)
    if (-not (Test-Path -LiteralPath $queueDir)) {
        New-Item -ItemType Directory -Path $queueDir -Force | Out-Null
    }
    $line = $Payload | ConvertTo-Json -Compress -Depth 4
    [System.IO.File]::AppendAllText($queuePath, $line + [Environment]::NewLine, $utf8NoBom)
}

function Flush-CaptureQueue {
    param(
        [string]$SendEndpoint,
        [string]$SendToken
    )
    $lines = @(Read-QueueLines)
    if ($lines.Count -eq 0) {
        return @{ Flushed = 0; Remaining = 0 }
    }

    $remaining = New-Object System.Collections.Generic.List[string]
    $flushed = 0

    foreach ($line in $lines) {
        $payload = $null
        try {
            $parsed = $line | ConvertFrom-Json
            if ($null -ne $parsed -and $parsed -isnot [System.Array]) {
                $candidate = @{}
                foreach ($prop in $parsed.PSObject.Properties) {
                    $candidate[$prop.Name] = $prop.Value
                }
                if ($candidate.ContainsKey('type')) { $payload = $candidate }
            }
        } catch {
            $payload = $null
        }

        if ($null -eq $payload) {
            Write-Warning 'Dropping unreadable line from capture queue.'
            continue
        }

        if (Send-CapturePayload -Payload $payload -SendEndpoint $SendEndpoint -SendToken $SendToken) {
            $flushed++
        } else {
            $remaining.Add($line)
        }
    }

    Write-QueueLines -Lines $remaining.ToArray()
    return @{ Flushed = $flushed; Remaining = $remaining.Count }
}

if ($FlushOnly) {
    $flushResult = Flush-CaptureQueue -SendEndpoint $Endpoint -SendToken $Token
    Write-Host "Capture queue flushed: $($flushResult.Flushed) sent, $($flushResult.Remaining) remaining."
    if ($flushResult.Remaining -gt 0) { exit 1 }
    exit 0
}

# Flush any previously queued items before sending the new capture.
$before = Flush-CaptureQueue -SendEndpoint $Endpoint -SendToken $Token
if ($before.Flushed -gt 0) {
    Write-Host "Flushed $($before.Flushed) queued capture(s)."
}

$capture = $null
if (-not [string]::IsNullOrWhiteSpace($Text)) {
    $capture = @{
        Type = $Type
        Text = $Text
        Sender = $Sender
        RoutineId = $RoutineId
    }
} else {
    $capture = Show-CaptureDialog -InitialType $Type -InitialText '' -InitialSender ([string]$Sender) -InitialRoutineId ([string]$RoutineId)
    if ($null -eq $capture) {
        exit 0
    }
}

$payloadType = [string]$capture.Type
if ([string]::IsNullOrWhiteSpace($payloadType)) { $payloadType = $Type }

$textVal = Limit-Field ([string]$capture.Text) 500
$senderVal = Limit-Field ([string]$capture.Sender) 120
$routineVal = Limit-Field ([string]$capture.RoutineId) 80
$appVal = Limit-Field $App 60

$payload = @{ type = $payloadType }
switch ($payloadType) {
    'commitment' {
        if (-not $textVal) {
            Write-Error 'A note (-Text) is required for type commitment.'
            exit 1
        }
        $payload.text = $textVal
    }
    'unanswered' {
        if (-not $senderVal) {
            Write-Error 'A sender (-Sender) is required for type unanswered.'
            exit 1
        }
        if (-not $textVal) {
            Write-Error 'Message text (-Text) is required for type unanswered.'
            exit 1
        }
        $payload.sender = $senderVal
        $payload.text = $textVal
    }
    'routine_done' {
        if (-not $routineVal) {
            Write-Error 'A routine ID (-RoutineId) is required for type routine_done.'
            exit 1
        }
        $payload.routineId = $routineVal
        if ($textVal) { $payload.text = $textVal }
    }
    default {
        Write-Error "Unsupported capture type: $payloadType"
        exit 1
    }
}
if ($appVal) { $payload.app = $appVal }

$sent = Send-CapturePayload -Payload $payload -SendEndpoint $Endpoint -SendToken $Token
if ($sent) {
    Write-Host "Captured [$payloadType]."
} else {
    Add-QueuePayload -Payload $payload
    Write-Warning "Capture endpoint unavailable ($($script:LastSendError)). Saved to data\capture-queue.jsonl."
}

# Flush again after the new capture (also retries the just-queued item if online).
$after = Flush-CaptureQueue -SendEndpoint $Endpoint -SendToken $Token
if ($after.Flushed -gt 0) {
    Write-Host "Flushed $($after.Flushed) queued capture(s)."
}

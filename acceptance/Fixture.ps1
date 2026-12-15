# Disposable, low-risk Windows Forms acceptance fixture for DSHdive M0/M1 verification.
# Displays only a counter label and two local buttons; records an independent NDJSON log.
[CmdletBinding()]
param(
  [ValidatePattern('^[a-zA-Z0-9-]{1,32}$')][string]$Instance = 'A',
  [string]$ReportDirectory = (Join-Path $env:TEMP 'DSHdive-acceptance'),
  [int]$AutoCloseMs = 0
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
  throw 'The fixture requires Windows.'
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class FixtureWin32 {
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();
}
"@
[void][FixtureWin32]::SetProcessDPIAware()
[void][System.IO.Directory]::CreateDirectory($ReportDirectory)

$runId = [Guid]::NewGuid().ToString('D')
$script:sequence = 0
$script:count = 0
$file = Join-Path $ReportDirectory ('fixture-' + $Instance + '-' + $runId + '.ndjson')
$clock = [System.Diagnostics.Stopwatch]::StartNew()

function Record-Event([string]$EventName) {
  $script:sequence += 1
  $row = [ordered]@{
    fixture = 'DSHdive M1 authorized test fixture'
    runId = $runId
    instance = $Instance
    pid = $PID
    sequence = $script:sequence
    elapsedMs = $clock.ElapsedMilliseconds
    event = $EventName
    count = $script:count
  }
  [IO.File]::AppendAllText($file, (($row | ConvertTo-Json -Compress) + [Environment]::NewLine))
}

$form = New-Object System.Windows.Forms.Form
$form.Text = "DSHdive M1 Fixture - $Instance"
$form.AccessibleName = "DSHdive M1 Fixture $Instance"
$form.ClientSize = New-Object Drawing.Size(440, 200)
$form.StartPosition = 'Manual'
$form.Location = New-Object Drawing.Point(120, 120)
$form.TopMost = $false
$form.ShowInTaskbar = $true

$label = New-Object System.Windows.Forms.Label
$label.AutoSize = $true
$label.Location = New-Object Drawing.Point(24, 24)
$label.Font = New-Object Drawing.Font('Segoe UI', 12)
$label.AccessibleName = 'Count: 0'
$label.Text = 'Count: 0'

$button = New-Object System.Windows.Forms.Button
$button.Text = 'Increment fixture counter'
$button.AccessibleName = 'Increment fixture counter'
$button.Size = New-Object Drawing.Size(260, 42)
$button.Location = New-Object Drawing.Point(24, 66)
$button.Add_Click({
  $script:count++
  $label.Text = "Count: $script:count"
  $label.AccessibleName = "Count: $script:count"
  Record-Event 'increment'
})

$marker = New-Object System.Windows.Forms.Button
$marker.Text = 'Record manual checkpoint'
$marker.AccessibleName = 'Record manual checkpoint'
$marker.Size = New-Object Drawing.Size(260, 38)
$marker.Location = New-Object Drawing.Point(24, 122)
$marker.Add_Click({ Record-Event 'manual-checkpoint' })

$form.Controls.AddRange(@($label, $button, $marker))

$timer = $null
if ($AutoCloseMs -gt 0) {
  $timer = New-Object System.Windows.Forms.Timer
  $timer.Interval = $AutoCloseMs
  $timer.Add_Tick({ $timer.Stop(); $form.Close() })
  $timer.Start()
}

$form.Add_Shown({
  [void][FixtureWin32]::ShowWindow($form.Handle, 1)
  $form.BringToFront()
  $form.Refresh()
  [System.Windows.Forms.Application]::DoEvents()
  Record-Event 'shown'
  $ready = [ordered]@{ event = 'ready'; pid = $PID; title = $form.Text; logFile = $file }
  [Console]::Out.WriteLine(($ready | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
})
$form.Add_FormClosed({
  if ($timer) { $timer.Stop(); $timer.Dispose() }
  Record-Event 'closed'
})

[System.Windows.Forms.Application]::Run($form)
$form.Dispose()
[Console]::Out.WriteLine(([ordered]@{ event = 'done'; logFile = $file; count = $script:count } | ConvertTo-Json -Compress))
[Console]::Out.Flush()

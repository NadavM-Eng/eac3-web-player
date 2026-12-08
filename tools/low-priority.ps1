# Keeps this repository's work from slowing a machine someone is using: every 20 s it lowers to BelowNormal the
# node, ffmpeg and ffprobe processes started from this repository, and headless browsers (test browsers; a person's
# own browser windows are never headless and are left alone). Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/low-priority.ps1 [-Hours 4]
param([double]$Hours = 4)

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$until = (Get-Date).AddHours($Hours)
Write-Output "low-priority: watching until $($until.ToString('HH:mm')) for processes of this repository and headless browsers"

while ((Get-Date) -lt $until) {
  $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $cl = $_.CommandLine
    if (-not $cl) { return $false }
    $n = $_.Name.ToLower()
    (($n -in @('node.exe', 'ffmpeg.exe', 'ffprobe.exe')) -and $cl.Contains($root)) -or
    (($n -in @('msedge.exe', 'chrome.exe', 'chrome-headless-shell.exe', 'headless_shell.exe', 'firefox.exe')) -and ($cl -match '--headless|-headless'))
  }
  foreach ($p in $procs) {
    try {
      $proc = Get-Process -Id $p.ProcessId -ErrorAction Stop
      if ($proc.PriorityClass -ne 'BelowNormal' -and $proc.PriorityClass -ne 'Idle') { $proc.PriorityClass = 'BelowNormal' }
    } catch { }
  }
  Start-Sleep -Seconds 20
}

# HopPods Care — Universal Windows System Tray Notifier for Bluetooth Earbuds & Headphones
# Displays a live Wine & Porcelain battery % badge icon in the taskbar notification area,
# sends native low/critical/full/connection balloon alerts, and syncs readings to the local dashboard.

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'SilentlyContinue'

$ScriptDir   = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir     = Split-Path -Parent $ScriptDir
$ReaderPath  = Join-Path $RootDir 'scripts\read-hoppods.ps1'
$InstallPath = Join-Path $RootDir 'scripts\Install-Startup.ps1'
$RemovePath  = Join-Path $RootDir 'scripts\Uninstall-Startup.ps1'
$DataFile    = Join-Path $RootDir 'data\hoppods-telemetry.json'
$DashboardUrl = 'http://127.0.0.1:4173'
$StartupLink = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\HopPods Care Tray.lnk'

# Prevent duplicate tray instances
$mutexCreated = $false
$mutex = New-Object System.Threading.Mutex($true, 'Global\HopPodsCareTrayMutex', [ref]$mutexCreated)
if (-not $mutexCreated) {
  exit 0
}

# Register Win32 icon cleanup once
if (-not ([System.Management.Automation.PSTypeName]'HopPodsTray.NativeMethods').Type) {
  Add-Type -Name NativeMethods -Namespace HopPodsTray -MemberDefinition @'
    [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError=true)]
    public static extern bool DestroyIcon(System.IntPtr hIcon);
'@ -ErrorAction SilentlyContinue
}

function Add-PnpCleanupIcon([System.IntPtr]$hIcon) {
  if ($hIcon -ne [System.IntPtr]::Zero) {
    [HopPodsTray.NativeMethods]::DestroyIcon($hIcon) | Out-Null
  }
}

$script:LastIconHandle = [System.IntPtr]::Zero
$script:PrevConnected = $null
$script:PrevBattery = $null
$script:LowNotified = $false
$script:CritNotified = $false
$script:FullNotified = $false

function Get-Settings {
  $defaults = @{
    pollIntervalSeconds = 30
    lowBatteryThreshold = 20
    criticalBatteryThreshold = 10
    notifyFullCharge = $true
    notifyConnection = $true
  }
  if (Test-Path $DataFile) {
    try {
      $json = Get-Content $DataFile -Raw | ConvertFrom-Json
      if ($json.settings) {
        if ($json.settings.pollIntervalSeconds) { $defaults.pollIntervalSeconds = [int]$json.settings.pollIntervalSeconds }
        if ($json.settings.lowBatteryThreshold) { $defaults.lowBatteryThreshold = [int]$json.settings.lowBatteryThreshold }
        if ($json.settings.criticalBatteryThreshold) { $defaults.criticalBatteryThreshold = [int]$json.settings.criticalBatteryThreshold }
        if ($null -ne $json.settings.notifyFullCharge) { $defaults.notifyFullCharge = [bool]$json.settings.notifyFullCharge }
        if ($null -ne $json.settings.notifyConnection) { $defaults.notifyConnection = [bool]$json.settings.notifyConnection }
      }
    } catch {}
  }
  return $defaults
}

function New-BatteryIcon([Nullable[int]]$percent, [bool]$connected) {
  $size = 32
  $bmp = New-Object System.Drawing.Bitmap($size, $size)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear([System.Drawing.Color]::Transparent)

  if (-not $connected -or $null -eq $percent) {
    $bgColor = [System.Drawing.Color]::FromArgb(130, 120, 124)
    $label = '--'
  } elseif ($percent -le 15) {
    $bgColor = [System.Drawing.Color]::FromArgb(166, 38, 57)
    $label = "$percent"
  } elseif ($percent -le 30) {
    $bgColor = [System.Drawing.Color]::FromArgb(181, 103, 24)
    $label = "$percent"
  } else {
    # Refined Obsidian Graphite accent
    $bgColor = [System.Drawing.Color]::FromArgb(24, 24, 27)
    $label = if ($percent -eq 100) { 'F' } else { "$percent" }
  }

  $brush = New-Object System.Drawing.SolidBrush($bgColor)
  $g.FillEllipse($brush, 1, 1, 30, 30)

  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(247, 243, 239), 2)
  $g.DrawEllipse($pen, 1.5, 1.5, 29, 29)

  $fontSize = if ($label.Length -ge 2) { 11 } else { 13 }
  $font = New-Object System.Drawing.Font('Segoe UI', $fontSize, [System.Drawing.FontStyle]::Bold)
  $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(252, 247, 244))
  $fmt = New-Object System.Drawing.StringFormat
  $fmt.Alignment = [System.Drawing.StringAlignment]::Center
  $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
  $rect = New-Object System.Drawing.RectangleF(0, 1, 32, 31)
  $g.DrawString($label, $font, $textBrush, $rect, $fmt)

  $hIcon = $bmp.GetHicon()
  $icon = [System.Drawing.Icon]::FromHandle($hIcon)

  $fmt.Dispose()
  $textBrush.Dispose()
  $font.Dispose()
  $pen.Dispose()
  $brush.Dispose()
  $g.Dispose()
  $bmp.Dispose()

  return @{ Icon = $icon; Handle = $hIcon }
}

function Start-DashboardServer {
  try {
    $null = Invoke-RestMethod -Uri "$DashboardUrl/api/health" -TimeoutSec 2 -ErrorAction Stop
    return $true
  } catch {
    $node = Get-Command node -ErrorAction SilentlyContinue
    if ($node) {
      $psi = New-Object System.Diagnostics.ProcessStartInfo
      $psi.FileName = $node.Source
      $psi.Arguments = "`"$(Join-Path $RootDir 'server.mjs')`""
      $psi.WorkingDirectory = $RootDir
      $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
      $psi.CreateNoWindow = $true
      $psi.UseShellExecute = $false
      [System.Diagnostics.Process]::Start($psi) | Out-Null
      Start-Sleep -Milliseconds 1200
      return $true
    }
    return $false
  }
}

function Open-Dashboard {
  $ok = Start-DashboardServer
  if ($ok) {
    Start-Process $DashboardUrl
  } else {
    $notifyIcon.ShowBalloonTip(4000, 'HopPods Care', 'Node.js was not found. Please install Node.js to open the dashboard.', [System.Windows.Forms.ToolTipIcon]::Warning)
  }
}

function Push-ReadingToServer([string]$rawJson) {
  try {
    $null = Invoke-RestMethod -Uri "$DashboardUrl/api/reading" -Method Post -ContentType 'application/json' -Body $rawJson -TimeoutSec 2 -ErrorAction Stop
  } catch {
    # Dashboard server isn't running — no problem; tray still monitors & alerts
  }
}

function Update-Telemetry([bool]$manual = $false) {
  $settings = Get-Settings
  try {
    $raw = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ReaderPath
    if ([string]::IsNullOrWhiteSpace($raw)) { return }
    $data = $raw | ConvertFrom-Json

    $connected = [bool]$data.connected
    $batt = if ($null -ne $data.batteryPercent) { [int]$data.batteryPercent } else { $null }
    $devName = if ($data.deviceName -and $data.deviceName -ne 'No Bluetooth Audio Device') { "$($data.deviceName)" } else { 'Bluetooth Audio' }

    $iconData = New-BatteryIcon -percent $batt -connected $connected
    $oldHandle = $script:LastIconHandle
    $notifyIcon.Icon = $iconData.Icon
    $script:LastIconHandle = $iconData.Handle
    if ($oldHandle -ne [System.IntPtr]::Zero) {
      Add-PnpCleanupIcon $oldHandle
    }

    $timeStr = (Get-Date).ToString('HH:mm')
    if ($connected -and $null -ne $batt) {
      $statusItem.Text = "$devName · $batt% (Connected)"
      $tip = "${devName}: $batt% · Updated $timeStr"
    } elseif ($null -ne $batt) {
      $statusItem.Text = "$devName · $batt% (Disconnected)"
      $tip = "${devName}: Disconnected (last $batt%)"
    } else {
      $statusItem.Text = "$devName · Disconnected"
      $tip = "${devName}: Not connected"
    }
    $notifyIcon.Text = if ($tip.Length -gt 63) { $tip.Substring(0, 63) } else { $tip }

    # Push live telemetry to dashboard server if running
    Push-ReadingToServer $raw

    # Connection change alerts
    if ($null -ne $script:PrevConnected -and $script:PrevConnected -ne $connected -and $settings.notifyConnection) {
      if ($connected) {
        $msg = if ($null -ne $batt) { "Connected · Battery at $batt%" } else { "Connected" }
        $notifyIcon.ShowBalloonTip(3500, $devName, $msg, [System.Windows.Forms.ToolTipIcon]::Info)
      } else {
        $notifyIcon.ShowBalloonTip(3000, $devName, 'Disconnected from Windows Bluetooth.', [System.Windows.Forms.ToolTipIcon]::Info)
      }
    }

    # Battery threshold alerts (once per discharge/charge cycle)
    if ($connected -and $null -ne $batt) {
      if ($batt -le $settings.criticalBatteryThreshold -and -not $script:CritNotified) {
        $notifyIcon.ShowBalloonTip(6000, 'Critical Battery', "Only $batt% left on $devName. Please charge soon.", [System.Windows.Forms.ToolTipIcon]::Warning)
        $script:CritNotified = $true
        $script:LowNotified = $true
      } elseif ($batt -le $settings.lowBatteryThreshold -and -not $script:LowNotified) {
        $notifyIcon.ShowBalloonTip(5000, 'Low Battery', "$batt% remaining on $devName.", [System.Windows.Forms.ToolTipIcon]::Info)
        $script:LowNotified = $true
      }

      if ($batt -gt ($settings.lowBatteryThreshold + 5)) {
        $script:LowNotified = $false
        $script:CritNotified = $false
      }

      if ($settings.notifyFullCharge -and $batt -eq 100 -and $null -ne $script:PrevBattery -and $script:PrevBattery -lt 100 -and -not $script:FullNotified) {
        $notifyIcon.ShowBalloonTip(4000, 'Fully Charged', "$devName reached 100% battery.", [System.Windows.Forms.ToolTipIcon]::Info)
        $script:FullNotified = $true
      } elseif ($batt -lt 98) {
        $script:FullNotified = $false
      }
    }

    if ($manual) {
      $msg = if ($connected -and $null -ne $batt) { "Current battery: $batt% (Connected)" } elseif ($null -ne $batt) { "Disconnected · Last known: $batt%" } else { "No Bluetooth audio device connected." }
      $notifyIcon.ShowBalloonTip(3500, $devName, $msg, [System.Windows.Forms.ToolTipIcon]::Info)
    }

    $script:PrevConnected = $connected
    $script:PrevBattery = $batt

    if ($null -ne $timer) {
      $newInterval = [Math]::Max(15, [int]$settings.pollIntervalSeconds) * 1000
      if ($timer.Interval -ne $newInterval) {
        $timer.Interval = $newInterval
      }
    }
  } catch {
    $notifyIcon.Text = 'HopPods Care: Telemetry error'
  }
}

# Build Context Menu
$menu = New-Object System.Windows.Forms.ContextMenuStrip

$statusItem = New-Object System.Windows.Forms.ToolStripMenuItem('Bluetooth Audio · Checking…')
$statusItem.Enabled = $false
[void]$menu.Items.Add($statusItem)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$openItem = New-Object System.Windows.Forms.ToolStripMenuItem('Open Dashboard')
$openItem.Add_Click({ Open-Dashboard })
[void]$menu.Items.Add($openItem)

$checkItem = New-Object System.Windows.Forms.ToolStripMenuItem('Check Battery Now')
$checkItem.Add_Click({ Update-Telemetry -manual $true })
[void]$menu.Items.Add($checkItem)

$startupItem = New-Object System.Windows.Forms.ToolStripMenuItem('Start with Windows')
$startupItem.Checked = (Test-Path $StartupLink)
$startupItem.Add_Click({
  if (Test-Path $StartupLink) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $RemovePath
    $startupItem.Checked = $false
    $notifyIcon.ShowBalloonTip(3000, 'HopPods Care', 'Removed from Windows startup.', [System.Windows.Forms.ToolTipIcon]::Info)
  } else {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $InstallPath
    $startupItem.Checked = $true
    $notifyIcon.ShowBalloonTip(3000, 'HopPods Care', 'Enabled: HopPods Care Tray will start with Windows.', [System.Windows.Forms.ToolTipIcon]::Info)
  }
})
[void]$menu.Items.Add($startupItem)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem('Exit Tray Monitor')
$exitItem.Add_Click({
  $timer.Stop()
  $notifyIcon.Visible = $false
  $notifyIcon.Dispose()
  if ($script:LastIconHandle -ne [System.IntPtr]::Zero) { Add-PnpCleanupIcon $script:LastIconHandle }
  $mutex.ReleaseMutex()
  $mutex.Dispose()
  [System.Windows.Forms.Application]::Exit()
})
[void]$menu.Items.Add($exitItem)

# Create Tray Icon
$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$initIcon = New-BatteryIcon -percent $null -connected $false
$notifyIcon.Icon = $initIcon.Icon
$script:LastIconHandle = $initIcon.Handle
$notifyIcon.Text = 'HopPods Care · Starting…'
$notifyIcon.ContextMenuStrip = $menu
$notifyIcon.Visible = $true

$notifyIcon.Add_DoubleClick({ Open-Dashboard })

# Initial poll + periodic timer
Update-Telemetry -manual $false

$settingsNow = Get-Settings
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = [Math]::Max(15, [int]$settingsNow.pollIntervalSeconds) * 1000
$timer.Add_Tick({ Update-Telemetry -manual $false })
$timer.Start()

[System.Windows.Forms.Application]::Run()

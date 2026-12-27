# HopPods Care Telemetry Reader (Windows PnP) — Open-Source Auto-Detect Edition
# Auto-detects any connected Windows Bluetooth headset/earbuds exposing HFP battery telemetry.
param(
  [string]$TargetName = '',
  [string]$TargetMac = ''
)

$ErrorActionPreference = 'SilentlyContinue'

$KEY_BATTERY    = '{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2'
$KEY_BATT_TIME  = '{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 7'
$KEY_CONNECTED  = '{83DA6326-97A6-4088-9453-A1923F573B29} 15'

function Format-Mac([string]$raw) {
  if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
  $clean = ($raw -replace '[^0-9A-Fa-f]', '').ToUpper()
  if ($clean.Length -eq 12) {
    return ($clean -split '(..)' | Where-Object { $_ }) -join ':'
  }
  return $raw
}

function Convert-ToIso([object]$val) {
  if ($null -eq $val) { return $null }
  try {
    if ($val -is [DateTime]) { return $val.ToUniversalTime().ToString('o') }
    return ([DateTime]$val).ToUniversalTime().ToString('o')
  } catch {
    return "$val"
  }
}

function Get-PropMap([string]$instanceId) {
  $map = @{}
  foreach ($p in (Get-PnpDeviceProperty -InstanceId $instanceId)) {
    $map[$p.KeyName] = $p.Data
  }
  return $map
}

# Query device classes once
$allBt = @(Get-PnpDevice -Class Bluetooth)
$allSys = @(Get-PnpDevice -Class System)
$allAudio = @(Get-PnpDevice -Class AudioEndpoint)

# Auto-detect target device if none explicitly supplied
if ([string]::IsNullOrWhiteSpace($TargetName) -and [string]::IsNullOrWhiteSpace($TargetMac)) {
  # Prefer a connected Bluetooth headset/earbuds node with Hands-Free AG battery
  $hfpCandidates = @($allSys | Where-Object { $_.FriendlyName -like '*Hands-Free AG*' -or $_.InstanceId -like '*0000111E*' })
  foreach ($cand in $hfpCandidates) {
    $baseName = ($cand.FriendlyName -replace '\s*Hands-Free AG\s*$', '').Trim()
    $pm = Get-PropMap $cand.InstanceId
    $mac = $pm['DEVPKEY_Bluetooth_DeviceAddress']
    $hasBatt = ($null -ne $pm[$KEY_BATTERY] -and "$($pm[$KEY_BATTERY])" -ne '')
    if ($hasBatt -and $baseName) {
      $TargetName = $baseName
      if ($mac) { $TargetMac = "$mac" }
      break
    }
  }
  # Fallback: pick first paired Bluetooth audio device base node
  if ([string]::IsNullOrWhiteSpace($TargetName)) {
    $btBase = $allBt | Where-Object { $_.InstanceId -match 'BTHENUM\\DEV_' } | Select-Object -First 1
    if ($btBase) {
      $TargetName = "$($btBase.FriendlyName)"
      $pm = Get-PropMap $btBase.InstanceId
      if ($pm['DEVPKEY_Bluetooth_DeviceAddress']) { $TargetMac = "$($pm['DEVPKEY_Bluetooth_DeviceAddress'])" }
    }
  }
}

if ([string]::IsNullOrWhiteSpace($TargetName)) {
  $TargetName = 'Bluetooth Earbuds'
}

$btDevices = @($allBt | Where-Object {
  ($TargetName -and $_.FriendlyName -like "*$TargetName*") -or
  ($TargetMac -and $_.InstanceId -like "*$TargetMac*")
})
$sysDevices = @($allSys | Where-Object {
  ($TargetName -and $_.FriendlyName -like "*$TargetName*") -or
  ($TargetMac -and $_.InstanceId -like "*$TargetMac*")
})
$audioDevices = @($allAudio | Where-Object {
  $TargetName -and $_.FriendlyName -like "*$TargetName*"
})

$paired = ($btDevices.Count -gt 0 -or $sysDevices.Count -gt 0)
$connected = $false
$batteryPct = $null
$batteryUpdatedAt = $null
$lastArrivalAt = $null
$containerId = $null
$macAddress = if ($TargetMac) { Format-Mac $TargetMac } else { $null }
$driverVersion = $null
$classOfDevice = $null
$hfpAgVersion = $null
$hfpAgPresent = $false

$profiles = [ordered]@{
  bluetoothBase = [ordered]@{ present = $false; connected = $false; status = 'Missing' }
  handsFreeAg   = [ordered]@{ present = $false; connected = $false; status = 'Missing' }
  a2dpStereo    = [ordered]@{ present = $false; connected = $false; status = 'Missing'; name = $null }
  hfpOutput     = [ordered]@{ present = $false; connected = $false; status = 'Missing'; name = $null }
  hfpMic        = [ordered]@{ present = $false; connected = $false; status = 'Missing'; name = $null }
  avrcp         = [ordered]@{ present = $false; connected = $false; count = 0 }
}

foreach ($d in $btDevices) {
  $id = $d.InstanceId
  $pm = Get-PropMap $id
  $isConn = [bool]$pm[$KEY_CONNECTED]

  if ($id -match 'BTHENUM\\DEV_') {
    $profiles.bluetoothBase.present = $true
    $profiles.bluetoothBase.status = "$($d.Status)"
    $profiles.bluetoothBase.connected = $isConn
    if ($isConn) { $connected = $true }

    if ($pm['DEVPKEY_Bluetooth_DeviceAddress']) { $macAddress = Format-Mac "$($pm['DEVPKEY_Bluetooth_DeviceAddress'])" }
    if ($pm['DEVPKEY_Device_ContainerId']) { $containerId = "$($pm['DEVPKEY_Device_ContainerId'])" }
    if ($pm['DEVPKEY_Device_LastArrivalDate']) { $lastArrivalAt = Convert-ToIso $pm['DEVPKEY_Device_LastArrivalDate'] }
    if ($pm['DEVPKEY_Device_DriverVersion']) { $driverVersion = "$($pm['DEVPKEY_Device_DriverVersion'])" }

    $pCod = $pm['DEVPKEY_Bluetooth_ClassOfDevice']
    if ($null -ne $pCod) {
      $rawCod = [int64]$pCod
      $classOfDevice = [ordered]@{
        raw   = $rawCod
        hex   = ('0x{0:X6}' -f $rawCod)
        label = if (($rawCod -band 0x001F00) -eq 0x000400) { 'Audio / Wearable Headset' } else { 'Bluetooth Audio Device' }
      }
    }

    if ($null -eq $batteryPct -and $null -ne $pm[$KEY_BATTERY] -and "$($pm[$KEY_BATTERY])" -ne '') {
      $batteryPct = [int]$pm[$KEY_BATTERY]
      if ($pm[$KEY_BATT_TIME]) { $batteryUpdatedAt = Convert-ToIso $pm[$KEY_BATT_TIME] }
    }
  } elseif ($d.FriendlyName -like '*Avrcp*') {
    $profiles.avrcp.present = $true
    $profiles.avrcp.count++
    if ($isConn) { $profiles.avrcp.connected = $true }
  }
}

foreach ($d in $sysDevices) {
  $id = $d.InstanceId
  if ($d.FriendlyName -like '*Hands-Free AG*' -or $id -like '*0000111E*') {
    $pm = Get-PropMap $id
    $profiles.handsFreeAg.present = $true
    $profiles.handsFreeAg.status = "$($d.Status)"
    $profiles.handsFreeAg.connected = [bool]$pm[$KEY_CONNECTED]
    $hfpAgPresent = $true

    if ($null -ne $pm[$KEY_BATTERY] -and "$($pm[$KEY_BATTERY])" -ne '') {
      $batteryPct = [int]$pm[$KEY_BATTERY]
    }
    if ($pm[$KEY_BATT_TIME]) {
      $batteryUpdatedAt = Convert-ToIso $pm[$KEY_BATT_TIME]
    }
    if ($pm['DEVPKEY_Device_DriverVersion']) {
      $hfpAgVersion = "$($pm['DEVPKEY_Device_DriverVersion'])"
    }
    if (-not $containerId -and $pm['DEVPKEY_Device_ContainerId']) {
      $containerId = "$($pm['DEVPKEY_Device_ContainerId'])"
    }
  }
}

foreach ($d in $audioDevices) {
  $id = $d.InstanceId
  $name = "$($d.FriendlyName)"
  $pm = Get-PropMap $id
  $isConn = [bool]$pm[$KEY_CONNECTED]

  if ($name -like 'Headphones*') {
    $profiles.a2dpStereo.present = $true
    $profiles.a2dpStereo.connected = $isConn
    $profiles.a2dpStereo.status = "$($d.Status)"
    $profiles.a2dpStereo.name = $name
    if ($isConn) { $connected = $true }
  } elseif ($id -like '*0.0.1.00000000*' -or ($name -like 'Headset*' -and $name -notlike '*Hands-Free*')) {
    $profiles.hfpMic.present = $true
    $profiles.hfpMic.connected = $isConn
    $profiles.hfpMic.status = "$($d.Status)"
    $profiles.hfpMic.name = $name
  } elseif ($name -like 'Headset*Hands-Free*') {
    $profiles.hfpOutput.present = $true
    $profiles.hfpOutput.connected = $isConn
    $profiles.hfpOutput.status = "$($d.Status)"
    $profiles.hfpOutput.name = $name
  }
}

$btAdapter = $allBt | Where-Object { $_.FriendlyName -like '*Adapter*' -or $_.FriendlyName -like '*Radio*' } | Select-Object -First 1
$adapterInfo = if ($btAdapter) { [ordered]@{ name = "$($btAdapter.FriendlyName)"; status = "$($btAdapter.Status)" } } else { $null }

$result = [ordered]@{
  deviceName       = $TargetName
  paired           = $paired
  connected        = $connected
  batteryPercent   = $batteryPct
  batteryUpdatedAt = $batteryUpdatedAt
  lastArrivalAt    = $lastArrivalAt
  macAddress       = $macAddress
  containerId      = $containerId
  classOfDevice    = $classOfDevice
  driverVersion    = $driverVersion
  hfpAgVersion     = $hfpAgVersion
  hfpAgPresent     = $hfpAgPresent
  adapter          = $adapterInfo
  profiles         = $profiles
  polledAt         = (Get-Date).ToUniversalTime().ToString('o')
  source           = 'windows-pnp-hfp'
  limitations      = @(
    'Windows exposes one combined battery percentage via Bluetooth HFP (individual L/R/Case levels are not broadcast).',
    'Hardware cycle count, voltage, and raw mAh capacity are not exposed over standard Bluetooth profiles.'
  )
}

$result | ConvertTo-Json -Depth 6 -Compress

# HopPods Care — Universal Windows Bluetooth Audio Telemetry Reader
# Auto-detects ALL paired Bluetooth earbuds, AirPods, headphones, and headsets
# (Classic HFP Hands-Free AG, base Bluetooth node, and Bluetooth LE battery key).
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

function Clean-Mac([string]$raw) {
  if ([string]::IsNullOrWhiteSpace($raw)) { return '' }
  return ($raw -replace '[^0-9A-Fa-f]', '').ToUpper()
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

function Normalize-DeviceName([string]$name) {
  if ([string]::IsNullOrWhiteSpace($name)) { return '' }
  $n = $name -replace '\s*Hands-Free AG\s*$', ''
  $n = $n -replace '\s*Hands-Free\s*$', ''
  $n = $n -replace '\s*Avrcp Transport\s*$', ''
  $n = $n -replace '^Headphones\s*\((.+)\)$', '$1'
  $n = $n -replace '^Headset\s*\((.+)\)$', '$1'
  return $n.Trim()
}

# Query device classes once
$allBt = @(Get-PnpDevice -Class Bluetooth)
$allSys = @(Get-PnpDevice -Class System)
$allAudio = @(Get-PnpDevice -Class AudioEndpoint)

# Discover all Bluetooth audio devices across Hands-Free AG, base Bluetooth, and BLE
$catalog = @{}

function Upsert-Candidate([string]$name, [string]$macRaw, [bool]$isConn, $battVal, [string]$source) {
  $cleanName = Normalize-DeviceName $name
  if ([string]::IsNullOrWhiteSpace($cleanName)) { return }
  # Ignore internal Windows radio/enumerator entries
  if ($cleanName -match 'Enumerator|Adapter|Radio|RFCOMM|Protocol TDI|Device Identification|Service') { return }

  $macClean = Clean-Mac $macRaw
  $key = if ($macClean) { $macClean } else { $cleanName.ToLower() }

  if (-not $catalog.ContainsKey($key)) {
    $catalog[$key] = [ordered]@{
      name           = $cleanName
      macAddress     = if ($macClean) { Format-Mac $macClean } else { $null }
      macClean       = $macClean
      connected      = $isConn
      batteryPercent = if ($null -ne $battVal -and "$battVal" -ne '') { [int]$battVal } else { $null }
      source         = $source
    }
  } else {
    $entry = $catalog[$key]
    if ($isConn) { $entry.connected = $true }
    if ($null -eq $entry.batteryPercent -and $null -ne $battVal -and "$battVal" -ne '') {
      $entry.batteryPercent = [int]$battVal
      $entry.source = $source
    }
    if (-not $entry.macAddress -and $macClean) {
      $entry.macAddress = Format-Mac $macClean
      $entry.macClean = $macClean
    }
  }
}

# Scan Bluetooth base & BLE nodes
foreach ($d in $allBt) {
  if ($d.InstanceId -match 'BTHENUM\\DEV_' -or $d.InstanceId -match 'BTHLE\\DEV_') {
    $pm = Get-PropMap $d.InstanceId
    $mac = "$($pm['DEVPKEY_Bluetooth_DeviceAddress'])"
    $isConn = [bool]$pm[$KEY_CONNECTED]
    $batt = $pm[$KEY_BATTERY]
    $src = if ($d.InstanceId -match 'BTHLE') { 'windows-pnp-ble' } else { 'windows-pnp-bt' }
    Upsert-Candidate "$($d.FriendlyName)" $mac $isConn $batt $src
  }
}

# Scan Hands-Free AG System nodes (primary battery provider for Classic BT headsets/earbuds)
foreach ($d in $allSys) {
  if ($d.FriendlyName -like '*Hands-Free AG*' -or $d.InstanceId -like '*0000111E*') {
    $pm = Get-PropMap $d.InstanceId
    $mac = "$($pm['DEVPKEY_Bluetooth_DeviceAddress'])"
    $isConn = [bool]$pm[$KEY_CONNECTED]
    $batt = $pm[$KEY_BATTERY]
    Upsert-Candidate "$($d.FriendlyName)" $mac $isConn $batt 'windows-pnp-hfp'
  }
}

# Also mark connected state from AudioEndpoint nodes matching catalog names
foreach ($a in $allAudio) {
  $pm = Get-PropMap $a.InstanceId
  if ([bool]$pm[$KEY_CONNECTED]) {
    $aname = Normalize-DeviceName "$($a.FriendlyName)"
    foreach ($k in $catalog.Keys) {
      if ($aname -like "*$($catalog[$k].name)*" -or $catalog[$k].name -like "*$aname*") {
        $catalog[$k].connected = $true
      }
    }
  }
}

# Build sorted list: connected+battery first, then connected, then battery, then name
$availableDevices = @($catalog.Values | Sort-Object -Property @(
  @{ Expression = { if ($_.connected -and $null -ne $_.batteryPercent) { 0 } elseif ($_.connected) { 1 } elseif ($null -ne $_.batteryPercent) { 2 } else { 3 } } },
  @{ Expression = { $_.name } }
) | ForEach-Object {
  [ordered]@{
    name           = $_.name
    macAddress     = $_.macAddress
    connected      = [bool]$_.connected
    batteryPercent = $_.batteryPercent
    source         = $_.source
  }
})

# Select target device
$targetMacClean = Clean-Mac $TargetMac
$selected = $null

if ($targetMacClean -or -not [string]::IsNullOrWhiteSpace($TargetName)) {
  foreach ($dev in $availableDevices) {
    if ($targetMacClean -and (Clean-Mac $dev.macAddress) -eq $targetMacClean) {
      $selected = $dev
      break
    }
    if ($TargetName -and $dev.name -eq $TargetName) {
      $selected = $dev
      break
    }
  }
}

if (-not $selected -and $availableDevices.Count -gt 0) {
  $selected = $availableDevices[0]
}

if ($selected) {
  $TargetName = "$($selected.name)"
  $targetMacClean = Clean-Mac $selected.macAddress
} elseif ([string]::IsNullOrWhiteSpace($TargetName)) {
  $TargetName = 'No Bluetooth Audio Device'
}

# Collect detailed telemetry for the selected device
$btDevices = @($allBt | Where-Object {
  ($targetMacClean -and $_.InstanceId -like "*$targetMacClean*") -or
  ($TargetName -and $TargetName -ne 'No Bluetooth Audio Device' -and $_.FriendlyName -like "*$TargetName*")
})
$sysDevices = @($allSys | Where-Object {
  ($targetMacClean -and $_.InstanceId -like "*$targetMacClean*") -or
  ($TargetName -and $TargetName -ne 'No Bluetooth Audio Device' -and $_.FriendlyName -like "*$TargetName*")
})
$audioDevices = @($allAudio | Where-Object {
  $TargetName -and $TargetName -ne 'No Bluetooth Audio Device' -and $_.FriendlyName -like "*$TargetName*"
})

$paired = ($btDevices.Count -gt 0 -or $sysDevices.Count -gt 0)
$connected = $false
$batteryPct = $null
$batteryUpdatedAt = $null
$lastArrivalAt = $null
$containerId = $null
$macAddress = if ($targetMacClean) { Format-Mac $targetMacClean } else { $null }
$driverVersion = $null
$classOfDevice = $null
$hfpAgVersion = $null
$hfpAgPresent = $false
$source = 'windows-pnp-hfp'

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

  if ($id -match 'BTHENUM\\DEV_' -or $id -match 'BTHLE\\DEV_') {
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
      $source = if ($id -match 'BTHLE') { 'windows-pnp-ble' } else { 'windows-pnp-bt' }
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
      $source = 'windows-pnp-hfp'
    }
    if ($pm[$KEY_BATT_TIME]) { $batteryUpdatedAt = Convert-ToIso $pm[$KEY_BATT_TIME] }
    if ($pm['DEVPKEY_Device_DriverVersion']) { $hfpAgVersion = "$($pm['DEVPKEY_Device_DriverVersion'])" }
    if (-not $containerId -and $pm['DEVPKEY_Device_ContainerId']) { $containerId = "$($pm['DEVPKEY_Device_ContainerId'])" }
  }
}

foreach ($d in $audioDevices) {
  $id = $d.InstanceId
  $name = "$($d.FriendlyName)"
  $pm = Get-PropMap $id
  $isConn = [bool]$pm[$KEY_CONNECTED]

  if ($name -like 'Headphones*' -or $name -like 'Speakers*') {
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
  availableDevices = $availableDevices
  polledAt         = (Get-Date).ToUniversalTime().ToString('o')
  source           = $source
  limitations      = @(
    'Windows exposes one combined battery percentage via standard Bluetooth HFP/BLE (individual L/R/Case levels are rarely broadcast to Windows).',
    'Hardware cycle count, voltage, and raw mAh capacity are not exposed over standard Bluetooth profiles.'
  )
}

$result | ConvertTo-Json -Depth 6 -Compress

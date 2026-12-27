# HopPods Care — Windows Bluetooth Earbud Battery & Audio Utility

A local, **zero-dependency** Windows battery monitor, discharge-based health estimator, 8-test acoustic studio, and taskbar system tray notifier that works with **all Windows Bluetooth earbuds, AirPods, headphones, and headsets** (AirPods, Galaxy Buds, Sony, JBL, boAt, OnePlus, Noise, Nothing, Marshall, KDM, etc. — auto-detected via Windows PnP).

---

## Screenshots

### 1. Overview & Live Battery Dial (Light)
![HopPods Care Overview in Light Mode](docs/screenshots/01-overview-light.png)

### 2. Acoustic Test Studio & Oscilloscope (Dark)
![HopPods Care Earbud Tests Studio in Dark Mode](docs/screenshots/02-earbud-tests-dark.png)

### 3. Battery Health & 7-Day Analytics
![HopPods Care Battery Health Analytics](docs/screenshots/03-battery-health-light.png)

---

## Download & Quick Start

1. Download the latest release ZIP from **[Releases](https://github.com/theaasiff/hoppods-care/releases/latest)** (or clone this repo).
2. Extract it anywhere on your Windows 10/11 PC.
3. Make sure **Node.js v18+** is installed.
4. Double-click one of the launchers:

| Launcher | What it does |
| :--- | :--- |
| **`Launch-All.bat`** | Starts the local server, opens `http://127.0.0.1:4173`, and launches the Windows taskbar tray icon. |
| **`Launch-Dashboard.bat`** | Starts (if needed) and opens only the web dashboard. |
| **`Launch-Tray.vbs`** | Runs only the silent Windows System Tray monitor (no console window). |

Or start from PowerShell:

```powershell
node server.mjs
```

---

## Features

- **Live Windows Bluetooth Telemetry:** Auto-detects connected Bluetooth earbuds exposing Windows PnP battery data (`DEVPKEY_Bluetooth_Battery`), showing battery %, OS report timestamp, MAC address, Class of Device, driver versions, adapter health, and active profiles (`A2DP`, `HFP`, `AVRCP`) streamed over SSE.
- **Evidence-Based Battery Health:** Logs real discharge history locally in `data/hoppods-telemetry.json`, tracks listening sessions, drain rate (`%/h`), observed charge cycles, 7-day daily usage bars, sudden drop alerts (`≥15%` in `≤12 min`), and estimated full runtime.
- **8-Test Web Audio Acoustic Suite:**
  1. Left & Right Sound
  2. Frequency Sweep (20 Hz – 18 kHz) with Wave / FFT Bars oscilloscope
  3. Clarity & Mesh Match (Pink Noise)
  4. Bluetooth Sync Check (Tap latency & jitter)
  5. Bass & Rattle Check
  6. Phase Alignment (In-phase vs 180° inverted)
  7. Volume Balance
  8. Microphone Test (Live dB meter + 5-second playback)
- **Built-in EQ Preview & Utilities:** `Flat`, `Warm`, `Vocal`, and `Bass+` presets, Light/Dark mode toggle, Search dialog, Windows Sound/Bluetooth shortcuts, CSV/JSON export, Copy Report, and Print PDF.
- **Optional Windows System Tray Notifier:** Shows live battery badge in the taskbar, sends native low/critical/full/connection notifications, and supports optional Start with Windows.

## Honest Hardware Limitations
- Windows exposes **one combined battery percentage** for most earbuds via standard Bluetooth HFP; individual Left / Right / Case levels aren't broadcast over standard Windows APIs.
- Standard Bluetooth profiles do **not** report hardware cycle count, cell voltage, or design capacity (mAh). Battery health percentages are **estimates** calculated from real local discharge history.

## Privacy
- **100% local.** No cloud upload, no tracking, no accounts. All logs live in `data/hoppods-telemetry.json` on your machine.

## License
Released under the [MIT License](LICENSE) · Built by **Aasif ([TheAasiff](https://github.com/theaasiff))**.

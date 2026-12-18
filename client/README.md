# AudioStack Link

AudioStack Link runs on the studio PC. It takes the sound of one audio device and sends it to the AudioStack server over SRT. When the connection drops, it reconnects by itself, for as long as it runs.

It is one small Windows program, with one installer. It uses ffmpeg to capture, encode and send; the installer brings that along.

> **Status: first version.** The streaming core is tested end to end on Linux against ffmpeg and against Liquidsoap, the software the server uses. On Windows, every change is tested by a machine: it installs the program with the installer on Windows Server, streams the test tone, runs it as a service, updates it and removes it. That machine has no sound cards and nobody looking at it. So the tray icon, start with Windows and real sound cards have not been tried yet. Try it on one PC before you rely on it.

## Install

You need Windows 10 or 11, 64-bit, and an account that may install software.

1. Get `AudioStack-Link-Setup-<version>.exe`. It is on the [releases page](https://github.com/rivi-software/audiostack/releases) of AudioStack; the person who runs your AudioStack server can also send it to you. It is about 45 MB and holds everything: the program and ffmpeg.
2. Run it. The installer is not signed, so Windows may say "Windows protected your PC". Choose **More info**, then **Run anyway**.
3. Click through the pages. Leave **Run as a Windows service** off, unless the PC must stream with nobody signed in (see [below](#run-as-a-windows-service)).
4. On the last page, leave **Open AudioStack Link** ticked and click **Finish**. A round icon appears in the tray, near the clock. The first time, the settings page opens in your browser. You can always open it again: click the tray icon, or go to <http://127.0.0.1:8765>.

The program is now in `C:\Program Files\AudioStack Link`, and in the Start menu.

**To update**, run the installer of the newer version. It stops the program for a moment, replaces it, and keeps your settings. A PC that runs the service keeps the service.

**To remove it**, use Windows Settings, Apps, Installed apps. Your settings are kept.

**To install on many PCs**, the installer also runs without pages, from a terminal opened with **Run as administrator**:

```
AudioStack-Link-Setup-1.2.0.exe /S              the program
AudioStack-Link-Setup-1.2.0.exe /S /SERVICE     the program and the Windows service
```

Follow it with `audiostack-link.exe import` (see [Command line](#command-line)) to load the server settings.

On **Linux and macOS** there is no installer and no tray icon. The release has the program as a `.tar.gz` for each; it runs in a terminal and shows the same settings page. Install an ffmpeg that includes libsrt yourself.

## Set up

1. In the AudioStack dashboard, open the station and the input this PC will feed. Copy its `srt://` address, or download its connection file.
2. On the settings page, paste the address and press **Import**, or press **Open file** and pick the connection file.
3. Choose the **input device**: the sound card input your mixer is connected to. Use **Test tone** to check the line without any audio hardware.
4. Press **Save**, then **Start streaming**.
5. Tick **Start this program when I sign in to Windows**, so it comes back after a restart.

The status line tells you what is happening:

| Status | Tray icon | Meaning |
| --- | --- | --- |
| On air | green | Connected. Audio is going to the server. |
| Connecting, Reconnecting | amber | Trying to reach the server. It keeps trying. The page says why it fails. |
| Cannot start | red | Something is missing: no device chosen, no ffmpeg, incomplete server settings. It starts by itself once that is fixed. |
| Stopped | grey | You stopped it, or it was never started. |

The level meters show the input, left and right, in dBFS. If the input stays silent for 10 seconds, the page shows a warning. The stream keeps running: the server decides when to switch to the emergency audio.

## Codecs

All presets send 48 kHz stereo.

| Preset | Bitrate | Use it when |
| --- | --- | --- |
| Opus | 192 kbit/s (96 to 320) | Default. Best quality for the bitrate. |
| AAC | 256 kbit/s (128 to 320) | You prefer AAC. |
| MP2 | 384 kbit/s (192 to 384) | The classic broadcast contribution codec. |
| PCM | about 1.6 Mbit/s | No compression at all. Needs a steady upload. Marked experimental. |

**Latency** is the SRT buffer in milliseconds. It gives SRT time to resend lost packets. 300 is fine on a good line. Use 800 or more on a poor one. The audio arrives that much later.

## Run as a Windows service

Use the service when the PC must stream without anyone signed in.

The easy way: tick **Run as a Windows service** in the installer. Run the installer again to change your mind: the tick box shows whether the service is there, and unticking it removes the service.

By hand: open a terminal with **Run as administrator**, go to `C:\Program Files\AudioStack Link`, and run:

```
audiostack-link.exe install
```

Either way you get the service **AudioStack Link**, set to start with Windows, and running. There is no tray icon in this mode. The settings page is the same: <http://127.0.0.1:8765>.

To remove it: `audiostack-link.exe uninstall`. Your settings are kept.

Good to know:

- Run either the tray program or the service, not both. They need the same sound card and the same page address. `install` turns off the tray program's start with Windows for you. Quit the tray program before you run `install` by hand; the installer does that for you.
- The program is built without a console window. So the terminal shows its prompt again before `install` has printed its messages. That is normal.
- A service runs as the SYSTEM account. Some sound card drivers only work for a signed-in user. If the service finds no audio device, or gets no sound, use the tray program with start with Windows, and let Windows sign in automatically.

## Command line

```
audiostack-link.exe                 tray icon (what a double-click does)
audiostack-link.exe run             no tray icon, runs until closed
audiostack-link.exe install         install and start the service
audiostack-link.exe uninstall       remove the service
audiostack-link.exe import X        load server settings from a connection file or an srt:// address
audiostack-link.exe devices         list the audio devices
audiostack-link.exe version

Options:
  -config PATH       settings file to use
  -listen ADDRESS    address of the settings page, for example 127.0.0.1:8766
  -no-autostart      do not start streaming at launch
```

`import` is handy for setting up many PCs with a script. A running program reads the file at start, so restart it after an import.

## Files

| What | Where |
| --- | --- |
| Program | `C:\Program Files\AudioStack Link` |
| Settings | `C:\ProgramData\AudioStack Link\config.json` |
| Log | `C:\ProgramData\AudioStack Link\audiostack-link.log` (kept under 1 MB, one older file as `.old`) |
| ffmpeg | `ffmpeg.exe` next to `audiostack-link.exe`, where the installer puts it. If there is none, the one on `PATH`. |

## Troubleshooting

**"ffmpeg was not found"** or **"was built without SRT support"**. Run the installer again: it puts back the ffmpeg that belongs to the program. Many other ffmpeg downloads leave SRT out, so an ffmpeg you already have may not work.

**"Could not connect to host:port"**. The server is down, the address is wrong, or a firewall blocks the port. SRT uses UDP. The studio's firewall must allow outgoing UDP to that port.

**"The server refused the passphrase"**. Import the connection again. Someone may have changed the passphrase in the dashboard.

**"The server refused the connection"**. Another encoder may already be connected to this input. Each input takes one sender.

**"The audio device was not found"**. Check the cable and the USB plug, press **Refresh**, and choose the device again. After a move to another USB port Windows may give the device a new name.

**"The audio device could not be opened"**. Another program may use it in exclusive mode. Close that program, or turn off exclusive mode: Windows Sound settings, the device, Advanced.

**The device is not in the list**. The list comes from DirectShow. Devices that only have an ASIO driver do not show up. Check that the device is enabled in Windows Sound settings, under Recording. On Windows 10 and 11, also check Settings, Privacy, Microphone: desktop apps must be allowed to use the microphone.

**The meters move but the server reports silence.** Check that you imported the address of the right station and input.

**The level looks 3 dB low.** A mono device is copied to both channels at 3 dB less. That is how ffmpeg mixes mono to stereo.

**It reconnects every few minutes.** Raise the latency, for example to 800. Check the internet line for packet loss.

**The settings page does not open.** Another program may use port 8765. Start with `-listen 127.0.0.1:8766`.

For anything else, the **Log** on the settings page shows what ffmpeg said.

## Security

- The settings page has no login. It only listens on this computer (`127.0.0.1`). It refuses requests that come from other web sites open in your browser.
- The passphrase is stored in `config.json` in readable form. The page never shows it again after saving. Anyone who can read that file, or see the process list of this PC, can read the passphrase. Treat the studio PC accordingly.
- After `install`, every user of the PC may change the settings folder. The service and the tray program share it.
- Audio is encrypted on the way to the server (AES, from the passphrase).

## Build from source

The program is pure Go. No C compiler is needed.

```bash
./build.sh                                  # dist/audiostack-link.exe for Windows x64
VERSION=1.2.0 ./build.sh                    # with a version number
TARGETS="windows/amd64 linux/amd64" ./build.sh
```

`build.sh` uses a local Go if there is one, and a `golang` container otherwise. It gives the bare program. To try that on a Windows PC without the installer, copy the `dist` folder there and run `fetch-ffmpeg.ps1` once: it downloads an ffmpeg with SRT.

### The installer

```bash
VERSION=1.2.0 ./build.sh && VERSION=1.2.0 installer/build.sh    # dist/AudioStack-Link-Setup-1.2.0.exe
VERSION=1.2.0 ./release.sh                                      # everything a release holds, in dist/release
```

`installer/build.sh` needs `makensis` (the package is called `nsis`), `curl` and `unzip`. Without `makensis` it runs itself in a Debian container. The installer is made with [NSIS](https://nsis.sourceforge.io) from `installer/audiostack-link.nsi`.

The ffmpeg inside is fixed in `installer/ffmpeg.env`: a download address and its checksum. Every installer of a version holds the same ffmpeg, and a newer ffmpeg only ships after someone changed that file. The file says how. The build is the LGPL one from [BtbN](https://github.com/BtbN/FFmpeg-Builds); its licence and where its source code is go into `LICENSES.txt`, next to the program.

`installer/audiostack-link.ico` is the icon of the installer and of the Start menu shortcut. It is the "on air" tray icon as a file; `go test ./internal/icon -update` writes it again after the icon changed.

On a pull request, on `main` and for a release, GitHub Actions builds all of this and tests the installer on Windows. See [the main README](../README.md#ci-and-releases).

### Tests

```bash
go vet ./... && GOOS=windows GOARCH=amd64 go vet ./...
go test -race ./...
```

The unit tests cover the settings and both import formats, the device list parser, the ffmpeg command line, the level meter, the tray icon file format, the settings page and its request checks, and the supervisor. The supervisor tests use small shell scripts in place of ffmpeg.

`scripts/e2e.sh` is the end-to-end test. It runs the real program with the test tone against an ffmpeg SRT listener with a passphrase: connect, levels, every codec preset, a lost connection, a wrong passphrase. It needs Linux with ffmpeg, curl and jq, so run it in a container. The first lines of the script show how.

`installer/test.ps1` tests the installer on a real Windows: install, stream the test tone with the installed ffmpeg to a listener on the same PC, set up the service, update while it runs, uninstall. It installs and removes the program for real, so it is for a machine you throw away afterwards, not for a studio PC.

## How it works

One ffmpeg process does the audio work. It has two outputs fed by the same capture:

1. The encoded audio, in MPEG-TS, over SRT to the server. The program is the SRT caller, the server listens.
2. Raw audio on a pipe to this program, for the level meters.

ffmpeg only starts moving audio when every output is open. So the first audio on the pipe also means: the SRT connection is up. That is how the program knows it is on air.

When ffmpeg stops for any reason, the program reads its last messages, turns them into one plain sentence, waits, and starts it again. The wait starts at 1 second and doubles up to 10 seconds. A connection that lasted 10 seconds resets it. A watchdog restarts ffmpeg when no audio arrives for 8 seconds.

| Folder | What is in it |
| --- | --- |
| `main.go`, `app.go` | Command line, start-up |
| `platform_windows.go` | Tray icon, Windows service, start with Windows |
| `internal/config` | Settings file, import of connection file and `srt://` address |
| `internal/devices` | Audio device list from ffmpeg |
| `internal/ffmpeg` | Finding ffmpeg, the command line, explaining its errors |
| `internal/engine` | Keeping ffmpeg alive, states, watchdog, silence warning |
| `internal/meter` | Peak and RMS levels |
| `internal/web` | Settings page and its JSON API |
| `internal/icon` | Tray icons, drawn in code |
| `installer` | The Windows installer, the ffmpeg it includes, and its test |

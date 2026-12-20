# AudioStack Link

AudioStack Link runs on the studio computer. It takes the sound of one audio device and sends it to the AudioStack server over SRT. When the connection drops, it reconnects by itself, for as long as it runs. Meanwhile it can keep a safety recording on the computer, which goes on while the server is out of reach, and it shows how well the line holds up.

It is one small program, with one installer for Windows and a menu bar app for macOS. It uses ffmpeg to capture, encode and send; both bring that along.

> **Status: first version.** **macOS:** the built app streams and records in CI, and the program streamed from real audio inputs on a Mac. The menu bar icon and the microphone question of the app itself have not been seen by a person yet.
>
> **Windows:** The streaming core is tested end to end on Linux against ffmpeg and against Liquidsoap, the software the server uses. On Windows, every change is tested by a machine: it installs the program with the installer on Windows Server, streams the test tone, runs it as a service, updates it and removes it. That machine has no sound cards and nobody looking at it. So the tray icon, start with Windows and real sound cards have not been tried yet. Try it on one PC before you rely on it.

## Install

### On Windows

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

Follow it with `audiostack-link.exe import` (see [Command line](#command-line)) to load the server settings. With the service, run `import` from the same administrator terminal: only administrators may change the settings file then.

### On a Mac

You need macOS 13 or later, on Apple silicon or Intel.

1. Get `AudioStack-Link-<version>-macOS.dmg` from the same [releases page](https://github.com/rivi-software/audiostack/releases). It is about 75 MB and holds the app and ffmpeg.
2. Open it and drag **AudioStack Link** to **Applications**.
3. Open the app. It is not signed by a known developer, so the first time macOS refuses it. Go to System Settings, Privacy & Security, and choose **Open Anyway** next to the message about AudioStack Link.
4. A round icon appears in the menu bar, at the top right. The first time, the settings page opens in your browser. You can always open it again from that icon, or at <http://127.0.0.1:8765>. There is no Dock icon: it is a menu bar app.
5. The first time it streams from a sound card, macOS asks whether AudioStack Link may use the microphone. Choose **Allow**; without that it only sends silence. To change it later: System Settings, Privacy & Security, Microphone.

**Open at Login** in the menu bar menu (or the tick box on the settings page) starts the app when you log in. While it streams, the app keeps the Mac from going to sleep; the screen may still go dark.

**To update**, quit the app from its menu, and drag the new one to Applications. **To remove it**, quit it and move it to the Trash. Your settings stay in `~/Library/Application Support/audiostack-link`.

### On Linux

There is no installer and no tray icon. The release has the program as a `.tar.gz`; it runs in a terminal and shows the same settings page. Install an ffmpeg that includes libsrt yourself.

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

The level meters show the input, left and right, in dBFS, as soon as the device delivers audio, also while it is still connecting. If the input stays silent for 10 seconds, the page shows a warning. The stream keeps running: the server decides when to switch to the emergency audio.

## Input processing

Under **Audio**, three controls change the sound before it is sent, recorded and metered. They take effect at once, without reconnecting, so you can set them while you watch the meters.

| Control | What it does |
| --- | --- |
| Input gain | -24 to +24 dB, in steps of half a dB. Use it when the mixer output is too quiet or too loud and cannot be changed there. |
| Channels | Stereo as it comes, the left input on both sides, the right input on both sides, or left and right mixed to mono. For a mono microphone on one input of a stereo card, choose that input. |
| Limiter | Keeps peaks under -1 dBFS, so loud moments do not clip. It looks 5 ms ahead and lets go in about 100 ms. Below -1 dBFS it changes nothing. |

## Connection health

While it runs, the page shows how well the line to the server holds up since you pressed Start:

- **Quality** over the last ten minutes: *good*; *unsteady* after a lost connection or dropped audio; *poor* after three lost connections or two seconds of dropped audio.
- **Sending now**: what actually goes out, in kbit/s, and a graph of the last two minutes against the bitrate you chose. A line that cannot keep up shows as dips (amber bars).
- **On air**: the share of the time it was connected.
- **Audio dropped**: when the line cannot take the audio as fast as it comes, the program drops the oldest audio instead of falling further and further behind. Each drop is in the history.
- **History**: connections, lost connections with the reason and how long they lasted, and drops.

Unsteady or poor, again and again? Raise the latency, choose a lower bitrate, or have the internet line checked.

## Safety recording

Under **Safety recording**, tick **Record the input on this computer**. The program then also writes the input, after the input processing, to files. The recording does not depend on the server: it goes on while the connection is down, so nothing is lost.

| Setting | Default |
| --- | --- |
| Folder | Windows: `C:\ProgramData\AudioStack Link\Recordings`. Mac: `Music/AudioStack Link` in your home folder. Linux: `~/.config/audiostack-link/recordings`. |
| Format | FLAC, lossless, about 400 MB per hour. Or Opus at 96 kbit/s, about 45 MB per hour. |
| New file every | Hour, starting on the full hour. Also 15 minutes, 30 minutes or 2 hours. |
| Delete recordings after | 14 days. 0 keeps everything. |

The files are named after the time they start, for example `AudioStack Link 2026-12-19 14-00-00.flac`. Only files with such a name are ever deleted. Recording pauses when less than 1 GB is free on that disk, and starts again once there is room. **Open folder** shows the folder (not in the Windows service).

The recording runs while the program streams, so it starts with **Start streaming** and stops with **Stop streaming**. A new file also starts when the audio device came back after a problem.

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
| Recordings | `C:\ProgramData\AudioStack Link\Recordings`, unless you chose another folder |
| ffmpeg | `ffmpeg.exe` next to `audiostack-link.exe`, where the installer puts it. If there is none, the one on `PATH`. |

On a Mac: the app is in `/Applications/AudioStack Link.app`, with ffmpeg inside it; the settings and the log are in `~/Library/Application Support/audiostack-link`; the recordings in `~/Music/AudioStack Link`.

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

**It reconnects every few minutes.** Raise the latency, for example to 800. Check the internet line for packet loss. The connection health on the page shows when it happens and why.

**"The connection stalled".** The connection was open, but nothing could be sent for 8 seconds. The line is overloaded or broke off without a word. The program reconnects by itself.

**"Recording paused: less than 1024 MB is free".** Free up space on that disk, choose another folder, or keep the recordings for fewer days.

**On a Mac, the meters stay at the bottom with a real sound card.** macOS did not allow the microphone. System Settings, Privacy & Security, Microphone: switch on AudioStack Link, then stop and start streaming.

**On a Mac, the stream stops at night.** The app keeps the Mac awake while it streams, but a MacBook with its lid closed still sleeps. Keep it open, or connect a display and power.

**The settings page does not open.** Another program may use port 8765. Start with `-listen 127.0.0.1:8766`.

For anything else, the **Log** on the settings page shows what ffmpeg said.

## Security

- The settings page has no login. It only listens on this computer (`127.0.0.1`). It refuses requests that come from other web sites open in your browser.
- The passphrase is stored in `config.json` in readable form. The page never shows it again after saving. Anyone who can read that file, or see the process list of this PC, can read the passphrase. Treat the studio PC accordingly.
- While the service is installed, only SYSTEM and Administrators may change the settings folder; other users can read it. The service runs as SYSTEM and writes there, so a folder that users could change would let them take over the PC. Change the settings on the settings page, or run `import` from a terminal opened with **Run as administrator**. `uninstall` lets every user change the folder again, for the tray program. For the same reason the settings page cannot change the recording folder while the service is installed: an administrator sets `recordDir` in `config.json`.
- The service refuses to install when users who are not administrators can change the program folder, `audiostack-link.exe` or `ffmpeg.exe`: it runs them as SYSTEM. Program Files, the default, is fine. A folder made directly under `C:\` is not, unless you change its permissions.
- On Linux and macOS the settings are in the user's config folder. When the system names none (no `HOME`), give the file with `-config`.
- On Linux only plain capture devices are accepted as an ALSA device (`default`, `hw:1,0`, `plughw:CARD=...,DEV=0` and the like), not other ALSA plugins.
- Audio is encrypted on the way to the server (AES, from the passphrase). The safety recordings are not encrypted: they are plain audio files.

## Build from source

The program is pure Go. No C compiler is needed.

```bash
./build.sh                                  # dist/audiostack-link.exe for Windows x64
VERSION=1.2.0 ./build.sh                    # with a version number
TARGETS="windows/amd64 linux/amd64" ./build.sh
```

`build.sh` uses a local Go if there is one, and a `golang` container otherwise. It gives the bare program; on macOS without the menu bar icon, which needs cgo (see [the macOS app](#the-macos-app)). To try that on a Windows PC without the installer, copy the `dist` folder there and run `fetch-ffmpeg.ps1` once: it downloads an ffmpeg with SRT.

### The installer

```bash
VERSION=1.2.0 ./build.sh && VERSION=1.2.0 installer/build.sh    # dist/AudioStack-Link-Setup-1.2.0.exe
VERSION=1.2.0 ./release.sh                                      # everything a release holds, in dist/release
```

`installer/build.sh` needs `makensis` (the package is called `nsis`), `curl` and `unzip`. Without `makensis` it runs itself in a Debian container. The installer is made with [NSIS](https://nsis.sourceforge.io) from `installer/audiostack-link.nsi`.

The ffmpeg inside is fixed in `installer/ffmpeg.env`: a download address and its checksum. Every installer of a version holds the same ffmpeg, and a newer ffmpeg only ships after someone changed that file. The file says how. The build is the LGPL one from [BtbN](https://github.com/BtbN/FFmpeg-Builds); its licence and where its source code is go into `LICENSES.txt`, next to the program.

`installer/audiostack-link.ico` is the icon of the installer and of the Start menu shortcut. It is the "on air" tray icon as a file; `go test ./internal/icon -update` writes it again after the icon changed.

### The macOS app

```bash
VERSION=1.2.0 macos/build.sh      # dist/release-macos/AudioStack-Link-1.2.0-macOS.dmg
macos/smoke.sh "dist/macos/stage/AudioStack Link.app"
```

`macos/build.sh` must run on a Mac with Go and the Xcode command line tools (`xcode-select --install`). It builds the program for Apple silicon and for Intel and joins them into one, puts ffmpeg next to it in `AudioStack Link.app`, and makes the disk image. `macos/smoke.sh` then streams and records the test tone with the built app.

The ffmpeg inside is fixed in `macos/ffmpeg.env`, like the one for Windows: the static builds by [Martin Riedl](https://ffmpeg.martin-riedl.de) for both kinds of Mac, with their checksums. Those builds are GPL, version 3; `LICENSES.txt` in the app and on the disk image holds that licence and says where the source code is.

The app is signed ad hoc. With `SIGN_IDENTITY` set to a "Developer ID Application" certificate it is signed with that, with the hardened runtime and the microphone entitlement, ready to be notarized; notarizing is not part of the script. `macos/AppIcon.icns` is drawn by the program too: `go test ./internal/icon -update` writes it again.

On a pull request, on `main` and for a release, GitHub Actions builds all of this, tests the installer on Windows and the app on a Mac. See [the main README](../README.md#ci-and-releases).

### Tests

```bash
go vet ./... && GOOS=windows GOARCH=amd64 go vet ./...
go test -race ./...
```

The unit tests cover the settings and both import formats, the device list parser, the ffmpeg command lines, the input processing and the limiter, the level meter, the icon file formats, the settings page and its request checks, and the supervisor: capture, sender, recorder, health, and what a changed setting restarts. The supervisor tests use a small shell script in place of ffmpeg.

`scripts/e2e.sh` is the end-to-end test. It runs the real program with the test tone against an ffmpeg SRT listener with a passphrase: connect, levels, connection health, every codec preset, a lost connection, a wrong passphrase, gain and limiter applied without reconnecting, and a safety recording without gaps while the server was gone. It needs Linux with ffmpeg, curl and jq, so run it in a container. The first lines of the script show how. With `E2E_KEEP=<folder>` it keeps its logs and recordings there.

`installer/test.ps1` tests the installer on a real Windows: install, stream the test tone with the installed ffmpeg to a listener on the same PC, set up the service, update while it runs, uninstall. It installs and removes the program for real, so it is for a machine you throw away afterwards, not for a studio PC.

## How it works

Three ffmpeg processes do the audio work, with this program in the middle:

```
sound card ─▶ capture ffmpeg ─PCM─▶ AudioStack Link ─PCM─▶ sender ffmpeg ─SRT─▶ server
                                     gain, channels,  └─PCM─▶ recorder ffmpeg ─▶ files
                                     limiter, meters
```

1. The **capture** reads the device and writes raw 48 kHz stereo audio on a pipe.
2. The program processes it (gain, channels, limiter), measures the levels, and gives a copy to the sender and to the recorder. Each has its own short queue. When one cannot keep up, its oldest audio is dropped, and the other is not held up.
3. The **sender** encodes the audio in MPEG-TS and sends it over SRT. The program is the SRT caller, the server listens. The sender reports how many bytes went out; the first bytes mean the connection is up. That is how the program knows it is on air, and where the send rate comes from.
4. The **recorder** writes the files.

Because only the sender talks to the server, a lost connection only restarts the sender: the capture and the recording go on. A new server or codec also only restarts the sender, new recording settings only the recorder, and the input processing restarts nothing. Another device restarts everything.

When an ffmpeg stops for any reason, the program reads its last messages, turns them into one plain sentence, waits, and starts it again. The wait starts at 1 second and doubles up to 10 seconds. A run that lasted 10 seconds resets it. Watchdogs restart the capture when the device delivers no audio for 8 seconds, and the sender when nothing could be sent for 8 seconds.

| Folder | What is in it |
| --- | --- |
| `main.go`, `app.go` | Command line, start-up |
| `platform_windows.go` | Windows service, start with Windows |
| `platform_darwin.go`, `awake_darwin.go` | Menu bar app, Open at Login, keeping the Mac awake |
| `tray.go` | The tray and menu bar menu, for Windows and macOS |
| `internal/config` | Settings file, import of connection file and `srt://` address |
| `internal/devices` | Audio device list from ffmpeg |
| `internal/ffmpeg` | Finding ffmpeg, the command line, explaining its errors |
| `internal/engine` | Keeping the three ffmpegs alive, moving audio between them, states, watchdogs, health, silence warning, recording |
| `internal/dsp` | Input gain, channels, limiter |
| `internal/diskfree` | Free space, for the recording |
| `internal/meter` | Peak and RMS levels |
| `internal/web` | Settings page and its JSON API |
| `internal/icon` | Tray icons, drawn in code |
| `installer` | The Windows installer, the ffmpeg it includes, and its test |
| `macos` | The macOS app: its build script, the ffmpeg it includes, its icon, and its smoke test |

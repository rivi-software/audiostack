//go:build darwin && cgo

package main

// On macOS the program is a menu bar app: an icon at the top of the screen
// with the same menu as the Windows tray icon, and no Dock icon (the app
// bundle sets LSUIElement). "Open at login" is a LaunchAgent.

import (
	"errors"
	"fmt"
	"image/color"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"fyne.io/systray"

	"audiostack-link/internal/icon"
)

const defaultCommandHelp = "show the menu bar icon (this is what opening the app does)"

const launchAgentLabel = "software.rivi.audiostack-link"

func attachConsole() {}

func runDefault(opts options) int  { return runTray(opts) }
func runHeadless(opts options) int { return runConsole(opts) }

func installService(options) int {
	fmt.Fprintln(os.Stderr, "The service commands are only available on Windows. On a Mac, tick \"Open at login\" in the menu bar menu.")
	return 2
}

func uninstallService() int {
	fmt.Fprintln(os.Stderr, "The service commands are only available on Windows.")
	return 2
}

func isAddrInUseErrno(err error) bool { return errors.Is(err, syscall.EADDRINUSE) }

func openBrowser(url string) { openPath(url) }

// alert shows a message in a dialog. osascript needs no cgo and is on every Mac.
func alert(text string) {
	exec.Command("osascript",
		"-e", "on run argv",
		"-e", "display alert (item 1 of argv) message (item 2 of argv) as critical",
		"-e", "end run",
		appName, text).Run()
}

// ---------- menu bar ----------

type trayPlatform struct{}

func (trayPlatform) Mode() string                 { return "tray" }
func (trayPlatform) StartWithOSSupported() bool   { return true }
func (trayPlatform) StartWithOSEnabled() bool     { return startWithOSEnabled() }
func (trayPlatform) SetStartWithOS(on bool) error { return setStartWithOS(on) }
func (trayPlatform) CanOpen() bool                { return true }
func (trayPlatform) Open(path string) error       { return openPath(path) }

const startWithOSMenu = "Open at Login"

// trayIcon is a 32-pixel PNG, shown at 16 points.
func trayIcon(c color.NRGBA) []byte { return icon.PNG(32, c) }

func runTray(opts options) int {
	a, err := newApp(opts, appMode{platform: trayPlatform{}, logToFile: true})
	if err != nil {
		var inUse *inUseError
		if errors.As(err, &inUse) {
			url := "http://" + inUse.addr + "/"
			if isOurPage(url) {
				// Another copy runs already: show its page.
				if !opts.autoStarted {
					openBrowser(url)
				}
				return 0
			}
			alert("The address " + inUse.addr + " is used by another program, so the settings page cannot open.\n\n" +
				"Quit that program, or start AudioStack Link with -listen 127.0.0.1:8766.")
			return 1
		}
		alert("AudioStack Link cannot start.\n\n" + err.Error())
		return 1
	}
	systray.Run(func() { trayReady(a, opts) }, func() {})
	a.shutdown()
	return 0
}

// ---------- open at login ----------

func launchAgentPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "LaunchAgents", launchAgentLabel+".plist"), nil
}

func startWithOSEnabled() bool {
	path, err := launchAgentPath()
	if err != nil {
		return false
	}
	_, err = os.Stat(path)
	return err == nil
}

// setStartWithOS writes or removes the LaunchAgent. It takes effect at the
// next login; nothing has to be loaded now.
func setStartWithOS(on bool) error {
	path, err := launchAgentPath()
	if err != nil {
		return err
	}
	if !on {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	// Inside an app bundle, start the app the way Finder does. macOS then
	// treats it as that app, which matters for the microphone permission.
	args := []string{exe, "-autostarted"}
	if i := strings.Index(exe, ".app/Contents/MacOS/"); i >= 0 {
		args = []string{"/usr/bin/open", "-a", exe[:i+len(".app")], "--args", "-autostarted"}
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, []byte(launchAgentPlist(args)), 0o644)
}

func launchAgentPlist(args []string) string {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>` + launchAgentLabel + `</string>
	<key>ProgramArguments</key>
	<array>
`)
	for _, a := range args {
		b.WriteString("\t\t<string>" + xmlEscape(a) + "</string>\n")
	}
	b.WriteString(`	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>ProcessType</key>
	<string>Interactive</string>
</dict>
</plist>
`)
	return b.String()
}

func xmlEscape(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;").Replace(s)
}

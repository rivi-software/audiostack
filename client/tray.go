//go:build windows || (darwin && cgo)

package main

// The tray icon on Windows and the menu bar icon on macOS. Both come from the
// same library and show the same menu; the files of each system provide
// trayIcon, startWithOSMenu, startWithOSEnabled, setStartWithOS and
// openBrowser.

import (
	"time"

	"fyne.io/systray"

	"audiostack-link/internal/engine"
	"audiostack-link/internal/icon"
)

func trayReady(a *app, opts options) {
	icons := map[engine.State][]byte{
		engine.StateStopped:      trayIcon(icon.Idle),
		engine.StateConnecting:   trayIcon(icon.Warn),
		engine.StateReconnecting: trayIcon(icon.Warn),
		engine.StateStreaming:    trayIcon(icon.OK),
		engine.StateError:        trayIcon(icon.Error),
	}
	systray.SetIcon(icons[engine.StateStopped])
	systray.SetTooltip(appName)

	mStatus := systray.AddMenuItem("Stopped", "")
	mStatus.Disable()
	systray.AddSeparator()
	mOpen := systray.AddMenuItem("Open settings", "Show the settings page in the browser")
	mToggle := systray.AddMenuItem("Start streaming", "")
	mAuto := systray.AddMenuItemCheckbox(startWithOSMenu, "Start this program when you sign in", startWithOSEnabled())
	systray.AddSeparator()
	mQuit := systray.AddMenuItem("Quit", "Stop streaming and close AudioStack Link")
	systray.SetOnTapped(func() { openBrowser(a.url) })

	// What the tray shows now, so it is only touched when something changed.
	var shownState engine.State
	var shownLine string
	var shownRunning, shownAuto, first = false, mAuto.Checked(), true
	refresh := func() {
		st := a.engine.Status()
		running := a.engine.Running()
		line := trayLine(st)
		if first || st.State != shownState {
			systray.SetIcon(icons[st.State])
			shownState = st.State
		}
		if first || line != shownLine {
			mStatus.SetTitle(line)
			tip := appName + " - " + line
			if len(tip) > 120 { // Windows cuts tooltips at 127 characters
				tip = tip[:120]
			}
			systray.SetTooltip(tip)
			shownLine = line
		}
		if first || running != shownRunning {
			if running {
				mToggle.SetTitle("Stop streaming")
			} else {
				mToggle.SetTitle("Start streaming")
			}
			shownRunning = running
		}
		// The page can change this setting too.
		if auto := startWithOSEnabled(); auto != shownAuto {
			if auto {
				mAuto.Check()
			} else {
				mAuto.Uncheck()
			}
			shownAuto = auto
		}
		first = false
	}
	refresh()

	// First run, or the setup is not finished: show the page.
	if !opts.autoStarted && (a.firstRun || a.store.Get().Validate() != nil) {
		openBrowser(a.url)
	}

	events, unsubscribe := a.engine.Subscribe(false)
	go func() {
		defer unsubscribe()
		tick := time.NewTicker(2 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-events:
				refresh()
			case <-tick.C:
				refresh()
			case <-mOpen.ClickedCh:
				openBrowser(a.url)
			case <-mToggle.ClickedCh:
				switch {
				case a.engine.Running():
					go a.engine.Stop()
				case a.store.Get().Validate() != nil:
					openBrowser(a.url) // the page says what is missing
				default:
					a.engine.Start()
				}
			case <-mAuto.ClickedCh:
				if err := setStartWithOS(!startWithOSEnabled()); err != nil {
					a.log.Addf("Cannot change the %q setting: %v", startWithOSMenu, err)
				}
				refresh()
			case <-mQuit.ClickedCh:
				systray.Quit()
				return
			}
		}
	}()
}

func trayLine(st engine.Status) string {
	target := st.Target
	if target == "" {
		target = "the server"
	}
	switch st.State {
	case engine.StateStreaming:
		return "On air: " + target
	case engine.StateConnecting:
		return "Connecting to " + target
	case engine.StateReconnecting:
		return "Reconnecting to " + target
	case engine.StateError:
		return "Cannot start, open settings"
	}
	return "Stopped"
}

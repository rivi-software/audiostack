//go:build windows

package main

import (
	"errors"
	"fmt"
	"image/color"
	"os"
	"path/filepath"
	"time"

	"fyne.io/systray"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"audiostack-link/internal/config"
	"audiostack-link/internal/icon"
)

const defaultCommandHelp = "show the tray icon (this is what a double-click does)"

const (
	serviceName    = "AudioStackLink"
	serviceDisplay = "AudioStack Link"
	runKeyPath     = `Software\Microsoft\Windows\CurrentVersion\Run`
	runKeyValue    = "AudioStack Link"
)

// ---------- entry points ----------

func isService() bool {
	ok, err := svc.IsWindowsService()
	return err == nil && ok
}

// runDefault is a start without a command: the service manager, a
// double-click, or the "start with Windows" entry.
func runDefault(opts options) int {
	if isService() {
		return runService(opts)
	}
	return runTray(opts)
}

func runHeadless(opts options) int {
	if isService() {
		return runService(opts)
	}
	return runConsole(opts)
}

func isAddrInUseErrno(err error) bool {
	// WSAEACCES is what Windows reports when another program holds the port
	// exclusively.
	return errors.Is(err, windows.WSAEADDRINUSE) || errors.Is(err, windows.WSAEACCES)
}

// ---------- console for a GUI program ----------

// The exe is built as a GUI program so a double-click shows no console
// window. For the commands that print, borrow the console of the terminal
// that started us.
func attachConsole() {
	if h, err := windows.GetStdHandle(windows.STD_OUTPUT_HANDLE); err == nil && h != 0 && h != windows.InvalidHandle {
		if t, err := windows.GetFileType(h); err == nil && t != windows.FILE_TYPE_UNKNOWN {
			return // output is already going somewhere, for example a file
		}
	}
	const attachParentProcess = ^uint32(0)
	r, _, _ := windows.NewLazySystemDLL("kernel32.dll").NewProc("AttachConsole").Call(uintptr(attachParentProcess))
	if r == 0 {
		return
	}
	if out, err := os.OpenFile("CONOUT$", os.O_WRONLY, 0); err == nil {
		os.Stdout, os.Stderr = out, out
		fmt.Fprintln(out) // the shell prompt is already on this line
	}
}

func messageBox(text string, flags uint32) {
	t, err1 := windows.UTF16PtrFromString(text)
	c, err2 := windows.UTF16PtrFromString(appName)
	if err1 != nil || err2 != nil {
		return
	}
	windows.MessageBox(0, t, c, flags)
}

func openBrowser(url string) { openPath(url) }

// openPath shows a folder or a web page with what Windows uses for it.
func openPath(target string) error {
	verb, _ := windows.UTF16PtrFromString("open")
	file, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, verb, file, nil, nil, windows.SW_SHOWNORMAL)
}

func hasDesktop() bool { return !isService() }

// ---------- tray ----------

type trayPlatform struct{}

func (trayPlatform) Mode() string               { return "tray" }
func (trayPlatform) StartWithOSSupported() bool { return true }
func (trayPlatform) StartWithOSEnabled() bool   { return startWithWindowsEnabled() }
func (trayPlatform) SetStartWithOS(on bool) error {
	return setStartWithWindows(on)
}
func (trayPlatform) CanOpen() bool          { return true }
func (trayPlatform) Open(path string) error { return openPath(path) }

func runTray(opts options) int {
	a, err := newApp(opts, appMode{platform: trayPlatform{}, logToFile: true})
	if err != nil {
		var inUse *inUseError
		if errors.As(err, &inUse) {
			url := "http://" + inUse.addr + "/"
			if isOurPage(url) {
				// The service or another copy is running. Show its page,
				// unless Windows started us at sign-in.
				if !opts.autoStarted {
					openBrowser(url)
				}
				return 0
			}
			messageBox("The address "+inUse.addr+" is used by another program, so the settings page cannot open.\n\n"+
				"Close that program, or start AudioStack Link with -listen 127.0.0.1:8766.", windows.MB_ICONERROR)
			return 1
		}
		messageBox("AudioStack Link cannot start.\n\n"+err.Error(), windows.MB_ICONERROR)
		return 1
	}
	systray.Run(func() { trayReady(a, opts) }, func() {})
	a.shutdown()
	return 0
}

// ---------- start with Windows ----------

const startWithOSMenu = "Start with Windows"

func trayIcon(c color.NRGBA) []byte { return icon.ICO(c) }

func startWithOSEnabled() bool     { return startWithWindowsEnabled() }
func setStartWithOS(on bool) error { return setStartWithWindows(on) }

func startWithWindowsEnabled() bool {
	k, err := registry.OpenKey(registry.CURRENT_USER, runKeyPath, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer k.Close()
	v, _, err := k.GetStringValue(runKeyValue)
	return err == nil && v != ""
}

func setStartWithWindows(on bool) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, runKeyPath, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	if !on {
		err := k.DeleteValue(runKeyValue)
		if errors.Is(err, registry.ErrNotExist) {
			return nil
		}
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	// -autostarted keeps a sign-in start quiet: no browser window.
	return k.SetStringValue(runKeyValue, `"`+exe+`" -autostarted`)
}

// ---------- service ----------

type servicePlatform struct{}

func (servicePlatform) Mode() string               { return "service" }
func (servicePlatform) StartWithOSSupported() bool { return false }
func (servicePlatform) StartWithOSEnabled() bool   { return false }
func (servicePlatform) CanOpen() bool              { return false }
func (servicePlatform) Open(string) error          { return errors.New("not available in the service") }
func (servicePlatform) SetStartWithOS(bool) error {
	return errors.New("the service starts with Windows by itself")
}

type serviceHandler struct{ opts options }

func (h *serviceHandler) Execute(_ []string, requests <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	// SYSTEM writes in the settings folder, so first make sure only SYSTEM
	// and Administrators can change it. A folder that an older version left
	// open to all users is closed here. If that fails, do not start: writing
	// there as SYSTEM could then be turned against this PC.
	if err := lockConfigDir(); err != nil {
		return true, 2
	}
	a, err := newApp(h.opts, appMode{platform: servicePlatform{}, logToFile: true})
	if err != nil {
		// Nowhere to print. Leave a trace next to the settings file.
		os.WriteFile(filepath.Join(filepath.Dir(h.opts.configPath), "service-error.txt"),
			[]byte(time.Now().Format(time.RFC3339)+" "+err.Error()+"\r\n"), 0o644)
		return true, 1
	}
	status <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for req := range requests {
		switch req.Cmd {
		case svc.Interrogate:
			status <- req.CurrentStatus
		case svc.Stop, svc.Shutdown:
			status <- svc.Status{State: svc.StopPending}
			a.shutdown()
			return false, 0
		}
	}
	a.shutdown()
	return false, 0
}

func runService(opts options) int {
	if err := svc.Run(serviceName, &serviceHandler{opts: opts}); err != nil {
		return 1
	}
	return 0
}

func connectServiceManager() (*mgr.Mgr, bool) {
	m, err := mgr.Connect()
	if err != nil {
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			fmt.Fprintln(os.Stderr, "Access denied. Open the terminal with \"Run as administrator\" and try again.")
		} else {
			fmt.Fprintln(os.Stderr, "Cannot reach the Windows service manager:", err)
		}
		return nil, false
	}
	return m, true
}

func installService(opts options) int {
	exe, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, "Cannot find the path of this program:", err)
		return 1
	}
	if err := checkProgramFolder(exe); err != nil {
		fmt.Fprintln(os.Stderr, "Cannot set up the service:", err)
		return 1
	}
	m, ok := connectServiceManager()
	if !ok {
		return 1
	}
	defer m.Disconnect()

	s, err := m.OpenService(serviceName)
	if err == nil {
		fmt.Println("The service is already installed.")
	} else {
		args := []string{"run"}
		if opts.listen != "" {
			args = append(args, "-listen", opts.listen)
		}
		s, err = m.CreateService(serviceName, exe, mgr.Config{
			DisplayName: serviceDisplay,
			Description: "Sends the sound of an audio device to an AudioStack server over SRT.",
			StartType:   mgr.StartAutomatic,
			// Sound devices are not always ready at the very start of boot.
			DelayedAutoStart: true,
		}, args...)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Cannot create the service:", err)
			return 1
		}
		// Restart the service if it ever crashes.
		s.SetRecoveryActions([]mgr.RecoveryAction{
			{Type: mgr.ServiceRestart, Delay: 5 * time.Second},
			{Type: mgr.ServiceRestart, Delay: 15 * time.Second},
			{Type: mgr.ServiceRestart, Delay: 60 * time.Second},
		}, 86400)
		fmt.Println("Service installed. It starts with Windows, before anyone signs in.")
	}
	defer s.Close()

	// Only SYSTEM and Administrators may change the settings folder while
	// the service runs. Users change the settings on the settings page.
	if err := lockConfigDir(); err != nil {
		fmt.Fprintln(os.Stderr, "Cannot protect the settings folder:", err)
		fmt.Fprintln(os.Stderr, "The service is installed but not started. Fix the problem above and run install again.")
		return 1
	}

	// The service and the tray program cannot run at the same time: both want
	// the sound card and the settings page address.
	if startWithWindowsEnabled() {
		if err := setStartWithWindows(false); err == nil {
			fmt.Println("Turned off \"Start with Windows\" for the tray program. The service replaces it.")
		}
	}

	if st, err := s.Query(); err == nil && st.State == svc.Running {
		fmt.Println("The service is running. Settings page: http://" + pageAddr(opts) + "/")
		return 0
	}
	if isOurPage("http://" + pageAddr(opts) + "/") {
		fmt.Println("The tray program is still running. Quit it (right-click the tray icon, Quit), then run:")
		fmt.Println("  sc start " + serviceName)
		return 0
	}
	if err := s.Start(); err != nil {
		fmt.Fprintln(os.Stderr, "The service is installed but could not be started:", err)
		return 1
	}
	fmt.Println("Service started. Settings page: http://" + pageAddr(opts) + "/")
	return 0
}

func uninstallService() int {
	m, ok := connectServiceManager()
	if !ok {
		return 1
	}
	defer m.Disconnect()
	s, err := m.OpenService(serviceName)
	if err != nil {
		fmt.Println("The service is not installed.")
		return 0
	}
	defer s.Close()

	if st, err := s.Query(); err == nil && st.State != svc.Stopped {
		s.Control(svc.Stop)
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			if st, err := s.Query(); err != nil || st.State == svc.Stopped {
				break
			}
			time.Sleep(300 * time.Millisecond)
		}
	}
	if err := s.Delete(); err != nil {
		fmt.Fprintln(os.Stderr, "Cannot remove the service:", err)
		return 1
	}
	// Without the service, the tray program saves the settings as the
	// signed-in user, so users may change the folder again.
	if err := shareConfigDir(); err != nil {
		fmt.Fprintln(os.Stderr, "Note: could not let all users change", config.Dir()+":", err)
	}
	fmt.Println("Service removed. Your settings are kept in " + config.Dir() + ".")
	return 0
}

// pageAddr is where the settings page will be, for messages.
func pageAddr(opts options) string {
	if opts.listen != "" {
		return opts.listen
	}
	cfg, _, _ := config.Load(opts.configPath)
	return cfg.ListenAddr
}

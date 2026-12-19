package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"audiostack-link/internal/config"
	"audiostack-link/internal/devices"
	"audiostack-link/internal/engine"
	"audiostack-link/internal/ffmpeg"
	"audiostack-link/internal/logbuf"
	"audiostack-link/internal/store"
	"audiostack-link/internal/web"
)

// app is everything that runs in every mode: tray, service and console.
type app struct {
	store    *store.Store
	log      *logbuf.Ring
	engine   *engine.Engine
	listener net.Listener
	url      string
	firstRun bool // no settings file existed yet
}

// inUseError means the address of the settings page is taken, most likely
// by another copy of this program.
type inUseError struct{ addr string }

func (e *inUseError) Error() string {
	return "the settings page address " + e.addr + " is already in use"
}

type appMode struct {
	platform  web.Platform
	logToFile bool // tray and service have no console to print to
	echo      bool // console mode prints the log
}

func newApp(opts options, mode appMode) (*app, error) {
	log := logbuf.New(1000)
	log.Echo(mode.echo)
	if mode.logToFile {
		if err := log.ToFile(filepath.Join(filepath.Dir(opts.configPath), "audiostack-link.log")); err != nil {
			log.Addf("Note: cannot write the log file: %v", err)
		}
	}
	log.Addf("%s %s starting (%s).", appName, version, mode.platform.Mode())

	st, found, err := store.Open(opts.configPath)
	if err != nil {
		log.Addf("Warning: %v. Using default settings until you save.", err)
	}
	cfg := st.Get()

	addr := cfg.ListenAddr
	if opts.listen != "" {
		addr = opts.listen
	}
	listener, err := web.Listen(addr)
	if err != nil {
		if isAddrInUse(err) {
			return nil, &inUseError{addr: addr}
		}
		return nil, err
	}

	ff := ffmpeg.Probe(context.Background())
	if ff.Usable() {
		log.Addf("Using ffmpeg %s at %s.", ff.Version, ff.Path)
	} else {
		log.Addf("%s", ff.Problem)
	}

	eng := engine.New(log, ff, st.Get)
	eng.OnDeviceMoved = func(d devices.Device) {
		st.Update(func(c *config.Config) error {
			c.Device, c.DeviceName = d.ID, d.Name
			return nil
		})
	}

	keepAwake(eng, log)

	a := &app{store: st, log: log, engine: eng, listener: listener, url: "http://" + listener.Addr().String() + "/", firstRun: !found}
	srv := &web.Server{Store: st, Engine: eng, Log: log, Platform: mode.platform, Version: version}
	go func() {
		if err := srv.Serve(listener); err != nil {
			log.Addf("The settings page stopped: %v", err)
		}
	}()
	log.Addf("Settings page: %s", a.url)

	switch {
	case opts.noAutoStart || !cfg.AutoStart:
	case cfg.Validate() != nil:
		log.Addf("Not starting yet: %v. Open the settings page to finish the setup.", cfg.Validate())
	default:
		eng.Start()
	}
	return a, nil
}

// shutdown stops streaming cleanly and closes the page.
func (a *app) shutdown() {
	a.engine.Stop()
	a.listener.Close()
	a.log.Addf("%s stopped.", appName)
}

// runConsole runs in the foreground until Ctrl+C or a termination signal.
func runConsole(opts options) int {
	a, err := newApp(opts, appMode{platform: consolePlatform{}, echo: true})
	if err != nil {
		fmt.Fprintln(os.Stderr, "Cannot start:", err)
		var inUse *inUseError
		if errors.As(err, &inUse) {
			fmt.Fprintln(os.Stderr, "Another copy of AudioStack Link is probably running already.")
		}
		return 1
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	<-sig
	a.shutdown()
	return 0
}

// consolePlatform is the Platform for a plain foreground run.
type consolePlatform struct{}

func (consolePlatform) Mode() string               { return "console" }
func (consolePlatform) StartWithOSSupported() bool { return false }
func (consolePlatform) StartWithOSEnabled() bool   { return false }
func (consolePlatform) SetStartWithOS(bool) error  { return errors.New("not available in this mode") }
func (consolePlatform) CanOpen() bool              { return hasDesktop() }
func (consolePlatform) Open(path string) error     { return openPath(path) }

func isAddrInUse(err error) bool {
	var opErr *net.OpError
	if errors.As(err, &opErr) {
		var sysErr *os.SyscallError
		if errors.As(opErr.Err, &sysErr) {
			return isAddrInUseErrno(sysErr.Err)
		}
	}
	return false
}

// isOurPage reports whether the program that holds the address is another
// copy of AudioStack Link.
func isOurPage(url string) bool {
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get(url + "api/state")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode == http.StatusOK && resp.Header.Get("Content-Type") == "application/json; charset=utf-8"
}

//go:build !windows

package main

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

const defaultCommandHelp = "same as run"

// On macOS and Linux the program is a plain foreground process. The tray and
// the service are Windows features.

func attachConsole() {}

func runDefault(opts options) int  { return runConsole(opts) }
func runHeadless(opts options) int { return runConsole(opts) }

func installService(options) int {
	fmt.Fprintln(os.Stderr, "The service commands are only available on Windows.")
	return 2
}

func uninstallService() int {
	fmt.Fprintln(os.Stderr, "The service commands are only available on Windows.")
	return 2
}

func isAddrInUseErrno(err error) bool { return errors.Is(err, syscall.EADDRINUSE) }

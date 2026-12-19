//go:build !windows && !(darwin && cgo)

package main

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

const defaultCommandHelp = "same as run"

// On Linux, and on macOS when built without cgo, the program is a plain
// foreground process. The menu bar app on macOS needs cgo, see
// platform_darwin.go; the service is a Windows feature.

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

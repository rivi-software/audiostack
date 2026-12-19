//go:build !windows

package main

import (
	"os"
	"os/exec"
	"runtime"
)

// openPath shows a folder or a web page with what the desktop uses for it.
func openPath(target string) error {
	name := "xdg-open"
	if runtime.GOOS == "darwin" {
		name = "open"
	}
	cmd := exec.Command(name, target)
	if err := cmd.Start(); err != nil {
		return err
	}
	go cmd.Wait()
	return nil
}

// hasDesktop reports whether there is someone to show a folder to.
func hasDesktop() bool {
	if runtime.GOOS == "darwin" {
		return true
	}
	return os.Getenv("DISPLAY") != "" || os.Getenv("WAYLAND_DISPLAY") != ""
}

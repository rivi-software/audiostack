//go:build !windows

// Package procutil has the per-OS details of running ffmpeg as a child.
package procutil

import (
	"os"
	"os/exec"
	"syscall"
)

// HideWindow only matters on Windows.
func HideWindow(cmd *exec.Cmd) {}

// PrepareChild has nothing to set up here. ffmpeg still stops when this
// program dies: its level-meter pipe breaks, and the next write ends it.
func PrepareChild(cmd *exec.Cmd) {}

// BindToParent is a Windows job object. Elsewhere the broken pipe does it.
func BindToParent(p *os.Process) error { return nil }

// Interrupt asks ffmpeg to finish cleanly.
func Interrupt(p *os.Process) error { return p.Signal(syscall.SIGINT) }

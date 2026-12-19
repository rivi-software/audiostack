//go:build !darwin

package main

import (
	"audiostack-link/internal/engine"
	"audiostack-link/internal/logbuf"
)

// keepAwake only does something on macOS.
func keepAwake(*engine.Engine, *logbuf.Ring) {}

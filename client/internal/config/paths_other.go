//go:build !windows

package config

import (
	"os"
	"path/filepath"
)

// Dir is the per-user config folder on macOS and Linux.
func Dir() string {
	base, err := os.UserConfigDir()
	if err != nil || base == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, "audiostack-link")
}

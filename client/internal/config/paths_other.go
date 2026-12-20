//go:build !windows

package config

import (
	"os"
	"path/filepath"
	"runtime"
)

// Dir is the per-user config folder on macOS and Linux. It is "" when the
// system names no such folder (no HOME, for example). There is no fallback to
// the shared temporary folder: another user could create the folder there
// first and supply or read the settings.
func Dir() string {
	base, err := os.UserConfigDir()
	if err != nil || base == "" {
		return ""
	}
	return filepath.Join(base, "audiostack-link")
}

// DefaultRecordDir is in the Music folder on macOS, where people look for
// audio, and next to the settings elsewhere.
func DefaultRecordDir() string {
	if runtime.GOOS == "darwin" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			return filepath.Join(home, "Music", "AudioStack Link")
		}
	}
	return filepath.Join(Dir(), "recordings")
}

//go:build windows

package config

import (
	"os"
	"path/filepath"
)

// Dir is shared by the tray program and the Windows service, which run as
// different users. That is why it lives in ProgramData and not in a profile.
func Dir() string {
	base := os.Getenv("ProgramData")
	if base == "" {
		base = `C:\ProgramData`
	}
	return filepath.Join(base, "AudioStack Link")
}

// DefaultRecordDir is next to the settings, so the tray program and the
// service record to the same place.
func DefaultRecordDir() string { return filepath.Join(Dir(), "Recordings") }

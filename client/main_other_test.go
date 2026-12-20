//go:build !windows

package main

import "testing"

// Without a config folder for the user there is no default settings file:
// the program must not fall back to a folder in the shared temp directory.
func TestNoConfigFolderNeedsConfigOption(t *testing.T) {
	t.Setenv("HOME", "")
	t.Setenv("XDG_CONFIG_HOME", "")
	if code := run([]string{"import", "srt://stream.example.com:9000?passphrase=correct-horse-battery"}); code != 2 {
		t.Fatalf("exit code %d, want 2", code)
	}
	if code := run([]string{"version"}); code != 0 {
		t.Fatalf("version: exit code %d", code)
	}
}

package main

import (
	"path/filepath"
	"testing"

	"audiostack-link/internal/config"
)

func TestImportCommand(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	url := "srt://stream.example.com:9000?passphrase=correct-horse-battery&latency=450"

	// Options after the address.
	if code := run([]string{"import", url, "-config", path}); code != 0 {
		t.Fatalf("exit code %d", code)
	}
	cfg, found, err := config.Load(path)
	if err != nil || !found {
		t.Fatalf("found=%v err=%v", found, err)
	}
	if cfg.Host != "stream.example.com" || cfg.Port != 9000 || cfg.LatencyMs != 450 || cfg.Passphrase != "correct-horse-battery" {
		t.Errorf("imported config: %+v", cfg)
	}

	// Options before the address, importing over existing settings: the audio
	// choices stay.
	cfg.Device, cfg.Codec, cfg.BitrateKbps = config.DeviceTestTone, config.CodecMP2, 384
	if err := config.Save(path, cfg); err != nil {
		t.Fatal(err)
	}
	if code := run([]string{"import", "-config", path, "srt://other.example:9001?passphrase=0123456789"}); code != 0 {
		t.Fatalf("exit code %d", code)
	}
	cfg, _, _ = config.Load(path)
	if cfg.Host != "other.example" || cfg.Device != config.DeviceTestTone || cfg.Codec != config.CodecMP2 {
		t.Errorf("after second import: %+v", cfg)
	}

	// A connection file.
	file := filepath.Join(dir, "studio-a.json")
	writeFile(t, file, `{"audiostack":1,"name":"Studio A","host":"file.example","port":9002,"passphrase":"0123456789","latencyMs":300,"streamId":""}`)
	if code := run([]string{"import", file, "-config", path}); code != 0 {
		t.Fatalf("exit code %d", code)
	}
	cfg, _, _ = config.Load(path)
	if cfg.Host != "file.example" || cfg.Name != "Studio A" {
		t.Errorf("after file import: %+v", cfg)
	}

	// Bad input leaves the settings alone and fails.
	before := cfg
	if code := run([]string{"import", "srt://x.example:9000?passphrase=short", "-config", path}); code == 0 {
		t.Error("a too short passphrase was accepted")
	}
	if code := run([]string{"import", filepath.Join(dir, "missing.json"), "-config", path}); code == 0 {
		t.Error("a missing file was accepted")
	}
	if code := run([]string{"import", "-config", path}); code != 2 {
		t.Errorf("import without an address: exit code %d, want 2", code)
	}
	cfg, _, _ = config.Load(path)
	if cfg != before {
		t.Errorf("a failed import changed the settings: %+v", cfg)
	}
}

func TestOptionsBeforeCommand(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	if code := run([]string{"-config", path, "import", "srt://stream.example:9000?passphrase=0123456789abcdef"}); code != 0 {
		t.Fatalf("options before the command: exit code %d", code)
	}
	if code := run([]string{"-config", path, "version"}); code != 0 {
		t.Fatalf("version after an option: exit code %d", code)
	}
}

func TestCommandLineErrors(t *testing.T) {
	if code := run([]string{"frobnicate"}); code != 2 {
		t.Errorf("unknown command: exit code %d", code)
	}
	if code := run([]string{"version", "extra"}); code != 2 {
		t.Errorf("unexpected argument: exit code %d", code)
	}
	if code := run([]string{"run", "-listen", "0.0.0.0:8765"}); code != 2 {
		t.Errorf("a public listen address must be refused, exit code %d", code)
	}
	if code := run([]string{"version"}); code != 0 {
		t.Errorf("version: exit code %d", code)
	}
}

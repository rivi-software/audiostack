package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func valid() Config {
	c := Default()
	c.Host = "stream.example.com"
	c.Port = 9000
	c.Passphrase = "correct-horse-battery"
	c.Device = DeviceTestTone
	return c
}

func TestValidate(t *testing.T) {
	if err := valid().Validate(); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}
	cases := []struct {
		name   string
		change func(*Config)
		want   string
	}{
		{"no host", func(c *Config) { c.Host = "" }, "host is not set"},
		{"host with path", func(c *Config) { c.Host = "example.com/x" }, "not a valid host"},
		{"port 0", func(c *Config) { c.Port = 0 }, "port"},
		{"port too high", func(c *Config) { c.Port = 70000 }, "port"},
		{"short passphrase", func(c *Config) { c.Passphrase = "short" }, "10 to 79"},
		{"long passphrase", func(c *Config) { c.Passphrase = strings.Repeat("x", 80) }, "10 to 79"},
		{"latency low", func(c *Config) { c.LatencyMs = 5 }, "latency"},
		{"latency high", func(c *Config) { c.LatencyMs = 9000 }, "latency"},
		{"no device", func(c *Config) { c.Device = "" }, "no audio device"},
		{"bad codec", func(c *Config) { c.Codec = "flac" }, "unknown codec"},
	}
	for _, tc := range cases {
		c := valid()
		tc.change(&c)
		err := c.Validate()
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: got %v, want an error containing %q", tc.name, err, tc.want)
		}
	}
	// The limits themselves are allowed.
	c := valid()
	c.Passphrase = strings.Repeat("x", 10)
	if err := c.Validate(); err != nil {
		t.Errorf("10 characters: %v", err)
	}
	c.Passphrase = strings.Repeat("x", 79)
	if err := c.Validate(); err != nil {
		t.Errorf("79 characters: %v", err)
	}
}

func TestParseImportJSON(t *testing.T) {
	// Exactly what the dashboard hands out.
	in := `{"audiostack":1,"name":"ZuidWest FM - Studio A","host":"stream.example.com","port":9000,"passphrase":"correct-horse-battery","latencyMs":300,"streamId":""}`
	got, err := ParseImport(in)
	if err != nil {
		t.Fatal(err)
	}
	want := Connection{Name: "ZuidWest FM - Studio A", Host: "stream.example.com", Port: 9000, Passphrase: "correct-horse-battery", LatencyMs: 300}
	if got != want {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}

	// A file saved by Notepad starts with a byte order mark.
	if _, err := ParseImport("\xef\xbb\xbf" + in + "\r\n"); err != nil {
		t.Errorf("BOM and CRLF: %v", err)
	}
	// latencyMs may be left out.
	got, err = ParseImport(`{"audiostack":1,"host":"h.example","port":9001,"passphrase":"0123456789","streamId":"studio-b"}`)
	if err != nil || got.LatencyMs != 300 || got.StreamID != "studio-b" {
		t.Errorf("defaults: %+v %v", got, err)
	}
}

func TestParseImportJSONRejects(t *testing.T) {
	cases := map[string]string{
		`{"host":"h","port":9000,"passphrase":"0123456789"}`:                "not an AudioStack connection file",
		`{"audiostack":2,"host":"h","port":9000,"passphrase":"0123456789"}`: "newer",
		`{"audiostack":1,"host":"h","port":9000,"passphrase":"short"}`:      "10 to 79",
		`{"audiostack":1,"host":"","port":9000,"passphrase":"0123456789"}`:  "host is not set",
		`{"audiostack":1,"host":"h","port":0,"passphrase":"0123456789"}`:    "port",
		`{"audiostack":1,`: "not a valid AudioStack connection file",
	}
	for in, want := range cases {
		if _, err := ParseImport(in); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: got %v, want an error containing %q", in, err, want)
		}
	}
}

func TestParseImportURL(t *testing.T) {
	got, err := ParseImport("  srt://stream.example.com:9000?passphrase=correct-horse-battery&latency=450&streamid=studio-a\n")
	if err != nil {
		t.Fatal(err)
	}
	want := Connection{Host: "stream.example.com", Port: 9000, Passphrase: "correct-horse-battery", LatencyMs: 450, StreamID: "studio-a"}
	if got != want {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}

	// Percent-encoded characters in the passphrase are decoded.
	got, err = ParseImport("srt://10.0.0.5:9001?passphrase=p%26ss%2Bw%3Drd%20123%25")
	if err != nil || got.Passphrase != "p&ss+w=rd 123%" || got.LatencyMs != 300 || got.Host != "10.0.0.5" {
		t.Errorf("encoded: %+v %v", got, err)
	}
	// IPv6 literal.
	got, err = ParseImport("srt://[2001:db8::1]:9000?passphrase=0123456789")
	if err != nil || got.Host != "2001:db8::1" || got.Port != 9000 {
		t.Errorf("ipv6: %+v %v", got, err)
	}
}

func TestParseImportURLRejects(t *testing.T) {
	cases := map[string]string{
		"":                        "nothing to import",
		"http://example.com:9000": "srt://",
		"stream.example.com:9000": "srt://",
		"srt://example.com?passphrase=0123456789":                   "no port",
		"srt://example.com:9000":                                    "10 to 79",
		"srt://example.com:9000?passphrase=0123456789&latency=fast": "not a number",
	}
	for in, want := range cases {
		if _, err := ParseImport(in); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%q: got %v, want an error containing %q", in, err, want)
		}
	}
}

func TestNormalize(t *testing.T) {
	c := Config{Codec: "nope", BitrateKbps: 7, SilenceThresholdDb: 5, SilenceSeconds: -3, ListenAddr: "0.0.0.0:80"}
	c.Normalize()
	if c.Codec != CodecOpus || c.BitrateKbps != 192 {
		t.Errorf("codec fallback: %s %d", c.Codec, c.BitrateKbps)
	}
	if c.LatencyMs != 300 || c.SilenceThresholdDb != -50 || c.SilenceSeconds != 0 {
		t.Errorf("defaults: %+v", c)
	}
	if c.ListenAddr != DefaultListenAddr {
		t.Errorf("a non-loopback listen address must be replaced, got %s", c.ListenAddr)
	}

	c = Config{Codec: CodecMP2, BitrateKbps: 192}
	c.Normalize()
	if c.BitrateKbps != 192 {
		t.Errorf("a valid bitrate must be kept, got %d", c.BitrateKbps)
	}
	c = Config{Codec: CodecAAC, BitrateKbps: 96}
	c.Normalize()
	if c.BitrateKbps != 256 {
		t.Errorf("an unsupported bitrate falls back to the codec default, got %d", c.BitrateKbps)
	}
}

func TestSaveLoad(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sub", "config.json")
	if _, found, err := Load(path); found || err != nil {
		t.Fatalf("missing file: found=%v err=%v", found, err)
	}
	want := valid()
	want.Name = "Studio A"
	want.Codec, want.BitrateKbps = CodecMP2, 384
	if err := Save(path, want); err != nil {
		t.Fatal(err)
	}
	got, found, err := Load(path)
	if err != nil || !found {
		t.Fatalf("found=%v err=%v", found, err)
	}
	if got != want {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
	if _, err := os.Stat(path + ".tmp"); !os.IsNotExist(err) {
		t.Error("the temporary file was left behind")
	}

	os.WriteFile(path, []byte("{not json"), 0o600)
	got, found, err = Load(path)
	if err == nil || !found {
		t.Fatalf("broken file: found=%v err=%v", found, err)
	}
	if got != Default() {
		t.Error("a broken file must yield the defaults")
	}
}

func TestIsLoopbackAddr(t *testing.T) {
	for _, ok := range []string{"127.0.0.1:8765", "localhost:9000", "[::1]:8765", "127.0.0.2:1"} {
		if !IsLoopbackAddr(ok) {
			t.Errorf("%s should be accepted", ok)
		}
	}
	for _, bad := range []string{"0.0.0.0:8765", ":8765", "192.168.1.5:8765", "example.com:80", "127.0.0.1", "127.0.0.1:-1", "127.0.0.1:70000", "127.0.0.1:x"} {
		if IsLoopbackAddr(bad) {
			t.Errorf("%s should be rejected", bad)
		}
	}
}

// A link planted at the temporary name must be replaced, not written through.
func TestSaveDoesNotWriteThroughPlantedLinks(t *testing.T) {
	dir := t.TempDir()
	victim := filepath.Join(t.TempDir(), "victim.txt")
	if err := os.WriteFile(victim, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "config.json")
	cases := map[string]func(link string) error{
		"hard link": func(link string) error { return os.Link(victim, link) },
		"symlink":   func(link string) error { return os.Symlink(victim, link) },
	}
	for name, plant := range cases {
		os.Remove(path + ".tmp")
		if err := plant(path + ".tmp"); err != nil {
			t.Skipf("%s: %v", name, err)
		}
		if err := Save(path, Default()); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if data, _ := os.ReadFile(victim); string(data) != "keep" {
			t.Fatalf("%s: the file behind the link was changed to %q", name, data)
		}
		if _, found, err := Load(path); err != nil || !found {
			t.Fatalf("%s: saved config not readable: found=%v err=%v", name, found, err)
		}
	}
}

// Package config holds the settings of AudioStack Link and the two import
// formats the AudioStack dashboard hands out (JSON file and srt:// URL).
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// Codec presets. Every preset is sent as one audio stream in MPEG-TS,
// 48 kHz stereo, which is what the server expects.
const (
	CodecOpus = "opus"
	CodecAAC  = "aac"
	CodecMP2  = "mp2"
	CodecPCM  = "pcm"
)

// DeviceTestTone is the built-in 1 kHz line-check source.
const DeviceTestTone = "test-tone"

// DefaultListenAddr is where the local settings page is served.
const DefaultListenAddr = "127.0.0.1:8765"

// CodecInfo describes one preset for the UI and for validation.
type CodecInfo struct {
	ID           string `json:"id"`
	Label        string `json:"label"`
	DefaultKbps  int    `json:"defaultKbps"`
	Bitrates     []int  `json:"bitrates"`
	Lossless     bool   `json:"lossless"`
	Experimental bool   `json:"experimental"`
}

// Codecs lists the presets in the order the UI shows them.
var Codecs = []CodecInfo{
	{ID: CodecOpus, Label: "Opus (recommended)", DefaultKbps: 192, Bitrates: []int{96, 128, 160, 192, 256, 320}},
	{ID: CodecAAC, Label: "AAC", DefaultKbps: 256, Bitrates: []int{128, 192, 256, 320}},
	{ID: CodecMP2, Label: "MP2 (broadcast classic)", DefaultKbps: 384, Bitrates: []int{192, 256, 320, 384}},
	{ID: CodecPCM, Label: "PCM lossless", DefaultKbps: 1536, Bitrates: nil, Lossless: true, Experimental: true},
}

// CodecByID returns the preset, or false when the id is unknown.
func CodecByID(id string) (CodecInfo, bool) {
	for _, c := range Codecs {
		if c.ID == id {
			return c, true
		}
	}
	return CodecInfo{}, false
}

// Config is everything the client stores on disk.
type Config struct {
	// Connection, normally imported from the dashboard.
	Name       string `json:"name"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Passphrase string `json:"passphrase"`
	LatencyMs  int    `json:"latencyMs"`
	StreamID   string `json:"streamId"`

	// Audio.
	Device      string `json:"device"`     // "test-tone" or "<kind>:<id>", see package devices
	DeviceName  string `json:"deviceName"` // friendly name, used to find a device again when its id changed
	Codec       string `json:"codec"`
	BitrateKbps int    `json:"bitrateKbps"`

	// Behaviour.
	AutoStart          bool    `json:"autoStart"` // start streaming when the program starts
	SilenceThresholdDb float64 `json:"silenceThresholdDb"`
	SilenceSeconds     int     `json:"silenceSeconds"`
	ListenAddr         string  `json:"listenAddr"`
}

// Default returns a config with sane values and no server yet.
func Default() Config {
	return Config{
		LatencyMs:          300,
		Codec:              CodecOpus,
		BitrateKbps:        192,
		AutoStart:          true,
		SilenceThresholdDb: -50,
		SilenceSeconds:     10,
		ListenAddr:         DefaultListenAddr,
	}
}

// Normalize fills in defaults for missing or out-of-range optional values.
// It never touches the connection fields.
func (c *Config) Normalize() {
	c.Name = strings.TrimSpace(c.Name)
	c.Host = strings.TrimSpace(c.Host)
	c.StreamID = strings.TrimSpace(c.StreamID)
	if c.LatencyMs == 0 {
		c.LatencyMs = 300
	}
	info, ok := CodecByID(c.Codec)
	if !ok {
		info, _ = CodecByID(CodecOpus)
		c.Codec = info.ID
		c.BitrateKbps = info.DefaultKbps
	}
	if info.Lossless {
		c.BitrateKbps = info.DefaultKbps
	} else if !containsInt(info.Bitrates, c.BitrateKbps) {
		c.BitrateKbps = info.DefaultKbps
	}
	if c.SilenceThresholdDb >= 0 || c.SilenceThresholdDb < -100 {
		c.SilenceThresholdDb = -50
	}
	if c.SilenceSeconds < 0 {
		c.SilenceSeconds = 0
	}
	if c.SilenceSeconds > 3600 {
		c.SilenceSeconds = 3600
	}
	if !IsLoopbackAddr(c.ListenAddr) {
		c.ListenAddr = DefaultListenAddr
	}
}

// ValidateConnection checks the server settings.
func (c Config) ValidateConnection() error {
	if c.Host == "" {
		return errors.New("server host is not set")
	}
	if strings.ContainsAny(c.Host, " /?#@") {
		return fmt.Errorf("server host %q is not a valid host name", c.Host)
	}
	if c.Port < 1 || c.Port > 65535 {
		return fmt.Errorf("server port %d is not between 1 and 65535", c.Port)
	}
	if n := len(c.Passphrase); n < 10 || n > 79 {
		return fmt.Errorf("passphrase must be 10 to 79 characters, it has %d", n)
	}
	if c.LatencyMs < 20 || c.LatencyMs > 8000 {
		return fmt.Errorf("latency %d ms is not between 20 and 8000", c.LatencyMs)
	}
	if len(c.StreamID) > 512 {
		return errors.New("stream id is longer than 512 characters")
	}
	return nil
}

// Validate checks everything needed to start streaming.
func (c Config) Validate() error {
	if err := c.ValidateConnection(); err != nil {
		return err
	}
	if c.Device == "" {
		return errors.New("no audio device selected")
	}
	if _, ok := CodecByID(c.Codec); !ok {
		return fmt.Errorf("unknown codec %q", c.Codec)
	}
	return nil
}

// Target is "host:port" for display.
func (c Config) Target() string {
	if c.Host == "" {
		return ""
	}
	return net.JoinHostPort(c.Host, strconv.Itoa(c.Port))
}

// Connection is the part of the config that an import replaces.
type Connection struct {
	Name       string
	Host       string
	Port       int
	Passphrase string
	LatencyMs  int
	StreamID   string
}

// ApplyConnection copies imported server settings into the config.
func (c *Config) ApplyConnection(in Connection) {
	c.Name = in.Name
	c.Host = in.Host
	c.Port = in.Port
	c.Passphrase = in.Passphrase
	c.LatencyMs = in.LatencyMs
	c.StreamID = in.StreamID
}

// ParseImport accepts what the dashboard gives out: the content of the JSON
// file, or an srt:// URL.
func ParseImport(text string) (Connection, error) {
	text = strings.TrimSpace(strings.TrimPrefix(text, "\xef\xbb\xbf"))
	if text == "" {
		return Connection{}, errors.New("nothing to import")
	}
	var conn Connection
	var err error
	if strings.HasPrefix(text, "{") {
		conn, err = parseImportJSON(text)
	} else {
		conn, err = parseImportURL(text)
	}
	if err != nil {
		return Connection{}, err
	}
	probe := Config{Host: conn.Host, Port: conn.Port, Passphrase: conn.Passphrase, LatencyMs: conn.LatencyMs, StreamID: conn.StreamID}
	if err := probe.ValidateConnection(); err != nil {
		return Connection{}, err
	}
	return conn, nil
}

func parseImportJSON(text string) (Connection, error) {
	var f struct {
		AudioStack int    `json:"audiostack"`
		Name       string `json:"name"`
		Host       string `json:"host"`
		Port       int    `json:"port"`
		Passphrase string `json:"passphrase"`
		LatencyMs  *int   `json:"latencyMs"`
		StreamID   string `json:"streamId"`
	}
	if err := json.Unmarshal([]byte(text), &f); err != nil {
		return Connection{}, fmt.Errorf("not a valid AudioStack connection file: %w", err)
	}
	if f.AudioStack == 0 {
		return Connection{}, errors.New("not an AudioStack connection file (the \"audiostack\" field is missing)")
	}
	if f.AudioStack != 1 {
		return Connection{}, fmt.Errorf("connection file version %d is newer than this program understands, please update AudioStack Link", f.AudioStack)
	}
	latency := 300
	if f.LatencyMs != nil {
		latency = *f.LatencyMs
	}
	return Connection{
		Name:       strings.TrimSpace(f.Name),
		Host:       strings.TrimSpace(f.Host),
		Port:       f.Port,
		Passphrase: f.Passphrase,
		LatencyMs:  latency,
		StreamID:   strings.TrimSpace(f.StreamID),
	}, nil
}

func parseImportURL(text string) (Connection, error) {
	u, err := url.Parse(text)
	if err != nil {
		return Connection{}, fmt.Errorf("not a valid srt:// address: %w", err)
	}
	if !strings.EqualFold(u.Scheme, "srt") {
		return Connection{}, errors.New("expected an AudioStack connection file or an address starting with srt://")
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil {
		return Connection{}, errors.New("the srt:// address has no port")
	}
	q := u.Query()
	latency := 300
	if v := q.Get("latency"); v != "" {
		if latency, err = strconv.Atoi(v); err != nil {
			return Connection{}, fmt.Errorf("latency %q is not a number of milliseconds", v)
		}
	}
	return Connection{
		Name:       strings.TrimSpace(q.Get("name")),
		Host:       u.Hostname(),
		Port:       port,
		Passphrase: q.Get("passphrase"),
		LatencyMs:  latency,
		StreamID:   strings.TrimSpace(q.Get("streamid")),
	}, nil
}

// Load reads the config file. A missing file is not an error: the defaults
// are returned and found is false.
func Load(path string) (cfg Config, found bool, err error) {
	cfg = Default()
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return cfg, false, nil
	}
	if err != nil {
		return cfg, false, err
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return Default(), true, fmt.Errorf("%s is not valid JSON: %w", path, err)
	}
	cfg.Normalize()
	return cfg, true, nil
}

// Save writes the config through a temporary file, so a crash never leaves a
// half-written config behind. The file holds the passphrase, so it is not
// world-readable where the OS supports that.
func Save(path string, cfg Config) error {
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

// IsLoopbackAddr reports whether addr is "host:port" on a loopback address.
// The settings page has no login, so it must never listen anywhere else.
func IsLoopbackAddr(addr string) bool {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	// Port 0 lets the OS pick a free port.
	if p, err := strconv.Atoi(port); err != nil || p < 0 || p > 65535 {
		return false
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func containsInt(list []int, v int) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

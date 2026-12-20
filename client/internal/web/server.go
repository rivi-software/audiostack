// Package web serves the local settings page and its JSON API.
//
// There is no login. The page is only reachable from this computer, and every
// request is checked so that a web site open in the user's browser cannot
// talk to it (DNS rebinding, cross-site requests).
package web

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"audiostack-link/internal/config"
	"audiostack-link/internal/devices"
	"audiostack-link/internal/engine"
	"audiostack-link/internal/ffmpeg"
	"audiostack-link/internal/logbuf"
	"audiostack-link/internal/store"
)

//go:embed static
var staticFiles embed.FS

// Platform is what differs between Windows tray mode, the Windows service and
// a plain console run.
type Platform interface {
	Mode() string // "tray", "service" or "console"
	StartWithOSSupported() bool
	StartWithOSEnabled() bool
	SetStartWithOS(on bool) error
	// CanOpen reports whether Open can show a folder to someone, which a
	// Windows service cannot.
	CanOpen() bool
	Open(path string) error
}

// Server is the settings page.
type Server struct {
	Store    *store.Store
	Engine   *engine.Engine
	Log      *logbuf.Ring
	Platform Platform
	Version  string

	devMu   sync.Mutex
	devList []devices.Device
	devErr  string
	devAt   time.Time
}

// Handler returns the HTTP handler with all checks in place.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/state", s.handleState)
	mux.HandleFunc("PUT /api/config", s.handlePutConfig)
	mux.HandleFunc("POST /api/import", s.handleImport)
	mux.HandleFunc("GET /api/devices", s.handleDevices)
	mux.HandleFunc("POST /api/start", s.handleStart)
	mux.HandleFunc("POST /api/stop", s.handleStop)
	mux.HandleFunc("PUT /api/startwithos", s.handleStartWithOS)
	mux.HandleFunc("GET /api/logs", s.handleLogs)
	mux.HandleFunc("POST /api/recordings/open", s.handleOpenRecordings)
	mux.HandleFunc("GET /api/events", s.handleEvents)

	static, err := fs.Sub(staticFiles, "static")
	if err != nil {
		panic(err)
	}
	mux.Handle("GET /", http.FileServer(http.FS(static)))
	return guard(mux)
}

// guard rejects everything that does not come from a page served by this
// program on this computer.
func guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// DNS rebinding: an attacker's host name can be made to point at
		// 127.0.0.1, but the browser then still sends that name as Host.
		if !isLocalHost(r.Host) {
			http.Error(w, "forbidden: this page only answers to localhost", http.StatusForbidden)
			return
		}
		// Cross-site requests from a page in the user's browser.
		if origin := r.Header.Get("Origin"); origin != "" && !isLocalOrigin(origin) {
			http.Error(w, "forbidden: cross-site request", http.StatusForbidden)
			return
		}
		if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
			http.Error(w, "forbidden: cross-site request", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			// A plain HTML form cannot send this content type, so a request
			// that has it went through the browser's same-origin rules.
			if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
				http.Error(w, "unsupported media type: send application/json", http.StatusUnsupportedMediaType)
				return
			}
		}
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			h.Set("Cache-Control", "no-store")
		} else {
			h.Set("Cache-Control", "no-cache")
		}
		next.ServeHTTP(w, r)
	})
}

func isLocalHost(hostport string) bool {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func isLocalOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	return isLocalHost(u.Host)
}

// publicConfig is the config as the page sees it: without the passphrase.
type publicConfig struct {
	config.Config
	Passphrase    string `json:"passphrase"` // always empty on the way out
	PassphraseSet bool   `json:"passphraseSet"`
}

type stateResponse struct {
	Version     string              `json:"version"`
	Mode        string              `json:"mode"`
	OS          string              `json:"os"`
	Running     bool                `json:"running"`
	Ready       bool                `json:"ready"`              // settings are complete enough to start
	NotReady    string              `json:"notReady,omitempty"` // why not
	Status      engine.Status       `json:"status"`
	Config      publicConfig        `json:"config"`
	ConfigPath  string              `json:"configPath"`
	Codecs      []config.CodecInfo  `json:"codecs"`
	FFmpeg      ffmpeg.Info         `json:"ffmpeg"`
	StartWithOS startWithOSResponse `json:"startWithOS"`
	// What the page needs to offer the settings.
	DefaultRecordDir string `json:"defaultRecordDir"`
	CanOpen          bool   `json:"canOpen"`
	MinGainDb        int    `json:"minGainDb"`
	MaxGainDb        int    `json:"maxGainDb"`
	// What the last saved change did to a running stream, see engine.Change.
	Change engine.Change `json:"change,omitempty"`
}

type startWithOSResponse struct {
	Supported bool `json:"supported"`
	Enabled   bool `json:"enabled"`
}

func (s *Server) state() stateResponse {
	cfg := s.Store.Get()
	validation := cfg.Validate()
	// The passphrase never leaves this program. The page only learns whether
	// one is saved.
	public := publicConfig{Config: cfg, PassphraseSet: cfg.Passphrase != ""}
	public.Config.Passphrase = ""
	resp := stateResponse{
		Version:    s.Version,
		Mode:       s.Platform.Mode(),
		OS:         runtime.GOOS,
		Running:    s.Engine.Running(),
		Status:     s.Engine.Status(),
		Config:     public,
		ConfigPath: s.Store.Path(),
		Codecs:     config.Codecs,
		FFmpeg:     s.Engine.FFmpeg(),
		StartWithOS: startWithOSResponse{
			Supported: s.Platform.StartWithOSSupported(),
		},
		DefaultRecordDir: config.DefaultRecordDir(),
		CanOpen:          s.Platform.CanOpen(),
		MinGainDb:        config.MinGainDb,
		MaxGainDb:        config.MaxGainDb,
	}
	if resp.StartWithOS.Supported {
		resp.StartWithOS.Enabled = s.Platform.StartWithOSEnabled()
	}
	if validation != nil {
		resp.NotReady = sentence(validation)
	} else {
		resp.Ready = true
	}
	return resp
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func readJSON(r *http.Request, v any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return nil
	}
	return json.Unmarshal(body, v)
}

func (s *Server) handleState(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.state())
}

// configPatch has pointers so that a field the page did not send stays as it
// is. An empty passphrase means: keep the saved one.
type configPatch struct {
	Name               *string  `json:"name"`
	Host               *string  `json:"host"`
	Port               *int     `json:"port"`
	Passphrase         *string  `json:"passphrase"`
	LatencyMs          *int     `json:"latencyMs"`
	StreamID           *string  `json:"streamId"`
	Device             *string  `json:"device"`
	DeviceName         *string  `json:"deviceName"`
	Codec              *string  `json:"codec"`
	BitrateKbps        *int     `json:"bitrateKbps"`
	AutoStart          *bool    `json:"autoStart"`
	SilenceThresholdDb *float64 `json:"silenceThresholdDb"`
	SilenceSeconds     *int     `json:"silenceSeconds"`

	InputGainDb *float64 `json:"inputGainDb"`
	Channels    *string  `json:"channels"`
	Limiter     *bool    `json:"limiter"`

	RecordEnabled        *bool   `json:"recordEnabled"`
	RecordDir            *string `json:"recordDir"`
	RecordFormat         *string `json:"recordFormat"`
	RecordSegmentMinutes *int    `json:"recordSegmentMinutes"`
	RecordKeepDays       *int    `json:"recordKeepDays"`
}

func (s *Server) handlePutConfig(w http.ResponseWriter, r *http.Request) {
	var p configPatch
	if err := readJSON(r, &p); err != nil {
		writeError(w, http.StatusBadRequest, "The request is not valid JSON.")
		return
	}
	_, err := s.Store.Update(func(c *config.Config) error {
		// The service writes and deletes recordings as SYSTEM, and this page
		// has no login: a user must not choose the folder where that happens.
		if p.RecordDir != nil && s.Platform.Mode() == "service" && strings.TrimSpace(*p.RecordDir) != c.RecordDir {
			return fmt.Errorf("the recording folder cannot be changed here while the service is installed; an administrator can set recordDir in %s", config.Dir())
		}
		setStr(&c.Name, p.Name)
		setStr(&c.Host, p.Host)
		setInt(&c.Port, p.Port)
		if p.Passphrase != nil && *p.Passphrase != "" {
			c.Passphrase = *p.Passphrase
		}
		setInt(&c.LatencyMs, p.LatencyMs)
		setStr(&c.StreamID, p.StreamID)
		setStr(&c.Device, p.Device)
		setStr(&c.DeviceName, p.DeviceName)
		setStr(&c.Codec, p.Codec)
		setInt(&c.BitrateKbps, p.BitrateKbps)
		if p.AutoStart != nil {
			c.AutoStart = *p.AutoStart
		}
		if p.SilenceThresholdDb != nil {
			c.SilenceThresholdDb = *p.SilenceThresholdDb
		}
		setInt(&c.SilenceSeconds, p.SilenceSeconds)
		if p.InputGainDb != nil {
			c.InputGainDb = *p.InputGainDb
		}
		setStr(&c.Channels, p.Channels)
		setBool(&c.Limiter, p.Limiter)
		setBool(&c.RecordEnabled, p.RecordEnabled)
		setStr(&c.RecordDir, p.RecordDir)
		setStr(&c.RecordFormat, p.RecordFormat)
		setInt(&c.RecordSegmentMinutes, p.RecordSegmentMinutes)
		setInt(&c.RecordKeepDays, p.RecordKeepDays)

		if p.Channels != nil {
			switch *p.Channels {
			case config.ChannelsStereo, config.ChannelsLeft, config.ChannelsRight, config.ChannelsMono:
			default:
				return fmt.Errorf("unknown channel choice %q", *p.Channels)
			}
		}
		if p.RecordFormat != nil && *p.RecordFormat != config.RecordFLAC && *p.RecordFormat != config.RecordOpus {
			return fmt.Errorf("unknown recording format %q", *p.RecordFormat)
		}
		if err := c.ValidateRecording(); err != nil {
			return err
		}
		if p.Codec != nil {
			if _, ok := config.CodecByID(*p.Codec); !ok {
				return fmt.Errorf("unknown codec %q", *p.Codec)
			}
		}
		// A half-filled connection may be saved while the user is still
		// typing, but values that are present must make sense.
		if c.Host != "" || c.Passphrase != "" || c.Port != 0 {
			c.Normalize()
			if err := c.ValidateConnection(); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		writeError(w, http.StatusBadRequest, sentence(err))
		return
	}
	resp := s.state()
	resp.Change = s.Engine.Reconfigure()
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleImport(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Text string `json:"text"`
	}
	if err := readJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "The request is not valid JSON.")
		return
	}
	conn, err := config.ParseImport(body.Text)
	if err != nil {
		writeError(w, http.StatusBadRequest, sentence(err))
		return
	}
	if _, err := s.Store.Update(func(c *config.Config) error {
		c.ApplyConnection(conn)
		return nil
	}); err != nil {
		writeError(w, http.StatusInternalServerError, "The settings could not be saved: "+sentence(err))
		return
	}
	s.Log.Addf("Imported connection settings for %s.", net.JoinHostPort(conn.Host, strconv.Itoa(conn.Port)))
	resp := s.state()
	resp.Change = s.Engine.Reconfigure()
	writeJSON(w, http.StatusOK, resp)
}

// handleOpenRecordings shows the recordings folder in Explorer or Finder.
func (s *Server) handleOpenRecordings(w http.ResponseWriter, r *http.Request) {
	if !s.Platform.CanOpen() {
		writeError(w, http.StatusBadRequest, "Folders cannot be shown in this mode. The recordings are in "+s.Store.Get().RecordingDir()+".")
		return
	}
	dir := s.Store.Get().RecordingDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, sentence(err))
		return
	}
	if err := s.Platform.Open(dir); err != nil {
		writeError(w, http.StatusInternalServerError, "The folder could not be shown: "+sentence(err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"dir": dir})
}

func (s *Server) handleStart(w http.ResponseWriter, r *http.Request) {
	if err := s.Store.Get().Validate(); err != nil {
		writeError(w, http.StatusBadRequest, sentence(err))
		return
	}
	s.Engine.Start()
	writeJSON(w, http.StatusOK, s.state())
}

func (s *Server) handleStop(w http.ResponseWriter, r *http.Request) {
	s.Engine.Stop()
	writeJSON(w, http.StatusOK, s.state())
}

func (s *Server) handleStartWithOS(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled bool `json:"enabled"`
	}
	if err := readJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "The request is not valid JSON.")
		return
	}
	if !s.Platform.StartWithOSSupported() {
		writeError(w, http.StatusBadRequest, "Starting with the system is not available in this mode.")
		return
	}
	if err := s.Platform.SetStartWithOS(body.Enabled); err != nil {
		writeError(w, http.StatusInternalServerError, sentence(err))
		return
	}
	writeJSON(w, http.StatusOK, s.state())
}

func (s *Server) handleDevices(w http.ResponseWriter, r *http.Request) {
	refresh := r.URL.Query().Get("refresh") != ""
	list, errText := s.deviceList(r.Context(), refresh)
	writeJSON(w, http.StatusOK, map[string]any{"devices": list, "error": errText})
}

// deviceList asks ffmpeg for the devices. Listing takes a second or two on
// Windows, so the result is kept for a short while.
func (s *Server) deviceList(ctx context.Context, refresh bool) ([]devices.Device, string) {
	s.devMu.Lock()
	defer s.devMu.Unlock()
	if !refresh && s.devList != nil && time.Since(s.devAt) < 30*time.Second {
		return s.devList, s.devErr
	}
	ff := s.Engine.FFmpeg()
	if ff.Path == "" {
		s.devList, s.devErr, s.devAt = []devices.Device{devices.TestTone}, ff.Problem, time.Now()
		return s.devList, s.devErr
	}
	list, err := devices.List(ctx, ff.Path)
	s.devList, s.devErr, s.devAt = list, "", time.Now()
	if err != nil && len(list) <= 1 {
		s.devErr = "No audio devices were found."
	}
	return s.devList, s.devErr
}

func (s *Server) handleLogs(w http.ResponseWriter, r *http.Request) {
	after, _ := strconv.ParseUint(r.URL.Query().Get("after"), 10, 64)
	lines := s.Log.Since(after)
	if lines == nil {
		lines = []logbuf.Line{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"lines": lines})
}

// handleEvents is a server-sent-events stream with three event types:
// "status" on every change, "levels" twenty times a second while streaming,
// and "log" for new log lines.
func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming is not supported")
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store")
	h.Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)

	send := func(event string, v any) bool {
		data, err := json.Marshal(v)
		if err != nil {
			return true
		}
		if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, data); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}

	ch, unsubscribe := s.Engine.Subscribe(true)
	defer unsubscribe()

	type statusEvent struct {
		engine.Status
		Running bool `json:"running"`
	}
	if !send("status", statusEvent{s.Engine.Status(), s.Engine.Running()}) {
		return
	}

	logSeq, _ := strconv.ParseUint(r.URL.Query().Get("logAfter"), 10, 64)
	logTick := time.NewTicker(500 * time.Millisecond)
	defer logTick.Stop()
	keepAlive := time.NewTicker(15 * time.Second)
	defer keepAlive.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case ev := <-ch:
			switch {
			case ev.Levels != nil:
				if !send("levels", ev.Levels) {
					return
				}
			case ev.Status != nil:
				if !send("status", statusEvent{*ev.Status, ev.Status.State != engine.StateStopped}) {
					return
				}
			}
		case <-logTick.C:
			lines := s.Log.Since(logSeq)
			if len(lines) == 0 {
				continue
			}
			logSeq = lines[len(lines)-1].Seq
			if !send("log", lines) {
				return
			}
		case <-keepAlive.C:
			if _, err := io.WriteString(w, ": keep-alive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// Listen opens the page's port. The address must be loopback.
func Listen(addr string) (net.Listener, error) {
	if !config.IsLoopbackAddr(addr) {
		return nil, errors.New("the settings page may only listen on a loopback address such as 127.0.0.1:8765")
	}
	return net.Listen("tcp", addr)
}

// Serve runs until the listener is closed.
func (s *Server) Serve(l net.Listener) error {
	srv := &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		// No write timeout: /api/events stays open for as long as the page is.
	}
	err := srv.Serve(l)
	if errors.Is(err, http.ErrServerClosed) || errors.Is(err, net.ErrClosed) {
		return nil
	}
	return err
}

func setStr(dst *string, src *string) {
	if src != nil {
		*dst = *src
	}
}

func setBool(dst *bool, src *bool) {
	if src != nil {
		*dst = *src
	}
}

func setInt(dst *int, src *int) {
	if src != nil {
		*dst = *src
	}
}

// sentence makes an error readable as a line on the page.
func sentence(err error) string {
	s := err.Error()
	if s == "" {
		return s
	}
	s = strings.ToUpper(s[:1]) + s[1:]
	if !strings.HasSuffix(s, ".") {
		s += "."
	}
	return s
}

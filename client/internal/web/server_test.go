package web

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"audiostack-link/internal/config"
	"audiostack-link/internal/engine"
	"audiostack-link/internal/ffmpeg"
	"audiostack-link/internal/logbuf"
	"audiostack-link/internal/store"
)

type fakePlatform struct {
	startWithOS bool
	mode        string // "" is console
}

func (p *fakePlatform) Mode() string {
	if p.mode == "" {
		return "console"
	}
	return p.mode
}
func (p *fakePlatform) StartWithOSSupported() bool { return true }
func (p *fakePlatform) StartWithOSEnabled() bool   { return p.startWithOS }
func (p *fakePlatform) CanOpen() bool              { return false }
func (p *fakePlatform) Open(string) error          { return nil }
func (p *fakePlatform) SetStartWithOS(on bool) error {
	p.startWithOS = on
	return nil
}

const secret = "correct-horse-battery"

func newServer(t *testing.T) (*Server, http.Handler) {
	t.Helper()
	st, _, err := store.Open(filepath.Join(t.TempDir(), "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	log := logbuf.New(100)
	// No ffmpeg: these tests never start a stream.
	eng := engine.New(log, ffmpeg.Info{Problem: "no ffmpeg in tests"}, st.Get)
	s := &Server{Store: st, Engine: eng, Log: log, Platform: &fakePlatform{}, Version: "test"}
	return s, s.Handler()
}

type reqOpt func(*http.Request)

func do(h http.Handler, method, path, body string, opts ...reqOpt) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "http://127.0.0.1:8765"+path, strings.NewReader(body))
	if method != http.MethodGet {
		req.Header.Set("Content-Type", "application/json")
	}
	for _, o := range opts {
		o(req)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func host(h string) reqOpt      { return func(r *http.Request) { r.Host = h } }
func header(k, v string) reqOpt { return func(r *http.Request) { r.Header.Set(k, v) } }
func decode(t *testing.T, rec *httptest.ResponseRecorder, v any) {
	t.Helper()
	if err := json.Unmarshal(rec.Body.Bytes(), v); err != nil {
		t.Fatalf("bad JSON %q: %v", rec.Body.String(), err)
	}
}

func TestGuardHost(t *testing.T) {
	_, h := newServer(t)
	for _, ok := range []string{"127.0.0.1:8765", "localhost:8765", "[::1]:8765", "LOCALHOST:8765"} {
		if rec := do(h, "GET", "/api/state", "", host(ok)); rec.Code != http.StatusOK {
			t.Errorf("Host %s: got %d, want 200", ok, rec.Code)
		}
	}
	// DNS rebinding: the attacker's name resolves to 127.0.0.1, but the
	// browser still sends the attacker's name as Host.
	for _, bad := range []string{"evil.example:8765", "evil.example", "127.0.0.1.evil.example:8765", "192.168.1.20:8765", ""} {
		if rec := do(h, "GET", "/api/state", "", host(bad)); rec.Code != http.StatusForbidden {
			t.Errorf("Host %q: got %d, want 403", bad, rec.Code)
		}
		if rec := do(h, "GET", "/", "", host(bad)); rec.Code != http.StatusForbidden {
			t.Errorf("Host %q on the page: got %d, want 403", bad, rec.Code)
		}
	}
}

func TestGuardCrossSite(t *testing.T) {
	s, h := newServer(t)
	if rec := do(h, "POST", "/api/stop", "{}", header("Origin", "http://127.0.0.1:8765")); rec.Code != http.StatusOK {
		t.Errorf("own origin: got %d", rec.Code)
	}
	for _, origin := range []string{"https://evil.example", "http://evil.example:8765", "null", "file://"} {
		if rec := do(h, "POST", "/api/stop", "{}", header("Origin", origin)); rec.Code != http.StatusForbidden {
			t.Errorf("Origin %s: got %d, want 403", origin, rec.Code)
		}
	}
	if rec := do(h, "POST", "/api/stop", "{}", header("Sec-Fetch-Site", "cross-site")); rec.Code != http.StatusForbidden {
		t.Errorf("Sec-Fetch-Site cross-site: got %d, want 403", rec.Code)
	}
	if rec := do(h, "GET", "/api/state", "", header("Sec-Fetch-Site", "same-site")); rec.Code != http.StatusForbidden {
		t.Errorf("Sec-Fetch-Site same-site: got %d, want 403", rec.Code)
	}
	// A plain HTML form cannot send JSON. Such a POST must not change anything.
	rec := do(h, "PUT", "/api/config", "host=evil.example", header("Content-Type", "application/x-www-form-urlencoded"))
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Errorf("form post: got %d, want 415", rec.Code)
	}
	if got := s.Store.Get().Host; got != "" {
		t.Errorf("a rejected request changed the config: host=%q", got)
	}
}

func TestPassphraseNeverLeaves(t *testing.T) {
	s, h := newServer(t)
	body := `{"host":"stream.example.com","port":9000,"passphrase":"` + secret + `","device":"test-tone"}`
	rec := do(h, "PUT", "/api/config", body)
	if rec.Code != http.StatusOK {
		t.Fatalf("save: %d %s", rec.Code, rec.Body)
	}
	if s.Store.Get().Passphrase != secret {
		t.Fatal("passphrase not saved")
	}
	for _, path := range []string{"/api/state", "/api/logs", "/api/devices"} {
		rec := do(h, "GET", path, "")
		if strings.Contains(rec.Body.String(), secret) {
			t.Errorf("%s leaks the passphrase: %s", path, rec.Body)
		}
	}
	if strings.Contains(rec.Body.String(), secret) {
		t.Errorf("the save response leaks the passphrase: %s", rec.Body)
	}
	var st stateResponse
	decode(t, do(h, "GET", "/api/state", ""), &st)
	if !st.Config.PassphraseSet || st.Config.Passphrase != "" {
		t.Errorf("passphraseSet=%v passphrase=%q", st.Config.PassphraseSet, st.Config.Passphrase)
	}
	if !st.Ready {
		t.Errorf("config should be ready to start: %s", st.NotReady)
	}
}

func TestPutConfigKeepsWhatIsNotSent(t *testing.T) {
	s, h := newServer(t)
	do(h, "PUT", "/api/config", `{"host":"stream.example.com","port":9000,"passphrase":"`+secret+`","device":"test-tone","codec":"mp2","bitrateKbps":384}`)

	// The page sends an empty passphrase when the user did not type a new one.
	rec := do(h, "PUT", "/api/config", `{"name":"Studio A","passphrase":"","latencyMs":500}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	c := s.Store.Get()
	if c.Passphrase != secret || c.Host != "stream.example.com" || c.Codec != "mp2" || c.BitrateKbps != 384 {
		t.Errorf("fields that were not sent changed: %+v", c)
	}
	if c.Name != "Studio A" || c.LatencyMs != 500 {
		t.Errorf("sent fields not applied: %+v", c)
	}

	// Saved to disk too.
	onDisk, found, err := config.Load(s.Store.Path())
	if err != nil || !found || onDisk != c {
		t.Errorf("disk differs from memory: %+v err=%v", onDisk, err)
	}
}

func TestPutConfigRejectsBadValues(t *testing.T) {
	s, h := newServer(t)
	cases := map[string]string{
		`{"host":"stream.example.com","port":9000,"passphrase":"short"}`:           "10 to 79",
		`{"host":"stream.example.com","port":99999,"passphrase":"` + secret + `"}`: "Server port",
		`{"codec":"flac"}`: "Unknown codec",
		`{not json`:        "not valid JSON",
	}
	for body, want := range cases {
		rec := do(h, "PUT", "/api/config", body)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), want) {
			t.Errorf("%s: got %d %s, want 400 containing %q", body, rec.Code, rec.Body, want)
		}
	}
	if s.Store.Get() != config.Default() {
		t.Errorf("a rejected save changed the config: %+v", s.Store.Get())
	}
}

func TestServiceRefusesANewRecordingFolder(t *testing.T) {
	s, h := newServer(t)
	s.Platform = &fakePlatform{mode: "service"}
	dir := filepath.Join(t.TempDir(), "elsewhere")
	rec := do(h, "PUT", "/api/config", `{"recordDir":`+strconv.Quote(dir)+`}`)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "recording folder") {
		t.Fatalf("got %d %s, want 400 about the recording folder", rec.Code, rec.Body)
	}
	if s.Store.Get().RecordDir != "" {
		t.Errorf("recording folder changed: %q", s.Store.Get().RecordDir)
	}
	// The page sends the folder it shows with every save: the same value is fine.
	if rec := do(h, "PUT", "/api/config", `{"recordDir":"","name":"Studio A"}`); rec.Code != http.StatusOK {
		t.Errorf("unchanged folder refused: %d %s", rec.Code, rec.Body)
	}
}

func TestImport(t *testing.T) {
	s, h := newServer(t)
	do(h, "PUT", "/api/config", `{"device":"test-tone","codec":"aac","bitrateKbps":192}`)

	file := `{"audiostack":1,"name":"ZuidWest FM - Studio A","host":"stream.example.com","port":9000,"passphrase":"` + secret + `","latencyMs":300,"streamId":""}`
	payload, _ := json.Marshal(map[string]string{"text": file})
	rec := do(h, "POST", "/api/import", string(payload))
	if rec.Code != http.StatusOK {
		t.Fatalf("json import: %d %s", rec.Code, rec.Body)
	}
	c := s.Store.Get()
	if c.Host != "stream.example.com" || c.Port != 9000 || c.Passphrase != secret || c.Name != "ZuidWest FM - Studio A" {
		t.Errorf("connection not imported: %+v", c)
	}
	// The audio choices are not part of a connection and must survive.
	if c.Device != "test-tone" || c.Codec != "aac" || c.BitrateKbps != 192 {
		t.Errorf("import changed the audio settings: %+v", c)
	}
	if strings.Contains(rec.Body.String(), secret) {
		t.Error("the import response leaks the passphrase")
	}

	payload, _ = json.Marshal(map[string]string{"text": "srt://other.example:9001?passphrase=another-secret-phrase&latency=800&streamid=b"})
	if rec := do(h, "POST", "/api/import", string(payload)); rec.Code != http.StatusOK {
		t.Fatalf("url import: %d %s", rec.Code, rec.Body)
	}
	c = s.Store.Get()
	if c.Host != "other.example" || c.Port != 9001 || c.LatencyMs != 800 || c.StreamID != "b" || c.Passphrase != "another-secret-phrase" {
		t.Errorf("url not imported: %+v", c)
	}

	payload, _ = json.Marshal(map[string]string{"text": "srt://other.example:9001?passphrase=short"})
	rec = do(h, "POST", "/api/import", string(payload))
	if rec.Code != http.StatusBadRequest {
		t.Errorf("bad import: got %d", rec.Code)
	}
	if s.Store.Get() != c {
		t.Error("a rejected import changed the config")
	}
}

func TestStartNeedsCompleteSettings(t *testing.T) {
	_, h := newServer(t)
	rec := do(h, "POST", "/api/start", "{}")
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "host is not set") {
		t.Errorf("got %d %s", rec.Code, rec.Body)
	}
}

func TestStartWithOS(t *testing.T) {
	s, h := newServer(t)
	rec := do(h, "PUT", "/api/startwithos", `{"enabled":true}`)
	var st stateResponse
	decode(t, rec, &st)
	if rec.Code != http.StatusOK || !st.StartWithOS.Enabled || !s.Platform.StartWithOSEnabled() {
		t.Errorf("got %d enabled=%v", rec.Code, st.StartWithOS.Enabled)
	}
}

func TestStaticPageAndHeaders(t *testing.T) {
	_, h := newServer(t)
	rec := do(h, "GET", "/", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "AudioStack Link") {
		t.Fatalf("page: %d", rec.Code)
	}
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'self'") {
		t.Errorf("CSP: %q", csp)
	}
	// The policy forbids inline script and style, so the page must not use any.
	page := rec.Body.String()
	for _, banned := range []string{"<style", " style=", "onclick=", "<script>"} {
		if strings.Contains(page, banned) {
			t.Errorf("the page contains %q, which the content security policy blocks", banned)
		}
	}
	for _, f := range []string{"/app.js", "/style.css"} {
		if rec := do(h, "GET", f, ""); rec.Code != http.StatusOK {
			t.Errorf("%s: %d", f, rec.Code)
		}
	}
}

func TestListenRefusesPublicAddress(t *testing.T) {
	if l, err := Listen("0.0.0.0:0"); err == nil {
		l.Close()
		t.Fatal("listening on all interfaces must be refused")
	}
	l, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	l.Close()
}

func TestEventsStream(t *testing.T) {
	s, _ := newServer(t)
	l, err := Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go s.Serve(l)
	defer l.Close()

	resp, err := http.Get("http://" + l.Addr().String() + "/api/events")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if ct := resp.Header.Get("Content-Type"); ct != "text/event-stream" {
		t.Fatalf("content type %q", ct)
	}
	buf := make([]byte, 4096)
	n, err := resp.Body.Read(buf)
	if err != nil && !errors.Is(err, io.EOF) {
		t.Fatal(err)
	}
	first := string(buf[:n])
	if !strings.HasPrefix(first, "event: status\ndata: {") || !strings.Contains(first, `"state":"stopped"`) {
		t.Errorf("first event: %q", first)
	}
}

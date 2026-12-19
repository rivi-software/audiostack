//go:build !windows

package engine

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"audiostack-link/internal/config"
	"audiostack-link/internal/ffmpeg"
	"audiostack-link/internal/logbuf"
)

// These tests run the engine against a small shell script that behaves like
// ffmpeg does in each of its three roles. That checks the supervisor without
// sound cards or a network.

// roles are the shell snippets the fake ffmpeg runs as capture, sender and
// recorder. An empty snippet takes the default.
type roles struct {
	capture string
	send    string
	record  string
}

const (
	// Silence at about the real rate: 9600 bytes are 50 ms of PCM.
	captureSilence = `while :; do head -c 9600 /dev/zero || exit 0; sleep 0.05; done`
	// Reads its input and reports a growing byte count, like ffmpeg's
	// -progress. The reporter stops once the shell is gone.
	sendOK = `parent=$$
( i=0; while kill -0 $parent 2>/dev/null; do i=$((i+2400)); echo "total_size=$i" >&2; echo "progress=continue" >&2; sleep 0.1; done ) &
cat > /dev/null`
	// The server is never there.
	sendRefused = `echo "[srt @ 0x1] [error] Connection to srt://stream.example.com:9000 failed: Input/output error" >&2
echo "[fatal] Error opening output files: Input/output error" >&2
exit 1`
)

func fakeFFmpeg(t *testing.T, r roles) ffmpeg.Info {
	t.Helper()
	if r.capture == "" {
		r.capture = captureSilence
	}
	if r.send == "" {
		r.send = sendOK
	}
	if r.record == "" {
		r.record = `cat > /dev/null`
	}
	script := "#!/bin/sh\ncase \"$*\" in\n" +
		"*srt://*)\n" + r.send + "\n;;\n" +
		"*segment*)\n" + r.record + "\n;;\n" +
		"*)\n" + r.capture + "\n;;\nesac\n"
	path := filepath.Join(t.TempDir(), "ffmpeg")
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return ffmpeg.Info{Path: path, Version: "fake", SRT: true}
}

func testConfig() config.Config {
	c := config.Default()
	c.Host = "stream.example.com"
	c.Port = 9000
	c.Passphrase = "correct-horse-battery"
	c.Device = config.DeviceTestTone
	return c
}

// mutableConfig is a config the test can change while the engine runs.
type mutableConfig struct {
	mu  sync.Mutex
	cfg config.Config
}

func (m *mutableConfig) get() config.Config {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cfg
}

func (m *mutableConfig) set(fn func(c *config.Config)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	fn(&m.cfg)
	m.cfg.Normalize()
}

func fastTimers(t *testing.T) {
	t.Helper()
	saved := []time.Duration{BackoffMin, BackoffMax, StableAfter, ParkRetry, ConnectWatchdog, StallWatchdog, CaptureWatchdog, StreamWatchdog, RecordRetry, RecordCheckEvery}
	BackoffMin, BackoffMax, StableAfter, ParkRetry = 50*time.Millisecond, 200*time.Millisecond, 10*time.Second, 100*time.Millisecond
	RecordRetry = 200 * time.Millisecond
	t.Cleanup(func() {
		BackoffMin, BackoffMax, StableAfter, ParkRetry = saved[0], saved[1], saved[2], saved[3]
		ConnectWatchdog, StallWatchdog, CaptureWatchdog, StreamWatchdog = saved[4], saved[5], saved[6], saved[7]
		RecordRetry, RecordCheckEvery = saved[8], saved[9]
	})
}

func waitFor(t *testing.T, what string, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func logText(log *logbuf.Ring) string {
	var b strings.Builder
	for _, l := range log.Since(0) {
		b.WriteString(l.Text + "\n")
	}
	return b.String()
}

func streaming(e *Engine) func() bool {
	return func() bool { return e.Status().State == StateStreaming }
}

// pcmFile writes count frames of a constant sample value to a file.
func pcmFile(t *testing.T, value int16, frames int) string {
	t.Helper()
	buf := make([]byte, frames*4)
	for i := 0; i < frames*2; i++ {
		binary.LittleEndian.PutUint16(buf[i*2:], uint16(value))
	}
	path := filepath.Join(t.TempDir(), "tone.pcm")
	if err := os.WriteFile(path, buf, 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestStreamsAndStops(t *testing.T) {
	fastTimers(t)
	log := logbuf.New(200)
	e := New(log, fakeFFmpeg(t, roles{}), testConfig)

	if e.Status().State != StateStopped || e.Running() {
		t.Fatal("a new engine must be stopped")
	}
	e.Start()
	waitFor(t, "streaming", 3*time.Second, streaming(e))
	st := e.Status()
	if st.ConnectedSince == nil || st.Target != "stream.example.com:9000" || st.Reconnects != 0 {
		t.Errorf("status while streaming: %+v", st)
	}
	if !e.Running() {
		t.Error("Running must be true while streaming")
	}
	if strings.Contains(logText(log), "total_size") {
		t.Error("progress reports must not end up in the log")
	}

	done := make(chan struct{})
	go func() { e.Stop(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Stop did not return")
	}
	st = e.Status()
	if st.State != StateStopped || st.ConnectedSince != nil || e.Running() || st.Health.Quality != "" {
		t.Errorf("status after stop: %+v", st)
	}
	// Stop and Start are safe to repeat.
	e.Stop()
	e.Start()
	e.Start()
	waitFor(t, "streaming again", 3*time.Second, streaming(e))
	e.Stop()
}

func TestLevelsAreReported(t *testing.T) {
	fastTimers(t)
	// Full scale on both channels. tail -f keeps the "device" open after the
	// file was sent, like a quiet sound card.
	pcm := pcmFile(t, 0x7fff, 50000)
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{capture: `exec tail -c +1 -f ` + pcm}), testConfig)
	events, unsubscribe := e.Subscribe(true)
	defer unsubscribe()

	e.Start()
	defer e.Stop()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case ev := <-events:
			if ev.Levels == nil {
				continue
			}
			if ev.Levels.PeakL > -0.1 && ev.Levels.PeakR > -0.1 && ev.Levels.RmsL > -0.1 {
				return
			}
			t.Fatalf("levels of a full-scale signal: %+v", *ev.Levels)
		case <-deadline:
			t.Fatal("no level reading arrived")
		}
	}
}

func TestLevelsShowBeforeTheConnection(t *testing.T) {
	fastTimers(t)
	pcm := pcmFile(t, 0x7fff, 50000)
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{capture: `exec tail -c +1 -f ` + pcm, send: sendRefused}), testConfig)
	e.Start()
	defer e.Stop()
	// The server is not there, but the meters already show the input.
	waitFor(t, "levels while not connected", 3*time.Second, func() bool {
		st := e.Status()
		return st.State != StateStreaming && st.Levels.PeakL > -0.1
	})
}

func TestStatusOnlySubscriberGetsNoLevels(t *testing.T) {
	fastTimers(t)
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{}), testConfig)
	events, unsubscribe := e.Subscribe(false)
	defer unsubscribe()
	e.Start()
	waitFor(t, "streaming", 3*time.Second, streaming(e))
	time.Sleep(300 * time.Millisecond)
	e.Stop()
	for {
		select {
		case ev := <-events:
			if ev.Levels != nil {
				t.Fatal("a status-only subscriber received levels")
			}
		default:
			return
		}
	}
}

func TestReconnectsWithExplanation(t *testing.T) {
	fastTimers(t)
	log := logbuf.New(200)
	e := New(log, fakeFFmpeg(t, roles{send: sendRefused}), testConfig)
	e.Start()
	defer e.Stop()

	waitFor(t, "three reconnects", 5*time.Second, func() bool { return e.Status().Reconnects >= 3 })
	st := e.Status()
	if st.State != StateReconnecting {
		t.Errorf("state %q, want reconnecting", st.State)
	}
	if !strings.Contains(st.LastError, "Could not connect to stream.example.com:9000") || st.LastErrorAt == nil {
		t.Errorf("last error: %q", st.LastError)
	}
	if st.ConnectedSince != nil {
		t.Error("never connected, but ConnectedSince is set")
	}
	if !e.Running() {
		t.Error("the engine must keep trying")
	}
}

func TestBackoffGrowsAndIsCapped(t *testing.T) {
	fastTimers(t)
	stamps := filepath.Join(t.TempDir(), "starts")
	// Log the start time of every connection attempt, then fail at once.
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{send: `date +%s%N >> ` + stamps + `
exit 1`}), testConfig)
	e.Start()
	waitFor(t, "six attempts", 10*time.Second, func() bool {
		data, _ := os.ReadFile(stamps)
		return strings.Count(string(data), "\n") >= 6
	})
	e.Stop()

	data, _ := os.ReadFile(stamps)
	var at []time.Duration
	for _, line := range strings.Fields(string(data)) {
		d, err := time.ParseDuration(line + "ns")
		if err != nil {
			t.Skipf("date +%%s%%N is not supported here: %q", line)
		}
		at = append(at, d)
	}
	// Waits are 50, 100, 200, 200, 200 ms. Allow generous slack for a busy
	// machine, but each must respect its minimum and the cap must hold.
	wantMin := []time.Duration{50, 100, 200, 200, 200}
	for i, min := range wantMin {
		gap := at[i+1] - at[i]
		if gap < min*time.Millisecond {
			t.Errorf("gap %d was %v, shorter than the backoff of %v", i, gap, min*time.Millisecond)
		}
		if gap > min*time.Millisecond+900*time.Millisecond {
			t.Errorf("gap %d was %v, far longer than the backoff of %v", i, gap, min*time.Millisecond)
		}
	}
}

func TestReconnectsAfterALostConnection(t *testing.T) {
	fastTimers(t)
	// Stream briefly, then lose the connection. Every run does the same.
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{send: `echo "total_size=4000" >&2
head -c 40000 > /dev/null
echo "[out#0/mpegts @ 0x1] [error] Error writing trailer: Input/output error" >&2
exit 1`}), testConfig)

	var mu sync.Mutex
	var seen []State
	events, unsubscribe := e.Subscribe(false)
	defer unsubscribe()
	go func() {
		for ev := range events {
			if ev.Status == nil {
				continue
			}
			mu.Lock()
			if len(seen) == 0 || seen[len(seen)-1] != ev.Status.State {
				seen = append(seen, ev.Status.State)
			}
			mu.Unlock()
		}
	}()

	e.Start()
	waitFor(t, "two reconnects", 5*time.Second, func() bool { return e.Status().Reconnects >= 2 })
	st := e.Status()
	e.Stop()

	if !strings.Contains(st.LastError, "was lost") {
		t.Errorf("last error: %q", st.LastError)
	}
	lost := 0
	for _, ev := range st.Health.Events {
		if ev.Kind == "lost" && strings.Contains(ev.Text, "was lost") {
			lost++
		}
	}
	if lost < 1 {
		t.Errorf("the connection history does not show the lost connections: %+v", st.Health.Events)
	}
	if st.Health.Quality == "good" {
		t.Errorf("quality %q after lost connections", st.Health.Quality)
	}

	mu.Lock()
	defer mu.Unlock()
	// The first events can still carry the stopped state from before Start.
	for len(seen) > 0 && seen[0] != StateConnecting {
		seen = seen[1:]
	}
	want := []State{StateConnecting, StateStreaming, StateReconnecting, StateStreaming, StateReconnecting}
	if len(seen) < len(want) {
		t.Fatalf("states seen: %v", seen)
	}
	for i, w := range want {
		if seen[i] != w {
			t.Fatalf("states seen: %v\nwant them to start with %v", seen, want)
		}
	}
}

func TestStallWatchdog(t *testing.T) {
	fastTimers(t)
	StallWatchdog = 700 * time.Millisecond
	// Connected, then nothing more gets out: the byte count stays the same.
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{send: `echo "total_size=4000" >&2
exec cat > /dev/null`}), testConfig)
	e.Start()
	defer e.Stop()
	waitFor(t, "streaming", 3*time.Second, streaming(e))
	waitFor(t, "the watchdog", 5*time.Second, func() bool { return e.Status().Reconnects >= 1 })
	if got := e.Status().LastError; !strings.Contains(got, "connection stalled") {
		t.Errorf("last error: %q", got)
	}
}

func TestCaptureWatchdog(t *testing.T) {
	fastTimers(t)
	StreamWatchdog = 700 * time.Millisecond
	starts := filepath.Join(t.TempDir(), "captures")
	// Audio flows, then the device hangs: the process stays alive but silent.
	log := logbuf.New(400)
	e := New(log, fakeFFmpeg(t, roles{capture: `echo x >> ` + starts + `
head -c 96000 /dev/zero
exec sleep 60`}), testConfig)
	e.Start()
	defer e.Stop()
	waitFor(t, "streaming", 3*time.Second, streaming(e))
	waitFor(t, "a second capture", 5*time.Second, func() bool {
		data, _ := os.ReadFile(starts)
		return strings.Count(string(data), "x") >= 2
	})
	if !strings.Contains(logText(log), "stopped delivering audio") {
		t.Errorf("the log does not say why:\n%s", logText(log))
	}
	// The sender comes back once the capture does.
	waitFor(t, "streaming again", 5*time.Second, func() bool {
		st := e.Status()
		return st.State == StateStreaming && st.Reconnects >= 1
	})
}

func TestConnectWatchdog(t *testing.T) {
	fastTimers(t)
	ConnectWatchdog = 700 * time.Millisecond
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{send: `exec sleep 60`}), testConfig)
	e.Start()
	defer e.Stop()
	waitFor(t, "the watchdog", 5*time.Second, func() bool { return e.Status().Reconnects >= 1 })
	if got := e.Status().LastError; !strings.Contains(got, "did not get the connection up") {
		t.Errorf("last error: %q", got)
	}
}

func TestStopWhileConnectingIsQuick(t *testing.T) {
	fastTimers(t)
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{send: `exec sleep 60`}), testConfig)
	e.Start()
	waitFor(t, "connecting", 2*time.Second, func() bool { return e.Status().State == StateConnecting })
	time.Sleep(200 * time.Millisecond)
	start := time.Now()
	e.Stop()
	if took := time.Since(start); took > time.Second {
		t.Errorf("Stop took %v", took)
	}
	if e.Status().State != StateStopped {
		t.Errorf("state %q", e.Status().State)
	}
}

func TestStopEndsAStubbornProcess(t *testing.T) {
	fastTimers(t)
	// Ignores the interrupt and the end of its input: it must be killed
	// after the grace period.
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{send: `trap '' INT TERM
echo "total_size=4000" >&2
cat > /dev/null
sleep 60`}), testConfig)
	e.Start()
	waitFor(t, "streaming", 3*time.Second, streaming(e))
	start := time.Now()
	e.Stop()
	if took := time.Since(start); took > 4*time.Second {
		t.Errorf("Stop took %v", took)
	}
}

func TestStopEndsTheSenderInputCleanly(t *testing.T) {
	fastTimers(t)
	marker := filepath.Join(t.TempDir(), "eof")
	// A sender that finishes when its input ends, like ffmpeg closing the
	// SRT connection properly.
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{send: `trap '' INT
echo "total_size=4000" >&2
cat > /dev/null
echo done > ` + marker}), testConfig)
	e.Start()
	waitFor(t, "streaming", 3*time.Second, streaming(e))
	e.Stop()
	if _, err := os.Stat(marker); err != nil {
		t.Error("the sender did not see the end of its input")
	}
}

func TestParksOnIncompleteSettingsAndRecovers(t *testing.T) {
	fastTimers(t)
	m := &mutableConfig{cfg: testConfig()}
	m.cfg.Device = "" // the user has not chosen a device yet
	log := logbuf.New(200)
	e := New(log, fakeFFmpeg(t, roles{}), m.get)
	e.Start()
	defer e.Stop()

	waitFor(t, "error state", 2*time.Second, func() bool { return e.Status().State == StateError })
	if got := e.Status().LastError; got != "No audio device selected." {
		t.Errorf("last error: %q", got)
	}
	time.Sleep(350 * time.Millisecond) // several park rounds
	if n := strings.Count(logText(log), "Cannot start"); n != 1 {
		t.Errorf("the reason was logged %d times, want once", n)
	}

	// The user picks a device. No restart needed: the engine notices.
	m.set(func(c *config.Config) { c.Device = config.DeviceTestTone })
	waitFor(t, "streaming", 3*time.Second, streaming(e))
	if e.Status().LastError != "" {
		t.Errorf("the old problem is still shown: %q", e.Status().LastError)
	}
}

func TestParksWithoutFFmpeg(t *testing.T) {
	fastTimers(t)
	t.Setenv("PATH", t.TempDir()) // make sure no real ffmpeg is found either
	e := New(logbuf.New(200), ffmpeg.Info{Problem: "ffmpeg was not found."}, testConfig)
	e.Start()
	defer e.Stop()
	waitFor(t, "error state", 3*time.Second, func() bool { return e.Status().State == StateError })
	if got := e.Status().LastError; !strings.Contains(got, "ffmpeg was not found") {
		t.Errorf("last error: %q", got)
	}
}

func TestRestartAppliesNewSettings(t *testing.T) {
	fastTimers(t)
	m := &mutableConfig{cfg: testConfig()}
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{}), m.get)

	// Restart on a stopped engine only refreshes what is shown.
	m.set(func(c *config.Config) { c.Host = "first.example" })
	e.Restart()
	if e.Running() || e.Status().Target != "first.example:9000" {
		t.Errorf("stopped engine after Restart: running=%v target=%q", e.Running(), e.Status().Target)
	}

	e.Start()
	waitFor(t, "streaming", 3*time.Second, streaming(e))
	m.set(func(c *config.Config) { c.Host = "second.example" })
	e.Restart()
	waitFor(t, "streaming to the new host", 3*time.Second, func() bool {
		st := e.Status()
		return st.State == StateStreaming && st.Target == "second.example:9000"
	})
	e.Stop()
}

func TestReconfigureTouchesOnlyWhatChanged(t *testing.T) {
	fastTimers(t)
	dir := t.TempDir()
	captures, sends := filepath.Join(dir, "captures"), filepath.Join(dir, "sends")
	count := func(path string) int {
		data, _ := os.ReadFile(path)
		return strings.Count(string(data), "x")
	}
	m := &mutableConfig{cfg: testConfig()}
	e := New(logbuf.New(400), fakeFFmpeg(t, roles{
		capture: `echo x >> ` + captures + "\n" + captureSilence,
		send:    `echo x >> ` + sends + "\n" + sendOK,
	}), m.get)

	if got := e.Reconfigure(); got != ChangeNone {
		t.Errorf("a stopped engine reports %q", got)
	}
	e.Start()
	defer e.Stop()
	waitFor(t, "streaming", 3*time.Second, streaming(e))

	// Input processing: applied, nothing restarted.
	m.set(func(c *config.Config) { c.InputGainDb = 6; c.Limiter = true; c.SilenceSeconds = 30 })
	if got := e.Reconfigure(); got != ChangeLive {
		t.Errorf("gain change: %q, want live", got)
	}
	waitFor(t, "the processing settings", 2*time.Second, func() bool {
		e.mu.Lock()
		defer e.mu.Unlock()
		return e.sess != nil && e.sess.proc.Params().GainDb == 6
	})
	time.Sleep(300 * time.Millisecond)
	if count(captures) != 1 || count(sends) != 1 {
		t.Errorf("a live change restarted something: %d captures, %d senders", count(captures), count(sends))
	}

	// Another codec: only the sender starts again.
	m.set(func(c *config.Config) { c.Codec = config.CodecAAC; c.BitrateKbps = 256 })
	if got := e.Reconfigure(); got != ChangeReconnect {
		t.Errorf("codec change: %q, want reconnect", got)
	}
	waitFor(t, "a second sender", 3*time.Second, func() bool { return count(sends) == 2 })
	waitFor(t, "streaming aac", 3*time.Second, func() bool {
		st := e.Status()
		return st.State == StateStreaming && st.Codec == config.CodecAAC
	})
	if count(captures) != 1 {
		t.Errorf("the capture was restarted for a codec change")
	}

	// Another device: everything starts again.
	m.set(func(c *config.Config) { c.Device = "pulse:other"; c.DeviceName = "Other" })
	if got := e.Reconfigure(); got != ChangeRestart {
		t.Errorf("device change: %q, want restart", got)
	}
	waitFor(t, "a second capture", 3*time.Second, func() bool { return count(captures) == 2 })
}

func TestGainChangesTheLevels(t *testing.T) {
	fastTimers(t)
	// 1000 on both channels: -30.3 dBFS.
	pcm := pcmFile(t, 1000, 2400)
	m := &mutableConfig{cfg: testConfig()}
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{capture: `while :; do cat ` + pcm + ` || exit 0; sleep 0.05; done`}), m.get)
	e.Start()
	defer e.Stop()
	waitFor(t, "about -30 dB", 3*time.Second, func() bool {
		p := e.Status().Levels.PeakL
		return p > -30.5 && p < -30.0
	})
	m.set(func(c *config.Config) { c.InputGainDb = 12 })
	e.Reconfigure()
	waitFor(t, "about -18 dB after +12 dB of gain", 3*time.Second, func() bool {
		p := e.Status().Levels.PeakL
		return p > -18.5 && p < -18.0
	})
}

func TestSilenceWarning(t *testing.T) {
	fastTimers(t)
	cfg := testConfig()
	cfg.SilenceSeconds = 1
	log := logbuf.New(200)
	e := New(log, fakeFFmpeg(t, roles{}), func() config.Config { return cfg })
	e.Start()
	defer e.Stop()
	waitFor(t, "streaming", 3*time.Second, streaming(e))
	if e.Status().Silent {
		t.Fatal("silent flag raised at once")
	}
	waitFor(t, "the silence warning", 4*time.Second, func() bool { return e.Status().Silent })
	if e.Status().SilentSince == nil {
		t.Error("SilentSince not set")
	}
	if e.Status().State != StateStreaming {
		t.Error("silence must not stop the stream")
	}
}

func TestPassphraseIsNotLogged(t *testing.T) {
	fastTimers(t)
	// A program that echoes its arguments, as a worst case.
	log := logbuf.New(200)
	e := New(log, fakeFFmpeg(t, roles{send: `echo "args: $*" >&2
exit 1`}), testConfig)
	e.Start()
	waitFor(t, "a reconnect", 3*time.Second, func() bool { return e.Status().Reconnects >= 1 })
	e.Stop()
	text := logText(log)
	if !strings.Contains(text, "args:") {
		t.Fatalf("the fake ffmpeg output was not logged:\n%s", text)
	}
	if strings.Contains(text, "correct-horse-battery") || strings.Contains(e.Status().LastError, "correct-horse-battery") {
		t.Errorf("the passphrase was logged:\n%s", text)
	}
}

func TestStopDoesNotHangOnInheritedPipes(t *testing.T) {
	fastTimers(t)
	// The shell is what gets stopped; its background child keeps the output
	// pipes open. Stop must still return.
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{capture: `cat /dev/zero &
wait`}), testConfig)
	e.Start()
	waitFor(t, "streaming", 3*time.Second, streaming(e))
	start := time.Now()
	e.Stop()
	if took := time.Since(start); took > 6*time.Second {
		t.Errorf("Stop took %v", took)
	}
	if e.Status().State != StateStopped {
		t.Errorf("state %q", e.Status().State)
	}
}

func TestHealthWhileStreaming(t *testing.T) {
	fastTimers(t)
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{}), testConfig)
	e.Start()
	defer e.Stop()
	waitFor(t, "a send rate", 5*time.Second, func() bool { return e.Status().Health.SendKbps > 0 })
	h := e.Status().Health
	// The fake reports 2400 bytes every 0.1 s: 192 kbit/s.
	if h.SendKbps < 120 || h.SendKbps > 260 {
		t.Errorf("send rate %d kbit/s, want about 192", h.SendKbps)
	}
	if h.Quality != "good" || h.DroppedMs != 0 || h.OnAirMs <= 0 || h.RunningMs < h.OnAirMs || len(h.Rates) == 0 {
		t.Errorf("health: %+v", h)
	}
	if len(h.Events) == 0 || h.Events[0].Kind != "connected" {
		t.Errorf("events: %+v", h.Events)
	}
}

func TestASlowLineDropsAudioAndSaysSo(t *testing.T) {
	fastTimers(t)
	// Reports progress but takes no input: everything piles up and must be
	// dropped rather than delayed.
	e := New(logbuf.New(200), fakeFFmpeg(t, roles{send: `parent=$$
( i=0; while kill -0 $parent 2>/dev/null; do i=$((i+2400)); echo "total_size=$i" >&2; sleep 0.1; done ) &
exec sleep 60`}), testConfig)
	e.Start()
	defer e.Stop()
	waitFor(t, "dropped audio", 6*time.Second, func() bool { return e.Status().Health.DroppedMs > 300 })
	h := e.Status().Health
	if h.Drops < 1 || h.LastDropAt == nil || h.Quality == "good" {
		t.Errorf("health: %+v", h)
	}
	found := false
	for _, ev := range h.Events {
		found = found || (ev.Kind == "dropped" && strings.Contains(ev.Text, "dropped"))
	}
	if !found {
		t.Errorf("no drop in the history: %+v", h.Events)
	}
}

func TestRecordingGoesOnWhileTheServerIsGone(t *testing.T) {
	fastTimers(t)
	dir := t.TempDir()
	out := filepath.Join(dir, "recorded")
	cfg := testConfig()
	cfg.RecordEnabled = true
	cfg.RecordDir = dir
	saved := MinFreeBytes
	MinFreeBytes = 0
	t.Cleanup(func() { MinFreeBytes = saved })

	e := New(logbuf.New(200), fakeFFmpeg(t, roles{send: sendRefused, record: `cat >> ` + out}), func() config.Config { return cfg })
	e.Start()
	waitFor(t, "a few failed connections", 5*time.Second, func() bool { return e.Status().Reconnects >= 2 })
	waitFor(t, "recorded audio", 3*time.Second, func() bool {
		info, err := os.Stat(out)
		return err == nil && info.Size() > 50000
	})
	rec := e.Status().Recording
	if !rec.Enabled || !rec.Active || rec.Dir != dir || rec.Error != "" {
		t.Errorf("recording status: %+v", rec)
	}
	e.Stop()
	if e.Status().Recording.Active {
		t.Error("still recording after Stop")
	}
}

func TestRecordingPausesOnAFullDisk(t *testing.T) {
	fastTimers(t)
	cfg := testConfig()
	cfg.RecordEnabled = true
	cfg.RecordDir = t.TempDir()
	saved := MinFreeBytes
	MinFreeBytes = 1 << 62 // no disk has that much free
	t.Cleanup(func() { MinFreeBytes = saved })

	e := New(logbuf.New(200), fakeFFmpeg(t, roles{}), func() config.Config { return cfg })
	e.Start()
	defer e.Stop()
	waitFor(t, "the recording to pause", 3*time.Second, func() bool {
		return strings.Contains(e.Status().Recording.Error, "Recording paused")
	})
	// The stream does not care.
	waitFor(t, "streaming", 3*time.Second, streaming(e))
}

func TestOldRecordingsAreRemoved(t *testing.T) {
	dir := t.TempDir()
	old := time.Now().Add(-10 * 24 * time.Hour)
	files := map[string]bool{ // name: should survive
		"AudioStack Link 2026-01-01 10-00-00.flac": false,
		"AudioStack Link 2026-01-01 11-00-00.opus": false,
		"AudioStack Link 2026-01-02 10-00-00.wav":  true, // not ours
		"my show.flac": true, // not ours
	}
	for name := range files {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		os.Chtimes(path, old, old)
	}
	recent := filepath.Join(dir, "AudioStack Link 2026-12-19 10-00-00.flac")
	os.WriteFile(recent, []byte("x"), 0o644)
	files[filepath.Base(recent)] = true

	cfg := testConfig()
	cfg.RecordKeepDays = 7
	e := New(logbuf.New(50), ffmpeg.Info{}, func() config.Config { return cfg })
	(&session{e: e}).removeOldRecordings(dir)
	for name, keep := range files {
		_, err := os.Stat(filepath.Join(dir, name))
		if keep != (err == nil) {
			t.Errorf("%s: kept=%v, want kept=%v", name, err == nil, keep)
		}
	}
	if got := newestRecording(dir, time.Now().Add(-time.Hour)); got != filepath.Base(recent) {
		t.Errorf("newest recording %q", got)
	}

	// 0 days: keep everything.
	cfg.RecordKeepDays = 0
	os.Chtimes(recent, old, old)
	(&session{e: e}).removeOldRecordings(dir)
	if _, err := os.Stat(recent); err != nil {
		t.Error("keep 0 days must keep everything")
	}
}

func TestQueueDropsTheOldestAudio(t *testing.T) {
	q := newQueue(10)
	q.push([]byte("aaaa"))
	q.push([]byte("bbbb"))
	q.push([]byte("cccc")) // 12 bytes: aaaa goes
	if q.Dropped() != 4 {
		t.Errorf("dropped %d, want 4", q.Dropped())
	}
	q.close(false)
	var got []byte
	for {
		c, ok := q.pop()
		if !ok {
			break
		}
		got = append(got, c...)
	}
	if !bytes.Equal(got, []byte("bbbbcccc")) || q.Ended() {
		t.Errorf("got %q ended=%v", got, q.Ended())
	}
	q.push([]byte("dddd"))
	if _, ok := q.pop(); ok {
		t.Error("a closed queue took more audio")
	}
}

func TestFanoutEndsQueuesWhenTheCaptureStops(t *testing.T) {
	f := newFanout()
	if f.attach(100) != nil {
		t.Fatal("attached before the capture is live")
	}
	f.setLive()
	q1, q2 := f.attach(100), f.attach(100)
	f.write([]byte("pcm"))
	f.setDown()
	for _, q := range []*queue{q1, q2} {
		if c, ok := q.pop(); !ok || string(c) != "pcm" {
			t.Errorf("queued audio lost: %q %v", c, ok)
		}
		if _, ok := q.pop(); ok || !q.Ended() {
			t.Error("the queue did not end with the capture")
		}
	}
}

func TestHealthQuality(t *testing.T) {
	var h healthTracker
	now := time.Now()
	h.reset(now)
	h.connected(now, 0)
	if q := h.snapshot(now).Quality; q != "good" {
		t.Errorf("fresh connection: %q", q)
	}
	// One second of dropped audio.
	h.tick(now.Add(time.Second), bytesPerSecond)
	s := h.snapshot(now.Add(time.Second))
	if s.Quality != "unsteady" || s.DroppedMs != 1000 || s.Drops != 1 {
		t.Errorf("after a drop: %+v", s)
	}
	for i := 0; i < 3; i++ {
		at := now.Add(time.Duration(2+i) * time.Second)
		h.disconnected(at, "The connection was lost.")
		h.connected(at, bytesPerSecond)
	}
	if q := h.snapshot(now.Add(5 * time.Second)).Quality; q != "poor" {
		t.Errorf("three lost connections: %q", q)
	}
	// Ten minutes later it is all forgotten.
	if q := h.snapshot(now.Add(15 * time.Minute)).Quality; q != "good" {
		t.Errorf("after ten quiet minutes: %q", q)
	}
}

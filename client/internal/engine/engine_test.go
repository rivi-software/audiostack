//go:build !windows

package engine

import (
	"bytes"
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

// These tests run the engine against small shell scripts that behave like
// ffmpeg does: PCM on stdout once "connected", messages on stderr, an exit
// code. That checks the supervisor without sound cards or a network.

func fakeFFmpeg(t *testing.T, script string) ffmpeg.Info {
	t.Helper()
	path := filepath.Join(t.TempDir(), "ffmpeg")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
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

func fastTimers(t *testing.T) {
	t.Helper()
	oldMin, oldMax, oldStable, oldPark := BackoffMin, BackoffMax, StableAfter, ParkRetry
	oldConnect, oldStream := ConnectWatchdog, StreamWatchdog
	BackoffMin, BackoffMax, StableAfter, ParkRetry = 50*time.Millisecond, 200*time.Millisecond, 10*time.Second, 100*time.Millisecond
	t.Cleanup(func() {
		BackoffMin, BackoffMax, StableAfter, ParkRetry = oldMin, oldMax, oldStable, oldPark
		ConnectWatchdog, StreamWatchdog = oldConnect, oldStream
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

func TestStreamsAndStops(t *testing.T) {
	fastTimers(t)
	// Endless digital silence: connected and streaming until told to stop.
	ff := fakeFFmpeg(t, `exec cat /dev/zero`)
	log := logbuf.New(200)
	e := New(log, ff, testConfig)

	if e.Status().State != StateStopped || e.Running() {
		t.Fatal("a new engine must be stopped")
	}
	e.Start()
	waitFor(t, "streaming", 3*time.Second, func() bool { return e.Status().State == StateStreaming })
	st := e.Status()
	if st.ConnectedSince == nil || st.Target != "stream.example.com:9000" || st.Reconnects != 0 {
		t.Errorf("status while streaming: %+v", st)
	}
	if !e.Running() {
		t.Error("Running must be true while streaming")
	}

	done := make(chan struct{})
	go func() { e.Stop(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Stop did not return")
	}
	st = e.Status()
	if st.State != StateStopped || st.ConnectedSince != nil || e.Running() {
		t.Errorf("status after stop: %+v", st)
	}
	// Stop and Start are safe to repeat.
	e.Stop()
	e.Start()
	e.Start()
	waitFor(t, "streaming again", 3*time.Second, func() bool { return e.Status().State == StateStreaming })
	e.Stop()
}

func TestLevelsAreReported(t *testing.T) {
	fastTimers(t)
	// Full scale on both channels: every sample is 0x7fff. tail -f keeps the
	// "stream" open after the file was sent, like a quiet sound card.
	pcm := filepath.Join(t.TempDir(), "fullscale.pcm")
	if err := os.WriteFile(pcm, bytes.Repeat([]byte{0xff, 0x7f}, 200000), 0o644); err != nil {
		t.Fatal(err)
	}
	ff := fakeFFmpeg(t, `exec tail -c +1 -f `+pcm)
	e := New(logbuf.New(200), ff, testConfig)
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

func TestStatusOnlySubscriberGetsNoLevels(t *testing.T) {
	fastTimers(t)
	ff := fakeFFmpeg(t, `exec cat /dev/zero`)
	e := New(logbuf.New(200), ff, testConfig)
	events, unsubscribe := e.Subscribe(false)
	defer unsubscribe()
	e.Start()
	waitFor(t, "streaming", 3*time.Second, func() bool { return e.Status().State == StateStreaming })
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
	// The server is never there: ffmpeg gives up without sending any audio.
	ff := fakeFFmpeg(t, `echo "[srt @ 0x1] [error] Connection to srt://stream.example.com:9000 failed: Input/output error" >&2
echo "[fatal] Error opening output files: Input/output error" >&2
exit 1`)
	log := logbuf.New(200)
	e := New(log, ff, testConfig)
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
	dir := t.TempDir()
	stamps := filepath.Join(dir, "starts")
	// Log the start time of every attempt, then fail at once.
	ff := fakeFFmpeg(t, `date +%s%N >> `+stamps+`
exit 1`)
	e := New(logbuf.New(200), ff, testConfig)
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
	ff := fakeFFmpeg(t, `head -c 200000 /dev/zero
echo "[out#0/mpegts @ 0x1] [error] Error writing trailer: Input/output error" >&2
exit 1`)
	e := New(logbuf.New(200), ff, testConfig)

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
	e.Stop()

	if got := e.Status().LastError; !strings.Contains(got, "was lost") {
		t.Errorf("last error: %q", got)
	}
	mu.Lock()
	defer mu.Unlock()
	// The first event can still carry the stopped state from before Start.
	if len(seen) > 0 && seen[0] == StateStopped {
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

func TestWatchdogKillsAStalledStream(t *testing.T) {
	fastTimers(t)
	StreamWatchdog = 700 * time.Millisecond
	// Audio flows, then the device hangs: the process stays alive but silent.
	ff := fakeFFmpeg(t, `head -c 100000 /dev/zero
exec sleep 60`)
	log := logbuf.New(200)
	e := New(log, ff, testConfig)
	e.Start()
	defer e.Stop()
	waitFor(t, "streaming", 3*time.Second, func() bool { return e.Status().State == StateStreaming })
	waitFor(t, "the watchdog", 5*time.Second, func() bool { return e.Status().Reconnects >= 1 })
	if got := e.Status().LastError; !strings.Contains(got, "stopped delivering audio") {
		t.Errorf("last error: %q", got)
	}
}

func TestWatchdogKillsAHangingConnect(t *testing.T) {
	fastTimers(t)
	ConnectWatchdog = 700 * time.Millisecond
	ff := fakeFFmpeg(t, `exec sleep 60`)
	e := New(logbuf.New(200), ff, testConfig)
	e.Start()
	defer e.Stop()
	waitFor(t, "the watchdog", 5*time.Second, func() bool { return e.Status().Reconnects >= 1 })
	if got := e.Status().LastError; !strings.Contains(got, "did not get audio flowing") {
		t.Errorf("last error: %q", got)
	}
}

func TestStopWhileConnectingIsQuick(t *testing.T) {
	fastTimers(t)
	ff := fakeFFmpeg(t, `exec sleep 60`)
	e := New(logbuf.New(200), ff, testConfig)
	e.Start()
	waitFor(t, "connecting", 2*time.Second, func() bool { return e.Status().State == StateConnecting })
	time.Sleep(100 * time.Millisecond)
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
	// Ignores the interrupt and the "q": it must be killed after the grace period.
	ff := fakeFFmpeg(t, `trap '' INT TERM
cat /dev/zero`)
	e := New(logbuf.New(200), ff, testConfig)
	e.Start()
	waitFor(t, "streaming", 3*time.Second, func() bool { return e.Status().State == StateStreaming })
	start := time.Now()
	e.Stop()
	if took := time.Since(start); took > 4*time.Second {
		t.Errorf("Stop took %v", took)
	}
}

func TestParksOnIncompleteSettingsAndRecovers(t *testing.T) {
	fastTimers(t)
	ff := fakeFFmpeg(t, `exec cat /dev/zero`)
	var mu sync.Mutex
	cfg := testConfig()
	cfg.Device = "" // the user has not chosen a device yet
	get := func() config.Config {
		mu.Lock()
		defer mu.Unlock()
		return cfg
	}
	log := logbuf.New(200)
	e := New(log, ff, get)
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
	mu.Lock()
	cfg.Device = config.DeviceTestTone
	mu.Unlock()
	waitFor(t, "streaming", 3*time.Second, func() bool { return e.Status().State == StateStreaming })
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
	ff := fakeFFmpeg(t, `exec cat /dev/zero`)
	var mu sync.Mutex
	cfg := testConfig()
	get := func() config.Config {
		mu.Lock()
		defer mu.Unlock()
		return cfg
	}
	e := New(logbuf.New(200), ff, get)

	// Restart on a stopped engine only refreshes what is shown.
	mu.Lock()
	cfg.Host = "first.example"
	mu.Unlock()
	e.Restart()
	if e.Running() || e.Status().Target != "first.example:9000" {
		t.Errorf("stopped engine after Restart: running=%v target=%q", e.Running(), e.Status().Target)
	}

	e.Start()
	waitFor(t, "streaming", 3*time.Second, func() bool { return e.Status().State == StateStreaming })
	mu.Lock()
	cfg.Host = "second.example"
	mu.Unlock()
	e.Restart()
	waitFor(t, "streaming to the new host", 3*time.Second, func() bool {
		st := e.Status()
		return st.State == StateStreaming && st.Target == "second.example:9000"
	})
	e.Stop()
}

func TestSilenceWarning(t *testing.T) {
	fastTimers(t)
	ff := fakeFFmpeg(t, `exec cat /dev/zero`) // digital silence
	cfg := testConfig()
	cfg.SilenceSeconds = 1
	log := logbuf.New(200)
	e := New(log, ff, func() config.Config { return cfg })
	e.Start()
	defer e.Stop()
	waitFor(t, "streaming", 3*time.Second, func() bool { return e.Status().State == StateStreaming })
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
	ff := fakeFFmpeg(t, `echo "args: $*" >&2
exit 1`)
	log := logbuf.New(200)
	e := New(log, ff, testConfig)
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
	ff := fakeFFmpeg(t, `cat /dev/zero &
wait`)
	e := New(logbuf.New(200), ff, testConfig)
	e.Start()
	waitFor(t, "streaming", 3*time.Second, func() bool { return e.Status().State == StateStreaming })
	start := time.Now()
	e.Stop()
	if took := time.Since(start); took > 6*time.Second {
		t.Errorf("Stop took %v", took)
	}
	if e.Status().State != StateStopped {
		t.Errorf("state %q", e.Status().State)
	}
}

// Package engine keeps one ffmpeg process alive that captures the audio
// device and sends it to the server, and reports what it is doing.
package engine

import (
	"bytes"
	"context"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"audiostack-link/internal/config"
	"audiostack-link/internal/devices"
	"audiostack-link/internal/ffmpeg"
	"audiostack-link/internal/logbuf"
	"audiostack-link/internal/meter"
	"audiostack-link/internal/procutil"
)

// State is what the client is doing right now.
type State string

const (
	StateStopped      State = "stopped"      // the user has not started it, or stopped it
	StateConnecting   State = "connecting"   // first attempt after Start
	StateStreaming    State = "streaming"    // connected, audio is flowing
	StateReconnecting State = "reconnecting" // lost or never got the connection, trying again
	StateError        State = "error"        // cannot start at all until something is fixed
)

// Status is a snapshot for the settings page and the tray icon.
type Status struct {
	State          State        `json:"state"`
	Since          time.Time    `json:"since"`
	ConnectedSince *time.Time   `json:"connectedSince"`
	Reconnects     int          `json:"reconnects"`
	LastError      string       `json:"lastError"`
	LastErrorAt    *time.Time   `json:"lastErrorAt"`
	Silent         bool         `json:"silent"`
	SilentSince    *time.Time   `json:"silentSince"`
	Levels         meter.Levels `json:"levels"`
	Name           string       `json:"name"`
	Target         string       `json:"target"`
	DeviceName     string       `json:"deviceName"`
	Codec          string       `json:"codec"`
	BitrateKbps    int          `json:"bitrateKbps"`
}

// Event is sent to subscribers. Exactly one field is set.
type Event struct {
	Status *Status
	Levels *meter.Levels
}

// Timing. Variables so tests can shorten them.
var (
	BackoffMin       = 1 * time.Second
	BackoffMax       = 10 * time.Second
	StableAfter      = 10 * time.Second // a connection that lasted this long resets the backoff
	ConnectWatchdog  = 25 * time.Second // ffmpeg must deliver audio within this time
	StreamWatchdog   = 8 * time.Second  // and never pause longer than this
	stopGrace        = 1500 * time.Millisecond
	meterWindowFrame = ffmpeg.MeterSampleRate / 20 // 20 level readings per second
)

// Engine supervises ffmpeg. All methods are safe for concurrent use.
type Engine struct {
	log       *logbuf.Ring
	getConfig func() config.Config

	ctl    sync.Mutex // serialises Start, Stop and Restart
	cancel context.CancelFunc
	done   chan struct{}

	mu     sync.Mutex
	st     Status
	ff     ffmpeg.Info
	subs   map[chan Event]bool // value: the subscriber wants level readings too
	lastOK time.Time           // last time the input was above the silence threshold

	// OnDeviceMoved is called when the saved device was found again under a
	// new id, so the caller can save it. Set it before Start.
	OnDeviceMoved func(d devices.Device)
}

// New makes a stopped engine. getConfig is called at every (re)connect, so a
// saved change is picked up without restarting the program.
func New(log *logbuf.Ring, ff ffmpeg.Info, getConfig func() config.Config) *Engine {
	e := &Engine{
		log:       log,
		getConfig: getConfig,
		ff:        ff,
		subs:      map[chan Event]bool{},
	}
	e.st = Status{State: StateStopped, Since: time.Now(), Levels: meter.Silent}
	e.describe(getConfig())
	return e
}

// FFmpeg returns what is known about the ffmpeg in use.
func (e *Engine) FFmpeg() ffmpeg.Info {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.ff
}

// Status returns a snapshot.
func (e *Engine) Status() Status {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.st
}

// Running reports whether the engine was started and not stopped since. It
// stays true in the error state: the engine keeps looking whether the
// problem was fixed.
func (e *Engine) Running() bool {
	e.ctl.Lock()
	defer e.ctl.Unlock()
	return e.cancel != nil
}

// Subscribe returns a channel of status changes and, when levels is true, of
// level readings (twenty per second while streaming). A slow reader misses
// events instead of slowing the audio path down. Call the returned function
// to unsubscribe.
func (e *Engine) Subscribe(levels bool) (<-chan Event, func()) {
	ch := make(chan Event, 64)
	e.mu.Lock()
	e.subs[ch] = levels
	e.mu.Unlock()
	return ch, func() {
		e.mu.Lock()
		delete(e.subs, ch)
		e.mu.Unlock()
	}
}

// publish must be called with e.mu held.
func (e *Engine) publish(ev Event) {
	for ch, wantsLevels := range e.subs {
		if ev.Levels != nil && !wantsLevels {
			continue
		}
		select {
		case ch <- ev:
		default:
		}
	}
}

// update changes the status under the lock and tells subscribers.
func (e *Engine) update(fn func(st *Status)) {
	e.mu.Lock()
	fn(&e.st)
	snap := e.st
	e.publish(Event{Status: &snap})
	e.mu.Unlock()
}

func (e *Engine) setState(s State) {
	e.update(func(st *Status) {
		if st.State == s {
			return
		}
		st.State = s
		st.Since = time.Now()
		if s != StateStreaming {
			st.ConnectedSince = nil
			st.Silent = false
			st.SilentSince = nil
			st.Levels = meter.Silent
		}
	})
}

func (e *Engine) setError(msg string) {
	now := time.Now()
	e.update(func(st *Status) {
		st.LastError = msg
		st.LastErrorAt = &now
	})
}

// describe copies the user-visible parts of the config into the status.
func (e *Engine) describe(cfg config.Config) {
	e.update(func(st *Status) {
		st.Name = cfg.Name
		st.Target = cfg.Target()
		st.Codec = cfg.Codec
		st.BitrateKbps = cfg.BitrateKbps
		st.DeviceName = cfg.DeviceName
		if cfg.Device == config.DeviceTestTone {
			st.DeviceName = devices.TestTone.Name
		}
	})
}

// ConfigChanged refreshes the names shown in the status after a save while
// the engine is stopped.
func (e *Engine) ConfigChanged() { e.describe(e.getConfig()) }

// Start begins streaming and keeps reconnecting until Stop. It returns at
// once; watch Status for the result.
func (e *Engine) Start() {
	e.ctl.Lock()
	defer e.ctl.Unlock()
	if e.cancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	e.cancel = cancel
	e.done = make(chan struct{})
	e.update(func(st *Status) {
		st.Reconnects = 0
		st.LastError = ""
		st.LastErrorAt = nil
	})
	go e.loop(ctx, e.done)
}

// Stop ends streaming and waits until ffmpeg is gone.
func (e *Engine) Stop() {
	e.ctl.Lock()
	defer e.ctl.Unlock()
	e.stopLocked()
}

func (e *Engine) stopLocked() {
	if e.cancel == nil {
		return
	}
	e.cancel()
	<-e.done
	e.cancel, e.done = nil, nil
}

// Restart applies a changed config to a running engine. A stopped engine
// stays stopped.
func (e *Engine) Restart() {
	e.ctl.Lock()
	running := e.cancel != nil
	e.stopLocked()
	e.ctl.Unlock()
	if running {
		e.Start()
	} else {
		e.ConfigChanged()
	}
}

// ParkRetry is how often a blocked start (no ffmpeg, incomplete settings) is
// looked at again. Reconnecting faster cannot help there: a person has to fix
// something first.
var ParkRetry = 3 * time.Second

func (e *Engine) loop(ctx context.Context, done chan struct{}) {
	defer close(done)
	defer func() {
		e.log.Addf("Stopped.")
		e.setState(StateStopped)
	}()

	// park puts the engine in the error state and waits. It returns false
	// when the engine was stopped meanwhile.
	parked := ""
	park := func(msg string) bool {
		if msg != parked {
			parked = msg
			e.log.Addf("Cannot start: %s", msg)
			e.setError(msg)
		}
		e.setState(StateError)
		select {
		case <-ctx.Done():
			return false
		case <-time.After(ParkRetry):
			return true
		}
	}

	backoff := BackoffMin
	attempt := 0
	lastCause := ffmpeg.CauseOther
	for ctx.Err() == nil {
		cfg := e.getConfig()
		e.describe(cfg)
		if err := cfg.Validate(); err != nil {
			if !park(capitalize(err.Error()) + ".") {
				return
			}
			continue
		}
		ff := e.FFmpeg()
		if !ff.Usable() {
			// Look again: the user may have put ffmpeg.exe in place meanwhile.
			ff = ffmpeg.Probe(ctx)
			if ctx.Err() != nil {
				return
			}
			e.mu.Lock()
			e.ff = ff
			e.mu.Unlock()
			if !ff.Usable() {
				if !park(ff.Problem) {
					return
				}
				continue
			}
		}
		if lastCause == ffmpeg.CauseDevice {
			cfg = e.relocateDevice(ctx, ff.Path, cfg)
			if ctx.Err() != nil {
				return
			}
		}
		args, err := ffmpeg.BuildArgs(cfg)
		if err != nil {
			if !park(capitalize(err.Error()) + ".") {
				return
			}
			continue
		}
		parked = ""

		if attempt == 0 {
			e.setState(StateConnecting)
			e.log.Addf("Connecting to %s (%s, device: %s).", cfg.Target(), describeCodec(cfg), e.Status().DeviceName)
		} else {
			e.update(func(st *Status) { st.Reconnects++ })
			e.setState(StateReconnecting)
		}
		attempt++

		streamed, cause, reason := e.runOnce(ctx, ff.Path, args, cfg)
		if ctx.Err() != nil {
			return
		}
		lastCause = cause
		if streamed >= StableAfter {
			backoff = BackoffMin
		}
		e.log.Addf("%s Trying again in %s.", reason, backoff)
		e.setError(reason)
		e.setState(StateReconnecting)

		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff *= 2
		if backoff > BackoffMax {
			backoff = BackoffMax
		}
	}
}

func describeCodec(cfg config.Config) string {
	if info, ok := config.CodecByID(cfg.Codec); ok && info.Lossless {
		return cfg.Codec + " lossless"
	}
	return cfg.Codec + " " + strconv.Itoa(cfg.BitrateKbps) + " kbit/s"
}

// relocateDevice looks for the saved device in a fresh device list. Windows
// gives a USB sound card a new id when it moves to another port; the name
// usually stays. When the device is found under a new id, that id is used and
// handed to OnDeviceMoved.
func (e *Engine) relocateDevice(ctx context.Context, ffPath string, cfg config.Config) config.Config {
	if cfg.Device == config.DeviceTestTone {
		return cfg
	}
	list, _ := devices.List(ctx, ffPath)
	d, ok := devices.Resolve(list, cfg.Device, cfg.DeviceName)
	if !ok || d.ID == cfg.Device {
		return cfg
	}
	e.log.Addf("The audio device %q has a new id. Using it.", d.Name)
	cfg.Device, cfg.DeviceName = d.ID, d.Name
	if e.OnDeviceMoved != nil {
		e.OnDeviceMoved(d)
	}
	return cfg
}

// runOnce runs ffmpeg until it exits or ctx ends. It returns how long audio
// was flowing and why ffmpeg stopped.
func (e *Engine) runOnce(ctx context.Context, ffPath string, args []string, cfg config.Config) (streamed time.Duration, cause ffmpeg.Cause, reason string) {
	cmd := exec.Command(ffPath, args...)
	procutil.HideWindow(cmd)
	procutil.PrepareChild(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return 0, ffmpeg.CauseSetup, "ffmpeg could not be started: " + err.Error() + "."
	}

	started := time.Now()
	var (
		runMu       sync.Mutex
		tail        []string  // last lines of ffmpeg output of this run
		lastData    time.Time // last PCM from ffmpeg
		connectedAt time.Time
	)

	// ffmpeg's log.
	logLines := &lineSink{fn: func(line string) {
		line = ffmpeg.Redact(line, cfg.Passphrase)
		e.log.Add("ffmpeg", line)
		runMu.Lock()
		tail = append(tail, line)
		if len(tail) > 80 {
			tail = tail[len(tail)-80:]
		}
		runMu.Unlock()
	}}
	cmd.Stderr = logLines

	// The level-meter PCM. Its first bytes mean the SRT connection is up.
	m := meter.New(meterWindowFrame, func(lv meter.Levels) { e.onLevels(lv, cfg) })
	first := true
	cmd.Stdout = writerFunc(func(p []byte) {
		now := time.Now()
		runMu.Lock()
		lastData = now
		if first {
			connectedAt = now
		}
		runMu.Unlock()
		if first {
			first = false
			e.onConnected(cfg, now)
		}
		m.Write(p)
	})

	// Once ffmpeg is gone, do not wait forever for its output pipes to close.
	cmd.WaitDelay = 2 * time.Second

	if err := cmd.Start(); err != nil {
		return 0, ffmpeg.CauseSetup, "ffmpeg could not be started: " + err.Error() + "."
	}
	if err := procutil.BindToParent(cmd.Process); err != nil {
		e.log.Addf("Note: could not tie ffmpeg to this program (%v). It still works.", err)
	}

	exited := make(chan struct{})
	go func() {
		cmd.Wait()
		logLines.Flush()
		close(exited)
	}()

	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	watchdog := ""
	watchdogCause := ffmpeg.CauseOther
	stopping := false
	ctxDone := ctx.Done()

	for {
		select {
		case <-exited:
			runMu.Lock()
			defer runMu.Unlock()
			if !connectedAt.IsZero() {
				streamed = time.Since(connectedAt)
			}
			switch {
			case stopping:
				return streamed, ffmpeg.CauseOther, ""
			case watchdog != "":
				return streamed, watchdogCause, watchdog
			default:
				cause, reason := ffmpeg.Explain(tail, cfg)
				return streamed, cause, reason
			}

		case <-ctxDone:
			ctxDone = nil // handle the stop request once, then wait for ffmpeg to exit
			stopping = true
			runMu.Lock()
			connected := !connectedAt.IsZero()
			runMu.Unlock()
			if !connected {
				// Nothing is on air yet, so there is nothing to close neatly.
				cmd.Process.Kill()
				continue
			}
			// "q" makes ffmpeg close the SRT connection properly, so the
			// server sees the disconnect at once instead of after a timeout.
			io.WriteString(stdin, "q")
			procutil.Interrupt(cmd.Process)
			go func() {
				select {
				case <-exited:
				case <-time.After(stopGrace):
					cmd.Process.Kill()
				}
			}()

		case <-ticker.C:
			if stopping || watchdog != "" {
				continue
			}
			runMu.Lock()
			last, connected := lastData, !connectedAt.IsZero()
			runMu.Unlock()
			switch {
			case !connected && time.Since(started) > ConnectWatchdog:
				watchdog = "ffmpeg did not get audio flowing in time. Check the audio device and the connection."
			case connected && time.Since(last) > StreamWatchdog:
				watchdog = "The audio device stopped delivering audio."
				watchdogCause = ffmpeg.CauseDevice
			}
			if watchdog != "" {
				e.log.Addf("Watchdog: %s Restarting ffmpeg.", watchdog)
				cmd.Process.Kill()
				continue
			}
			if connected {
				e.checkSilence(cfg)
			}
		}
	}
}

func (e *Engine) onConnected(cfg config.Config, now time.Time) {
	e.log.Addf("Streaming to %s.", cfg.Target())
	e.mu.Lock()
	e.lastOK = now
	e.mu.Unlock()
	e.update(func(st *Status) {
		st.State = StateStreaming
		st.Since = now
		st.ConnectedSince = &now
		st.Silent = false
		st.SilentSince = nil
	})
}

func (e *Engine) onLevels(lv meter.Levels, cfg config.Config) {
	e.mu.Lock()
	e.st.Levels = lv
	if lv.Max() > cfg.SilenceThresholdDb {
		e.lastOK = time.Now()
	}
	e.publish(Event{Levels: &lv})
	e.mu.Unlock()
}

// checkSilence raises or clears the "input is silent" warning. The server has
// its own silence detection; this one tells the person at the studio PC.
func (e *Engine) checkSilence(cfg config.Config) {
	if cfg.SilenceSeconds <= 0 {
		return
	}
	e.mu.Lock()
	lastOK, wasSilent := e.lastOK, e.st.Silent
	e.mu.Unlock()
	silent := time.Since(lastOK) > time.Duration(cfg.SilenceSeconds)*time.Second
	if silent == wasSilent {
		return
	}
	if silent {
		e.log.Addf("Warning: the input has been silent for %d seconds.", cfg.SilenceSeconds)
	} else {
		e.log.Addf("Audio is back on the input.")
	}
	e.update(func(st *Status) {
		if st.State != StateStreaming {
			return
		}
		st.Silent = silent
		if silent {
			st.SilentSince = &lastOK
		} else {
			st.SilentSince = nil
		}
	})
}

func capitalize(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

// writerFunc turns a function into the io.Writer that os/exec wants.
type writerFunc func(p []byte)

func (f writerFunc) Write(p []byte) (int, error) {
	f(p)
	return len(p), nil
}

// lineSink splits what ffmpeg prints into lines. os/exec writes to it from
// one goroutine.
type lineSink struct {
	buf []byte
	fn  func(line string)
}

func (s *lineSink) Write(p []byte) (int, error) {
	s.buf = append(s.buf, p...)
	for {
		i := bytes.IndexAny(s.buf, "\r\n")
		if i < 0 {
			break
		}
		s.emit(s.buf[:i])
		s.buf = s.buf[i+1:]
	}
	if len(s.buf) > 64*1024 { // a line without an end: do not grow forever
		s.Flush()
	}
	return len(p), nil
}

// Flush emits what is left when the output ends without a line break.
func (s *lineSink) Flush() {
	s.emit(s.buf)
	s.buf = s.buf[:0]
}

func (s *lineSink) emit(line []byte) {
	if text := strings.TrimRight(string(line), " \t"); strings.TrimSpace(text) != "" {
		s.fn(text)
	}
}

// Package engine captures the audio device, sends it to the server and
// records it, keeps all of that running, and reports what it is doing.
//
// Three ffmpeg processes do the audio work (see package ffmpeg): capture,
// send and record. This package runs and watches them, and moves the audio
// from the first to the other two, processing and metering it on the way.
package engine

import (
	"context"
	"strconv"
	"strings"
	"sync"
	"time"

	"audiostack-link/internal/config"
	"audiostack-link/internal/devices"
	"audiostack-link/internal/dsp"
	"audiostack-link/internal/ffmpeg"
	"audiostack-link/internal/logbuf"
	"audiostack-link/internal/meter"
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
	Health         Health       `json:"health"`
	Recording      RecordStatus `json:"recording"`
}

// RecordStatus says what the safety recording is doing.
type RecordStatus struct {
	Enabled   bool       `json:"enabled"`
	Active    bool       `json:"active"` // a file is being written
	Dir       string     `json:"dir"`
	File      string     `json:"file"` // name of the file being written
	Since     *time.Time `json:"since"`
	Error     string     `json:"error"`
	FreeBytes int64      `json:"freeBytes"` // on the disk of Dir, -1 when unknown
}

// Event is sent to subscribers. Exactly one field is set.
type Event struct {
	Status *Status
	Levels *meter.Levels
}

// Timing. Variables so tests can shorten them.
var (
	BackoffMin      = 1 * time.Second
	BackoffMax      = 10 * time.Second
	StableAfter     = 10 * time.Second // a run that lasted this long resets the backoff
	ConnectWatchdog = 25 * time.Second // the sender must be through within this time
	StallWatchdog   = 8 * time.Second  // and never send nothing for longer than this
	CaptureWatchdog = 15 * time.Second // the device must deliver audio within this time
	StreamWatchdog  = 8 * time.Second  // and never pause longer than this
	stopGrace       = 1500 * time.Millisecond
	// 20 level readings per second.
	meterWindowFrame = ffmpeg.PCMSampleRate / 20
)

// Engine supervises ffmpeg. All methods are safe for concurrent use.
type Engine struct {
	log       *logbuf.Ring
	getConfig func() config.Config

	ctl    sync.Mutex // serialises Start, Stop and reconfiguring
	cancel context.CancelFunc
	done   chan struct{}

	mu     sync.Mutex
	st     Status
	ff     ffmpeg.Info
	subs   map[chan Event]bool // value: the subscriber wants level readings too
	lastOK time.Time           // last time the input was above the silence threshold
	sess   *session            // nil while stopped or parked

	health healthTracker

	// OnDeviceMoved is called when the saved device was found again under a
	// new id, so the caller can save it. Set it before Start.
	OnDeviceMoved func(d devices.Device)
}

// New makes a stopped engine. getConfig is called whenever the engine needs
// the settings, so a saved change is picked up without restarting the program.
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
	return e.snapshotLocked()
}

func (e *Engine) snapshotLocked() Status {
	st := e.st
	st.Health = e.health.snapshot(time.Now())
	return st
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
// level readings (twenty per second while the device delivers audio). A
// slow reader misses events instead of slowing the audio path down. Call the
// returned function to unsubscribe.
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
	snap := e.snapshotLocked()
	e.publish(Event{Status: &snap})
	e.mu.Unlock()
}

// publishStatus tells subscribers about a change that is not in e.st, such
// as new health figures.
func (e *Engine) publishStatus() { e.update(func(*Status) {}) }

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
		}
		if s == StateStopped {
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

func (e *Engine) setRecording(fn func(r *RecordStatus)) {
	e.update(func(st *Status) { fn(&st.Recording) })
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
		st.Recording.Enabled = cfg.RecordEnabled
		st.Recording.Dir = cfg.RecordingDir()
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
	e.startLocked()
}

func (e *Engine) startLocked() {
	if e.cancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	e.cancel = cancel
	e.done = make(chan struct{})
	e.health.reset(time.Now())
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
	e.health.stop(time.Now())
	e.publishStatus()
}

// Restart stops and starts a running engine. A stopped engine stays stopped.
func (e *Engine) Restart() {
	e.ctl.Lock()
	defer e.ctl.Unlock()
	if e.cancel != nil {
		e.stopLocked()
		e.startLocked()
	} else {
		e.describe(e.getConfig())
	}
}

// Change says what a saved setting does to a running engine.
type Change string

const (
	ChangeNone      Change = ""          // the engine is stopped
	ChangeLive      Change = "live"      // applied at once, nothing interrupted
	ChangeRecorder  Change = "recorder"  // the recording starts a new file; the stream goes on
	ChangeReconnect Change = "reconnect" // the stream reconnects; the recording goes on
	ChangeRestart   Change = "restart"   // everything starts again
)

func captureKey(c config.Config) string { return c.Device }

func sendKey(c config.Config) string {
	return strings.Join([]string{c.Host, strconv.Itoa(c.Port), c.Passphrase, strconv.Itoa(c.LatencyMs),
		c.StreamID, c.Codec, strconv.Itoa(c.BitrateKbps)}, "\x00")
}

// The number of days to keep is read when old files are cleaned up, so it
// is not part of this.
func recordKey(c config.Config) string {
	if !c.RecordEnabled {
		return "off"
	}
	return strings.Join([]string{c.RecordingDir(), c.RecordFormat, strconv.Itoa(c.RecordSegmentMinutes)}, "\x00")
}

// planLocked works out what cfg changes. e.ctl must be held.
func (e *Engine) planLocked(cfg config.Config) Change {
	if e.cancel == nil {
		return ChangeNone
	}
	e.mu.Lock()
	s := e.sess
	e.mu.Unlock()
	if s == nil || cfg.Validate() != nil {
		return ChangeRestart
	}
	capCfg, sendCfg, recCfg := s.configs()
	switch {
	case captureKey(cfg) != captureKey(capCfg):
		return ChangeRestart
	case sendKey(cfg) != sendKey(sendCfg):
		return ChangeReconnect
	case recordKey(cfg) != recordKey(recCfg):
		return ChangeRecorder
	}
	return ChangeLive
}

// Reconfigure makes the saved settings take effect, and interrupts as
// little as it can: input processing applies at once, a new server or codec
// only reconnects the stream, new recording settings only start a new
// recording. It returns what it does; the work happens in the background.
func (e *Engine) Reconfigure() Change {
	e.ctl.Lock()
	change := e.planLocked(e.getConfig())
	e.ctl.Unlock()
	go e.apply()
	return change
}

// apply does what Reconfigure planned, with the settings saved by then.
func (e *Engine) apply() {
	e.ctl.Lock()
	defer e.ctl.Unlock()
	cfg := e.getConfig()
	switch e.planLocked(cfg) {
	case ChangeNone:
		e.describe(cfg)
		return
	case ChangeRestart:
		e.stopLocked()
		e.startLocked()
		return
	}
	e.mu.Lock()
	s := e.sess
	e.mu.Unlock()
	s.proc.Set(dsp.FromConfig(cfg))
	_, sendCfg, recCfg := s.configs()
	if sendKey(cfg) != sendKey(sendCfg) {
		s.restartSender(cfg)
	}
	if recordKey(cfg) != recordKey(recCfg) {
		s.restartRecorder(cfg)
	}
	e.describe(cfg)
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
		return waitOrDone(ctx, ParkRetry)
	}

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
		if parked != "" {
			parked = ""
			e.update(func(st *Status) { st.LastError, st.LastErrorAt = "", nil })
		}
		e.setState(StateConnecting)
		// Runs until Stop. Problems from here on are the capture's, the
		// sender's or the recorder's, and each retries by itself.
		e.runSession(ctx, ff.Path, cfg)
	}
}

// onConnected is called when the sender is through to the server.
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

func (e *Engine) onLevels(lv meter.Levels) {
	threshold := e.getConfig().SilenceThresholdDb
	e.mu.Lock()
	e.st.Levels = lv
	if lv.Max() > threshold {
		e.lastOK = time.Now()
	}
	e.publish(Event{Levels: &lv})
	e.mu.Unlock()
}

// checkSilence raises or clears the "input is silent" warning. The server has
// its own silence detection; this one tells the person at the studio PC.
func (e *Engine) checkSilence() {
	seconds := e.getConfig().SilenceSeconds
	if seconds <= 0 {
		return
	}
	e.mu.Lock()
	lastOK, wasSilent, state := e.lastOK, e.st.Silent, e.st.State
	e.mu.Unlock()
	if state != StateStreaming {
		return
	}
	silent := time.Since(lastOK) > time.Duration(seconds)*time.Second
	if silent == wasSilent {
		return
	}
	if silent {
		e.log.Addf("Warning: the input has been silent for %d seconds.", seconds)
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

func capitalize(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

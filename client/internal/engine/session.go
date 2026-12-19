package engine

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"audiostack-link/internal/config"
	"audiostack-link/internal/diskfree"
	"audiostack-link/internal/dsp"
	"audiostack-link/internal/ffmpeg"
	"audiostack-link/internal/meter"
)

// Queue sizes, in bytes of PCM (192000 bytes per second).
var (
	// The sender's queue is short: what it holds is delay. While the
	// connection comes up, or when the line cannot keep up, older audio is
	// dropped rather than sent late.
	senderQueueBytes = bytesPerSecond / 5 // 200 ms
	// The recorder's queue rides out a slow disk.
	recorderQueueBytes = bytesPerSecond * 10
)

// session is one run of the engine with a valid config: the capture and
// the sender and recorder it feeds. It lasts until Stop.
type session struct {
	e      *Engine
	ctx    context.Context
	ffPath string
	fan    *fanout
	proc   *dsp.Processor

	mu      sync.Mutex
	capCfg  config.Config
	sendCfg config.Config
	recCfg  config.Config
	send    *worker
	rec     *worker
}

// worker is the sender or the recorder loop, so it can be restarted alone.
type worker struct {
	cancel context.CancelFunc
	done   chan struct{}
}

func (w *worker) stop() {
	if w == nil {
		return
	}
	w.cancel()
	<-w.done
}

func (e *Engine) runSession(ctx context.Context, ffPath string, cfg config.Config) {
	s := &session{
		e:      e,
		ctx:    ctx,
		ffPath: ffPath,
		fan:    newFanout(),
		proc:   dsp.New(dsp.FromConfig(cfg)),
		capCfg: cfg,
	}
	e.mu.Lock()
	e.sess = s
	e.mu.Unlock()

	s.mu.Lock()
	s.startSenderLocked(cfg)
	s.startRecorderLocked(cfg)
	s.mu.Unlock()

	s.captureLoop(ctx)

	s.mu.Lock()
	send, rec := s.send, s.rec
	s.mu.Unlock()
	send.stop()
	rec.stop()

	e.mu.Lock()
	e.sess = nil
	e.mu.Unlock()
}

func (s *session) startSenderLocked(cfg config.Config) {
	ctx, cancel := context.WithCancel(s.ctx)
	w := &worker{cancel: cancel, done: make(chan struct{})}
	s.sendCfg, s.send = cfg, w
	go func() {
		defer close(w.done)
		s.senderLoop(ctx, cfg)
	}()
}

func (s *session) startRecorderLocked(cfg config.Config) {
	s.recCfg = cfg
	s.rec = nil
	if !cfg.RecordEnabled {
		s.e.setRecording(func(r *RecordStatus) { *r = RecordStatus{Dir: cfg.RecordingDir()} })
		return
	}
	ctx, cancel := context.WithCancel(s.ctx)
	w := &worker{cancel: cancel, done: make(chan struct{})}
	s.rec = w
	go func() {
		defer close(w.done)
		s.recorderLoop(ctx, cfg)
	}()
}

// restartSender applies new connection or codec settings. The capture and
// the recording go on.
func (s *session) restartSender(cfg config.Config) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.e.log.Addf("Reconnecting with the new settings.")
	s.send.stop()
	s.startSenderLocked(cfg)
}

// restartRecorder applies new recording settings. The stream goes on.
func (s *session) restartRecorder(cfg config.Config) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rec.stop()
	s.startRecorderLocked(cfg)
}

func (s *session) configs() (capCfg, sendCfg, recCfg config.Config) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.capCfg, s.sendCfg, s.recCfg
}

func waitOrDone(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

// ---------- capture ----------

// captureLoop keeps the capture running until ctx ends.
func (s *session) captureLoop(ctx context.Context) {
	e := s.e
	backoff := BackoffMin
	lastCause := ffmpeg.CauseOther
	for ctx.Err() == nil {
		cfg, _, _ := s.configs()
		if lastCause == ffmpeg.CauseDevice {
			cfg = e.relocateDevice(ctx, s.ffPath, cfg)
			if ctx.Err() != nil {
				return
			}
		}
		ran, cause, reason := s.runCapture(ctx, cfg)
		if ctx.Err() != nil {
			return
		}
		lastCause = cause
		if ran >= StableAfter {
			backoff = BackoffMin
		}
		e.log.Addf("%s Trying again in %s.", reason, backoff)
		e.setError(reason)
		e.setState(StateReconnecting)
		if !waitOrDone(ctx, backoff) {
			return
		}
		backoff = min(backoff*2, BackoffMax)
	}
}

// runCapture runs the capture ffmpeg until it stops or ctx ends. It returns
// how long audio was flowing, and why it stopped.
func (s *session) runCapture(ctx context.Context, cfg config.Config) (ran time.Duration, cause ffmpeg.Cause, reason string) {
	e := s.e
	defer func() {
		s.fan.setDown()
		e.update(func(st *Status) { st.Levels = meter.Silent })
	}()

	args, err := ffmpeg.CaptureArgs(cfg)
	if err != nil {
		return 0, ffmpeg.CauseDevice, capitalize(err.Error()) + "."
	}

	var (
		mu       sync.Mutex
		firstAt  time.Time
		lastData time.Time
		framer   dsp.Framer
	)
	m := meter.New(meterWindowFrame, e.onLevels)
	stdout := writerFunc(func(p []byte) {
		frames := framer.Frames(p)
		if frames == nil {
			return
		}
		s.proc.Process(frames)
		m.Write(frames)
		now := time.Now()
		mu.Lock()
		first := firstAt.IsZero()
		if first {
			firstAt = now
		}
		lastData = now
		mu.Unlock()
		if first {
			e.mu.Lock()
			e.lastOK = now
			e.mu.Unlock()
			s.fan.setLive()
		}
		s.fan.write(frames)
	})

	started := time.Now()
	p, err := e.start(procSpec{role: "capture", path: s.ffPath, args: args, stdout: stdout})
	if err != nil {
		return 0, ffmpeg.CauseSetup, "ffmpeg could not be started: " + err.Error() + "."
	}

	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	watchdog := ""
	ctxDone := ctx.Done()
	for {
		select {
		case <-p.exited:
			mu.Lock()
			if !firstAt.IsZero() {
				ran = time.Since(firstAt)
			}
			mu.Unlock()
			if watchdog != "" {
				return ran, ffmpeg.CauseDevice, watchdog
			}
			cause, reason := ffmpeg.Explain(p.lines(), cfg)
			if cause == ffmpeg.CauseLost || cause == ffmpeg.CauseOther {
				// Explain is about the whole chain; for the capture any
				// unknown end means the device.
				if cause == ffmpeg.CauseLost {
					reason = "The audio device stopped delivering audio."
				}
				cause = ffmpeg.CauseDevice
			}
			return ran, cause, reason

		case <-ctxDone:
			// Nothing to close neatly: the sender and the recorder finish
			// their own outputs.
			ctxDone = nil
			p.kill()

		case <-ticker.C:
			if watchdog != "" || ctxDone == nil {
				continue
			}
			mu.Lock()
			first, last := firstAt, lastData
			mu.Unlock()
			switch {
			case first.IsZero() && time.Since(started) > CaptureWatchdog:
				watchdog = "The audio device did not deliver any audio. Check that it is plugged in and that no other program uses it exclusively."
			case !first.IsZero() && time.Since(last) > StreamWatchdog:
				watchdog = "The audio device stopped delivering audio."
			}
			if watchdog != "" {
				e.log.Addf("Watchdog: %s Restarting the capture.", watchdog)
				p.kill()
				continue
			}
			if !first.IsZero() {
				e.checkSilence()
			}
		}
	}
}

// ---------- sender ----------

// senderLoop keeps the connection to the server up until ctx ends.
func (s *session) senderLoop(ctx context.Context, cfg config.Config) {
	e := s.e
	backoff := BackoffMin
	attempt := 0
	for ctx.Err() == nil {
		if !s.fan.waitLive(ctx) {
			return
		}
		q := s.fan.attach(senderQueueBytes)
		if q == nil {
			continue // the capture stopped again meanwhile
		}
		if attempt == 0 {
			e.setState(StateConnecting)
			e.log.Addf("Connecting to %s (%s, device: %s).", cfg.Target(), describeCodec(cfg), e.Status().DeviceName)
		} else {
			e.update(func(st *Status) { st.Reconnects++ })
			e.setState(StateReconnecting)
		}
		attempt++

		streamed, reason := s.runSender(ctx, cfg, q)
		s.fan.detach(q)
		if ctx.Err() != nil {
			return
		}
		if reason == "" {
			// The capture stopped. It says why, and the sender starts again
			// as soon as there is audio.
			continue
		}
		if streamed >= StableAfter {
			backoff = BackoffMin
		}
		e.log.Addf("%s Trying again in %s.", reason, backoff)
		e.setError(reason)
		e.setState(StateReconnecting)
		if !waitOrDone(ctx, backoff) {
			return
		}
		backoff = min(backoff*2, BackoffMax)
	}
}

// runSender runs the sender ffmpeg until it stops or ctx ends. It returns
// how long it was connected and why it stopped; the reason is empty when it
// stopped because its input ended or because ctx ended.
func (s *session) runSender(ctx context.Context, cfg config.Config, q *queue) (streamed time.Duration, reason string) {
	e := s.e
	args, err := ffmpeg.SendArgs(cfg)
	if err != nil {
		return 0, capitalize(err.Error()) + "."
	}

	var (
		mu          sync.Mutex
		connectedAt time.Time
		lastSize    int64
		lastGrowth  time.Time
	)
	onLine := func(line string) bool {
		key, value, ok := ffmpeg.ParseProgress(line)
		if !ok {
			return false
		}
		if key != "total_size" {
			return true
		}
		size, err := strconv.ParseInt(value, 10, 64)
		if err != nil || size <= 0 {
			return true
		}
		now := time.Now()
		mu.Lock()
		first := connectedAt.IsZero()
		if first {
			connectedAt = now
		}
		if size > lastSize {
			lastSize, lastGrowth = size, now
		}
		mu.Unlock()
		if first {
			e.onConnected(cfg, now)
			e.health.connected(now, q.Dropped())
		}
		e.health.progress(size)
		return true
	}

	started := time.Now()
	p, err := e.start(procSpec{role: "send", path: s.ffPath, args: args, passphrase: cfg.Passphrase, input: q, onLine: onLine})
	if err != nil {
		return 0, "ffmpeg could not be started: " + err.Error() + "."
	}

	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	lastHealth := time.Now()
	watchdog := ""
	stopping := false
	ctxDone := ctx.Done()
	for {
		select {
		case <-p.exited:
			mu.Lock()
			at := connectedAt
			mu.Unlock()
			if !at.IsZero() {
				streamed = time.Since(at)
			}
			switch {
			case stopping:
				reason = ""
			case watchdog != "":
				reason = watchdog
			case q.Ended():
				reason = ""
			default:
				_, reason = ffmpeg.Explain(p.lines(), cfg)
			}
			if !at.IsZero() {
				why := reason
				switch {
				case stopping:
					why = "Stopped."
				case why == "":
					why = "The audio input stopped."
				}
				e.health.disconnected(time.Now(), why)
			}
			return streamed, reason

		case <-ctxDone:
			ctxDone = nil // handle the stop request once, then wait for ffmpeg to exit
			stopping = true
			mu.Lock()
			connected := !connectedAt.IsZero()
			mu.Unlock()
			if !connected {
				// Nothing is on air yet, so there is nothing to close neatly.
				p.kill()
				continue
			}
			p.finish(stopGrace)

		case now := <-ticker.C:
			if stopping || watchdog != "" {
				continue
			}
			mu.Lock()
			at, growth := connectedAt, lastGrowth
			mu.Unlock()
			switch {
			case at.IsZero() && now.Sub(started) > ConnectWatchdog:
				watchdog = "ffmpeg did not get the connection up in time. Check the connection."
			case !at.IsZero() && now.Sub(growth) > StallWatchdog:
				watchdog = fmt.Sprintf("The connection stalled: nothing could be sent for %d seconds.", int(StallWatchdog.Seconds()))
			}
			if watchdog != "" {
				e.log.Addf("Watchdog: %s Restarting the connection.", watchdog)
				p.kill()
				continue
			}
			if !at.IsZero() && now.Sub(lastHealth) >= time.Second {
				lastHealth = now
				e.health.tick(now, q.Dropped())
				e.publishStatus()
			}
		}
	}
}

// ---------- recorder ----------

// Recording timing. Variables so tests can shorten them.
var (
	RecordCheckEvery = 30 * time.Second // free space and old files
	RecordRetry      = 30 * time.Second
	MinFreeBytes     = int64(1 << 30)
	recordStopGrace  = 5 * time.Second
)

// recorderLoop keeps the safety recording going until ctx ends.
func (s *session) recorderLoop(ctx context.Context, cfg config.Config) {
	e := s.e
	dir := cfg.RecordingDir()
	e.setRecording(func(r *RecordStatus) { *r = RecordStatus{Enabled: true, Dir: dir, FreeBytes: -1} })
	defer e.setRecording(func(r *RecordStatus) { r.Active, r.File, r.Since = false, "", nil })

	failed := "" // the last problem, logged once
	fail := func(msg string) bool {
		if msg != failed {
			failed = msg
			e.log.Addf("Recording: %s", msg)
		}
		e.setRecording(func(r *RecordStatus) { r.Active, r.Error, r.File, r.Since = false, msg, "", nil })
		return waitOrDone(ctx, RecordRetry)
	}

	for ctx.Err() == nil {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			if !fail(fmt.Sprintf("The folder %s could not be made: %v.", dir, err)) {
				return
			}
			continue
		}
		if msg := s.checkDisk(dir); msg != "" {
			if !fail(msg) {
				return
			}
			continue
		}
		s.removeOldRecordings(dir)
		if !s.fan.waitLive(ctx) {
			return
		}
		q := s.fan.attach(recorderQueueBytes)
		if q == nil {
			continue
		}
		reason := s.runRecorder(ctx, cfg, dir, q)
		s.fan.detach(q)
		if ctx.Err() != nil {
			return
		}
		if reason == "" {
			continue // the capture stopped: a new file once it is back
		}
		if !fail(reason) {
			return
		}
	}
}

// runRecorder runs the recorder ffmpeg until it stops or ctx ends.
func (s *session) runRecorder(ctx context.Context, cfg config.Config, dir string, q *queue) (reason string) {
	e := s.e
	p, err := e.start(procSpec{role: "record", path: s.ffPath, args: ffmpeg.RecordArgs(cfg, dir), input: q})
	if err != nil {
		return "ffmpeg could not be started: " + err.Error() + "."
	}
	now := time.Now()
	e.log.Addf("Recording to %s.", dir)
	e.setRecording(func(r *RecordStatus) { r.Active, r.Error, r.Since = true, "", &now })

	refresh := func() {
		file := newestRecording(dir, time.Now().Add(-time.Minute))
		e.setRecording(func(r *RecordStatus) { r.File = file })
	}
	refresh()

	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	lastCheck := time.Now()
	stopping, stopReason := false, ""
	var dropped int64
	ctxDone := ctx.Done()
	for {
		select {
		case <-p.exited:
			if stopping || q.Ended() {
				return stopReason
			}
			_, reason := ffmpeg.Explain(p.lines(), cfg)
			return "The recording stopped. " + reason

		case <-ctxDone:
			ctxDone = nil
			stopping = true
			p.finish(recordStopGrace)

		case now := <-ticker.C:
			if stopping {
				continue
			}
			refresh()
			if d := q.Dropped(); d > dropped {
				e.log.Addf("Recording: the disk is too slow, %s of audio was lost.", formatMs((d-dropped)*1000/bytesPerSecond))
				dropped = d
			}
			if now.Sub(lastCheck) < RecordCheckEvery {
				continue
			}
			lastCheck = now
			if msg := s.checkDisk(dir); msg != "" {
				stopping, stopReason = true, msg
				p.finish(recordStopGrace)
				continue
			}
			s.removeOldRecordings(dir)
		}
	}
}

// checkDisk notes the free space, and returns why recording must pause
// when the disk is nearly full.
func (s *session) checkDisk(dir string) string {
	free, err := diskfree.Free(dir)
	if err != nil {
		s.e.setRecording(func(r *RecordStatus) { r.FreeBytes = -1 })
		return ""
	}
	s.e.setRecording(func(r *RecordStatus) { r.FreeBytes = free })
	if free < MinFreeBytes {
		return fmt.Sprintf("Recording paused: less than %d MB is free on the disk of %s.", MinFreeBytes>>20, dir)
	}
	return ""
}

// removeOldRecordings deletes recordings older than the number of days to
// keep. Only files this program made are touched.
func (s *session) removeOldRecordings(dir string) {
	days := s.e.getConfig().RecordKeepDays
	if days <= 0 {
		return
	}
	cutoff := time.Now().Add(-time.Duration(days) * 24 * time.Hour)
	for _, f := range recordings(dir) {
		if f.mod.Before(cutoff) {
			if err := os.Remove(filepath.Join(dir, f.name)); err == nil {
				s.e.log.Addf("Recording: deleted %s, older than %d days.", f.name, days)
			}
		}
	}
}

type recordingFile struct {
	name string
	mod  time.Time
}

// recordings lists the files in dir that this program recorded.
func recordings(dir string) []recordingFile {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []recordingFile
	for _, ent := range entries {
		name := ent.Name()
		ext := filepath.Ext(name)
		if !ent.Type().IsRegular() || !strings.HasPrefix(name, ffmpeg.RecordFilePrefix) ||
			(ext != ffmpeg.RecordExt(config.RecordFLAC) && ext != ffmpeg.RecordExt(config.RecordOpus)) {
			continue
		}
		info, err := ent.Info()
		if err != nil {
			continue
		}
		out = append(out, recordingFile{name: name, mod: info.ModTime()})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].name < out[j].name })
	return out
}

// newestRecording is the name of the recording written to most recently,
// if that was after since.
func newestRecording(dir string, since time.Time) string {
	best := recordingFile{}
	for _, f := range recordings(dir) {
		if f.mod.After(best.mod) {
			best = f
		}
	}
	if best.mod.Before(since) {
		return ""
	}
	return best.name
}

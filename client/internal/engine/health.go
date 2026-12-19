package engine

import (
	"fmt"
	"sync"
	"time"

	"audiostack-link/internal/ffmpeg"
)

// Health tells how well the line to the server holds up, since the last
// Start. It is meant to show a bad line before it fails.
type Health struct {
	// Quality sums up the last ten minutes: "good", "unsteady" or "poor".
	// Empty when the engine is stopped.
	Quality string `json:"quality"`

	SendKbps  int   `json:"sendKbps"`  // what went out in the last seconds
	SentBytes int64 `json:"sentBytes"` // since Start
	Rates     []int `json:"rates"`     // kbit/s, one per second, oldest first

	// Audio that was thrown away because the line could not take it.
	DroppedMs  int64      `json:"droppedMs"`
	Drops      int        `json:"drops"` // separate episodes
	LastDropAt *time.Time `json:"lastDropAt"`

	OnAirMs   int64 `json:"onAirMs"`   // time connected since Start
	RunningMs int64 `json:"runningMs"` // time since Start

	Events []HealthEvent `json:"events"` // newest first
}

// HealthEvent is one line of the connection history.
type HealthEvent struct {
	At   time.Time `json:"at"`
	Kind string    `json:"kind"` // "connected", "lost" or "dropped"
	Text string    `json:"text"`
}

const (
	rateHistory    = 120 // seconds of send rate kept for the graph
	eventHistory   = 20
	qualityWindow  = 10 * time.Minute
	bytesPerSecond = ffmpeg.PCMSampleRate * ffmpeg.PCMChannels * 2
)

// incident is a disconnect or a drop episode, for the quality verdict.
type incident struct {
	at        time.Time
	lost      bool
	droppedMs int64
}

// healthTracker collects Health. Safe for concurrent use.
type healthTracker struct {
	mu sync.Mutex
	healthState
}

type healthState struct {
	running   bool
	startedAt time.Time

	connectedAt time.Time // zero while not connected
	onAirBefore time.Duration

	sentBefore int64 // bytes of earlier connections
	size       int64 // total_size of the current connection
	tickSize   int64 // size at the last tick
	tickAt     time.Time
	rates      []int
	kbps       int

	dropBase     int64 // the queue's dropped bytes when the connection came up
	dropSeen     int64 // the queue's dropped bytes at the last tick
	dropped      int64 // bytes dropped since Start
	dropping     bool  // the last tick dropped audio
	drops        int
	lastDropAt   time.Time
	episodeBytes int64

	events    []HealthEvent
	incidents []incident
}

func (h *healthTracker) reset(now time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.healthState = healthState{running: true, startedAt: now}
}

func (h *healthTracker) stop(now time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.endConnection(now)
	h.running = false
}

func (h *healthTracker) event(now time.Time, kind, text string) {
	h.events = append([]HealthEvent{{At: now, Kind: kind, Text: text}}, h.events...)
	if len(h.events) > eventHistory {
		h.events = h.events[:eventHistory]
	}
}

// connected is called when the sender is through. queueDropped is what its
// queue dropped so far, while it was waiting for the connection; that does
// not count.
func (h *healthTracker) connected(now time.Time, queueDropped int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.connectedAt = now
	h.size, h.tickSize, h.tickAt = 0, 0, now
	h.dropBase, h.dropSeen, h.dropping = queueDropped, queueDropped, false
	h.event(now, "connected", "Connected.")
}

// progress takes the byte count of the sender's latest report.
func (h *healthTracker) progress(totalSize int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.connectedAt.IsZero() && totalSize > h.size {
		h.size = totalSize
	}
}

// tick is called about once a second while connected.
func (h *healthTracker) tick(now time.Time, queueDropped int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.connectedAt.IsZero() {
		return
	}
	if dt := now.Sub(h.tickAt).Seconds(); dt > 0.2 {
		kbps := int(float64(h.size-h.tickSize) * 8 / dt / 1000)
		h.tickSize, h.tickAt = h.size, now
		h.rates = append(h.rates, kbps)
		if len(h.rates) > rateHistory {
			h.rates = h.rates[len(h.rates)-rateHistory:]
		}
		// The rate of the last few seconds: one second alone jumps around
		// with the packet timing.
		n, sum := 0, 0
		for i := len(h.rates) - 1; i >= 0 && n < 3; i-- {
			sum += h.rates[i]
			n++
		}
		h.kbps = sum / n
	}

	delta := queueDropped - h.dropSeen
	h.dropSeen = queueDropped
	if delta <= 0 {
		h.dropping = false
		return
	}
	h.dropped += delta
	h.lastDropAt = now
	if !h.dropping {
		h.drops++
		h.episodeBytes = 0
		h.event(now, "dropped", "")
		h.incidents = append(h.incidents, incident{at: now})
	}
	h.dropping = true
	h.episodeBytes += delta
	ms := h.episodeBytes * 1000 / bytesPerSecond
	h.incidents[len(h.incidents)-1].droppedMs = ms
	for i := range h.events {
		if h.events[i].Kind == "dropped" {
			h.events[i].Text = fmt.Sprintf("%s of audio dropped: the line could not keep up.", formatMs(ms))
			break
		}
	}
}

// disconnected is called when a connection that was up ends.
func (h *healthTracker) disconnected(now time.Time, reason string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.connectedAt.IsZero() {
		return
	}
	lasted := now.Sub(h.connectedAt)
	h.endConnection(now)
	if reason == "" {
		reason = "The connection ended."
	}
	h.event(now, "lost", fmt.Sprintf("%s It lasted %s.", reason, formatDuration(lasted)))
	h.incidents = append(h.incidents, incident{at: now, lost: true})
}

func (h *healthTracker) endConnection(now time.Time) {
	if h.connectedAt.IsZero() {
		return
	}
	h.onAirBefore += now.Sub(h.connectedAt)
	h.sentBefore += h.size
	h.connectedAt = time.Time{}
	h.size, h.kbps, h.dropping = 0, 0, false
}

func (h *healthTracker) snapshot(now time.Time) Health {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := Health{
		SendKbps:  h.kbps,
		SentBytes: h.sentBefore + h.size,
		Rates:     append([]int{}, h.rates...),
		DroppedMs: h.dropped * 1000 / bytesPerSecond,
		Drops:     h.drops,
		Events:    append([]HealthEvent{}, h.events...),
	}
	if !h.lastDropAt.IsZero() {
		t := h.lastDropAt
		out.LastDropAt = &t
	}
	onAir := h.onAirBefore
	if !h.connectedAt.IsZero() {
		onAir += now.Sub(h.connectedAt)
	}
	out.OnAirMs = onAir.Milliseconds()
	if !h.running {
		return out
	}
	out.RunningMs = now.Sub(h.startedAt).Milliseconds()

	// Quality over the last ten minutes.
	keep := h.incidents[:0]
	lost, droppedMs := 0, int64(0)
	for _, in := range h.incidents {
		if now.Sub(in.at) > qualityWindow {
			continue
		}
		keep = append(keep, in)
		if in.lost {
			lost++
		}
		droppedMs += in.droppedMs
	}
	h.incidents = keep
	switch {
	case lost >= 3 || droppedMs >= 2000:
		out.Quality = "poor"
	case lost > 0 || droppedMs > 0:
		out.Quality = "unsteady"
	default:
		out.Quality = "good"
	}
	return out
}

func formatMs(ms int64) string {
	if ms < 1000 {
		return fmt.Sprintf("%d ms", ms)
	}
	return fmt.Sprintf("%.1f s", float64(ms)/1000)
}

func formatDuration(d time.Duration) string {
	switch {
	case d < time.Minute:
		return fmt.Sprintf("%d s", int(d.Seconds()))
	case d < time.Hour:
		return fmt.Sprintf("%d min %d s", int(d.Minutes()), int(d.Seconds())%60)
	}
	return fmt.Sprintf("%d h %d min", int(d.Hours()), int(d.Minutes())%60)
}

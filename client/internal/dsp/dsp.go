// Package dsp processes the captured audio before it is sent, recorded and
// metered: input gain, a channel choice and a peak limiter.
//
// It works on interleaved 16-bit stereo PCM, which is what the capture ffmpeg
// delivers. The processing runs in this program rather than in ffmpeg so that
// a change takes effect at once, without restarting ffmpeg and so without
// dropping the connection to the server.
package dsp

import (
	"encoding/binary"
	"math"
	"sync"

	"audiostack-link/internal/config"
)

// SampleRate is the rate of the PCM this package processes.
const SampleRate = 48000

// FrameBytes is one stereo frame: two 16-bit samples.
const FrameBytes = 4

// LimitDb is the ceiling of the limiter, in dBFS. 1 dB under full scale
// leaves room for what the codecs add.
const LimitDb = -1.0

// Params are the settings of the processing.
type Params struct {
	GainDb   float64
	Channels string // config.Channels*
	Limiter  bool
}

// FromConfig takes the processing settings out of a config.
func FromConfig(c config.Config) Params {
	return Params{GainDb: c.InputGainDb, Channels: c.Channels, Limiter: c.Limiter}
}

// Processor applies Params to PCM. Set may be called at any time from any
// goroutine; Process must be called from one goroutine at a time.
type Processor struct {
	mu     sync.Mutex
	params Params
	target float64 // linear gain the current one moves to

	gain float64 // current linear gain, smoothed so a change does not click
	lim  *limiter
}

// gainSmoothing moves the gain to a new value with a time constant of 10 ms.
var gainSmoothing = 1 - math.Exp(-1/(0.010*SampleRate))

// New makes a processor with the given settings.
func New(p Params) *Processor {
	pr := &Processor{}
	pr.Set(p)
	pr.gain = pr.target
	return pr
}

// Set changes the settings. The gain glides to its new value in about 50 ms.
func (pr *Processor) Set(p Params) {
	pr.mu.Lock()
	defer pr.mu.Unlock()
	pr.params = p
	pr.target = math.Pow(10, p.GainDb/20)
}

// Params returns the current settings.
func (pr *Processor) Params() Params {
	pr.mu.Lock()
	defer pr.mu.Unlock()
	return pr.params
}

// Process changes buf in place. len(buf) must be a whole number of frames.
func (pr *Processor) Process(buf []byte) {
	pr.mu.Lock()
	p, target := pr.params, pr.target
	pr.mu.Unlock()

	if p.Limiter && pr.lim == nil {
		pr.lim = newLimiter(math.Pow(10, LimitDb/20)*32768, SampleRate)
	} else if !p.Limiter {
		pr.lim = nil
	}
	// Nothing to do: leave the samples exactly as they are.
	if pr.lim == nil && pr.gain == 1 && target == 1 && (p.Channels == config.ChannelsStereo || p.Channels == "") {
		return
	}

	for i := 0; i+FrameBytes <= len(buf); i += FrameBytes {
		l := float64(int16(binary.LittleEndian.Uint16(buf[i:])))
		r := float64(int16(binary.LittleEndian.Uint16(buf[i+2:])))
		switch p.Channels {
		case config.ChannelsLeft:
			r = l
		case config.ChannelsRight:
			l = r
		case config.ChannelsMono:
			m := (l + r) / 2
			l, r = m, m
		}
		if pr.gain != target {
			pr.gain += (target - pr.gain) * gainSmoothing
			if math.Abs(target-pr.gain) < 1e-6 {
				pr.gain = target
			}
		}
		l *= pr.gain
		r *= pr.gain
		if pr.lim != nil {
			l, r = pr.lim.process(l, r)
		}
		binary.LittleEndian.PutUint16(buf[i:], uint16(toInt16(l)))
		binary.LittleEndian.PutUint16(buf[i+2:], uint16(toInt16(r)))
	}
}

func toInt16(v float64) int16 {
	v = math.Round(v)
	if v > math.MaxInt16 {
		return math.MaxInt16
	}
	if v < math.MinInt16 {
		return math.MinInt16
	}
	return int16(v)
}

// limiter is a stereo-linked lookahead peak limiter. The audio is delayed by
// the lookahead; meanwhile the gain comes down smoothly, so that it reaches
// the level a peak needs by the time that peak comes out. The output never
// goes over the ceiling, and audio below the ceiling passes unchanged.
//
// How: for every frame the gain it would need is raw = ceiling/peak (1 when
// under the ceiling). The gain used is the minimum of raw over the lookahead
// window plus one frame, let back up with a release time, then averaged over
// the lookahead window. Every value in that average is at most the raw gain
// of the frame that comes out of the delay line at that moment.
type limiter struct {
	ceiling float64
	w       int     // lookahead in frames
	release float64 // per-frame coefficient

	n int64 // frames processed

	// Sliding minimum of the raw gain over the last w+1 frames: a monotonic
	// queue of (value, frame number), in a ring of w+1 slots.
	qv   []float64
	qi   []int64
	head int
	size int

	env    float64
	envBuf []float64 // the last w values of env, for the average
	sum    float64
	delayL []float64
	delayR []float64
	pos    int
}

const (
	lookahead   = 0.005 // seconds
	releaseTime = 0.100 // seconds
)

func newLimiter(ceiling float64, rate int) *limiter {
	w := int(lookahead * float64(rate))
	l := &limiter{
		ceiling: ceiling,
		w:       w,
		release: 1 - math.Exp(-1/(releaseTime*float64(rate))),
		qv:      make([]float64, w+1),
		qi:      make([]int64, w+1),
		env:     1,
		envBuf:  make([]float64, w),
		sum:     float64(w),
		delayL:  make([]float64, w),
		delayR:  make([]float64, w),
	}
	for i := range l.envBuf {
		l.envBuf[i] = 1
	}
	return l
}

func (l *limiter) process(inL, inR float64) (float64, float64) {
	peak := math.Max(math.Abs(inL), math.Abs(inR))
	raw := 1.0
	if peak > l.ceiling {
		raw = l.ceiling / peak
	}

	// Sliding minimum.
	slots := len(l.qv)
	for l.size > 0 {
		back := (l.head + l.size - 1) % slots
		if l.qv[back] < raw {
			break
		}
		l.size--
	}
	back := (l.head + l.size) % slots
	l.qv[back], l.qi[back] = raw, l.n
	l.size++
	for l.qi[l.head] <= l.n-int64(slots) {
		l.head = (l.head + 1) % slots
		l.size--
	}
	held := l.qv[l.head]

	// Down at once (the average below smooths it), up with the release.
	if held < l.env {
		l.env = held
	} else {
		l.env += (held - l.env) * l.release
	}

	l.sum += l.env - l.envBuf[l.pos]
	l.envBuf[l.pos] = l.env
	g := l.sum / float64(l.w)
	if g > 1 {
		g = 1
	}

	outL, outR := l.delayL[l.pos], l.delayR[l.pos]
	l.delayL[l.pos], l.delayR[l.pos] = inL, inR
	l.pos++
	if l.pos == l.w {
		l.pos = 0
		// Start the running sum afresh now and then, so rounding errors do
		// not pile up over days.
		l.sum = 0
		for _, v := range l.envBuf {
			l.sum += v
		}
	}
	l.n++
	return outL * g, outR * g
}

// Framer cuts a byte stream into whole frames. A frame split over two writes
// is joined.
type Framer struct {
	partial []byte
}

// Frames returns the whole frames in partial+p as a new slice that the caller
// may change. It returns nil when there is no whole frame yet.
func (f *Framer) Frames(p []byte) []byte {
	total := len(f.partial) + len(p)
	whole := total - total%FrameBytes
	if whole == 0 {
		f.partial = append(f.partial, p...)
		return nil
	}
	out := make([]byte, whole)
	n := copy(out, f.partial) // whole >= FrameBytes > len(f.partial)
	taken := copy(out[n:], p)
	f.partial = append(f.partial[:0], p[taken:]...)
	return out
}

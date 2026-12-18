// Package meter turns raw 16-bit PCM into peak and RMS levels in dBFS.
package meter

import (
	"encoding/binary"
	"math"
)

// Floor is what digital silence reads as. JSON has no -Infinity.
const Floor = -120.0

// Levels of one measuring window, in dBFS. 0 is full scale.
type Levels struct {
	PeakL float64 `json:"peakL"`
	PeakR float64 `json:"peakR"`
	RmsL  float64 `json:"rmsL"`
	RmsR  float64 `json:"rmsR"`
}

// Silent is the reading when there is no audio at all.
var Silent = Levels{PeakL: Floor, PeakR: Floor, RmsL: Floor, RmsR: Floor}

// Max returns the louder of the two channel peaks.
func (l Levels) Max() float64 { return math.Max(l.PeakL, l.PeakR) }

// DB converts a linear amplitude (1.0 is full scale) to dBFS.
func DB(lin float64) float64 {
	if lin <= 0 {
		return Floor
	}
	db := 20 * math.Log10(lin)
	if db < Floor {
		return Floor
	}
	if db > 0 {
		return 0
	}
	return math.Round(db*10) / 10
}

// Meter collects interleaved stereo s16le samples and reports one Levels per
// window. Write may be called with chunks of any size; a sample split over
// two chunks is handled.
type Meter struct {
	window  int // frames per report
	frames  int
	peak    [2]int32
	sumSq   [2]float64
	partial []byte // 0 to 3 bytes of an incomplete frame
	emit    func(Levels)
}

// New makes a meter that calls emit once per window of windowFrames stereo
// frames. emit runs on the goroutine that calls Write.
func New(windowFrames int, emit func(Levels)) *Meter {
	if windowFrames < 1 {
		windowFrames = 1
	}
	return &Meter{window: windowFrames, emit: emit}
}

const frameBytes = 4 // 2 channels x 16 bit

// Write feeds PCM bytes into the meter.
func (m *Meter) Write(p []byte) {
	if len(m.partial) > 0 {
		need := frameBytes - len(m.partial)
		if len(p) < need {
			m.partial = append(m.partial, p...)
			return
		}
		m.partial = append(m.partial, p[:need]...)
		m.frame(m.partial)
		m.partial = m.partial[:0]
		p = p[need:]
	}
	for len(p) >= frameBytes {
		m.frame(p[:frameBytes])
		p = p[frameBytes:]
	}
	if len(p) > 0 {
		m.partial = append(m.partial[:0], p...)
	}
}

func (m *Meter) frame(b []byte) {
	for ch := 0; ch < 2; ch++ {
		s := int32(int16(binary.LittleEndian.Uint16(b[ch*2:])))
		if s < 0 {
			s = -s
		}
		if s > m.peak[ch] {
			m.peak[ch] = s
		}
		m.sumSq[ch] += float64(s) * float64(s)
	}
	m.frames++
	if m.frames >= m.window {
		m.flush()
	}
}

func (m *Meter) flush() {
	n := float64(m.frames)
	lv := Levels{
		PeakL: DB(float64(m.peak[0]) / 32768),
		PeakR: DB(float64(m.peak[1]) / 32768),
		RmsL:  DB(math.Sqrt(m.sumSq[0]/n) / 32768),
		RmsR:  DB(math.Sqrt(m.sumSq[1]/n) / 32768),
	}
	m.frames = 0
	m.peak = [2]int32{}
	m.sumSq = [2]float64{}
	if m.emit != nil {
		m.emit(lv)
	}
}

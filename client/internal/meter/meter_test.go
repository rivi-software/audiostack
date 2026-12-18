package meter

import (
	"encoding/binary"
	"math"
	"testing"
)

// tone makes n stereo frames of a sine: amplitude ampL on the left, ampR on
// the right (1.0 is full scale).
func tone(n int, ampL, ampR float64) []byte {
	buf := make([]byte, n*4)
	for i := 0; i < n; i++ {
		s := math.Sin(2 * math.Pi * 1000 * float64(i) / 48000)
		binary.LittleEndian.PutUint16(buf[i*4:], uint16(int16(math.Round(s*ampL*32767))))
		binary.LittleEndian.PutUint16(buf[i*4+2:], uint16(int16(math.Round(s*ampR*32767))))
	}
	return buf
}

func near(t *testing.T, what string, got, want, tol float64) {
	t.Helper()
	if math.Abs(got-want) > tol {
		t.Errorf("%s: got %.2f dB, want %.2f dB", what, got, want)
	}
}

func TestSineLevels(t *testing.T) {
	var got []Levels
	m := New(2400, func(l Levels) { got = append(got, l) })
	// -18 dBFS on the left, -6 dBFS on the right, half a second.
	m.Write(tone(24000, 0.125, 0.5))
	if len(got) != 10 {
		t.Fatalf("got %d windows, want 10", len(got))
	}
	for _, l := range got {
		near(t, "peak L", l.PeakL, -18.06, 0.15)
		near(t, "peak R", l.PeakR, -6.02, 0.15)
		// The RMS of a sine is 3.01 dB below its peak.
		near(t, "rms L", l.RmsL, -21.07, 0.15)
		near(t, "rms R", l.RmsR, -9.03, 0.15)
	}
}

func TestSilenceAndFullScale(t *testing.T) {
	var got []Levels
	m := New(100, func(l Levels) { got = append(got, l) })
	m.Write(make([]byte, 400))
	if got[0] != Silent {
		t.Errorf("digital silence: got %+v, want the floor", got[0])
	}

	// The most negative sample is one step past full scale. It must read as
	// 0 dBFS and not overflow.
	full := make([]byte, 400)
	for i := 0; i < 100; i++ {
		binary.LittleEndian.PutUint16(full[i*4:], 0x8000)
		binary.LittleEndian.PutUint16(full[i*4+2:], 0x7fff)
	}
	m.Write(full)
	if got[1].PeakL != 0 || got[1].RmsL != 0 {
		t.Errorf("full scale left: %+v", got[1])
	}
	near(t, "full scale right", got[1].PeakR, 0, 0.05)
}

func TestChunkBoundaries(t *testing.T) {
	data := tone(4800, 0.25, 0.25)
	var whole, pieces []Levels
	a := New(480, func(l Levels) { whole = append(whole, l) })
	a.Write(data)
	// The same audio in odd-sized chunks, so samples are split across writes.
	b := New(480, func(l Levels) { pieces = append(pieces, l) })
	for i, step := 0, 1; i < len(data); step = step%7 + 1 {
		end := i + step
		if end > len(data) {
			end = len(data)
		}
		b.Write(data[i:end])
		i = end
	}
	if len(whole) != 10 || len(pieces) != len(whole) {
		t.Fatalf("windows: whole=%d pieces=%d", len(whole), len(pieces))
	}
	for i := range whole {
		if whole[i] != pieces[i] {
			t.Fatalf("window %d differs: %+v vs %+v", i, whole[i], pieces[i])
		}
	}
}

func TestDB(t *testing.T) {
	cases := map[float64]float64{1: 0, 0.5: -6, 0.1: -20, 0: Floor, -1: Floor, 1e-9: Floor, 2: 0}
	for in, want := range cases {
		if got := DB(in); got != want {
			t.Errorf("DB(%v) = %v, want %v", in, got, want)
		}
	}
}

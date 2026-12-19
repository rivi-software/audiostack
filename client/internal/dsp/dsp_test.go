package dsp

import (
	"bytes"
	"encoding/binary"
	"math"
	"testing"

	"audiostack-link/internal/config"
)

// pcm makes interleaved stereo s16le from per-frame values.
func pcm(frames int, fn func(i int) (int16, int16)) []byte {
	buf := make([]byte, frames*FrameBytes)
	for i := 0; i < frames; i++ {
		l, r := fn(i)
		binary.LittleEndian.PutUint16(buf[i*4:], uint16(l))
		binary.LittleEndian.PutUint16(buf[i*4+2:], uint16(r))
	}
	return buf
}

func frame(buf []byte, i int) (int16, int16) {
	return int16(binary.LittleEndian.Uint16(buf[i*4:])), int16(binary.LittleEndian.Uint16(buf[i*4+2:]))
}

func sine(amp float64) func(i int) (int16, int16) {
	return func(i int) (int16, int16) {
		v := int16(math.Round(amp * math.Sin(2*math.Pi*1000*float64(i)/SampleRate)))
		return v, v
	}
}

func peak(buf []byte, from int) float64 {
	p := 0.0
	for i := from; i < len(buf)/FrameBytes; i++ {
		l, r := frame(buf, i)
		p = math.Max(p, math.Max(math.Abs(float64(l)), math.Abs(float64(r))))
	}
	return p
}

func TestNeutralSettingsLeaveTheAudioAlone(t *testing.T) {
	in := pcm(4800, func(i int) (int16, int16) { return int16(i * 7), int16(-i * 3) })
	out := append([]byte(nil), in...)
	New(Params{Channels: config.ChannelsStereo}).Process(out)
	if !bytes.Equal(in, out) {
		t.Fatal("stereo at 0 dB without limiter changed the samples")
	}
}

func TestGain(t *testing.T) {
	pr := New(Params{GainDb: 6, Channels: config.ChannelsStereo})
	buf := pcm(100, func(int) (int16, int16) { return 1000, -1000 })
	pr.Process(buf)
	l, r := frame(buf, 50)
	if math.Abs(float64(l)-1995) > 2 || math.Abs(float64(r)+1995) > 2 {
		t.Errorf("+6 dB on 1000/-1000 gave %d/%d", l, r)
	}

	// Too much gain clips at full scale instead of wrapping around.
	pr = New(Params{GainDb: 24})
	buf = pcm(10, func(int) (int16, int16) { return 20000, -20000 })
	pr.Process(buf)
	if l, r := frame(buf, 5); l != math.MaxInt16 || r != math.MinInt16 {
		t.Errorf("clipping gave %d/%d", l, r)
	}
}

func TestGainChangeGlides(t *testing.T) {
	pr := New(Params{})
	pr.Set(Params{GainDb: -20})
	buf := pcm(SampleRate/10, func(int) (int16, int16) { return 10000, 10000 })
	pr.Process(buf)
	first, _ := frame(buf, 0)
	last, _ := frame(buf, SampleRate/10-1)
	if first < 9900 {
		t.Errorf("the gain jumped: the first frame is %d", first)
	}
	if math.Abs(float64(last)-1000) > 5 {
		t.Errorf("after 100 ms the gain has not arrived: %d, want 1000", last)
	}
}

func TestChannels(t *testing.T) {
	cases := map[string][2]int16{
		config.ChannelsStereo: {1000, 3000},
		config.ChannelsLeft:   {1000, 1000},
		config.ChannelsRight:  {3000, 3000},
		config.ChannelsMono:   {2000, 2000},
	}
	for mode, want := range cases {
		buf := pcm(10, func(int) (int16, int16) { return 1000, 3000 })
		New(Params{Channels: mode}).Process(buf)
		if l, r := frame(buf, 3); l != want[0] || r != want[1] {
			t.Errorf("%s: got %d/%d, want %v", mode, l, r, want)
		}
	}
}

func TestLimiterKeepsPeaksUnderTheCeiling(t *testing.T) {
	ceiling := math.Pow(10, LimitDb/20) * 32768
	pr := New(Params{GainDb: 12, Limiter: true})
	// A -6 dBFS sine plus 12 dB of gain: 6 dB over full scale.
	buf := pcm(SampleRate, sine(16384))
	pr.Process(buf)
	if p := peak(buf, 0); p > ceiling+1 {
		t.Errorf("peak %.0f is over the ceiling %.0f", p, ceiling)
	}
	// And it is not simply squashed: the level stays near the ceiling.
	if p := peak(buf, SampleRate/2); p < ceiling*0.9 {
		t.Errorf("peak %.0f is far under the ceiling %.0f", p, ceiling)
	}

	// Sudden peaks, the hard case for a limiter.
	pr = New(Params{Limiter: true})
	buf = pcm(SampleRate/2, func(i int) (int16, int16) {
		if i%4800 == 2400 {
			return 32767, -32768
		}
		return 1000, 1000
	})
	pr.Process(buf)
	if p := peak(buf, 0); p > ceiling+1 {
		t.Errorf("a single-sample peak came through at %.0f, ceiling %.0f", p, ceiling)
	}
}

func TestLimiterIsTransparentBelowTheCeiling(t *testing.T) {
	pr := New(Params{Limiter: true})
	in := pcm(SampleRate/10, sine(16384))
	out := append([]byte(nil), in...)
	pr.Process(out)
	// The limiter delays by its lookahead and changes nothing else.
	delay := int(lookahead * SampleRate)
	for i := delay; i < len(in)/FrameBytes; i++ {
		wl, _ := frame(in, i-delay)
		gl, _ := frame(out, i)
		if wl != gl {
			t.Fatalf("frame %d: got %d, want %d (the input %d frames earlier)", i, gl, wl, delay)
		}
	}
}

func TestFramer(t *testing.T) {
	var f Framer
	stream := pcm(10, func(i int) (int16, int16) { return int16(i), int16(-i) })
	var got []byte
	// Feed it in awkward pieces.
	for _, n := range []int{1, 2, 3, 5, 4, 7, 18} {
		got = append(got, f.Frames(stream[:n])...)
		stream = stream[n:]
	}
	got = append(got, f.Frames(stream)...)
	want := pcm(10, func(i int) (int16, int16) { return int16(i), int16(-i) })
	if !bytes.Equal(got, want) {
		t.Errorf("frames joined wrongly:\n got %v\nwant %v", got, want)
	}
	if f.Frames(nil) != nil {
		t.Error("no new input must give no frames")
	}
}

package ffmpeg

import (
	"strings"
	"testing"

	"audiostack-link/internal/config"
)

func cfg() config.Config {
	c := config.Default()
	c.Host = "stream.example.com"
	c.Port = 9000
	c.Passphrase = "p&ss+w=rd 123%"
	c.Device = config.DeviceTestTone
	return c
}

// after returns the argument that follows flag, searching from the nth
// occurrence (0-based) of the flag.
func after(t *testing.T, args []string, flag string, nth int) string {
	t.Helper()
	for i, a := range args {
		if a == flag {
			if nth == 0 {
				if i+1 >= len(args) {
					t.Fatalf("%s is the last argument", flag)
				}
				return args[i+1]
			}
			nth--
		}
	}
	t.Fatalf("%s not found in %q", flag, args)
	return ""
}

func TestBuildArgsOpus(t *testing.T) {
	args, err := BuildArgs(cfg())
	if err != nil {
		t.Fatal(err)
	}
	line := strings.Join(args, " ")

	// Two outputs: the SRT stream first, the level-meter PCM last.
	if args[len(args)-1] != "pipe:1" {
		t.Errorf("the last argument must be the meter output, got %q", args[len(args)-1])
	}
	if got := after(t, args, "-f", 1); got != "mpegts" {
		t.Errorf("stream container: %q", got)
	}
	if got := after(t, args, "-f", 2); got != "s16le" {
		t.Errorf("meter format: %q", got)
	}
	if got := after(t, args, "-c:a", 0); got != "libopus" {
		t.Errorf("codec: %q", got)
	}
	if got := after(t, args, "-b:a", 0); got != "192k" {
		t.Errorf("bitrate: %q", got)
	}
	// The contract with the server: 48 kHz stereo.
	if after(t, args, "-ar", 0) != "48000" || after(t, args, "-ac", 0) != "2" {
		t.Errorf("stream must be 48 kHz stereo: %s", line)
	}
	if got := after(t, args, "-mode", 0); got != "caller" {
		t.Errorf("mode: %q", got)
	}
	// Milliseconds in the config, microseconds for ffmpeg.
	if got := after(t, args, "-latency", 0); got != "300000" {
		t.Errorf("latency: %q", got)
	}
	// The passphrase goes in untouched as its own argument, never in the URL.
	if got := after(t, args, "-passphrase", 0); got != "p&ss+w=rd 123%" {
		t.Errorf("passphrase: %q", got)
	}
	if !contains(args, "srt://stream.example.com:9000") {
		t.Errorf("no plain srt:// target in %s", line)
	}
	if strings.Contains(line, "?") {
		t.Errorf("no URL parameters expected: %s", line)
	}
	if contains(args, "-srt_streamid") {
		t.Error("an empty stream id must not be sent")
	}
	if strings.Count(line, "-map 0:a:0") != 2 {
		t.Errorf("both outputs must take the first audio stream: %s", line)
	}
}

func TestBuildArgsCodecs(t *testing.T) {
	cases := []struct {
		codec   string
		kbps    int
		encoder string
		rate    string // "" when the codec has no bitrate
		extra   string
	}{
		{config.CodecOpus, 128, "libopus", "128k", "-vbr off"},
		{config.CodecAAC, 256, "aac", "256k", ""},
		{config.CodecMP2, 384, "mp2", "384k", ""},
		{config.CodecPCM, 1536, "s302m", "", "-strict experimental"},
	}
	for _, tc := range cases {
		c := cfg()
		c.Codec, c.BitrateKbps = tc.codec, tc.kbps
		args, err := BuildArgs(c)
		if err != nil {
			t.Errorf("%s: %v", tc.codec, err)
			continue
		}
		line := strings.Join(args, " ")
		if got := after(t, args, "-c:a", 0); got != tc.encoder {
			t.Errorf("%s: encoder %q", tc.codec, got)
		}
		// Only the meter's -c:a follows; a bitrate belongs to the stream only.
		hasRate := contains(args, "-b:a")
		if (tc.rate != "") != hasRate {
			t.Errorf("%s: -b:a present=%v", tc.codec, hasRate)
		}
		if tc.rate != "" && after(t, args, "-b:a", 0) != tc.rate {
			t.Errorf("%s: bitrate %q", tc.codec, after(t, args, "-b:a", 0))
		}
		if tc.extra != "" && !strings.Contains(line, tc.extra) {
			t.Errorf("%s: %q missing in %s", tc.codec, tc.extra, line)
		}
		if got := after(t, args, "-f", 1); got != "mpegts" {
			t.Errorf("%s: container %q", tc.codec, got)
		}
	}
}

func TestBuildArgsDeviceStreamIDAndIPv6(t *testing.T) {
	c := cfg()
	c.Device = `dshow:@device_cm_{33D9A762}\wave_{6C7C9A0E}`
	c.StreamID = "studio-a"
	c.Host = "2001:db8::1"
	c.LatencyMs = 1200
	args, err := BuildArgs(c)
	if err != nil {
		t.Fatal(err)
	}
	if got := after(t, args, "-i", 0); got != `audio=@device_cm_{33D9A762}\wave_{6C7C9A0E}` {
		t.Errorf("input: %q", got)
	}
	if got := after(t, args, "-f", 0); got != "dshow" {
		t.Errorf("input format: %q", got)
	}
	if got := after(t, args, "-srt_streamid", 0); got != "studio-a" {
		t.Errorf("stream id: %q", got)
	}
	// ffmpeg has an unrelated option called -streamid. Using it for SRT makes
	// ffmpeg refuse to start.
	if contains(args, "-streamid") {
		t.Error("-streamid is not the SRT option")
	}
	if got := after(t, args, "-latency", 0); got != "1200000" {
		t.Errorf("latency: %q", got)
	}
	if !contains(args, "srt://[2001:db8::1]:9000") {
		t.Errorf("IPv6 target must be bracketed: %q", args)
	}
}

func TestBuildArgsRejects(t *testing.T) {
	c := cfg()
	c.Device = "wasapi:something"
	if _, err := BuildArgs(c); err == nil {
		t.Error("unknown device kind accepted")
	}
	c = cfg()
	c.Codec = "flac"
	if _, err := BuildArgs(c); err == nil {
		t.Error("unknown codec accepted")
	}
}

func TestRedact(t *testing.T) {
	args, _ := BuildArgs(cfg())
	safe := strings.Join(RedactArgs(args), " ")
	if strings.Contains(safe, "p&ss") {
		t.Errorf("passphrase leaked: %s", safe)
	}
	if after(t, args, "-passphrase", 0) != "p&ss+w=rd 123%" {
		t.Error("RedactArgs changed the original arguments")
	}
	if got := Redact("key p&ss+w=rd 123% rejected", "p&ss+w=rd 123%"); strings.Contains(got, "p&ss") {
		t.Errorf("line not redacted: %s", got)
	}
}

func TestHasSRT(t *testing.T) {
	with := "Supported file protocols:\nInput:\n  file\n  srt\n  udp\nOutput:\n  file\n  srt\n  udp\n"
	without := "Supported file protocols:\nInput:\n  file\n  srtp\n  udp\nOutput:\n  file\n  srtp\n  udp\n"
	inputOnly := "Input:\n  srt\nOutput:\n  file\n"
	if !HasSRT(with) {
		t.Error("srt not detected")
	}
	if HasSRT(without) {
		t.Error("srtp must not count as srt")
	}
	if HasSRT(inputOnly) {
		t.Error("srt as input only is not enough")
	}
	if !HasSRT(strings.ReplaceAll(with, "\n", "\r\n")) {
		t.Error("Windows line endings not handled")
	}
}

// The log tails below were captured from ffmpeg 7.1 with libsrt in this
// project's test container.

const tailNoServer = `[info] Input #0, lavfi, from 'sine=frequency=1000:sample_rate=48000':
[info]   Duration: N/A, start: 0.000000, bitrate: 768 kb/s
[info]   Stream #0:0: Audio: pcm_s16le, 48000 Hz, mono, s16, 768 kb/s
[srt @ 0xaaaadc2269e0] [error] Connection to srt://127.0.0.1:9000 failed: Input/output error
[out#0/mpegts @ 0xaaaadc223ca0] [fatal] Error opening output srt://127.0.0.1:9000: Input/output error
[error] Error opening output file srt://127.0.0.1:9000.
[fatal] Error opening output files: Input/output error`

const tailBadPassphrase = `[info]   Stream #0:0: Audio: pcm_s16le, 48000 Hz, mono, s16, 768 kb/s
19:46:22.988198/SRT:RcvQ:w1!W:SRT.cn: @883994184: processConnectResponse: rejecting per reception of a rejection HS response: ERROR:BADSECRET
19:46:22.988220/SRT:RcvQ:w1!W:SRT.cn: @883994184: processAsyncConnectRequest: REJECT reported from HS processing: Incorrect passphrase - not processing further
[srt @ 0xaaaae8ae49e0] [error] Connection to srt://127.0.0.1:9000 failed: Input/output error
[out#0/mpegts @ 0xaaaae8ae1ca0] [fatal] Error opening output srt://127.0.0.1:9000: Input/output error
[error] Error opening output file srt://127.0.0.1:9000.
[fatal] Error opening output files: Input/output error`

const tailLost = `[out#0/mpegts @ 0xaaaaff348d50] [error] Task finished with error code: -5 (Input/output error)
[out#0/mpegts @ 0xaaaaff348d50] [error] Terminating thread with return code -5 (Input/output error)
[out#0/mpegts @ 0xaaaaff348d50] [error] Error writing trailer: Input/output error
[out#0/mpegts @ 0xaaaaff348d50] [error] Error closing file: Input/output error
[info] Conversion failed!`

func TestExplain(t *testing.T) {
	c := cfg()
	cases := []struct {
		name  string
		tail  string
		cause Cause
		want  string
	}{
		{"no server", tailNoServer, CauseNetwork, "Could not connect to stream.example.com:9000"},
		// The generic "Connection failed" line comes after the real reason
		// and must not hide it.
		{"bad passphrase", tailBadPassphrase, CauseAuth, "refused the passphrase"},
		{"lost", tailLost, CauseLost, "was lost"},
		{"device gone", `[dshow @ 0000] [error] Could not find audio only device with name [Line (USB Audio CODEC )] among source devices of type audio.
[in#0 @ 0000] [error] Error opening input: I/O error`, CauseDevice, "was not found"},
		{"device busy", `[in#0 @ 0000] [error] Error opening input: I/O error
[error] Error opening input file audio=Line.`, CauseDevice, "could not be opened"},
		{"dns", `[srt @ 0x1] [error] Failed to resolve hostname stream.example.com: Name or service not known`, CauseNetwork, "could not be found"},
		{"no srt", `[error] Error opening output file srt://x:1.
[fatal] Error opening output files: Protocol not found`, CauseSetup, "cannot do SRT"},
		{"no encoder", `[fatal] Unknown encoder 'libopus'`, CauseSetup, "no encoder for the opus preset"},
		{"unknown", `[info] something
[aost#0:0/libopus @ 0x1] [error] A strange new failure
[fatal] giving up`, CauseOther, "ffmpeg: A strange new failure."},
		{"no error line", "[info] last words", CauseOther, "ffmpeg stopped: last words."},
		{"empty", "", CauseOther, "without a message"},
	}
	for _, tc := range cases {
		var lines []string
		if tc.tail != "" {
			lines = strings.Split(tc.tail, "\n")
		}
		cause, msg := Explain(lines, c)
		if cause != tc.cause || !strings.Contains(msg, tc.want) {
			t.Errorf("%s: got cause %d %q, want cause %d containing %q", tc.name, cause, msg, tc.cause, tc.want)
		}
	}
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

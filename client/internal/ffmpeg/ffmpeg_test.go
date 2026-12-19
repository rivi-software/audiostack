package ffmpeg

import (
	"path/filepath"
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

func TestSendArgsOpus(t *testing.T) {
	args, err := SendArgs(cfg())
	if err != nil {
		t.Fatal(err)
	}
	line := strings.Join(args, " ")

	// Raw PCM in on stdin, MPEG-TS over SRT out.
	if !strings.Contains(line, "-f s16le -ar 48000 -ch_layout stereo -i pipe:0") {
		t.Errorf("input must be the PCM on stdin: %s", line)
	}
	if args[len(args)-1] != "srt://stream.example.com:9000" {
		t.Errorf("the last argument must be the plain srt:// target, got %q", args[len(args)-1])
	}
	if got := after(t, args, "-progress", 0); got != "pipe:2" {
		t.Errorf("progress must go to stderr, got %q", got)
	}
	if got := after(t, args, "-f", 1); got != "mpegts" {
		t.Errorf("stream container: %q", got)
	}
	if got := after(t, args, "-c:a", 0); got != "libopus" {
		t.Errorf("codec: %q", got)
	}
	if got := after(t, args, "-b:a", 0); got != "192k" {
		t.Errorf("bitrate: %q", got)
	}
	// The contract with the server: 48 kHz stereo.
	if after(t, args, "-ar", 1) != "48000" || after(t, args, "-ac", 0) != "2" {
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
	if strings.Contains(line, "?") {
		t.Errorf("no URL parameters expected: %s", line)
	}
	if contains(args, "-srt_streamid") {
		t.Error("an empty stream id must not be sent")
	}
	if contains(args, "-nostdin") {
		t.Error("the sender reads its audio from stdin")
	}
}

func TestCaptureArgs(t *testing.T) {
	args, err := CaptureArgs(cfg())
	if err != nil {
		t.Fatal(err)
	}
	line := strings.Join(args, " ")
	if !strings.HasSuffix(line, "-map 0:a:0 -vn -sn -dn -c:a pcm_s16le -ar 48000 -ac 2 -f s16le pipe:1") {
		t.Errorf("capture must write 48 kHz stereo PCM to stdout: %s", line)
	}
	if !contains(args, "-nostdin") {
		t.Error("the capture must not read stdin")
	}
	if got := after(t, args, "-f", 0); got != "lavfi" {
		t.Errorf("the test tone is a lavfi source, got %q", got)
	}
	if strings.Contains(line, "srt") || strings.Contains(line, "passphrase") {
		t.Errorf("the capture has nothing to do with the server: %s", line)
	}
}

func TestRecordArgs(t *testing.T) {
	c := cfg()
	c.RecordSegmentMinutes = 30
	args := RecordArgs(c, "/data/100% loud")
	line := strings.Join(args, " ")
	if !strings.Contains(line, "-i pipe:0") || !strings.Contains(line, "-c:a flac") {
		t.Errorf("FLAC from stdin expected: %s", line)
	}
	if after(t, args, "-f", 1) != "segment" || after(t, args, "-segment_format", 0) != "flac" {
		t.Errorf("segment muxer with flac expected: %s", line)
	}
	if got := after(t, args, "-segment_time", 0); got != "1800" {
		t.Errorf("segment time %q, want 1800", got)
	}
	want := filepath.Join("/data/100%% loud", "AudioStack Link %Y-%m-%d %H-%M-%S.flac")
	if got := args[len(args)-1]; got != want {
		t.Errorf("file pattern %q, want %q (a %% in the folder must be doubled)", got, want)
	}
	if strings.Contains(line, "passphrase") {
		t.Error("the recorder has nothing to do with the server")
	}

	c.RecordFormat = config.RecordOpus
	args = RecordArgs(c, "/rec")
	if after(t, args, "-c:a", 0) != "libopus" || after(t, args, "-segment_format", 0) != "ogg" ||
		!strings.HasSuffix(args[len(args)-1], ".opus") {
		t.Errorf("opus recording: %q", args)
	}
}

func TestParseProgress(t *testing.T) {
	for line, want := range map[string][2]string{
		"total_size=123456":     {"total_size", "123456"},
		"progress=continue":     {"progress", "continue"},
		"bitrate= 196.2kbits/s": {"bitrate", "196.2kbits/s"},
		"stream_0_0_q=-0.0":     {"stream_0_0_q", "-0.0"},
		"out_time=00:00:01.5":   {"out_time", "00:00:01.5"},
	} {
		k, v, ok := ParseProgress(line)
		if !ok || k != want[0] || v != want[1] {
			t.Errorf("%q: got %q=%q ok=%v", line, k, v, ok)
		}
	}
	for _, line := range []string{
		"[srt @ 0x1] [error] Connection to srt://x failed",
		"[info] Output #0, mpegts, to 'srt://x':",
		"  encoder         : Lavf61.7.100",
		"something=else",
	} {
		if _, _, ok := ParseProgress(line); ok {
			t.Errorf("%q taken for a progress line", line)
		}
	}
}

func TestSendArgsCodecs(t *testing.T) {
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
		args, err := SendArgs(c)
		if err != nil {
			t.Errorf("%s: %v", tc.codec, err)
			continue
		}
		line := strings.Join(args, " ")
		if got := after(t, args, "-c:a", 0); got != tc.encoder {
			t.Errorf("%s: encoder %q", tc.codec, got)
		}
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

func TestSendArgsStreamIDAndIPv6(t *testing.T) {
	c := cfg()
	c.Device = `dshow:@device_cm_{33D9A762}\wave_{6C7C9A0E}`
	c.StreamID = "studio-a"
	c.Host = "2001:db8::1"
	c.LatencyMs = 1200
	capture, err := CaptureArgs(c)
	if err != nil {
		t.Fatal(err)
	}
	if got := after(t, capture, "-i", 0); got != `audio=@device_cm_{33D9A762}\wave_{6C7C9A0E}` {
		t.Errorf("input: %q", got)
	}
	if got := after(t, capture, "-f", 0); got != "dshow" {
		t.Errorf("input format: %q", got)
	}
	args, err := SendArgs(c)
	if err != nil {
		t.Fatal(err)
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

func TestArgsReject(t *testing.T) {
	c := cfg()
	c.Device = "wasapi:something"
	if _, err := CaptureArgs(c); err == nil {
		t.Error("unknown device kind accepted")
	}
	c = cfg()
	c.Codec = "flac"
	if _, err := SendArgs(c); err == nil {
		t.Error("unknown codec accepted")
	}
}

func TestRedact(t *testing.T) {
	args, _ := SendArgs(cfg())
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

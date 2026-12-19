// Package ffmpeg finds the ffmpeg program, checks that it can do SRT, builds
// the command line that captures, encodes and sends, and explains ffmpeg's
// error output in plain words.
package ffmpeg

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"audiostack-link/internal/config"
	"audiostack-link/internal/devices"
	"audiostack-link/internal/procutil"
)

// Meter format: the second ffmpeg output. Raw 16-bit stereo at the full
// sample rate, so the meters show true sample peaks.
const (
	MeterSampleRate = 48000
	MeterChannels   = 2
)

// Info describes the ffmpeg that was found.
type Info struct {
	Path    string `json:"path"`
	Version string `json:"version"`
	SRT     bool   `json:"srt"`
	Problem string `json:"problem,omitempty"` // empty when ffmpeg is usable
}

// Usable reports whether streaming can start with this ffmpeg.
func (i Info) Usable() bool { return i.Path != "" && i.SRT }

func exeName() string {
	if runtime.GOOS == "windows" {
		return "ffmpeg.exe"
	}
	return "ffmpeg"
}

// Locate looks for ffmpeg next to this program first, then on PATH. A copy
// next to the program wins so an install does not depend on whatever ffmpeg
// some other software put on PATH.
func Locate() (string, error) {
	if exe, err := os.Executable(); err == nil {
		if resolved, err := filepath.EvalSymlinks(exe); err == nil {
			exe = resolved
		}
		candidate := filepath.Join(filepath.Dir(exe), exeName())
		if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
			return candidate, nil
		}
	}
	if p, err := exec.LookPath(exeName()); err == nil {
		return p, nil
	}
	return "", errors.New("ffmpeg was not found")
}

var versionLine = regexp.MustCompile(`^ffmpeg version (\S+)`)

// Probe locates ffmpeg and checks SRT support. It never returns an error:
// what is wrong is in Info.Problem, worded for the person at the studio PC.
func Probe(ctx context.Context) Info {
	path, err := Locate()
	if err != nil {
		return Info{Problem: missingHelp()}
	}
	info := Info{Path: path}

	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	ver := exec.CommandContext(ctx, path, "-hide_banner", "-version")
	procutil.HideWindow(ver)
	if out, err := ver.Output(); err == nil {
		first, _, _ := strings.Cut(string(out), "\n")
		if m := versionLine.FindStringSubmatch(strings.TrimSpace(first)); m != nil {
			info.Version = m[1]
		}
	} else {
		info.Problem = fmt.Sprintf("ffmpeg at %s could not be started: %v", path, err)
		return info
	}

	proto := exec.CommandContext(ctx, path, "-hide_banner", "-protocols")
	procutil.HideWindow(proto)
	out, err := proto.CombinedOutput()
	if err != nil {
		info.Problem = fmt.Sprintf("ffmpeg at %s could not list its protocols: %v", path, err)
		return info
	}
	info.SRT = HasSRT(string(out))
	if !info.SRT {
		info.Problem = fmt.Sprintf("The ffmpeg at %s was built without SRT support. %s", path, fetchHelp())
	}
	return info
}

// HasSRT reads the output of `ffmpeg -protocols`. srt is listed under both
// "Input:" and "Output:"; the output side is the one that matters here.
func HasSRT(protocols string) bool {
	inOutput := false
	for _, line := range strings.Split(protocols, "\n") {
		line = strings.TrimSpace(line)
		switch line {
		case "Input:":
			inOutput = false
			continue
		case "Output:":
			inOutput = true
			continue
		}
		if inOutput && line == "srt" {
			return true
		}
	}
	return false
}

func missingHelp() string {
	return "ffmpeg was not found next to this program or on PATH. " + fetchHelp()
}

func fetchHelp() string {
	if runtime.GOOS == "windows" {
		return "Run fetch-ffmpeg.ps1 (it comes with this program), or put an ffmpeg.exe with SRT support in the same folder as audiostack-link.exe."
	}
	return "Install an ffmpeg that includes libsrt."
}

// BuildArgs returns the full ffmpeg argument list for a validated config.
//
// One ffmpeg process has two outputs fed by the same capture:
//
//  1. the encoded stream, MPEG-TS over SRT, to the server
//  2. raw PCM on stdout, which this program reads for the level meters
//
// ffmpeg only starts moving audio once every output is open, so the first
// PCM bytes on stdout also mean: the SRT connection is up.
func BuildArgs(cfg config.Config) ([]string, error) {
	input, ok := devices.InputArgs(cfg.Device)
	if !ok {
		return nil, fmt.Errorf("audio device %q cannot be opened on this system", cfg.Device)
	}
	codec, err := codecArgs(cfg)
	if err != nil {
		return nil, err
	}

	args := []string{"-hide_banner", "-nostats", "-loglevel", "level+info"}
	args = append(args, input...)

	// Output 1: SRT.
	args = append(args, "-map", "0:a:0", "-vn", "-sn", "-dn")
	args = append(args, codec...)
	args = append(args, "-ar", "48000", "-ac", "2", "-f", "mpegts")
	// The SRT settings go in as options, not in the URL. ffmpeg does not
	// percent-decode URL parameters, so a passphrase with & or + in it would
	// be cut short or changed.
	args = append(args,
		"-mode", "caller",
		"-transtype", "live",
		"-connect_timeout", "5000", // milliseconds
		"-latency", strconv.Itoa(cfg.LatencyMs*1000), // microseconds
		"-passphrase", cfg.Passphrase,
	)
	if cfg.StreamID != "" {
		// Not "-streamid": that name is taken by an unrelated ffmpeg option.
		args = append(args, "-srt_streamid", cfg.StreamID)
	}
	args = append(args, "srt://"+net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port)))

	// Output 2: level meter.
	args = append(args,
		"-map", "0:a:0", "-vn", "-sn", "-dn",
		"-c:a", "pcm_s16le",
		"-ar", strconv.Itoa(MeterSampleRate), "-ac", strconv.Itoa(MeterChannels),
		"-f", "s16le", "pipe:1",
	)
	return args, nil
}

func codecArgs(cfg config.Config) ([]string, error) {
	rate := strconv.Itoa(cfg.BitrateKbps) + "k"
	switch cfg.Codec {
	case config.CodecOpus:
		return []string{"-c:a", "libopus", "-b:a", rate, "-vbr", "off", "-application", "audio", "-frame_duration", "20"}, nil
	case config.CodecAAC:
		return []string{"-c:a", "aac", "-b:a", rate}, nil
	case config.CodecMP2:
		return []string{"-c:a", "mp2", "-b:a", rate}, nil
	case config.CodecPCM:
		// SMPTE 302M: 16-bit PCM in MPEG-TS. ffmpeg marks the encoder as
		// experimental, hence -strict.
		return []string{"-c:a", "s302m", "-sample_fmt", "s16", "-strict", "experimental"}, nil
	}
	return nil, fmt.Errorf("unknown codec %q", cfg.Codec)
}

// RedactArgs returns a copy that is safe to log: the passphrase is hidden.
func RedactArgs(args []string) []string {
	out := make([]string, len(args))
	copy(out, args)
	for i := 0; i < len(out)-1; i++ {
		if out[i] == "-passphrase" {
			out[i+1] = "********"
		}
	}
	return out
}

// Redact removes the passphrase from a line of ffmpeg output. ffmpeg does not
// normally print it, this is a second lock on the door.
func Redact(line, passphrase string) string {
	if len(passphrase) < 4 {
		return line
	}
	return strings.ReplaceAll(line, passphrase, "********")
}

var levelPrefix = regexp.MustCompile(`^\[(?:[^\]]*)\]\s*`)

// Cause groups the reasons ffmpeg stops, so the caller can react to them.
type Cause int

const (
	CauseOther   Cause = iota
	CauseSetup         // this ffmpeg cannot do what is asked: no SRT, no encoder
	CauseDevice        // the audio device is gone or cannot be opened
	CauseAuth          // the server refused the passphrase or the connection
	CauseNetwork       // the server could not be reached
	CauseLost          // a working connection dropped
)

// Explain turns the output of one ffmpeg run into one sentence about why it
// stopped. lines are the last output lines of that run, oldest first.
//
// The rules are ordered from specific to general, and a rule matches when any
// line contains one of its fragments. ffmpeg always ends with the same
// generic lines ("Error opening output files"), so the real cause is usually
// a few lines up, for example in what the SRT library printed.
func Explain(lines []string, cfg config.Config) (Cause, string) {
	target := cfg.Target()
	lower := make([]string, len(lines))
	for i, l := range lines {
		lower[i] = strings.ToLower(l)
	}
	seen := func(fragments ...string) bool {
		for _, l := range lower {
			for _, f := range fragments {
				if strings.Contains(l, f) {
					return true
				}
			}
		}
		return false
	}

	switch {
	case seen("protocol not found"):
		return CauseSetup, "This ffmpeg cannot do SRT. " + fetchHelp()
	case seen("unknown encoder", "encoder not found"):
		return CauseSetup, fmt.Sprintf("This ffmpeg has no encoder for the %s preset. Pick another codec, or use the ffmpeg that fetch-ffmpeg.ps1 downloads.", cfg.Codec)
	case seen("could not find audio only device", "could not find audio device", "could not enumerate audio only devices"):
		return CauseDevice, "The audio device was not found. Check that it is plugged in, then pick it again."
	case seen("could not set audio options", "could not open audio device", "cannot open audio device", "error opening input"):
		return CauseDevice, "The audio device could not be opened. Check that it is plugged in and that no other program uses it exclusively."
	case seen("failed to resolve hostname", "name or service not known", "nodename nor servname", "no such host", "temporary failure in name resolution"):
		return CauseNetwork, fmt.Sprintf("The server name %q could not be found. Check the host name and the internet connection.", cfg.Host)
	case seen("badsecret", "incorrect passphrase", "wrong password"):
		return CauseAuth, "The server refused the passphrase. Import the connection again from the dashboard."
	case seen("unsecure", "enforced encryption"):
		return CauseAuth, "The server refused the connection because of its encryption settings. Check the passphrase."
	case seen("connection rejected", "rejection hs response", "peer rejected"):
		return CauseAuth, fmt.Sprintf("The server at %s refused the connection. Another encoder may already be connected to this input.", target)
	case seen("connection to srt://", "connection setup failure", "connection timed out", "connection refused"):
		return CauseNetwork, fmt.Sprintf("Could not connect to %s. The server may be down, or a firewall blocks UDP port %d.", target, cfg.Port)
	case seen("connection was broken", "connection does not exist", "error submitting a packet to the muxer",
		"error writing trailer", "error muxing a packet", "av_interleaved_write_frame", "terminating thread with return code"):
		return CauseLost, fmt.Sprintf("The connection to %s was lost.", target)
	}

	// No known cause: show ffmpeg's first error-level line as it is. The first
	// one is the cause, the ones after it are ffmpeg giving up step by step.
	for _, l := range lines {
		if strings.Contains(l, "[error]") || strings.Contains(l, "[fatal]") || strings.Contains(l, "[panic]") {
			return CauseOther, "ffmpeg: " + ensureDot(stripLogPrefixes(l))
		}
	}
	if len(lines) > 0 {
		return CauseOther, "ffmpeg stopped: " + ensureDot(stripLogPrefixes(lines[len(lines)-1]))
	}
	return CauseOther, "ffmpeg stopped without a message."
}

// stripLogPrefixes removes the leading "[component @ 0x...] [level] " groups.
func stripLogPrefixes(line string) string {
	for {
		rest := levelPrefix.ReplaceAllString(line, "")
		if rest == line {
			return strings.TrimSpace(line)
		}
		line = rest
	}
}

func ensureDot(s string) string {
	if s == "" || strings.HasSuffix(s, ".") || strings.HasSuffix(s, "!") {
		return s
	}
	return s + "."
}

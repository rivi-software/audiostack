// Package devices lists audio capture devices by asking ffmpeg, and turns a
// stored device choice into ffmpeg input arguments.
package devices

import (
	"bufio"
	"context"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"time"

	"audiostack-link/internal/config"
	"audiostack-link/internal/procutil"
)

// Device is one selectable audio source.
type Device struct {
	ID   string `json:"id"`   // stored in the config: "test-tone" or "<kind>:<ffmpeg id>"
	Name string `json:"name"` // shown to the user
	Kind string `json:"kind"` // dshow, avfoundation, pulse, alsa, test
}

// TestTone is always available and needs no hardware.
var TestTone = Device{ID: config.DeviceTestTone, Name: "Test tone (1 kHz, -18 dBFS)", Kind: "test"}

// List returns the test tone followed by the capture devices ffmpeg can see
// on this machine. A failing ffmpeg still returns the test tone.
func List(ctx context.Context, ffmpegPath string) ([]Device, error) {
	out := []Device{TestTone}
	var found []Device
	var err error
	switch runtime.GOOS {
	case "windows":
		var text string
		text, err = run(ctx, ffmpegPath, "-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy")
		found = ParseDshow(text)
	case "darwin":
		var text string
		text, err = run(ctx, ffmpegPath, "-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", "")
		found = ParseAVFoundation(text)
	default:
		var text string
		text, err = run(ctx, ffmpegPath, "-hide_banner", "-sources", "pulse")
		found = ParsePulse(text)
		found = append(found, Device{ID: "alsa:default", Name: "ALSA default input", Kind: "alsa"})
	}
	// Listing devices makes ffmpeg exit with an error by design (there is no
	// real input), so the exit status only matters when nothing was found.
	if len(found) > 0 {
		err = nil
	}
	return append(out, found...), err
}

func run(ctx context.Context, ffmpegPath string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, ffmpegPath, args...)
	procutil.HideWindow(cmd)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

var (
	logPrefix   = regexp.MustCompile(`^\[[^\]]*\]\s?`)
	dshowDevice = regexp.MustCompile(`^\s*"(.+)"(?:\s+\(([^)]*)\))?\s*$`)
	dshowAlt    = regexp.MustCompile(`^\s*Alternative name\s+"(.+)"\s*$`)
	avfDevice   = regexp.MustCompile(`^\s*\[(\d+)\]\s+(.+?)\s*$`)
	avfUID      = regexp.MustCompile(`^(.*?)\s+\[uid:(.+)\]$`)
	pulseSource = regexp.MustCompile(`^[* ]\s*(\S+)\s+\[(.*?)\](?:\s+\(.*\))?\s*$`)
)

// ParseDshow reads the output of `ffmpeg -list_devices true -f dshow -i dummy`.
//
// ffmpeg before 5.0 prints section headers ("DirectShow audio devices") and
// then bare names. Newer versions print one flat list and put the type behind
// each name: "Microphone (Realtek Audio)" (audio). Both are handled. The
// "Alternative name" is preferred as the id because it stays unique when two
// devices share a display name.
func ParseDshow(output string) []Device {
	var out []Device
	section := ""
	last := -1 // index in out of the device the next "Alternative name" belongs to, -1 for none
	sc := bufio.NewScanner(strings.NewReader(output))
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "[") {
			continue // banner, errors and the "dummy: Immediate exit requested" line
		}
		line = logPrefix.ReplaceAllString(line, "")
		lower := strings.ToLower(line)
		switch {
		case strings.Contains(lower, "directshow video devices"):
			section, last = "video", -1
			continue
		case strings.Contains(lower, "directshow audio devices"):
			section, last = "audio", -1
			continue
		}
		if m := dshowAlt.FindStringSubmatch(line); m != nil {
			if last >= 0 {
				out[last].ID = "dshow:" + m[1]
			}
			last = -1
			continue
		}
		m := dshowDevice.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		name, kinds := m[1], strings.ToLower(m[2])
		isAudio := section == "audio"
		if kinds != "" {
			// New format. A trailing "(...)" can also be part of an old-format
			// name, so only trust it when it is a list of known types.
			if isTypeList(kinds) {
				isAudio = strings.Contains(kinds, "audio")
			} else {
				name = m[1] + " (" + m[2] + ")"
			}
		}
		if !isAudio {
			last = -1
			continue
		}
		out = append(out, Device{ID: "dshow:" + name, Name: name, Kind: "dshow"})
		last = len(out) - 1
	}
	return out
}

func isTypeList(s string) bool {
	for _, part := range strings.Split(s, ",") {
		// The names ffmpeg has for media types, plus "none" for a device that
		// offers neither audio nor video.
		switch strings.TrimSpace(part) {
		case "audio", "video", "none", "unknown", "data", "subtitle", "attachment":
		default:
			return false
		}
	}
	return true
}

// ParseAVFoundation reads `ffmpeg -f avfoundation -list_devices true -i ""`.
//
// ffmpeg 8 and later put the unique id of the device behind its name:
// "USB Audio CODEC  [uid:AppleUSBAudioEngine:...]". That id is used when it is
// there: it stays the same when two devices have the same name. Older ffmpeg
// only gives the name.
func ParseAVFoundation(output string) []Device {
	var out []Device
	inAudio := false
	sc := bufio.NewScanner(strings.NewReader(output))
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "[") {
			continue
		}
		line = logPrefix.ReplaceAllString(line, "")
		lower := strings.ToLower(line)
		switch {
		case strings.Contains(lower, "avfoundation video devices"):
			inAudio = false
			continue
		case strings.Contains(lower, "avfoundation audio devices"):
			inAudio = true
			continue
		}
		if !inAudio {
			continue
		}
		if m := avfDevice.FindStringSubmatch(line); m != nil {
			name, id := m[2], m[2]
			if u := avfUID.FindStringSubmatch(m[2]); u != nil {
				name, id = u[1], "uid:"+u[2]
			}
			out = append(out, Device{ID: "avfoundation:" + id, Name: name, Kind: "avfoundation"})
		}
	}
	return out
}

// ParsePulse reads `ffmpeg -sources pulse`.
func ParsePulse(output string) []Device {
	var out []Device
	started := false
	sc := bufio.NewScanner(strings.NewReader(output))
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "Auto-detected sources") {
			started = true
			continue
		}
		if !started {
			continue
		}
		if m := pulseSource.FindStringSubmatch(line); m != nil {
			out = append(out, Device{ID: "pulse:" + m[1], Name: m[2], Kind: "pulse"})
		}
	}
	return out
}

// Resolve finds the device the config refers to in a fresh list. Windows can
// hand a device a new id after a driver update or a move to another USB port,
// so when the id is gone the friendly name is tried.
func Resolve(list []Device, id, name string) (Device, bool) {
	for _, d := range list {
		if d.ID == id {
			return d, true
		}
	}
	if name != "" {
		for _, d := range list {
			if d.Name == name {
				return d, true
			}
		}
	}
	return Device{}, false
}

// InputArgs returns the ffmpeg arguments that open the device, up to and
// including "-i <source>". ok is false for an id this build cannot open.
func InputArgs(id string) (args []string, ok bool) {
	if id == config.DeviceTestTone {
		// sine has a fixed amplitude of 1/8, which is -18 dBFS. pan copies it
		// to both channels at that level; a plain mono-to-stereo upmix would
		// lower it by 3 dB. -re paces the generator at real time, like a sound
		// card would.
		return []string{"-re", "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000,pan=stereo|c0=c0|c1=c0"}, true
	}
	kind, rest, found := strings.Cut(id, ":")
	if !found || rest == "" {
		return nil, false
	}
	switch kind {
	case "dshow":
		// The default DirectShow buffer is 500 ms. 50 ms keeps the delay low
		// and the level meters lively.
		return []string{"-f", "dshow", "-audio_buffer_size", "50", "-i", "audio=" + rest}, true
	case "avfoundation":
		if strings.HasPrefix(rest, "uid:") {
			// "none:" is no video; the audio device is chosen by its id.
			return []string{"-f", "avfoundation", "-audio_device_id", rest, "-i", "none:"}, true
		}
		return []string{"-f", "avfoundation", "-i", ":" + rest}, true
	case "pulse":
		if !pulseName.MatchString(rest) {
			return nil, false
		}
		return []string{"-f", "pulse", "-i", rest}, true
	case "alsa":
		if !alsaName.MatchString(rest) {
			return nil, false
		}
		return []string{"-f", "alsa", "-i", rest}, true
	}
	return nil, false
}

var (
	// An ALSA name can call any PCM plugin, and some of them write files or
	// run commands ("file:FILE=...", "|command"). The settings page has no
	// login, so only plain capture devices are taken: default, hw:1,0,
	// plughw:CARD=USB,DEV=0 and the like.
	alsaName = regexp.MustCompile(`^(default|sysdefault|hw|plughw|dsnoop|front|pulse|pipewire|jack)(:[A-Za-z0-9_.,=-]*)?$`)
	// A PulseAudio source name, as "ffmpeg -sources pulse" lists them.
	pulseName = regexp.MustCompile(`^[A-Za-z0-9_.:@-]+$`)
)

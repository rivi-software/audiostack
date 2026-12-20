package devices

import (
	"os"
	"reflect"
	"testing"

	"audiostack-link/internal/config"
)

func read(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

const (
	altMic  = `dshow:@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\wave_{6C7C9A0E-4B9C-4B36-A7B3-6A0A9D5B7B0E}`
	altLine = `dshow:@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\wave_{0B5E1C55-7C1F-4E0E-9A8B-2D3E4F5A6B7C}`
)

func TestParseDshowOldFormat(t *testing.T) {
	got := ParseDshow(read(t, "dshow-ffmpeg4.txt"))
	want := []Device{
		{ID: altMic, Name: "Microphone (Realtek Audio)", Kind: "dshow"},
		{ID: altLine, Name: "Line (2- USB Audio CODEC )", Kind: "dshow"},
		{ID: `dshow:@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\wave_{F1A2B3C4-D5E6-47F8-9A0B-1C2D3E4F5A6B}`, Name: "Stereomix (Realtek Audio)", Kind: "dshow"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v\nwant %#v", got, want)
	}
}

func TestParseDshowNewFormat(t *testing.T) {
	got := ParseDshow(read(t, "dshow-ffmpeg7.txt"))
	var names []string
	for _, d := range got {
		names = append(names, d.Name)
		if d.Kind != "dshow" {
			t.Errorf("%s: kind %q", d.Name, d.Kind)
		}
	}
	// The webcam (video) and the virtual camera (none) are left out. The HDMI
	// grabber offers audio too and stays in.
	want := []string{"USB Capture HDMI", "Microphone (Realtek(R) Audio)", "Line (2- USB Audio CODEC )", "Línea (Scarlett 2i2 USB)"}
	if !reflect.DeepEqual(names, want) {
		t.Fatalf("got %q\nwant %q", names, want)
	}
	if got[1].ID != altMic || got[2].ID != altLine {
		t.Errorf("alternative names not used as id: %q, %q", got[1].ID, got[2].ID)
	}
}

func TestParseDshowWithoutAlternativeName(t *testing.T) {
	// A name line that is not followed by an alternative name keeps the
	// friendly name as its id, and does not steal the next device's.
	out := "[dshow @ 01] \"First\" (audio)\n[dshow @ 01] \"Second\" (audio)\n[dshow @ 01]   Alternative name \"@second\"\n"
	got := ParseDshow(out)
	want := []Device{
		{ID: "dshow:First", Name: "First", Kind: "dshow"},
		{ID: "dshow:@second", Name: "Second", Kind: "dshow"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v\nwant %#v", got, want)
	}
}

func TestParseDshowVideoAlternativeNameIsNotAttachedToAudio(t *testing.T) {
	out := "[dshow @ 01] \"Mic\" (audio)\n[dshow @ 01] \"Cam\" (video)\n[dshow @ 01]   Alternative name \"@cam\"\n"
	got := ParseDshow(out)
	if len(got) != 1 || got[0].ID != "dshow:Mic" {
		t.Fatalf("got %#v", got)
	}
}

func TestParseDshowNoDevices(t *testing.T) {
	if got := ParseDshow(read(t, "dshow-none.txt")); len(got) != 0 {
		t.Fatalf("expected no devices, got %#v", got)
	}
}

func TestParseAVFoundation(t *testing.T) {
	got := ParseAVFoundation(read(t, "avfoundation.txt"))
	want := []Device{
		{ID: "avfoundation:MacBook Pro Microphone", Name: "MacBook Pro Microphone", Kind: "avfoundation"},
		{ID: "avfoundation:BlackHole 2ch", Name: "BlackHole 2ch", Kind: "avfoundation"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v\nwant %#v", got, want)
	}
}

// ffmpeg 8 and later add the unique id; that becomes the id, the name stays
// readable.
func TestParseAVFoundationWithUID(t *testing.T) {
	got := ParseAVFoundation(read(t, "avfoundation-uid.txt"))
	if len(got) != 5 {
		t.Fatalf("got %d devices: %#v", len(got), got)
	}
	usb := got[3]
	want := Device{ID: "avfoundation:uid:AppleUSBAudioEngine:Burr-Brown from TI:USB Audio CODEC:8340000:2", Name: "USB Audio CODEC", Kind: "avfoundation"}
	if usb != want {
		t.Errorf("got %#v\nwant %#v", usb, want)
	}
	if got[4].Name != "Pro Tools Aggregate I/O" || got[4].ID != "avfoundation:uid:com.Avid.ProToolsAnalogIOAggregateDevice" {
		t.Errorf("got %#v", got[4])
	}
	// A device saved by name with an older ffmpeg is found again by name.
	if d, ok := Resolve(got, "avfoundation:USB Audio CODEC", "USB Audio CODEC"); !ok || d.ID != want.ID {
		t.Errorf("Resolve by name: %#v %v", d, ok)
	}
}

func TestParsePulse(t *testing.T) {
	out := "Auto-detected sources for pulse:\n" +
		"* alsa_input.usb-Focusrite.analog-stereo [Scarlett 2i2 Analog Stereo] (audio)\n" +
		"  alsa_output.pci-0000_00_1f.3.analog-stereo.monitor [Monitor of Built-in Audio]\n"
	got := ParsePulse(out)
	want := []Device{
		{ID: "pulse:alsa_input.usb-Focusrite.analog-stereo", Name: "Scarlett 2i2 Analog Stereo", Kind: "pulse"},
		{ID: "pulse:alsa_output.pci-0000_00_1f.3.analog-stereo.monitor", Name: "Monitor of Built-in Audio", Kind: "pulse"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v\nwant %#v", got, want)
	}
}

func TestResolve(t *testing.T) {
	list := []Device{TestTone, {ID: "dshow:@new", Name: "Line (USB Audio CODEC )", Kind: "dshow"}}
	if d, ok := Resolve(list, "dshow:@new", ""); !ok || d.ID != "dshow:@new" {
		t.Errorf("by id: %v %v", d, ok)
	}
	// The id changed (other USB port), the name did not.
	if d, ok := Resolve(list, "dshow:@old", "Line (USB Audio CODEC )"); !ok || d.ID != "dshow:@new" {
		t.Errorf("by name: %v %v", d, ok)
	}
	if _, ok := Resolve(list, "dshow:@old", "Something else"); ok {
		t.Error("found a device that is not there")
	}
	if _, ok := Resolve(list, "dshow:@old", ""); ok {
		t.Error("an empty name must not match")
	}
}

func TestInputArgs(t *testing.T) {
	cases := []struct {
		id   string
		want []string
	}{
		{config.DeviceTestTone, []string{"-re", "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000,pan=stereo|c0=c0|c1=c0"}},
		{altMic, []string{"-f", "dshow", "-audio_buffer_size", "50", "-i", `audio=@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\wave_{6C7C9A0E-4B9C-4B36-A7B3-6A0A9D5B7B0E}`}},
		{"dshow:Line (2- USB Audio CODEC )", []string{"-f", "dshow", "-audio_buffer_size", "50", "-i", "audio=Line (2- USB Audio CODEC )"}},
		{"avfoundation:BlackHole 2ch", []string{"-f", "avfoundation", "-i", ":BlackHole 2ch"}},
		{"avfoundation:uid:BlackHole2ch_UID", []string{"-f", "avfoundation", "-audio_device_id", "uid:BlackHole2ch_UID", "-i", "none:"}},
		{"pulse:alsa_input.x", []string{"-f", "pulse", "-i", "alsa_input.x"}},
		{"alsa:hw:1,0", []string{"-f", "alsa", "-i", "hw:1,0"}},
		{"alsa:default", []string{"-f", "alsa", "-i", "default"}},
		{"alsa:plughw:CARD=USB,DEV=0", []string{"-f", "alsa", "-i", "plughw:CARD=USB,DEV=0"}},
		{"pulse:alsa_input.pci-0000_00_1f.3.analog-stereo", []string{"-f", "pulse", "-i", "alsa_input.pci-0000_00_1f.3.analog-stereo"}},
	}
	for _, c := range cases {
		got, ok := InputArgs(c.id)
		if !ok || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %q ok=%v\nwant %q", c.id, got, ok, c.want)
		}
	}
	for _, bad := range []string{"", "nonsense", "dshow:", "wasapi:x",
		"alsa:file:FILE=/home/a/.bashrc", "alsa:file:'/tmp/x'", "alsa:|touch /tmp/x", "alsa:hw:1,0 extra",
		"pulse:a b", "pulse:x'y"} {
		if _, ok := InputArgs(bad); ok {
			t.Errorf("%q should not be accepted", bad)
		}
	}
}

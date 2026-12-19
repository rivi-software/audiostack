package icon

import (
	"bytes"
	"encoding/binary"
	"flag"
	"os"
	"path/filepath"
	"testing"
)

var update = flag.Bool("update", false, "write installer/audiostack-link.ico and macos/AppIcon.icns again")

// The Windows installer and the Start menu shortcut need the icon as a file.
// That file is kept in the repository, so building the installer needs no Go.
// This test keeps it the same as the icon the program draws.
//
//	go test ./internal/icon -update
func TestInstallerIcon(t *testing.T) {
	path := filepath.Join("..", "..", "installer", "audiostack-link.ico")
	want := ICO(OK)
	if *update {
		if err := os.WriteFile(path, want, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (create it with: go test ./internal/icon -update)", err)
	}
	if !bytes.Equal(got, want) {
		t.Errorf("%s differs from the icon the program draws. Update it with: go test ./internal/icon -update", path)
	}
}

// The macOS app bundle needs the icon as an .icns file, kept in the
// repository for the same reason.
func TestMacAppIcon(t *testing.T) {
	path := filepath.Join("..", "..", "macos", "AppIcon.icns")
	want := ICNS(OK)
	if *update {
		if err := os.WriteFile(path, want, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (create it with: go test ./internal/icon -update)", err)
	}
	if !bytes.Equal(got, want) {
		t.Errorf("%s differs from the icon the program draws. Update it with: go test ./internal/icon -update", path)
	}
}

func TestICNSStructure(t *testing.T) {
	data := ICNS(OK)
	be := binary.BigEndian
	if string(data[:4]) != "icns" || int(be.Uint32(data[4:])) != len(data) {
		t.Fatalf("bad icns header")
	}
	n := 0
	for off := 8; off < len(data); n++ {
		size := int(be.Uint32(data[off+4:]))
		if size < 8 || off+size > len(data) {
			t.Fatalf("entry %d at %d has a bad size %d", n, off, size)
		}
		if !bytes.HasPrefix(data[off+8:], []byte("\x89PNG")) {
			t.Errorf("entry %s is not a PNG", data[off:off+4])
		}
		off += size
	}
	if n != 8 {
		t.Errorf("%d entries, want 8", n)
	}
	if p := PNG(32, OK); !bytes.HasPrefix(p, []byte("\x89PNG")) {
		t.Error("PNG does not give a PNG")
	}
}

func TestICOStructure(t *testing.T) {
	data := ICO(OK)
	le := binary.LittleEndian
	if le.Uint16(data[0:]) != 0 || le.Uint16(data[2:]) != 1 {
		t.Fatal("not an icon header")
	}
	count := int(le.Uint16(data[4:]))
	if count != 3 {
		t.Fatalf("got %d images, want 3", count)
	}
	sizes := []int{16, 32, 48}
	end := 6 + 16*count
	for i := 0; i < count; i++ {
		e := data[6+16*i:]
		w, h := int(e[0]), int(e[1])
		size := int(le.Uint32(e[8:]))
		offset := int(le.Uint32(e[12:]))
		if w != sizes[i] || h != sizes[i] {
			t.Errorf("image %d: %dx%d", i, w, h)
		}
		if le.Uint16(e[4:]) != 1 || le.Uint16(e[6:]) != 32 {
			t.Errorf("image %d: planes/bpp wrong", i)
		}
		if offset != end {
			t.Errorf("image %d: offset %d, want %d", i, offset, end)
		}
		// 40-byte header, 32-bit pixels, then a 1-bit mask padded to 32 bits per row.
		want := 40 + w*h*4 + ((w+31)/32)*4*h
		if size != want {
			t.Errorf("image %d: %d bytes, want %d", i, size, want)
		}
		hdr := data[offset:]
		if le.Uint32(hdr[0:]) != 40 || int(int32(le.Uint32(hdr[4:]))) != w || int(int32(le.Uint32(hdr[8:]))) != 2*h {
			t.Errorf("image %d: bitmap header wrong", i)
		}
		end += size
	}
	if end != len(data) {
		t.Errorf("file is %d bytes, entries add up to %d", len(data), end)
	}
}

func TestDraw(t *testing.T) {
	img := Draw(32, Error)
	if a := img.NRGBAAt(0, 0).A; a != 0 {
		t.Errorf("corner must be transparent, alpha %d", a)
	}
	centre := img.NRGBAAt(16, 16)
	if centre.R != 255 || centre.G != 255 || centre.B != 255 || centre.A != 255 {
		t.Errorf("centre dot must be white, got %+v", centre)
	}
	ring := img.NRGBAAt(16, 4)
	if ring != Error {
		t.Errorf("the disc must have the status colour, got %+v", ring)
	}
}

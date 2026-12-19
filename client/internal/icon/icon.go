// Package icon draws the tray icons. They are generated instead of shipped as
// files, so the program stays one single exe.
package icon

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"math"
)

// Status colours, the same as on the settings page.
var (
	Idle  = color.NRGBA{R: 0x6b, G: 0x74, B: 0x80, A: 0xff}
	OK    = color.NRGBA{R: 0x2f, G: 0xbf, B: 0x71, A: 0xff}
	Warn  = color.NRGBA{R: 0xe0, G: 0xa3, B: 0x22, A: 0xff}
	Error = color.NRGBA{R: 0xe5, G: 0x48, B: 0x4d, A: 0xff}
)

// ICO returns a Windows .ico file with a 16, 32 and 48 pixel image of the
// status disc in the given colour.
func ICO(c color.NRGBA) []byte {
	sizes := []int{16, 32, 48}
	images := make([][]byte, len(sizes))
	for i, s := range sizes {
		images[i] = dib(Draw(s, c))
	}

	var buf bytes.Buffer
	le := binary.LittleEndian
	// ICONDIR
	binary.Write(&buf, le, uint16(0))          // reserved
	binary.Write(&buf, le, uint16(1))          // type: icon
	binary.Write(&buf, le, uint16(len(sizes))) // image count
	offset := 6 + 16*len(sizes)
	for i, s := range sizes {
		// ICONDIRENTRY
		buf.WriteByte(byte(s))                         // width
		buf.WriteByte(byte(s))                         // height
		buf.WriteByte(0)                               // palette size
		buf.WriteByte(0)                               // reserved
		binary.Write(&buf, le, uint16(1))              // colour planes
		binary.Write(&buf, le, uint16(32))             // bits per pixel
		binary.Write(&buf, le, uint32(len(images[i]))) // size of image data
		binary.Write(&buf, le, uint32(offset))         // offset of image data
		offset += len(images[i])
	}
	for _, img := range images {
		buf.Write(img)
	}
	return buf.Bytes()
}

// Draw renders the icon: a disc in the status colour with a white centre
// dot, on a transparent background, with smoothed edges.
func Draw(size int, c color.NRGBA) *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	centre := float64(size) / 2
	outer := float64(size)/2 - 0.5
	inner := float64(size) * 0.16
	const sub = 4 // 4x4 samples per pixel
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			var disc, dot int
			for sy := 0; sy < sub; sy++ {
				for sx := 0; sx < sub; sx++ {
					px := float64(x) + (float64(sx)+0.5)/sub
					py := float64(y) + (float64(sy)+0.5)/sub
					d := math.Hypot(px-centre, py-centre)
					if d <= outer {
						disc++
					}
					if d <= inner {
						dot++
					}
				}
			}
			if disc == 0 {
				continue
			}
			total := float64(sub * sub)
			w := float64(dot) / total // share of white in this pixel
			mix := func(ch uint8) uint8 { return uint8(math.Round(float64(ch)*(1-w) + 255*w)) }
			img.SetNRGBA(x, y, color.NRGBA{
				R: mix(c.R), G: mix(c.G), B: mix(c.B),
				A: uint8(math.Round(255 * float64(disc) / total)),
			})
		}
	}
	return img
}

// dib encodes an image the way .ico files store it: a BITMAPINFOHEADER with
// doubled height, 32-bit BGRA rows bottom-up, then a 1-bit transparency mask.
func dib(img *image.NRGBA) []byte {
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	maskStride := ((w + 31) / 32) * 4
	var buf bytes.Buffer
	le := binary.LittleEndian
	binary.Write(&buf, le, uint32(40))                 // header size
	binary.Write(&buf, le, int32(w))                   // width
	binary.Write(&buf, le, int32(h*2))                 // height of colour + mask
	binary.Write(&buf, le, uint16(1))                  // planes
	binary.Write(&buf, le, uint16(32))                 // bits per pixel
	binary.Write(&buf, le, uint32(0))                  // no compression
	binary.Write(&buf, le, uint32(w*h*4+maskStride*h)) // image size
	binary.Write(&buf, le, int32(0))                   // x pixels per metre
	binary.Write(&buf, le, int32(0))                   // y pixels per metre
	binary.Write(&buf, le, uint32(0))                  // colours used
	binary.Write(&buf, le, uint32(0))                  // important colours
	for y := h - 1; y >= 0; y-- {
		for x := 0; x < w; x++ {
			p := img.NRGBAAt(x, y)
			buf.Write([]byte{p.B, p.G, p.R, p.A})
		}
	}
	// The mask marks fully transparent pixels. Windows uses the alpha channel
	// on every version this program runs on; the mask is for correctness.
	for y := h - 1; y >= 0; y-- {
		row := make([]byte, maskStride)
		for x := 0; x < w; x++ {
			if img.NRGBAAt(x, y).A == 0 {
				row[x/8] |= 0x80 >> (x % 8)
			}
		}
		buf.Write(row)
	}
	return buf.Bytes()
}

// PNG returns the icon as a PNG of size pixels. The macOS menu bar shows it
// at 16 points, so 32 pixels are sharp on a Retina screen.
func PNG(size int, c color.NRGBA) []byte {
	var buf bytes.Buffer
	png.Encode(&buf, Draw(size, c))
	return buf.Bytes()
}

// ICNS returns a macOS .icns file: the disc with a margin, as macOS app icons
// have, in every size Finder and the Dock ask for.
func ICNS(c color.NRGBA) []byte {
	entries := []struct {
		kind string
		size int
	}{
		{"ic11", 32}, {"ic12", 64}, {"ic07", 128}, {"ic13", 256},
		{"ic08", 256}, {"ic14", 512}, {"ic09", 512}, {"ic10", 1024},
	}
	var body bytes.Buffer
	for _, e := range entries {
		canvas := image.NewNRGBA(image.Rect(0, 0, e.size, e.size))
		inner := e.size * 13 / 16
		off := (e.size - inner) / 2
		draw.Draw(canvas, image.Rect(off, off, off+inner, off+inner), Draw(inner, c), image.Point{}, draw.Src)
		var p bytes.Buffer
		png.Encode(&p, canvas)
		body.WriteString(e.kind)
		binary.Write(&body, binary.BigEndian, uint32(8+p.Len()))
		body.Write(p.Bytes())
	}
	var out bytes.Buffer
	out.WriteString("icns")
	binary.Write(&out, binary.BigEndian, uint32(8+body.Len()))
	out.Write(body.Bytes())
	return out.Bytes()
}

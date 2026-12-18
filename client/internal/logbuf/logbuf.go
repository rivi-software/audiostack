// Package logbuf keeps the most recent log lines in memory for the settings
// page, and optionally appends them to a file for the Windows service.
package logbuf

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Line is one log entry.
type Line struct {
	Seq  uint64    `json:"seq"`
	Time time.Time `json:"time"`
	Src  string    `json:"src"` // "app" or "ffmpeg"
	Text string    `json:"text"`
}

// Ring is a fixed-size log. It is safe for concurrent use.
type Ring struct {
	mu    sync.Mutex
	lines []Line
	next  int
	full  bool
	seq   uint64

	file     *os.File
	filePath string
	fileSize int64
	echo     bool
}

const maxFileSize = 1 << 20 // rotate the log file at 1 MB, keep one old file

// New makes a ring that holds size lines.
func New(size int) *Ring {
	if size < 1 {
		size = 1
	}
	return &Ring{lines: make([]Line, size)}
}

// Echo makes every line also go to stderr, for running in a console.
func (r *Ring) Echo(on bool) {
	r.mu.Lock()
	r.echo = on
	r.mu.Unlock()
}

// ToFile also appends every line to path. Errors are returned once; logging
// to memory keeps working either way.
func (r *Ring) ToFile(path string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	var size int64
	if st, err := f.Stat(); err == nil {
		size = st.Size()
	}
	r.mu.Lock()
	r.file, r.filePath, r.fileSize = f, path, size
	r.mu.Unlock()
	return nil
}

// Add stores one line.
func (r *Ring) Add(src, text string) {
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	r.seq++
	r.lines[r.next] = Line{Seq: r.seq, Time: now, Src: src, Text: text}
	r.next++
	if r.next == len(r.lines) {
		r.next = 0
		r.full = true
	}
	if r.echo {
		fmt.Fprintf(os.Stderr, "%s [%s] %s\n", now.Format("15:04:05"), src, text)
	}
	if r.file != nil {
		n, _ := fmt.Fprintf(r.file, "%s [%s] %s\n", now.Format("2006-01-02 15:04:05"), src, text)
		r.fileSize += int64(n)
		if r.fileSize > maxFileSize {
			r.rotate()
		}
	}
}

// Addf is Add with a format string, for lines from this program itself.
func (r *Ring) Addf(format string, args ...any) {
	r.Add("app", fmt.Sprintf(format, args...))
}

func (r *Ring) rotate() {
	r.file.Close()
	os.Remove(r.filePath + ".old")
	os.Rename(r.filePath, r.filePath+".old")
	f, err := os.OpenFile(r.filePath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		r.file = nil
		return
	}
	r.file, r.fileSize = f, 0
}

// Since returns the stored lines with a sequence number above after, oldest
// first. Since(0) returns everything.
func (r *Ring) Since(after uint64) []Line {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []Line
	appendFrom := func(part []Line) {
		for _, l := range part {
			if l.Seq > after {
				out = append(out, l)
			}
		}
	}
	if r.full {
		appendFrom(r.lines[r.next:])
	}
	appendFrom(r.lines[:r.next])
	return out
}

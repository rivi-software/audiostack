package engine

import (
	"bytes"
	"io"
	"os/exec"
	"strings"
	"sync"
	"time"

	"audiostack-link/internal/ffmpeg"
	"audiostack-link/internal/procutil"
)

// proc is one running ffmpeg.
type proc struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser // nil when the process reads no input
	queue  *queue         // what is fed to stdin
	exited chan struct{}  // closed once the process is gone and its output read

	mu   sync.Mutex
	tail []string // the last lines it printed, for Explain
}

// procSpec says how to run one ffmpeg.
type procSpec struct {
	role       string // "capture", "send" or "record": prefix of its log lines
	path       string
	args       []string
	passphrase string    // removed from every line it prints
	stdout     io.Writer // nil: discard
	input      *queue    // nil: no stdin
	// onLine sees every line ffmpeg prints, before the log does. When it
	// returns true the line is not logged.
	onLine func(line string) bool
}

// start runs ffmpeg. Its output goes to the log, its stdin is fed from the
// queue, and it is tied to this program so it never outlives it.
func (e *Engine) start(spec procSpec) (*proc, error) {
	cmd := exec.Command(spec.path, spec.args...)
	procutil.HideWindow(cmd)
	procutil.PrepareChild(cmd)
	p := &proc{cmd: cmd, queue: spec.input, exited: make(chan struct{})}

	if spec.input != nil {
		stdin, err := cmd.StdinPipe()
		if err != nil {
			return nil, err
		}
		p.stdin = stdin
	}

	logLines := &lineSink{fn: func(line string) {
		line = ffmpeg.Redact(line, spec.passphrase)
		if spec.onLine != nil && spec.onLine(line) {
			return
		}
		e.log.Add("ffmpeg", spec.role+": "+line)
		p.mu.Lock()
		p.tail = append(p.tail, line)
		if len(p.tail) > 80 {
			p.tail = p.tail[len(p.tail)-80:]
		}
		p.mu.Unlock()
	}}
	cmd.Stderr = logLines
	if spec.stdout != nil {
		cmd.Stdout = spec.stdout
	}
	// Once ffmpeg is gone, do not wait forever for its output pipes to close.
	cmd.WaitDelay = 2 * time.Second

	if err := cmd.Start(); err != nil {
		return nil, err
	}
	if err := procutil.BindToParent(cmd.Process); err != nil {
		e.log.Addf("Note: could not tie ffmpeg to this program (%v). It still works.", err)
	}

	if p.stdin != nil {
		go func() {
			defer p.stdin.Close()
			for {
				chunk, ok := spec.input.pop()
				if !ok {
					return // the queue was closed: end of input, ffmpeg finishes
				}
				if _, err := p.stdin.Write(chunk); err != nil {
					return // ffmpeg is gone
				}
			}
		}()
	}
	go func() {
		cmd.Wait()
		logLines.Flush()
		close(p.exited)
	}()
	return p, nil
}

// lines returns the last lines ffmpeg printed.
func (p *proc) lines() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.tail...)
}

// kill ends the process at once.
func (p *proc) kill() { p.cmd.Process.Kill() }

// finish asks ffmpeg to end cleanly: the end of its input, and an interrupt
// where the system has one. ffmpeg then closes its output properly, so the
// server sees the disconnect at once and the last file is complete. After
// grace it is killed.
func (p *proc) finish(grace time.Duration) {
	if p.queue != nil {
		p.queue.close(false)
	}
	procutil.Interrupt(p.cmd.Process)
	go func() {
		select {
		case <-p.exited:
		case <-time.After(grace):
			p.kill()
		}
	}()
}

// writerFunc turns a function into the io.Writer that os/exec wants.
type writerFunc func(p []byte)

func (f writerFunc) Write(p []byte) (int, error) {
	f(p)
	return len(p), nil
}

// lineSink splits what ffmpeg prints into lines. os/exec writes to it from
// one goroutine.
type lineSink struct {
	buf []byte
	fn  func(line string)
}

func (s *lineSink) Write(p []byte) (int, error) {
	s.buf = append(s.buf, p...)
	for {
		i := bytes.IndexAny(s.buf, "\r\n")
		if i < 0 {
			break
		}
		s.emit(s.buf[:i])
		s.buf = s.buf[i+1:]
	}
	if len(s.buf) > 64*1024 { // a line without an end: do not grow forever
		s.Flush()
	}
	return len(p), nil
}

// Flush emits what is left when the output ends without a line break.
func (s *lineSink) Flush() {
	s.emit(s.buf)
	s.buf = s.buf[:0]
}

func (s *lineSink) emit(line []byte) {
	if text := strings.TrimRight(string(line), " \t"); strings.TrimSpace(text) != "" {
		s.fn(text)
	}
}

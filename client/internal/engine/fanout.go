package engine

import (
	"context"
	"sync"
)

// fanout hands the processed PCM of the capture to the sender and the
// recorder. Each gets its own queue, so a slow or stuck consumer never holds
// up the capture or the other consumer.
//
// The fanout is "live" while the capture delivers audio. When the capture
// stops, every queue is closed: the sender and the recorder see the end of
// their input and finish, and wait until the capture is live again.
type fanout struct {
	mu     sync.Mutex
	live   bool
	liveCh chan struct{} // closed when the fanout goes live
	queues map[*queue]bool
}

func newFanout() *fanout {
	return &fanout{liveCh: make(chan struct{}), queues: map[*queue]bool{}}
}

// setLive marks that the capture delivers audio.
func (f *fanout) setLive() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.live {
		f.live = true
		close(f.liveCh)
	}
}

// setDown marks that the capture stopped, and ends every queue.
func (f *fanout) setDown() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.live {
		f.live = false
		f.liveCh = make(chan struct{})
	}
	for q := range f.queues {
		q.close(true)
	}
	f.queues = map[*queue]bool{}
}

// write gives p to every queue. The queues share p: nobody may change it.
func (f *fanout) write(p []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for q := range f.queues {
		q.push(p)
	}
}

// attach returns a new queue that holds at most maxBytes, or nil when the
// capture is not live.
func (f *fanout) attach(maxBytes int) *queue {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.live {
		return nil
	}
	q := newQueue(maxBytes)
	f.queues[q] = true
	return q
}

// detach removes a queue and closes it.
func (f *fanout) detach(q *queue) {
	f.mu.Lock()
	delete(f.queues, q)
	f.mu.Unlock()
	q.close(false)
}

// waitLive blocks until the capture delivers audio. It returns false when
// ctx ended first.
func (f *fanout) waitLive(ctx context.Context) bool {
	for {
		f.mu.Lock()
		live, ch := f.live, f.liveCh
		f.mu.Unlock()
		if live {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-ch:
		}
	}
}

// queue is a bounded buffer of PCM chunks. When it is full the oldest audio
// is dropped: for a live stream fresh audio matters more than complete audio,
// and a queue that grows would add delay that never goes away again.
type queue struct {
	mu      sync.Mutex
	cond    *sync.Cond
	chunks  [][]byte
	size    int
	max     int
	closed  bool
	ended   bool  // closed because the capture stopped
	dropped int64 // bytes dropped because the consumer did not keep up
}

func newQueue(maxBytes int) *queue {
	q := &queue{max: maxBytes}
	q.cond = sync.NewCond(&q.mu)
	return q
}

func (q *queue) push(p []byte) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return
	}
	q.chunks = append(q.chunks, p)
	q.size += len(p)
	for q.size > q.max && len(q.chunks) > 1 {
		q.size -= len(q.chunks[0])
		q.dropped += int64(len(q.chunks[0]))
		q.chunks[0] = nil
		q.chunks = q.chunks[1:]
	}
	q.cond.Signal()
}

// pop waits for the next chunk. ok is false once the queue is closed and
// empty: what was queued before the close still comes out.
func (q *queue) pop() (chunk []byte, ok bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for len(q.chunks) == 0 && !q.closed {
		q.cond.Wait()
	}
	if len(q.chunks) == 0 {
		return nil, false
	}
	chunk = q.chunks[0]
	q.chunks[0] = nil
	q.chunks = q.chunks[1:]
	q.size -= len(chunk)
	return chunk, true
}

// close ends the queue. ended says that the capture stopped.
func (q *queue) close(ended bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.closed {
		q.closed = true
		q.ended = ended
	}
	q.cond.Broadcast()
}

// Ended reports whether the queue was closed because the capture stopped.
func (q *queue) Ended() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.ended
}

// Dropped is the number of bytes dropped so far.
func (q *queue) Dropped() int64 {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.dropped
}

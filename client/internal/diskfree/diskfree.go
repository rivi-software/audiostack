// Package diskfree tells how much space is left on a disk.
package diskfree

// Free returns the bytes available to this program on the disk that holds
// path. path must exist.
func Free(path string) (int64, error) { return free(path) }

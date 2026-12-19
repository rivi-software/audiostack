package diskfree

import "testing"

func TestFree(t *testing.T) {
	n, err := Free(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if n <= 0 {
		t.Errorf("free space %d", n)
	}
	if _, err := Free("/this/does/not/exist/at/all"); err == nil {
		t.Error("a missing path must give an error")
	}
}

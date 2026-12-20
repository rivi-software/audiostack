//go:build !windows

package config

// holdDir has nothing to do outside Windows: the settings folder is in the
// user's own profile there.
func holdDir(string) (func(), error) { return func() {}, nil }

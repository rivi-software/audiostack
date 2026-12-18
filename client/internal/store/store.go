// Package store holds the current config in memory and writes every change
// to disk.
package store

import (
	"sync"

	"audiostack-link/internal/config"
)

// Store is safe for concurrent use.
type Store struct {
	mu   sync.RWMutex
	path string
	cfg  config.Config
}

// Open loads the config at path. found is false when there was no file yet.
// A broken file is reported and replaced by the defaults in memory; nothing
// is overwritten on disk until the user saves.
func Open(path string) (s *Store, found bool, err error) {
	cfg, found, err := config.Load(path)
	return &Store{path: path, cfg: cfg}, found, err
}

// Path is where the config is saved.
func (s *Store) Path() string { return s.path }

// Get returns a copy of the current config.
func (s *Store) Get() config.Config {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cfg
}

// Update applies fn to a copy, saves it and makes it current. When saving
// fails the old config stays current and the error is returned.
func (s *Store) Update(fn func(cfg *config.Config) error) (config.Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.cfg
	if err := fn(&next); err != nil {
		return s.cfg, err
	}
	next.Normalize()
	if err := config.Save(s.path, next); err != nil {
		return s.cfg, err
	}
	s.cfg = next
	return next, nil
}

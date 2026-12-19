package main

import (
	"os"
	"os/exec"
	"strconv"

	"audiostack-link/internal/engine"
	"audiostack-link/internal/logbuf"
)

// keepAwake stops the Mac from going to sleep while the engine runs: a
// sleeping Mac drops the stream. caffeinate -i blocks idle sleep for as long
// as it runs, and -w ends it with this program, even after a crash. The
// display may still go dark.
func keepAwake(e *engine.Engine, log *logbuf.Ring) {
	events, _ := e.Subscribe(false)
	go func() {
		var cmd *exec.Cmd
		for range events {
			running := e.Running()
			switch {
			case running && cmd == nil:
				cmd = exec.Command("caffeinate", "-i", "-w", strconv.Itoa(os.Getpid()))
				if err := cmd.Start(); err != nil {
					log.Addf("Note: cannot keep the Mac awake (%v). Turn off sleep in System Settings, Energy.", err)
					cmd = nil
					continue
				}
				go cmd.Wait()
			case !running && cmd != nil:
				cmd.Process.Kill()
				cmd = nil
			}
		}
	}()
}

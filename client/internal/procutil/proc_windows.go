//go:build windows

// Package procutil has the per-OS details of running ffmpeg as a child.
package procutil

import (
	"os"
	"os/exec"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const createNoWindow = 0x08000000

// HideWindow stops Windows from flashing a console window for the child.
func HideWindow(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= createNoWindow
}

var (
	jobOnce sync.Once
	job     windows.Handle
	jobErr  error
)

// The job object kills every process in it when its last handle closes, which
// happens when this program exits for any reason, including a crash.
func killOnExitJob() (windows.Handle, error) {
	jobOnce.Do(func() {
		h, err := windows.CreateJobObject(nil, nil)
		if err != nil {
			jobErr = err
			return
		}
		info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
		info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
		_, err = windows.SetInformationJobObject(h, windows.JobObjectExtendedLimitInformation,
			uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)))
		if err != nil {
			windows.CloseHandle(h)
			jobErr = err
			return
		}
		job = h
	})
	return job, jobErr
}

// BindToParent makes sure a started child never outlives this program. Without
// it a crashed client would leave an ffmpeg behind that keeps the sound card
// and the connection to the server.
func BindToParent(p *os.Process) error {
	j, err := killOnExitJob()
	if err != nil {
		return err
	}
	h, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(p.Pid))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)
	return windows.AssignProcessToJobObject(j, h)
}

// PrepareChild has nothing to do on Windows; BindToParent does the work after
// the process started.
func PrepareChild(cmd *exec.Cmd) {}

// Interrupt is not available for a child without a console on Windows.
func Interrupt(p *os.Process) error { return os.ErrInvalid }

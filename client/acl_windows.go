//go:build windows

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"

	"audiostack-link/internal/config"
)

// Who may do what in the settings folder, C:\ProgramData\AudioStack Link.
//
// With the service, the folder belongs to SYSTEM and Administrators, and other
// users can only read it. The service runs as SYSTEM and creates, renames and
// deletes files there; if users could change the folder, they could swap a file
// for a link and make SYSTEM write or delete a file of their choice. Users
// change the settings through the settings page, which the service serves.
//
// Without the service, the tray program runs as the signed-in user and saves
// the settings itself, so users may change the folder again.
const (
	// Owner Administrators; SYSTEM and Administrators full control; Users
	// read and execute. P: inheritance from ProgramData is cut off.
	serviceFolderSDDL = "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)"
	// The same, but Users may modify (read, write, delete, no permission changes).
	trayFolderSDDL = "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;BU)"
)

// lockConfigDir gives the settings folder to SYSTEM and Administrators.
// Called by "install" (as administrator) and at each start of the service
// (as SYSTEM), so a folder that an older version left open is closed too.
func lockConfigDir() error { return setConfigDirAccess(serviceFolderSDDL) }

// shareConfigDir lets every user change the settings folder again, for the
// tray program. Only called once the service is removed.
func shareConfigDir() error { return setConfigDirAccess(trayFolderSDDL) }

// setConfigDirAccess sets the owner and permissions of the settings folder and
// of each file in it. It never follows a link: a junction or symbolic link in
// place of the folder or of a file is removed (the link, not what it points
// to), and so is a file with more than one name (a hard link), because new
// permissions on it would also land on the other name.
func setConfigDirAccess(sddl string) error {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	owner, _, err := sd.Owner()
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	// Administrators have these privileges, but they are off until asked
	// for. With them a file can be opened to change its owner and
	// permissions whatever its current permissions say.
	enablePrivileges("SeRestorePrivilege", "SeTakeOwnershipPrivilege", "SeBackupPrivilege")

	dir := config.Dir()
	if err := makeRealDir(dir, sd); err != nil {
		return err
	}
	// Keep the folder open without delete sharing while its files are done,
	// so it cannot be swapped for a link half-way.
	h, err := openNoFollow(dir)
	if err != nil {
		return fmt.Errorf("cannot open %s: %w", dir, err)
	}
	defer windows.CloseHandle(h)
	info, err := fileInfo(h)
	if err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return fmt.Errorf("%s changed while it was being set up; try again", dir)
	}
	const what = windows.OWNER_SECURITY_INFORMATION | windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION
	if err := windows.SetSecurityInfo(h, windows.SE_FILE_OBJECT, what, owner, nil, dacl, nil); err != nil {
		return fmt.Errorf("cannot set the permissions of %s: %w", dir, err)
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var problems []error
	for _, e := range entries {
		if err := setEntryAccess(filepath.Join(dir, e.Name()), owner, dacl); err != nil {
			problems = append(problems, err)
		}
	}
	// The default recording folder is inside, and the service writes and
	// deletes files there too: handle its entries the same way.
	rec := config.DefaultRecordDir()
	if filepath.Dir(rec) == dir {
		// Only a plain folder: setEntryAccess has removed a link by now.
		if fi, err := os.Lstat(rec); err == nil && fi.Mode().Type() == os.ModeDir {
			if recEntries, err := os.ReadDir(rec); err == nil {
				for _, e := range recEntries {
					if err := setEntryAccess(filepath.Join(rec, e.Name()), owner, dacl); err != nil {
						problems = append(problems, err)
					}
				}
			}
		}
	}
	return errors.Join(problems...)
}

// setEntryAccess handles one entry of the settings folder.
func setEntryAccess(path string, owner *windows.SID, dacl *windows.ACL) error {
	h, err := openNoFollow(path)
	if err != nil {
		// Not openable even with the backup privilege: take the name away.
		return removeName(path, 0)
	}
	info, err := fileInfo(h)
	if err != nil {
		windows.CloseHandle(h)
		return err
	}
	attrs := info.FileAttributes
	if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || (attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 && info.NumberOfLinks > 1) {
		windows.CloseHandle(h)
		return removeName(path, attrs)
	}
	// A plain folder inside is not used by the program. Its own permissions
	// are set; what is inside it is left alone.
	const what = windows.OWNER_SECURITY_INFORMATION | windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION
	err = windows.SetSecurityInfo(h, windows.SE_FILE_OBJECT, what, owner, nil, dacl, nil)
	windows.CloseHandle(h)
	if err != nil {
		return removeName(path, attrs)
	}
	return nil
}

// removeName deletes a link, or one name of a hard-linked file, without
// touching what it points to.
func removeName(path string, attrs uint32) error {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	if attrs&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		err = windows.RemoveDirectory(p)
	} else {
		err = windows.DeleteFile(p)
	}
	if err != nil {
		return fmt.Errorf("cannot remove %s: %w", path, err)
	}
	return nil
}

// makeRealDir makes sure dir is a real folder. A link in its place is removed
// and a new folder is made, with sd from the start.
func makeRealDir(dir string, sd *windows.SECURITY_DESCRIPTOR) error {
	p, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	attrs, err := windows.GetFileAttributes(p)
	switch {
	case err == nil && attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0:
		if err := removeName(dir, attrs); err != nil {
			return err
		}
	case err == nil && attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0:
		return fmt.Errorf("%s is a file, not a folder; remove it and try again", dir)
	case err == nil:
		return nil
	case !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) && !errors.Is(err, windows.ERROR_PATH_NOT_FOUND):
		return fmt.Errorf("cannot read %s: %w", dir, err)
	}
	sa := windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(sa))
	if err := windows.CreateDirectory(p, &sa); err != nil && !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return fmt.Errorf("cannot create %s: %w", dir, err)
	}
	return nil
}

// openNoFollow opens a file or folder itself, not what a link in its place
// points to, with the rights to change its owner and permissions.
func openNoFollow(path string) (windows.Handle, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	return windows.CreateFile(p,
		windows.READ_CONTROL|windows.WRITE_DAC|windows.WRITE_OWNER|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
}

func fileInfo(h windows.Handle) (windows.ByHandleFileInformation, error) {
	var info windows.ByHandleFileInformation
	err := windows.GetFileInformationByHandle(h, &info)
	return info, err
}

// enablePrivileges turns on privileges that the process token holds. A
// privilege the token does not hold is skipped.
func enablePrivileges(names ...string) {
	var token windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ADJUST_PRIVILEGES|windows.TOKEN_QUERY, &token); err != nil {
		return
	}
	defer token.Close()
	for _, name := range names {
		n, err := windows.UTF16PtrFromString(name)
		if err != nil {
			continue
		}
		var tp windows.Tokenprivileges
		if err := windows.LookupPrivilegeValue(nil, n, &tp.Privileges[0].Luid); err != nil {
			continue
		}
		tp.PrivilegeCount = 1
		tp.Privileges[0].Attributes = windows.SE_PRIVILEGE_ENABLED
		windows.AdjustTokenPrivileges(token, false, &tp, 0, nil, nil)
	}
}

// Well-known accounts that may own or change the program folder of a service
// that runs as SYSTEM.
var trustedWriters = []string{
	"S-1-5-18",     // SYSTEM
	"S-1-5-32-544", // Administrators
	"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464", // TrustedInstaller
}

const fileDeleteChild = 0x40

// Rights that let someone replace or change a file, or add files to a folder.
const writeRights = windows.FILE_WRITE_DATA | windows.FILE_APPEND_DATA | fileDeleteChild |
	windows.DELETE | windows.WRITE_DAC | windows.WRITE_OWNER | windows.GENERIC_WRITE | windows.GENERIC_ALL

// writableByOthers reports whether an account other than SYSTEM,
// Administrators or TrustedInstaller owns path or may change it. The service
// runs the program and its ffmpeg.exe from their folder as SYSTEM, so such an
// account could run code as SYSTEM.
func writableByOthers(path string) (bool, string, error) {
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false, "", err
	}
	owner, _, err := sd.Owner()
	if err != nil {
		return false, "", err
	}
	if !isTrustedWriter(owner) {
		return true, accountName(owner) + " owns it", nil
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return false, "", err
	}
	if dacl == nil {
		return true, "it has no permission list, so everyone may change it", nil
	}
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return false, "", err
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
			continue
		}
		if uint32(ace.Mask)&writeRights == 0 {
			continue
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if !isTrustedWriter(sid) {
			return true, accountName(sid) + " may change it", nil
		}
	}
	return false, "", nil
}

func isTrustedWriter(sid *windows.SID) bool {
	for _, s := range trustedWriters {
		if t, err := windows.StringToSid(s); err == nil && sid.Equals(t) {
			return true
		}
	}
	// The administrator who runs install: Windows can be set to make the
	// creator, not the Administrators group, the owner of new files.
	if u, err := windows.GetCurrentProcessToken().GetTokenUser(); err == nil && sid.Equals(u.User.Sid) {
		return true
	}
	return false
}

func accountName(sid *windows.SID) string {
	if account, domain, _, err := sid.LookupAccount(""); err == nil {
		if domain != "" {
			return domain + `\` + account
		}
		return account
	}
	return sid.String()
}

// checkProgramFolder refuses to set up the service when users other than
// administrators may change the program, its ffmpeg.exe, or their folder.
// The default folder, Program Files, is fine; a folder made directly under
// C:\ usually is not.
func checkProgramFolder(exe string) error {
	dir := filepath.Dir(exe)
	paths := []string{dir, exe}
	if ff := filepath.Join(dir, "ffmpeg.exe"); fileExists(ff) {
		paths = append(paths, ff)
	}
	for _, p := range paths {
		open, why, err := writableByOthers(p)
		if err != nil {
			return fmt.Errorf("cannot read the permissions of %s: %w", p, err)
		}
		if open {
			return fmt.Errorf("users who are not administrators can change %s (%s). The service runs as SYSTEM, so that would let them take over this PC. Install AudioStack Link in Program Files (the default), or allow only administrators to change %s", p, why, dir)
		}
	}
	return nil
}

func fileExists(path string) bool {
	st, err := os.Stat(path)
	return err == nil && !st.IsDir()
}

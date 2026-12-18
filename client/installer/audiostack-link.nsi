; The Windows installer of AudioStack Link: the program and the ffmpeg it
; uses, in one file. Build it with installer/build.sh, which passes:
;
;   VERSION       1.2.0             shown to the user
;   VERSION_QUAD  1.2.0.0           the same, as the four numbers Windows wants
;   PUBLISHER     AudioStack        shown under "Installed apps"
;   SRC           folder with the files to install
;   OUT           path of the installer to write
;
; On the command line the installer takes:
;
;   /S            install without showing anything
;   /SERVICE      also set up the Windows service (the tick box on the
;                 components page; only needed together with /S)
;   /D=C:\Path    install somewhere else; must be the last option, no quotes
;
; An update keeps what is there: the folder, and the service if there is one.

Unicode true
ManifestDPIAware true
RequestExecutionLevel admin
SetCompressor lzma

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "Sections.nsh"
!include "FileFunc.nsh"
!include "x64.nsh"

!ifndef VERSION
  !define VERSION "0.0.0"
!endif
!ifndef VERSION_QUAD
  !define VERSION_QUAD "0.0.0.0"
!endif
!ifndef PUBLISHER
  !define PUBLISHER "AudioStack"
!endif
!ifndef SRC
  !define SRC "../dist/installer"
!endif
!ifndef OUT
  !define OUT "../dist/AudioStack-Link-Setup-${VERSION}.exe"
!endif

!define APP_NAME "AudioStack Link"
!define APP_EXE "audiostack-link.exe"
; These three must match platform_windows.go.
!define SERVICE_NAME "AudioStackLink"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define RUN_VALUE "AudioStack Link"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\AudioStackLink"

Name "${APP_NAME}"
OutFile "${OUT}"
BrandingText "${APP_NAME} ${VERSION}"
; No InstallDir: .onInit chooses it, so that an update finds the old folder.

VIProductVersion "${VERSION_QUAD}"
VIFileVersion "${VERSION_QUAD}"
VIAddVersionKey "ProductName" "${APP_NAME}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "${APP_NAME} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "${PUBLISHER}"

Var ServiceExisted ; "1" when the Windows service was there before this run
Var TrayWasRunning ; "1" when the tray program was running before this run

; ---------- pages ----------

!define MUI_ICON "${SRC}/audiostack-link.ico"
!define MUI_UNICON "${SRC}/audiostack-link.ico"
!define MUI_ABORTWARNING

!define MUI_WELCOMEPAGE_TEXT "This installs ${APP_NAME} ${VERSION}: the program that sends the sound of this PC to an AudioStack server, together with the ffmpeg it needs.$\r$\n$\r$\nIf ${APP_NAME} is running, it stops for a moment while its files are replaced. Your settings are kept.$\r$\n$\r$\nClick Next to continue."
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Open ${APP_NAME}"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenApp
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

; A program that has just been stopped keeps its file for a moment longer.
; This waits, for 15 seconds at most, until the file can be written again.
; Uses $1 and $2.
!macro WaitUntilFree FILE
  StrCpy $1 0
  ${DoWhile} ${FileExists} "${FILE}"
    ClearErrors
    FileOpen $2 "${FILE}" a
    ${IfNot} ${Errors}
      FileClose $2
      ${Break}
    ${EndIf}
    IntOp $1 $1 + 1
    ${If} $1 > 30
      ${Break}
    ${EndIf}
    Sleep 500
  ${Loop}
!macroend

; ---------- install ----------

Section "${APP_NAME}" SecMain
  SectionIn RO
  SetShellVarContext all
  SetRegView 64

  ; Whatever is running holds the files open, so it has to stop first. "net
  ; stop" returns when the service has stopped; a service that is merely killed
  ; would be started again by Windows a few seconds later.
  DetailPrint "Stopping ${APP_NAME}, if it is running..."
  nsExec::Exec /TIMEOUT=60000 '"$SYSDIR\net.exe" stop ${SERVICE_NAME}'
  Pop $0
  nsExec::Exec /TIMEOUT=30000 '"$SYSDIR\taskkill.exe" /F /IM ${APP_EXE}'
  Pop $0
  ${If} $0 == 0
    StrCpy $TrayWasRunning 1
  ${EndIf}
  ; The program takes its ffmpeg along when it ends.
  !insertmacro WaitUntilFree "$INSTDIR\${APP_EXE}"
  !insertmacro WaitUntilFree "$INSTDIR\ffmpeg.exe"

  SetOutPath "$INSTDIR"
  SetOverwrite on
  File "${SRC}/audiostack-link.exe"
  File "${SRC}/ffmpeg.exe"
  File "${SRC}/audiostack-link.ico"
  File "${SRC}/README.txt"
  File "${SRC}/LICENSES.txt"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  CreateShortcut "$SMPROGRAMS\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\audiostack-link.ico"

  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\audiostack-link.ico"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKLM "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "EstimatedSize" "$0"
SectionEnd

Section /o "Run as a Windows service" SecService
  ; "install" creates the service when it is not there yet, and starts it.
  DetailPrint "Setting up the Windows service..."
  nsExec::ExecToLog /TIMEOUT=120000 '"$INSTDIR\${APP_EXE}" install'
  Pop $0
  ${If} $0 != 0
    DetailPrint "The service could not be set up (result: $0)."
    MessageBox MB_OK|MB_ICONEXCLAMATION "${APP_NAME} is installed, but the Windows service could not be set up.$\r$\n$\r$\nTo try again, open a terminal with $\"Run as administrator$\" and run:$\r$\n$\"$INSTDIR\${APP_EXE}$\" install" /SD IDOK
    ; Lets a script that installs with /S notice.
    SetErrorLevel 3
  ${EndIf}
SectionEnd

Section "-After"
  ${IfNot} ${SectionIsSelected} ${SecService}
    ${If} $ServiceExisted == 1
      ; There was a service, and the box was unticked: remove it.
      DetailPrint "Removing the Windows service..."
      nsExec::ExecToLog /TIMEOUT=120000 '"$INSTDIR\${APP_EXE}" uninstall'
      Pop $0
    ${EndIf}
    ; With pages, the last one offers to open the program. Without pages, put
    ; back what was running, so an unattended update does not end the stream.
    ${If} ${Silent}
    ${AndIf} $TrayWasRunning == 1
      Call OpenApp
    ${EndIf}
  ${EndIf}
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecMain} "The program with its tray icon, and the ffmpeg it uses to capture and send audio."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecService} "Streams without anyone signed in to Windows, and without a tray icon. Leave this off to use the tray icon."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "${APP_NAME} needs 64-bit Windows 10 or 11." /SD IDOK
    Abort
  ${EndIf}
  SetRegView 64

  ; Where to install: /D= on the command line, else where it is now, else
  ; Program Files.
  ${If} $INSTDIR == ""
    ReadRegStr $INSTDIR HKLM "${UNINSTALL_KEY}" "InstallLocation"
    ${If} $INSTDIR == ""
      StrCpy $INSTDIR "$PROGRAMFILES64\${APP_NAME}"
    ${EndIf}
  ${EndIf}

  ; A PC that runs the service keeps it: the box starts ticked.
  nsExec::Exec /TIMEOUT=30000 '"$SYSDIR\sc.exe" query ${SERVICE_NAME}'
  Pop $0
  ${If} $0 == 0
    StrCpy $ServiceExisted 1
    !insertmacro SelectSection ${SecService}
  ${EndIf}

  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/SERVICE" $1
  ${IfNot} ${Errors}
    !insertmacro SelectSection ${SecService}
  ${EndIf}
FunctionEnd

; Opens the program for the person at the PC. With the tray program that
; shows its icon; with the service it shows the settings page.
;
; The installer runs as administrator, possibly as another account than the
; one signed in. Windows Explorer starts the program as the signed-in user,
; which is the user whose "start with Windows" setting and whose sound
; devices matter.
Function OpenApp
  Exec '"$WINDIR\explorer.exe" "$INSTDIR\${APP_EXE}"'
FunctionEnd

; ---------- uninstall ----------

Function un.onInit
  SetRegView 64
FunctionEnd

Section "Uninstall"
  SetShellVarContext all
  SetRegView 64

  ; Stops and removes the service, if there is one.
  DetailPrint "Stopping ${APP_NAME}..."
  nsExec::ExecToLog /TIMEOUT=120000 '"$INSTDIR\${APP_EXE}" uninstall'
  Pop $0
  nsExec::Exec /TIMEOUT=30000 '"$SYSDIR\taskkill.exe" /F /IM ${APP_EXE}'
  Pop $0
  !insertmacro WaitUntilFree "$INSTDIR\${APP_EXE}"
  !insertmacro WaitUntilFree "$INSTDIR\ffmpeg.exe"

  ; "Start with Windows" of the account this runs as. Other accounts keep an
  ; entry that points to a program that is gone; Windows skips those.
  DeleteRegValue HKCU "${RUN_KEY}" "${RUN_VALUE}"

  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\ffmpeg.exe"
  Delete "$INSTDIR\audiostack-link.ico"
  Delete "$INSTDIR\README.txt"
  Delete "$INSTDIR\LICENSES.txt"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\${APP_NAME}.lnk"
  DeleteRegKey HKLM "${UNINSTALL_KEY}"

  ; Settings and the log stay, for a later install.
  DetailPrint "Your settings are kept in $APPDATA\${APP_NAME}."
SectionEnd

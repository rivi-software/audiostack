// AudioStack Link sends the sound of an audio device to an AudioStack server
// over SRT, and keeps reconnecting until told to stop.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"audiostack-link/internal/config"
	"audiostack-link/internal/devices"
	"audiostack-link/internal/ffmpeg"
)

// version is set at build time: -ldflags "-X main.version=1.2.3".
var version = "dev"

const appName = "AudioStack Link"

type options struct {
	configPath  string
	listen      string // overrides the address in the config when set
	noAutoStart bool
	autoStarted bool // Windows started us at sign-in: stay quiet
}

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	command := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		command, args = args[0], args[1:]
	}

	var opts options
	fs := flag.NewFlagSet("audiostack-link", flag.ContinueOnError)
	defaultConfig := ""
	if dir := config.Dir(); dir != "" {
		defaultConfig = filepath.Join(dir, "config.json")
	}
	fs.StringVar(&opts.configPath, "config", defaultConfig, "path of the settings file")
	fs.StringVar(&opts.listen, "listen", "", "address of the settings page, loopback only (default "+config.DefaultListenAddr+")")
	fs.BoolVar(&opts.noAutoStart, "no-autostart", false, "do not start streaming at launch, whatever the settings say")
	fs.BoolVar(&opts.autoStarted, "autostarted", false, "started by Windows at sign-in: do not open the settings page")

	// Anything typed on a command line may print, and needs a console. A
	// double-clicked tray start has no arguments, and the start at sign-in has
	// only -autostarted: neither has a console, and neither needs one.
	if command != "" || (len(args) > 0 && !(len(args) == 1 && strings.TrimLeft(args[0], "-") == "autostarted")) {
		attachConsole()
	}
	fs.SetOutput(os.Stderr)
	fs.Usage = func() { usage(fs) }
	// Options may come before or after the thing a command works on:
	// "import file.json -config x" and "import -config x file.json" both work.
	var operands []string
	for rest := args; ; {
		if err := fs.Parse(rest); err != nil {
			if err == flag.ErrHelp {
				return 0
			}
			return 2
		}
		rest = fs.Args()
		if len(rest) == 0 {
			break
		}
		operands = append(operands, rest[0])
		rest = rest[1:]
	}
	// The command may also come after the options: "-config x import file.json".
	if command == "" && len(operands) > 0 && isCommand(operands[0]) {
		command, operands = operands[0], operands[1:]
	}
	if command != "import" && len(operands) > 0 {
		fmt.Fprintf(os.Stderr, "Unexpected argument %q.\n\n", operands[0])
		usage(fs)
		return 2
	}
	if opts.listen != "" && !config.IsLoopbackAddr(opts.listen) {
		fmt.Fprintln(os.Stderr, "-listen must be a loopback address such as 127.0.0.1:8765. The settings page has no login.")
		return 2
	}

	if opts.configPath == "" && needsConfig(command) {
		fmt.Fprintln(os.Stderr, "Cannot find a folder for the settings: this system names no config folder for this user (is HOME set?). Give one with -config <path>.")
		return 2
	}

	switch command {
	case "":
		return runDefault(opts)
	case "run":
		return runHeadless(opts)
	case "install":
		return installService(opts)
	case "uninstall":
		return uninstallService()
	case "import":
		return importCommand(opts, operands)
	case "devices":
		return devicesCommand()
	case "version":
		fmt.Println(appName, version)
		return 0
	case "help":
		usage(fs)
		return 0
	}
	fmt.Fprintf(os.Stderr, "Unknown command %q.\n\n", command)
	usage(fs)
	return 2
}

// needsConfig reports whether the command reads or writes the settings file.
func needsConfig(command string) bool {
	switch command {
	case "", "run", "install", "import":
		return true
	}
	return false
}

func isCommand(word string) bool {
	switch word {
	case "run", "install", "uninstall", "import", "devices", "version", "help":
		return true
	}
	return false
}

func usage(fs *flag.FlagSet) {
	w := os.Stderr
	fmt.Fprintf(w, "%s %s\n\n", appName, version)
	fmt.Fprintln(w, "Usage: audiostack-link [command] [options]")
	fmt.Fprintln(w)
	fmt.Fprintln(w, "Commands:")
	fmt.Fprintln(w, "  (none)       "+defaultCommandHelp)
	fmt.Fprintln(w, "  run          run without a tray icon, in the foreground")
	fmt.Fprintln(w, "  install      install and start the Windows service (run as administrator)")
	fmt.Fprintln(w, "  uninstall    stop and remove the Windows service (run as administrator)")
	fmt.Fprintln(w, "  import X     load server settings from a connection file or an srt:// address")
	fmt.Fprintln(w, "  devices      list the audio devices")
	fmt.Fprintln(w, "  version      print the version")
	fmt.Fprintln(w)
	fmt.Fprintln(w, "Options:")
	fs.PrintDefaults()
}

// importCommand loads a connection without the settings page, for scripted
// installs: audiostack-link import studio-a.json
func importCommand(opts options, args []string) int {
	if len(args) != 1 {
		fmt.Fprintln(os.Stderr, "Usage: audiostack-link import <connection file or srt:// address>")
		return 2
	}
	text := args[0]
	if !strings.HasPrefix(strings.ToLower(text), "srt://") {
		data, err := os.ReadFile(text)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Cannot read %s: %v\n", text, err)
			return 1
		}
		text = string(data)
	}
	conn, err := config.ParseImport(text)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Import failed:", err)
		return 1
	}
	cfg, _, err := config.Load(opts.configPath)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Warning:", err, "- starting from default settings.")
	}
	cfg.ApplyConnection(conn)
	cfg.Normalize()
	if err := config.Save(opts.configPath, cfg); err != nil {
		fmt.Fprintln(os.Stderr, "Cannot save the settings:", err)
		if errors.Is(err, os.ErrPermission) && runtime.GOOS == "windows" {
			fmt.Fprintln(os.Stderr, "With the service installed, only administrators can change the settings file. Run the terminal as administrator, or use the settings page.")
		}
		return 1
	}
	fmt.Printf("Imported %s into %s.\n", cfg.Target(), opts.configPath)
	fmt.Println("A running AudioStack Link reads this file when it starts. Restart it to use the new settings.")
	return 0
}

func devicesCommand() int {
	info := ffmpeg.Probe(context.Background())
	if info.Path == "" {
		fmt.Fprintln(os.Stderr, info.Problem)
		return 1
	}
	list, err := devices.List(context.Background(), info.Path)
	for _, d := range list {
		fmt.Printf("%-40s %s\n", d.Name, d.ID)
	}
	if err != nil && len(list) <= 1 {
		fmt.Fprintln(os.Stderr, "No audio devices were found.")
		return 1
	}
	return 0
}

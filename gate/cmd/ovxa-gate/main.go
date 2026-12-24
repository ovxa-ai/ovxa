// Command ovxa-gate puts a door in front of a web system.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"

	"github.com/ovxa-ai/ovxa/gate/internal/gate"
)

var version = "dev"

const usage = `OVXA Gate: a door that opens only for devices it knows.

  ovxa-gate run -site erp.example.com -to http://10.0.0.5:8080
        Protect one system. Starts by learning and blocks nobody until you lock it.

  ovxa-gate run -config gate.json
        Protect several systems, or use more options.

  ovxa-gate install -site erp.example.com -to http://10.0.0.5:8080
        The same, as a Linux service that starts with the computer.

  ovxa-gate try -to http://localhost:8080
        Try it on this computer only, at http://localhost:7080.

  ovxa-gate owner
        Print a one-time link that makes a browser an owner.

  ovxa-gate version

Run "ovxa-gate run -h" for all options.
`

const serviceData = "/var/lib/ovxa-gate"

func main() {
	log.SetFlags(log.LstdFlags)
	if err := run(os.Args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return
		}
		fmt.Fprintln(os.Stderr, "ovxa-gate:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		fmt.Print(usage)
		return nil
	}
	switch args[0] {
	case "run", "try":
		cfg, err := options(args[0], args[1:])
		if err != nil {
			return err
		}
		return serve(cfg)
	case "install":
		return install(args[1:])
	case "owner":
		return owner(args[1:])
	case "version":
		fmt.Println(version)
		return nil
	case "help", "-h", "--help":
		fmt.Print(usage)
		return nil
	}
	return fmt.Errorf("unknown command %q\n\n%s", args[0], usage)
}

type listFlag []string

func (l *listFlag) String() string     { return strings.Join(*l, ",") }
func (l *listFlag) Set(v string) error { *l = append(*l, v); return nil }

func options(cmd string, args []string) (gate.Config, error) {
	var cfg gate.Config
	var site gate.SiteConfig
	var file string
	var ports, proxies listFlag
	f := flag.NewFlagSet("ovxa-gate "+cmd, flag.ContinueOnError)
	f.StringVar(&site.Upstream, "to", "", "where the system really is, like http://10.0.0.5:8080")
	f.StringVar(&cfg.Data, "data", "ovxa-data", "folder for keys and the device list")
	f.BoolVar(&site.LegacyTLS, "legacy-tls", false, "the system uses https with an old TLS version or a self-signed certificate")
	f.BoolVar(&site.NoKeepalive, "no-keepalive", false, "don't add the renewal script to pages")
	if cmd == "try" {
		f.StringVar(&cfg.Listen, "listen", ":7080", "port for the system")
		f.StringVar(&cfg.Dashboard, "dashboard", ":7443", "port for the dashboard")
	} else {
		f.StringVar(&file, "config", "", "JSON file with all options, instead of the flags")
		f.StringVar(&site.Host, "site", "", "public name of the system, like erp.example.com")
		f.StringVar(&cfg.Listen, "listen", ":443", "address for visitors")
		f.StringVar(&cfg.Dashboard, "dashboard", ":8443", "address for the owners' dashboard")
		f.StringVar(&cfg.Cert, "cert", "", "certificate file (default: get one from Let's Encrypt)")
		f.StringVar(&cfg.Key, "key", "", "certificate key file")
		f.StringVar(&cfg.Notify, "notify", "", "Slack-compatible webhook for alerts")
		f.Var(&ports, "port", "also protect a TCP port, like :3389=10.0.0.5:3389 (repeatable)")
		f.Var(&proxies, "behind-proxy", "address of a proxy that ends TLS before the gate (repeatable)")
	}
	if err := f.Parse(args); err != nil {
		return cfg, err
	}
	if f.NArg() > 0 {
		return cfg, fmt.Errorf("don't understand %q", f.Arg(0))
	}
	if file != "" {
		raw, err := os.ReadFile(file)
		if err != nil {
			return cfg, err
		}
		var c gate.Config
		d := json.NewDecoder(strings.NewReader(string(raw)))
		d.DisallowUnknownFields() // a misspelled option must not be ignored
		if err := d.Decode(&c); err != nil {
			return cfg, fmt.Errorf("%s: %w", file, err)
		}
		if c.Data == "" {
			c.Data = cfg.Data
		}
		return c, nil
	}
	if cmd == "try" {
		cfg.Trial = true
		site.Host = "localhost" + cfg.Listen
	}
	if site.Host == "" || site.Upstream == "" {
		return cfg, errors.New("need the system's public name (-site) and where it really is (-to)")
	}
	for _, p := range ports {
		from, to, ok := strings.Cut(p, "=")
		if !ok {
			return cfg, fmt.Errorf("-port looks like :3389=10.0.0.5:3389, not %q", p)
		}
		site.Ports = append(site.Ports, gate.Port{Listen: from, To: to})
	}
	cfg.BehindProxy = proxies
	cfg.Sites = []gate.SiteConfig{site}
	return cfg, nil
}

func serve(cfg gate.Config) error {
	g, err := gate.New(cfg, log.Default())
	if err != nil {
		return err
	}
	for _, s := range cfg.Sites {
		log.Printf("the door to %s is up, in front of %s", s.Host, s.Upstream)
	}
	if g.Owner != "" {
		log.Printf("open this link once to run the door from your browser:\n\n    %s\n", g.Owner)
	} else {
		log.Printf("dashboard: %s", gate.DashboardURL(cfg))
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return g.Run(ctx)
}

func owner(args []string) error {
	f := flag.NewFlagSet("ovxa-gate owner", flag.ContinueOnError)
	def := "ovxa-data"
	if _, err := os.Stat(serviceData); err == nil {
		def = serviceData
	}
	data := f.String("data", def, "the gate's data folder")
	if err := f.Parse(args); err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(*data, "owners.json")); err != nil {
		return fmt.Errorf("no gate has run with the folder %s: %w", *data, err)
	}
	code, err := gate.NewOwnerCode(*data)
	if err != nil {
		return err
	}
	if err := matchOwner(*data); err != nil {
		return err
	}
	fmt.Printf("Open the dashboard and add this to the end of its address, once, in the next 24 hours:\n\n    /#%s\n\n", code)
	return nil
}

const unit = `[Unit]
Description=OVXA Gate
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/ovxa-gate run -config %d/config
LoadCredential=config:/etc/ovxa-gate.json
@CREDENTIALS@DynamicUser=yes
StateDirectory=ovxa-gate
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6
RestrictNamespaces=yes
MemoryDenyWriteExecute=yes
SystemCallFilter=@system-service
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
`

func install(args []string) error {
	if runtime.GOOS != "linux" {
		return errors.New("install works on Linux with systemd; elsewhere use \"ovxa-gate run\"")
	}
	cfg, err := options("run", args)
	if err != nil {
		return err
	}
	cfg.Data = serviceData
	if os.Geteuid() != 0 {
		return errors.New("installing a service needs root: run it with sudo")
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	if self != "/usr/local/bin/ovxa-gate" {
		bin, err := os.ReadFile(self)
		if err != nil {
			return err
		}
		if err := os.WriteFile("/usr/local/bin/ovxa-gate.new", bin, 0o755); err != nil {
			return err
		}
		if err := os.Rename("/usr/local/bin/ovxa-gate.new", "/usr/local/bin/ovxa-gate"); err != nil {
			return err
		}
	}
	// The service runs as a user of its own that can't read root's files, so
	// systemd hands it copies of the configuration and the certificate.
	extra := ""
	if cfg.Cert != "" {
		for name, file := range map[string]*string{"cert": &cfg.Cert, "key": &cfg.Key} {
			full, err := filepath.Abs(*file)
			if err != nil {
				return err
			}
			extra += "LoadCredential=" + name + ":" + full + "\n"
			*file = "/run/credentials/ovxa-gate.service/" + name
		}
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile("/etc/ovxa-gate.json", append(raw, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.WriteFile("/etc/systemd/system/ovxa-gate.service", []byte(strings.Replace(unit, "@CREDENTIALS@", extra, 1)), 0o644); err != nil {
		return err
	}
	for _, c := range [][]string{{"daemon-reload"}, {"enable", "ovxa-gate"}, {"restart", "ovxa-gate"}} {
		if out, err := exec.Command("systemctl", c...).CombinedOutput(); err != nil {
			return fmt.Errorf("systemctl %s: %w\n%s", c[0], err, out)
		}
	}
	fmt.Println("Installed and running. Your one-time owner link is in the log:\n\n    journalctl -u ovxa-gate -n 20")
	return nil
}

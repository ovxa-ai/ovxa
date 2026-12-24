package gate

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/crypto/acme/autocert"
)

type Config struct {
	Sites     []SiteConfig `json:"sites"`
	Data      string       `json:"data"`
	Listen    string       `json:"listen"`    // ":443"
	Dashboard string       `json:"dashboard"` // ":8443"
	// Certificates. With none of these set, Let's Encrypt is used.
	Cert string `json:"cert,omitempty"`
	Key  string `json:"key,omitempty"`
	// Trial serves plain http, for a try-out on this computer only.
	Trial bool `json:"trial,omitempty"`
	// BehindProxy lists proxies that end TLS in front of the gate. The gate then
	// serves plain http to them and believes their X-Forwarded-For.
	BehindProxy []string `json:"behindProxy,omitempty"`
	// Notify is a Slack-compatible webhook for requests and stopped copies.
	Notify string `json:"notify,omitempty"`
}

type Gate struct {
	cfg   Config
	sites map[string]*Site
	dash  *Dashboard
	log   *log.Logger
	Owner string // link for the first owner, when there is none yet
}

func New(cfg Config, lg *log.Logger) (*Gate, error) {
	if len(cfg.Sites) == 0 {
		return nil, errors.New("no site to protect")
	}
	if cfg.Data == "" {
		cfg.Data = "ovxa-data"
	}
	if cfg.Listen == "" {
		cfg.Listen = ":443"
	}
	if cfg.Dashboard == "" {
		cfg.Dashboard = ":8443"
	}
	var trusted []netip.Prefix
	for _, p := range cfg.BehindProxy {
		if a, err := netip.ParseAddr(p); err == nil {
			trusted = append(trusted, netip.PrefixFrom(a, a.BitLen()))
			continue
		}
		pre, err := netip.ParsePrefix(p)
		if err != nil {
			return nil, fmt.Errorf("%q is not an address or a range like 10.0.0.0/24", p)
		}
		trusted = append(trusted, pre)
	}
	if (cfg.Cert == "") != (cfg.Key == "") {
		return nil, errors.New("a certificate needs both a cert file and a key file")
	}
	if err := os.MkdirAll(cfg.Data, 0o700); err != nil {
		return nil, err
	}
	g := &Gate{cfg: cfg, sites: map[string]*Site{}, log: lg}
	var list []*Site
	for _, sc := range cfg.Sites {
		if sc.Host == "" {
			return nil, errors.New("a site needs a name")
		}
		if cfg.Trial && !isLoopbackName(sc.Host) {
			return nil, fmt.Errorf("trial mode only works for localhost, not %s", sc.Host)
		}
		s, err := newSite(sc, cfg.Data, trusted, lg)
		if err != nil {
			return nil, err
		}
		if cfg.Trial {
			s.scheme = "http"
		}
		if g.sites[s.cfg.Host] != nil {
			return nil, fmt.Errorf("%s appears twice", s.cfg.Host)
		}
		if cfg.Notify != "" {
			s.notify = notifier(cfg.Notify, lg)
		}
		g.sites[s.cfg.Host] = s
		list = append(list, s)
	}
	scheme := "https"
	if cfg.Trial {
		scheme = "http"
	}
	var err error
	if g.dash, err = newDashboard(cfg.Data, list, trusted, scheme, lg); err != nil {
		return nil, err
	}
	if len(g.dash.st.Owners) == 0 {
		code, err := NewOwnerCode(cfg.Data)
		if err != nil {
			return nil, err
		}
		g.Owner = DashboardURL(cfg) + "/#" + code
	}
	return g, nil
}

// DashboardURL is where owners go.
func DashboardURL(cfg Config) string {
	host := bareHost(cfg.Sites[0].Host)
	scheme := "https"
	if cfg.Trial {
		scheme = "http"
	}
	port := cfg.Dashboard
	if port == "" {
		port = ":8443"
	}
	_, p, _ := net.SplitHostPort(port)
	return scheme + "://" + host + ":" + p
}

func bareHost(h string) string {
	if a, _, err := net.SplitHostPort(h); err == nil {
		return a
	}
	return h
}

func isLoopbackName(h string) bool {
	h = bareHost(h)
	return h == "localhost" || strings.HasSuffix(h, ".localhost") || h == "127.0.0.1"
}

func (g *Gate) site(r *http.Request) *Site {
	host := strings.ToLower(r.Host)
	if s := g.sites[host]; s != nil {
		return s
	}
	return g.sites[bareHost(host)]
}

func (g *Gate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s := g.site(r)
	if s == nil || r.Method == http.MethodConnect || r.Method == http.MethodTrace {
		w.Header().Set("Connection", "close")
		w.WriteHeader(http.StatusNotFound)
		return
	}
	s.ServeHTTP(w, r)
}

func (g *Gate) dashboardHandler(w http.ResponseWriter, r *http.Request) {
	host := bareHost(strings.ToLower(r.Host))
	for h := range g.sites {
		if bareHost(h) == host {
			g.dash.ServeHTTP(w, r)
			return
		}
	}
	w.WriteHeader(http.StatusNotFound)
}

// Run serves until ctx ends.
func (g *Gate) Run(ctx context.Context) error {
	plain := g.cfg.Trial || len(g.cfg.BehindProxy) > 0
	var tc *tls.Config
	var challenge http.Handler
	switch {
	case plain:
	case g.cfg.Cert != "":
		if _, err := tls.LoadX509KeyPair(g.cfg.Cert, g.cfg.Key); err != nil {
			return err
		}
		tc = &tls.Config{GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			c, err := tls.LoadX509KeyPair(g.cfg.Cert, g.cfg.Key) // picks up renewed files
			return &c, err
		}}
	default:
		var hosts []string
		for h := range g.sites {
			hosts = append(hosts, bareHost(h))
		}
		m := &autocert.Manager{Prompt: autocert.AcceptTOS, HostPolicy: autocert.HostWhitelist(hosts...), Cache: autocert.DirCache(filepath.Join(g.cfg.Data, "certs"))}
		tc = m.TLSConfig()
		challenge = m.HTTPHandler(nil)
	}
	if tc != nil {
		tc.MinVersion = tls.VersionTLS12
	}
	listen := func(addr string) (net.Listener, error) {
		if g.cfg.Trial && strings.HasPrefix(addr, ":") {
			addr = "127.0.0.1" + addr
		}
		return net.Listen("tcp", addr)
	}
	quiet := log.New(io.Discard, "", 0) // strangers' broken handshakes are not worth logging
	server := func(h http.Handler) *http.Server {
		return &http.Server{Handler: h, TLSConfig: tc, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute, MaxHeaderBytes: 64 << 10, ErrorLog: quiet}
	}
	ln, err := listen(g.cfg.Listen)
	if err != nil {
		return err
	}
	dl, err := listen(g.cfg.Dashboard)
	if err != nil {
		ln.Close()
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	for _, s := range g.sites {
		for _, p := range s.cfg.Ports {
			if err := s.servePort(ctx, p); err != nil {
				return err
			}
		}
	}
	web, dash := server(g), server(http.HandlerFunc(g.dashboardHandler))
	errs := make(chan error, 2)
	run := func(s *http.Server, l net.Listener) {
		if tc != nil {
			errs <- s.ServeTLS(l, "", "")
			return
		}
		errs <- s.Serve(l)
	}
	go run(web, ln)
	go run(dash, dl)
	if challenge != nil {
		if l80, err := net.Listen("tcp", ":80"); err == nil { // sends http visitors to https
			go server(challenge).Serve(l80)
			context.AfterFunc(ctx, func() { l80.Close() })
		}
	}
	tick := time.NewTicker(3 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
			for _, s := range g.sites {
				s.housekeep()
			}
		case err := <-errs:
			g.stop(web, dash)
			return err
		case <-ctx.Done():
			g.stop(web, dash)
			return nil
		}
	}
}

func (g *Gate) stop(servers ...*http.Server) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, s := range servers {
		s.Shutdown(ctx)
	}
	for _, s := range g.sites {
		s.save()
	}
}

func notifier(hook string, lg *log.Logger) func(string, string) {
	c := &http.Client{Timeout: 10 * time.Second}
	slots := make(chan struct{}, 4)
	return func(site, text string) {
		select {
		case slots <- struct{}{}:
		default:
			return // a flood of alerts must not slow the door down
		}
		go func() {
			defer func() { <-slots }()
			raw, _ := json.Marshal(map[string]string{"text": "OVXA Gate, " + site + ": " + text})
			res, err := c.Post(hook, "application/json", bytes.NewReader(raw))
			if err != nil {
				lg.Print("could not send a notification")
				return
			}
			res.Body.Close()
		}()
	}
}

// Package gate puts a door in front of a web system. The door opens only for
// browsers that hold a key it knows. Everyone else never reaches the system,
// so a hole in the system is not something they can use.
package gate

import (
	"bytes"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	base = "/.ovxa/"

	cookieTicket  = "__Host-ovxa"
	cookieSealed  = "__Host-ovxa-hw"
	cookiePending = "__Host-ovxa-new"
	cookieChecked = "__Host-ovxa-seen"

	ticketFresh  = 15 * time.Minute // after this a page load proves the key again
	ticketGrace  = 12 * time.Hour   // background requests may continue on the same network
	ticketCookie = 400 * 24 * time.Hour
	sealedLife   = 10 * time.Minute
	pendingLife  = 15 * time.Minute
	inviteLife   = 24 * time.Hour
	requestLife  = 24 * time.Hour
	moveWait     = 45 * time.Second
	unlockLife   = 12 * time.Hour // how long a TCP port stays open for an address after a proof

	maxDevices  = 20000
	maxVisitors = 5000
	maxMachines = 500
	maxRequests = 50
	maxEvents   = 500
)

// SiteConfig describes one protected system.
type SiteConfig struct {
	Host      string `json:"site"` // public name, as typed in the browser
	Upstream  string `json:"to"`   // where the system really is
	LegacyTLS bool   `json:"legacyTLS,omitempty"`
	Ports     []Port `json:"ports,omitempty"`
	// NoKeepalive stops the gate from adding its small renewal script to pages.
	NoKeepalive bool `json:"noKeepalive,omitempty"`
}

// Site is the door in front of one system.
type Site struct {
	cfg      SiteConfig
	scheme   string // as the browser sees it: https, or http for a local trial
	trusted  []netip.Prefix
	path     string
	now      func() time.Time
	log      *log.Logger
	proxy    *httputil.ReverseProxy
	upstream *url.URL
	client   *http.Client // for the learning comparison
	limits   limiter
	nonces   nonces
	notify   func(site, text string)

	mu       sync.RWMutex
	st       siteState
	dirty    bool
	by       string // owner whose command is running, for the event list
	live     map[string]*liveDevice
	unlocked map[netip.Addr]unlock
	moved    map[string]move // tickets that showed up on another network and haven't proved the key
	strangeC context.Context // ends when the door is locked
	strangeX context.CancelFunc
}

type liveDevice struct {
	ctx    context.Context
	cancel context.CancelFunc
}

type move struct {
	device string
	ip     netip.Addr
	at     time.Time
	what   string
}

type unlock struct {
	device string
	at     time.Time
}

func newSite(cfg SiteConfig, dir string, trusted []netip.Prefix, lg *log.Logger) (*Site, error) {
	cfg.Host = strings.ToLower(cfg.Host)
	u, err := url.Parse(cfg.Upstream)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, fmt.Errorf("%q is not an address like http://10.0.0.5:8080", cfg.Upstream)
	}
	folder := filepath.Join(dir, strings.NewReplacer(":", "_", "/", "_", "\\", "_", "..", "_").Replace(cfg.Host))
	if err := os.MkdirAll(folder, 0o700); err != nil {
		return nil, err
	}
	s := &Site{
		cfg: cfg, scheme: "https", trusted: trusted, path: filepath.Join(folder, "state.json"),
		now: time.Now, log: lg, upstream: u,
		live: map[string]*liveDevice{}, unlocked: map[netip.Addr]unlock{}, moved: map[string]move{},
		notify: func(string, string) {},
	}
	s.strangeC, s.strangeX = context.WithCancel(context.Background())
	if err := loadJSON(s.path, &s.st); err != nil {
		return nil, err
	}
	st := &s.st
	if len(st.Secret) == 0 {
		st.Secret, st.Mode, st.Since = newSecret(), Learning, s.now()
	}
	if len(st.Secret) < 32 || (st.Mode != Learning && st.Mode != Locked) {
		return nil, fmt.Errorf("%s is damaged", s.path)
	}
	if st.Devices == nil {
		st.Devices = map[string]*Device{}
	}
	if st.Invites == nil {
		st.Invites = map[string]Invite{}
	}
	if st.Requests == nil {
		st.Requests = map[string]*JoinRequest{}
	}
	if st.Machines == nil {
		st.Machines = map[string]*Machine{}
	}
	if st.Visitors == nil {
		st.Visitors = map[string]*Visitor{}
	}

	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	tr.MaxIdleConnsPerHost = 64
	tr.ResponseHeaderTimeout = 5 * time.Minute
	if cfg.LegacyTLS {
		// Old systems on the inside network: old TLS versions, self-signed
		// certificates. Chosen by the operator, for this hop only.
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS10}
		for _, c := range append(tls.CipherSuites(), tls.InsecureCipherSuites()...) {
			tr.TLSClientConfig.CipherSuites = append(tr.TLSClientConfig.CipherSuites, c.ID)
		}
	}
	s.client = &http.Client{Transport: tr, Timeout: 5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	s.proxy = &httputil.ReverseProxy{
		Transport: tr,
		Rewrite:   s.rewrite,
		ErrorLog:  log.New(io.Discard, "", 0),
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if r.Context().Err() == nil {
				s.log.Printf("%s: the system behind the gate did not answer: %v", cfg.Host, err)
			}
			w.WriteHeader(http.StatusBadGateway)
			io.WriteString(w, "The system behind this door is not answering.\n")
		},
		ModifyResponse: s.modify,
		FlushInterval:  -1, // live pages and streams must not wait for a buffer to fill
	}
	return s, s.save()
}

func (s *Site) sign() signer { return signer{s.st.Secret} }

// save writes state to disk. Call it without holding mu.
func (s *Site) save() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saveLocked()
}

func (s *Site) saveLocked() error {
	if err := saveJSON(s.path, &s.st); err != nil {
		s.log.Printf("%s: could not save: %v", s.cfg.Host, err)
		return err
	}
	s.dirty = false
	return nil
}

// housekeep drops what expired and saves counters. Runs every few seconds.
func (s *Site) housekeep() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for k, v := range s.st.Invites {
		if now.After(v.Expires) {
			delete(s.st.Invites, k)
			s.dirty = true
		}
	}
	for k, v := range s.st.Requests {
		if now.Sub(v.At) > requestLife {
			delete(s.st.Requests, k)
			s.dirty = true
		}
	}
	for ip, u := range s.unlocked {
		if now.Sub(u.at) > unlockLife {
			delete(s.unlocked, ip)
		}
	}
	for k, m := range s.moved {
		if now.Sub(m.at) < moveWait {
			continue
		}
		delete(s.moved, k)
		if d := s.st.Devices[m.device]; d != nil {
			// A person who changed networks proves the key within a second.
			// Whoever didn't is probably holding a copy of the cookie.
			s.event("copied-ticket", d.Label, m.ip.String()+" "+m.what)
			s.notify(s.cfg.Host, "A copy of "+d.Label+"'s session was tried from "+m.ip.String()+" and stopped.")
		}
	}
	if s.dirty {
		s.saveLocked()
	}
}

func (s *Site) event(what, who, more string) {
	s.st.Events = append(s.st.Events, Event{At: s.now(), What: what, Who: who, More: more, By: s.by})
	if n := len(s.st.Events); n > maxEvents {
		s.st.Events = append([]Event(nil), s.st.Events[n-maxEvents:]...)
	}
	s.dirty = true
}

type ctxKey int

const infoKey ctxKey = 0

type reqInfo struct {
	ip      netip.Addr
	device  string // empty for strangers
	observe *observation
	inject  bool
}

func (s *Site) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r, s.trusted)
	if strings.HasPrefix(r.URL.Path, base) || r.URL.Path == strings.TrimSuffix(base, "/") {
		s.serveOwn(w, r, ip)
		return
	}
	info := &reqInfo{ip: ip}
	verdict, dev := s.check(r, ip)
	if verdict == passOK {
		info.device = dev
		info.inject = !s.cfg.NoKeepalive && isNavigation(r)
		s.offerSeal(w, r, dev)
		s.forward(w, r, info, s.deviceContext(dev))
		return
	}
	s.mu.RLock()
	mode, strange := s.st.Mode, s.strangeC
	window := s.windowFor(r, ip)
	s.mu.RUnlock()

	if window {
		s.forward(w, r, info, nil)
		return
	}
	if mode == Learning {
		if verdict == passProve && isNavigation(r) {
			s.door(w) // a known browser: renew quietly, exactly as after locking
			return
		}
		s.learn(w, r, info, strange)
		return
	}
	if verdict == passNo {
		s.recordStranger(r, ip)
	}
	if showsPage(r) {
		s.door(w)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusForbidden)
	io.WriteString(w, `{"error":"closed"}`)
}

type verdict int

const (
	passNo    verdict = iota // not known
	passProve                // carries our ticket, has to prove the key again
	passOK
)

// check decides from the ticket cookie whether this request comes from a known
// device. The ticket alone is worth little to a thief: away from the network
// it was issued on, it is not accepted until the key signs again.
func (s *Site) check(r *http.Request, ip netip.Addr) (verdict, string) {
	c, err := r.Cookie(cookieTicket)
	if err != nil {
		return passNo, ""
	}
	now := s.now()
	t, err := s.sign().open(kindTicket, c.Value, now, ticketCookie)
	if err != nil {
		return passNo, ""
	}
	s.mu.RLock()
	d := s.st.Devices[t.Device]
	ok := d != nil && !d.Revoked && d.Epoch == t.Epoch
	s.mu.RUnlock()
	if !ok {
		return passNo, ""
	}
	if !hasNet(t.Net, network(ip)) {
		s.mu.Lock()
		if k := t.Device + ip.String(); s.moved[k].device == "" && len(s.moved) < 1000 {
			s.moved[k] = move{t.Device, ip, now, clean(r.Method+" "+r.URL.EscapedPath(), 120)}
		}
		s.mu.Unlock()
		return passProve, t.Device
	}
	age := t.age(now)
	// Following a link inside the system doesn't stop to prove the key: if that
	// link is a download, the person would be left looking at the door.
	inside := !isNavigation(r) || r.Header.Get("Sec-Fetch-Site") == "same-origin"
	if age <= ticketFresh || age <= ticketGrace && inside {
		return passOK, t.Device
	}
	return passProve, t.Device
}

// hasNet looks for one network in the short list a ticket carries. The list has
// at most two: browsers hop between IPv4 and IPv6 on the same connection.
func hasNet(list, one string) bool {
	for _, n := range strings.Split(list, ",") {
		if n == one {
			return true
		}
	}
	return false
}

func (s *Site) windowFor(r *http.Request, ip netip.Addr) bool {
	for _, win := range s.st.Windows {
		if !plainPath(r) || !underPath(r.URL.Path, win.Path) {
			continue
		}
		if win.From == "" {
			return true
		}
		if p, err := netip.ParsePrefix(win.From); err == nil && p.Contains(ip) {
			return true
		}
	}
	return false
}

func (s *Site) deviceContext(id string) context.Context {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.deviceContextLocked(id)
}

func (s *Site) deviceContextLocked(id string) context.Context {
	l := s.live[id]
	if l == nil {
		ctx, cancel := context.WithCancel(context.Background())
		l = &liveDevice{ctx, cancel}
		if d := s.st.Devices[id]; d == nil || d.Revoked {
			cancel() // revoked between the check and now
		}
		s.live[id] = l
	}
	return l.ctx
}

// forward sends the request to the real system. When until ends (the device was
// removed, or the door was locked) the connection is cut, websockets included.
func (s *Site) forward(w http.ResponseWriter, r *http.Request, info *reqInfo, until context.Context) {
	ctx, cancel := context.WithCancel(context.WithValue(r.Context(), infoKey, info))
	defer cancel()
	if until != nil {
		stop := context.AfterFunc(until, cancel)
		defer stop()
	}
	s.proxy.ServeHTTP(w, r.WithContext(ctx))
}

func ownCookie(name string) bool { return strings.HasPrefix(name, "__Host-ovxa") }

func (s *Site) rewrite(p *httputil.ProxyRequest) {
	info, _ := p.In.Context().Value(infoKey).(*reqInfo)
	p.Out.URL.Scheme, p.Out.URL.Host = s.upstream.Scheme, s.upstream.Host
	if strings.TrimSuffix(s.upstream.Path, "/") != "" {
		p.SetURL(s.upstream)
	}
	p.Out.Host = p.In.Host
	// ReverseProxy already removed X-Forwarded-* that the visitor sent.
	for _, h := range []string{"X-Real-Ip", "True-Client-Ip", "Cf-Connecting-Ip", "Client-Ip", "X-Client-Ip", "X-Original-Url", "X-Rewrite-Url", "X-Forwarded-Port", "X-Forwarded-Server", "X-Forwarded-Scheme", "Secure-Session-Response", "Sec-Secure-Session-Id"} {
		p.Out.Header.Del(h)
	}
	if info != nil && info.ip.IsValid() {
		p.Out.Header.Set("X-Forwarded-For", info.ip.String())
	}
	p.Out.Header.Set("X-Forwarded-Proto", s.scheme)
	p.Out.Header.Set("X-Forwarded-Host", p.In.Host)
	stripCookies(p.Out.Header)
	if info != nil && (info.inject || info.observe != nil) {
		p.Out.Header.Set("Accept-Encoding", "identity") // the gate has to read the page
	}
}

func stripCookies(h http.Header) {
	var keep []string
	for _, line := range h.Values("Cookie") {
		for _, part := range strings.Split(line, ";") {
			part = strings.TrimSpace(part)
			if name, _, _ := strings.Cut(part, "="); part != "" && !ownCookie(name) {
				keep = append(keep, part)
			}
		}
	}
	h.Del("Cookie")
	if len(keep) > 0 {
		h.Set("Cookie", strings.Join(keep, "; "))
	}
}

func (s *Site) modify(res *http.Response) error {
	// The system behind the gate must not be able to set or clear gate cookies.
	if set := res.Header.Values("Set-Cookie"); len(set) > 0 {
		var keep []string
		for _, c := range set {
			if name, _, _ := strings.Cut(c, "="); !ownCookie(strings.TrimSpace(name)) {
				keep = append(keep, c)
			}
		}
		res.Header["Set-Cookie"] = keep
	}
	for _, h := range []string{"Secure-Session-Registration", "Secure-Session-Challenge"} {
		res.Header.Del(h)
	}
	info, _ := res.Request.Context().Value(infoKey).(*reqInfo)
	if info == nil {
		return nil
	}
	if info.observe != nil {
		s.observed(res, info)
	}
	if info.inject {
		return injectKeepalive(res)
	}
	return nil
}

const keepTag = `<script src="/.ovxa/keep.js" defer></script>`

// injectKeepalive adds the renewal script right after <head>. If the page is
// compressed, unusual, or its security policy forbids scripts from its own
// address, the page goes through untouched.
func injectKeepalive(res *http.Response) error {
	if res.StatusCode != http.StatusOK || res.Body == nil ||
		!strings.HasPrefix(res.Header.Get("Content-Type"), "text/html") ||
		res.Header.Get("Content-Encoding") != "" || res.Header.Get("Content-Range") != "" {
		return nil
	}
	for _, csp := range res.Header.Values("Content-Security-Policy") {
		if !strings.Contains(csp, "'self'") || strings.Contains(csp, "strict-dynamic") {
			return nil
		}
	}
	start := make([]byte, 16<<10)
	n, err := io.ReadFull(res.Body, start)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return err
	}
	start = start[:n]
	if i := bytes.Index(bytes.ToLower(start), []byte("<head")); i >= 0 {
		if j := bytes.IndexByte(start[i:], '>'); j >= 0 && (start[i+5] == '>' || start[i+5] == ' ') {
			at := i + j + 1
			start = append(append(append([]byte(nil), start[:at]...), keepTag...), start[at:]...)
			if l, err := strconv.Atoi(res.Header.Get("Content-Length")); err == nil {
				res.Header.Set("Content-Length", strconv.Itoa(l+len(keepTag)))
				res.ContentLength = int64(l + len(keepTag))
			}
			res.Header.Del("Etag")
			res.Header.Del("Content-Md5")
		}
	}
	res.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(start), res.Body), res.Body}
	return nil
}

// recordStranger counts a visitor that isn't a known device.
func (s *Site) recordStranger(r *http.Request, ip netip.Addr) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dirty = true
	if s.st.Mode == Locked {
		s.st.Blocked++
	}
	key, now := ip.String(), s.now()
	v := s.st.Visitors[key]
	if v == nil {
		if len(s.st.Visitors) >= maxVisitors {
			var oldest string
			for k, x := range s.st.Visitors {
				if oldest == "" || x.Last.Before(s.st.Visitors[oldest].Last) {
					oldest = k
				}
			}
			delete(s.st.Visitors, oldest)
		}
		v = &Visitor{IP: key, First: now}
		s.st.Visitors[key] = v
	}
	v.Last = now
	v.Count++
	sign := attackSign(r)
	if sign != "" {
		v.Attack = sign
	}
	p := clean(r.Method+" "+r.URL.EscapedPath(), 120)
	for _, x := range v.Paths {
		if x == p {
			return
		}
	}
	if len(v.Paths) < 5 {
		v.Paths = append(v.Paths, p)
	} else if sign != "" {
		v.Paths[4] = p
	}
}

package gate

import (
	"context"
	"embed"
	"encoding/json"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

//go:embed web
var webFiles embed.FS

const pageCSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"

func webFile(w http.ResponseWriter, name string) {
	raw, err := webFiles.ReadFile("web/" + name)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	h := w.Header()
	switch {
	case strings.HasSuffix(name, ".js"):
		h.Set("Content-Type", "text/javascript; charset=utf-8")
	case strings.HasSuffix(name, ".css"):
		h.Set("Content-Type", "text/css; charset=utf-8")
	default:
		h.Set("Content-Type", "text/html; charset=utf-8")
	}
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-cache")
	w.Write(raw)
}

// door is the only thing a stranger can load. It is the same page for
// everyone and says nothing about what is behind it.
func (s *Site) door(w http.ResponseWriter) {
	raw, _ := webFiles.ReadFile("web/door.html")
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", pageCSP)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusForbidden)
	w.Write(raw)
}

func reply(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func refuse(w http.ResponseWriter, code int, why string) {
	reply(w, code, map[string]string{"error": why})
}

func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
	if err != nil || json.Unmarshal(raw, v) != nil {
		refuse(w, http.StatusBadRequest, "bad-request")
		return false
	}
	return true
}

// serveOwn handles /.ovxa/, the gate's own small surface. Everything a
// stranger can reach is in this function.
func (s *Site) serveOwn(w http.ResponseWriter, r *http.Request, ip netip.Addr) {
	name := strings.TrimPrefix(r.URL.Path, base)
	if r.Method == http.MethodGet {
		switch name {
		case "door.js", "door.css", "keep.js", "key.js":
			webFile(w, name)
		case "join":
			s.door(w)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" {
		refuse(w, http.StatusForbidden, "cross-site")
		return
	}
	limit := map[string]int{"nonce": 1200, "prove": 1200, "seal": 600, "seal/refresh": 1200, "enroll": 300, "join": 20, "request": 6, "skip": 600}[name]
	if limit == 0 {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if !s.limits.allow(name, ip, limit, s.now()) {
		refuse(w, http.StatusTooManyRequests, "slow-down")
		return
	}
	switch name {
	case "nonce":
		reply(w, http.StatusOK, map[string]string{"nonce": s.newNonce()})
	case "prove":
		s.prove(w, r, ip)
	case "enroll":
		s.enroll(w, r, ip)
	case "join":
		s.join(w, r, ip)
	case "request":
		s.request(w, r, ip)
	case "skip":
		s.skip(w)
	case "seal":
		s.seal(w, r, ip)
	case "seal/refresh":
		s.sealRefresh(w, r)
	}
}

func (s *Site) newNonce() string {
	return s.sign().make(kindNonce, claims{Rand: randomID(12), Issued: s.now().Unix()})
}

type proofBody struct {
	ID    string `json:"id"`
	Key   string `json:"key"`
	Nonce string `json:"nonce"`
	Sig   string `json:"sig"`
	Code  string `json:"code"`
	Name  string `json:"name"`
	Page  string `json:"page"`
}

// proven checks the signature and uses up the challenge.
func (s *Site) proven(purpose, key, id, detail string, b proofBody, host string) bool {
	now := s.now()
	if _, err := s.sign().open(kindNonce, b.Nonce, now, nonceLife); err != nil {
		return false
	}
	pub, err := parseKey(key)
	if err != nil || !verifySig(pub, proofMessage(purpose, host, id, b.Nonce, detail), b.Sig) {
		return false
	}
	return s.nonces.spend(b.Nonce, now)
}

func (s *Site) prove(w http.ResponseWriter, r *http.Request, ip netip.Addr) {
	var b proofBody
	if !readJSON(w, r, &b) {
		return
	}
	s.mu.RLock()
	d := s.st.Devices[b.ID]
	var key, sealed string
	knownNet, waiting := false, s.st.Requests[b.ID] != nil
	if d != nil && !d.Revoked {
		key, sealed = d.Key, d.Sealed
		at, ok := d.Nets[network(ip)]
		knownNet = ok && s.now().Sub(at) < 30*24*time.Hour
	}
	s.mu.RUnlock()
	if waiting {
		refuse(w, http.StatusForbidden, "waiting")
		return
	}
	if key == "" || !s.proven("prove", key, b.ID, "", b, r.Host) {
		refuse(w, http.StatusForbidden, "unknown")
		return
	}
	if sealed != "" && !knownNet && !s.sealedNow(r, b.ID) {
		// The browser's key is right but the hardware key is missing, on a
		// network this device never used: a copied browser profile.
		s.mu.Lock()
		s.event("copied-profile", d.Label, ip.String())
		s.mu.Unlock()
		s.notify(s.cfg.Host, "A copy of "+d.Label+"'s browser was tried from "+ip.String()+" and stopped.")
		refuse(w, http.StatusForbidden, "sealed")
		return
	}
	s.admit(w, r, ip, b.ID)
	reply(w, http.StatusOK, map[string]bool{"ok": true})
}

// admit records that a device proved itself here and gives it a ticket.
func (s *Site) admit(w http.ResponseWriter, r *http.Request, ip netip.Addr, id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d := s.st.Devices[id]
	if d == nil || d.Revoked {
		return
	}
	now, here := s.now(), network(ip)
	if d.Nets == nil {
		d.Nets = map[string]time.Time{}
	}
	if _, known := d.Nets[here]; !known {
		if len(d.Nets) > 0 {
			s.event("new-network", d.Label, ip.String())
		}
		for len(d.Nets) >= 16 {
			oldest := ""
			for n, t := range d.Nets {
				if oldest == "" || t.Before(d.Nets[oldest]) {
					oldest = n
				}
			}
			delete(d.Nets, oldest)
		}
	}
	d.Nets[here], d.LastSeen, d.LastIP = now, now, ip.String()
	s.unlocked[ip] = unlock{id, now}
	delete(s.moved, id+ip.String())
	delete(s.st.Visitors, ip.String())
	s.dirty = true

	nets := here
	if c, err := r.Cookie(cookieTicket); err == nil {
		if t, err := s.sign().open(kindTicket, c.Value, now, ticketGrace); err == nil && t.Device == id {
			last, _, _ := strings.Cut(t.Net, ",")
			if (strings.Contains(last, ":")) != (strings.Contains(here, ":")) {
				nets += "," + last
			}
		}
	}
	s.cookie(w, cookieTicket, s.sign().make(kindTicket, claims{Device: id, Epoch: d.Epoch, Net: nets, Issued: now.Unix()}), ticketCookie)
}

func (s *Site) cookie(w http.ResponseWriter, name, value string, life time.Duration) {
	age := int(life.Seconds())
	if age == 0 {
		age = -1
	}
	// SameSite=None lets a company login page (SAML) post back to the system.
	// The ticket only opens the door; the system still has its own login.
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: "/", MaxAge: age, Secure: true, HttpOnly: true, SameSite: http.SameSiteNoneMode})
}

func (s *Site) addDevice(d *Device) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.addDeviceLocked(d)
}

func (s *Site) addDeviceLocked(d *Device) bool {
	if len(s.st.Devices) >= maxDevices {
		return false
	}
	d.Created, d.LastSeen, d.Epoch = s.now(), s.now(), 1
	if d.Label == "" {
		d.Label = "?"
	}
	s.st.Devices[d.ID] = d
	s.st.NewestAt = d.Created
	s.event("device-added", d.Label, d.Browser+" ("+d.How+")")
	if s.saveLocked() != nil {
		delete(s.st.Devices, d.ID) // never let someone in who would be forgotten on restart
		return false
	}
	return true
}

// enroll gives a key to a browser that signed in to the system while learning.
func (s *Site) enroll(w http.ResponseWriter, r *http.Request, ip netip.Addr) {
	var b proofBody
	if !readJSON(w, r, &b) {
		return
	}
	s.mu.RLock()
	learning := s.st.Mode == Learning
	s.mu.RUnlock()
	c, err := r.Cookie(cookiePending)
	if !learning || err != nil {
		refuse(w, http.StatusForbidden, "not-now")
		return
	}
	p, err := s.sign().open(kindPending, c.Value, s.now(), pendingLife)
	if err != nil || !s.proven("enroll", b.Key, "", "", b, r.Host) {
		refuse(w, http.StatusForbidden, "unknown")
		return
	}
	how := p.How
	page, err := url.Parse(b.Page)
	if err == nil && strings.HasPrefix(b.Page, "/") && !strings.HasPrefix(b.Page, "//") {
		q := r.Clone(r.Context())
		q.Method, q.URL = http.MethodGet, page
		q.Header.Set("Accept", "text/html")
		switch s.compare(q, ip) {
		case notSignedIn:
			s.cookie(w, cookiePending, "", 0)
			refuse(w, http.StatusForbidden, "not-signed-in")
			return
		case signedIn:
			how += "-confirmed"
		}
	}
	d := &Device{ID: randomID(16), Label: p.Label, Browser: browserName(r.UserAgent()), Key: b.Key, How: how}
	if !s.addDevice(d) {
		refuse(w, http.StatusInsufficientStorage, "full")
		return
	}
	s.cookie(w, cookiePending, "", 0)
	s.admit(w, r, ip, d.ID)
	reply(w, http.StatusOK, map[string]string{"id": d.ID})
}

// skip lets a browser that couldn't keep a key carry on while learning. The
// gate must never stand in anyone's way before it is locked.
func (s *Site) skip(w http.ResponseWriter) {
	s.mu.RLock()
	learning := s.st.Mode == Learning
	s.mu.RUnlock()
	if !learning {
		refuse(w, http.StatusForbidden, "locked")
		return
	}
	s.cookie(w, cookiePending, "", 0)
	s.cookie(w, cookieTicket, "", 0)
	s.cookie(w, cookieChecked, s.sign().make(kindChecked, claims{Issued: s.now().Unix()}), ticketGrace/12)
	reply(w, http.StatusOK, map[string]bool{"ok": true})
}

// join uses a one-time code from an owner.
func (s *Site) join(w http.ResponseWriter, r *http.Request, ip netip.Addr) {
	var b proofBody
	if !readJSON(w, r, &b) {
		return
	}
	if !s.proven("join", b.Key, "", b.Code, b, r.Host) {
		refuse(w, http.StatusForbidden, "unknown")
		return
	}
	h := hashCode(b.Code)
	s.mu.Lock()
	inv, ok := s.st.Invites[h]
	ok = ok && s.now().Before(inv.Expires)
	d := &Device{ID: randomID(16), Label: inv.Label, Browser: browserName(r.UserAgent()), Key: b.Key, How: "invite"}
	if ok {
		delete(s.st.Invites, h)
		ok = s.addDeviceLocked(d)
	}
	s.mu.Unlock()
	if !ok {
		refuse(w, http.StatusForbidden, "bad-code")
		return
	}
	s.admit(w, r, ip, d.ID)
	reply(w, http.StatusOK, map[string]string{"id": d.ID})
}

// request lets a stranger ask an owner to open. Nothing opens until an owner
// agrees, and both see the same number so they know it is the same request.
func (s *Site) request(w http.ResponseWriter, r *http.Request, ip netip.Addr) {
	var b proofBody
	if !readJSON(w, r, &b) {
		return
	}
	name := clean(b.Name, 60)
	if name == "" || !s.proven("request", b.Key, "", b.Name, b, r.Host) {
		refuse(w, http.StatusForbidden, "unknown")
		return
	}
	q := &JoinRequest{ID: randomID(16), Name: name, Browser: browserName(r.UserAgent()), Key: b.Key, IP: ip.String(), At: s.now()}
	q.Match = strings.ReplaceAll(newCode(), "-", "")[:4]
	s.mu.Lock()
	full := len(s.st.Requests) >= maxRequests
	if !full {
		s.st.Requests[q.ID] = q
		s.dirty = true
	}
	s.mu.Unlock()
	if full {
		refuse(w, http.StatusTooManyRequests, "slow-down")
		return
	}
	s.notify(s.cfg.Host, name+" is asking to get in from "+q.IP+". Match code: "+q.Match)
	reply(w, http.StatusOK, map[string]string{"id": q.ID, "match": q.Match})
}

// Sealing: browsers with a security chip (Chrome and Edge on Windows and Mac)
// can add a second key that can't be copied off the device. This is the W3C
// "Device Bound Session Credentials" protocol. Other browsers ignore the offer.

func (s *Site) offerSeal(w http.ResponseWriter, r *http.Request, id string) {
	if !isNavigation(r) || s.sealedNow(r, id) {
		return
	}
	w.Header().Set("Secure-Session-Registration", `(ES256);path="/.ovxa/seal";challenge="`+s.newNonce()+`"`)
}

func (s *Site) sealedNow(r *http.Request, id string) bool {
	c, err := r.Cookie(cookieSealed)
	if err != nil {
		return false
	}
	t, err := s.sign().open(kindSealed, c.Value, s.now(), sealedLife)
	return err == nil && t.Device == id
}

func (s *Site) challenge(tok string) bool {
	_, err := s.sign().open(kindNonce, tok, s.now(), nonceLife)
	return err == nil && s.nonces.spend(tok, s.now())
}

func (s *Site) seal(w http.ResponseWriter, r *http.Request, ip netip.Addr) {
	v, id := s.check(r, ip)
	if v != passOK {
		refuse(w, http.StatusForbidden, "unknown")
		return
	}
	p, err := parseDBSC(r.Header.Get("Secure-Session-Response"))
	if err != nil || p.Key == "" || !p.verify(p.Key) || !s.challenge(p.Challenge) {
		refuse(w, http.StatusForbidden, "unknown")
		return
	}
	s.mu.Lock()
	d := s.st.Devices[id]
	ok := d != nil && !d.Revoked
	if ok {
		s.event("sealed", d.Label, d.Browser)
		d.Sealed = p.Key
		ok = s.saveLocked() == nil
	}
	s.mu.Unlock()
	if !ok {
		refuse(w, http.StatusForbidden, "unknown")
		return
	}
	s.sealReply(w, r, id)
}

func (s *Site) sealReply(w http.ResponseWriter, r *http.Request, id string) {
	s.cookie(w, cookieSealed, s.sign().make(kindSealed, claims{Device: id, Issued: s.now().Unix()}), sealedLife)
	reply(w, http.StatusOK, map[string]any{
		"session_identifier": id,
		"refresh_url":        base + "seal/refresh",
		"scope":              map[string]any{"origin": s.scheme + "://" + r.Host, "include_site": false},
		"credentials": []any{map[string]string{
			"type": "cookie", "name": cookieSealed, "attributes": "Path=/; Secure; HttpOnly; SameSite=None"}},
	})
}

func (s *Site) sealRefresh(w http.ResponseWriter, r *http.Request) {
	id := strings.Trim(r.Header.Get("Sec-Secure-Session-Id"), `"`)
	s.mu.RLock()
	key := ""
	if d := s.st.Devices[id]; d != nil && !d.Revoked {
		key = d.Sealed
	}
	s.mu.RUnlock()
	if key == "" {
		reply(w, http.StatusOK, map[string]any{"session_identifier": id, "continue": false})
		return
	}
	if p, err := parseDBSC(r.Header.Get("Secure-Session-Response")); err == nil && p.verify(key) && s.challenge(p.Challenge) {
		s.sealReply(w, r, id)
		return
	}
	w.Header().Set("Secure-Session-Challenge", `"`+s.newNonce()+`";id="`+id+`"`)
	refuse(w, http.StatusForbidden, "sign-this")
}

// revoke removes a device and cuts its open connections right away.
func (s *Site) revokeLocked(id string) {
	d := s.st.Devices[id]
	if d == nil || d.Revoked {
		return
	}
	d.Revoked = true
	d.Epoch++
	if l := s.live[id]; l != nil {
		l.cancel()
	}
	delete(s.live, id)
	for ip, u := range s.unlocked {
		if u.device == id {
			delete(s.unlocked, ip)
		}
	}
	s.event("device-removed", d.Label, d.Browser)
}

// setModeLocked switches between learning and locked. Locking cuts everyone
// who isn't a known device, including connections already open.
func (s *Site) setModeLocked(m Mode) {
	s.st.Mode, s.st.Since = m, s.now()
	if m == Locked {
		s.strangeX()
	} else {
		s.strangeC, s.strangeX = context.WithCancel(context.Background())
	}
	s.event(string(m), "", "")
}

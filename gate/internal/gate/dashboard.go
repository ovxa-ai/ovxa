package gate

import (
	"crypto/sha256"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Dashboard is where owners see and change things. It runs on its own port, so
// the browser treats it as a different place from the protected system: even a
// system that is already hacked can't use an owner's browser to open the door.
// There are no passwords or login cookies. Every request is signed by a key
// that only the owner's browser has.
type Dashboard struct {
	dir     string
	sites   []*Site
	trusted []netip.Prefix
	scheme  string
	now     func() time.Time
	log     *log.Logger
	limits  limiter
	nonces  nonces

	mu sync.Mutex
	st ownerState
}

type ownerInvite struct {
	Hash    string    `json:"hash"`
	Expires time.Time `json:"expires"`
}

func newDashboard(dir string, sites []*Site, trusted []netip.Prefix, scheme string, lg *log.Logger) (*Dashboard, error) {
	d := &Dashboard{dir: dir, sites: sites, trusted: trusted, scheme: scheme, now: time.Now, log: lg}
	if err := loadJSON(d.path(), &d.st); err != nil {
		return nil, err
	}
	if len(d.st.Secret) == 0 {
		d.st.Secret = newSecret()
	}
	if d.st.Owners == nil {
		d.st.Owners = map[string]*Owner{}
	}
	return d, saveJSON(d.path(), &d.st)
}

func (d *Dashboard) path() string { return filepath.Join(d.dir, "owners.json") }

func invitePath(dir string) string { return filepath.Join(dir, "owner-invite.json") }

// NewOwnerCode writes a one-time code for becoming an owner. Only someone who
// can write to the gate's data folder can do this.
func NewOwnerCode(dir string) (string, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	code := newCode()
	return code, saveJSON(invitePath(dir), ownerInvite{hashCode(code), time.Now().Add(inviteLife)})
}

func (d *Dashboard) sign() signer { return signer{d.st.Secret} }

func (d *Dashboard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r, d.trusted)
	h := w.Header()
	h.Set("Content-Security-Policy", strings.Replace(pageCSP, "frame-ancestors 'self'", "frame-ancestors 'none'", 1))
	h.Set("Referrer-Policy", "no-referrer")
	if r.Method == http.MethodGet {
		switch r.URL.Path {
		case "/":
			webFile(w, "dashboard.html")
		case "/dashboard.js", "/dashboard.css", "/key.js", "/words.js":
			webFile(w, r.URL.Path[1:])
		default:
			w.WriteHeader(http.StatusNotFound)
		}
		return
	}
	if r.Method != http.MethodPost || r.Header.Get("Sec-Fetch-Site") != "" && r.Header.Get("Sec-Fetch-Site") != "same-origin" {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	limit := map[string]int{"/nonce": 600, "/api": 600, "/own": 20}[r.URL.Path]
	if limit == 0 {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if !d.limits.allow(r.URL.Path, ip, limit, d.now()) {
		refuse(w, http.StatusTooManyRequests, "slow-down")
		return
	}
	switch r.URL.Path {
	case "/nonce":
		reply(w, http.StatusOK, map[string]string{"nonce": d.sign().make(kindNonce, claims{Rand: randomID(12), Issued: d.now().Unix()})})
	case "/own":
		d.own(w, r)
	case "/api":
		d.api(w, r)
	}
}

func (d *Dashboard) proven(purpose, key, id, nonce, detail, sig, host string) bool {
	if _, err := d.sign().open(kindNonce, nonce, d.now(), nonceLife); err != nil {
		return false
	}
	pub, err := parseKey(key)
	return err == nil && verifySig(pub, proofMessage(purpose, host, id, nonce, detail), sig) && d.nonces.spend(nonce, d.now())
}

func (d *Dashboard) own(w http.ResponseWriter, r *http.Request) {
	var b proofBody
	if !readJSON(w, r, &b) {
		return
	}
	if !d.proven("own", b.Key, "", b.Nonce, b.Code, b.Sig, r.Host) {
		refuse(w, http.StatusForbidden, "unknown")
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	var inv ownerInvite
	if loadJSON(invitePath(d.dir), &inv) != nil || inv.Hash == "" || inv.Hash != hashCode(b.Code) || d.now().After(inv.Expires) {
		refuse(w, http.StatusForbidden, "bad-code")
		return
	}
	if err := os.Remove(invitePath(d.dir)); err != nil {
		refuse(w, http.StatusInternalServerError, "disk")
		return
	}
	name := clean(b.Name, 60)
	if name == "" {
		name = "Owner"
	}
	o := &Owner{ID: randomID(16), Name: name, Browser: browserName(r.UserAgent()), Key: b.Key, Created: d.now(), LastSeen: d.now()}
	d.st.Owners[o.ID] = o
	if saveJSON(d.path(), &d.st) != nil {
		delete(d.st.Owners, o.ID)
		refuse(w, http.StatusInternalServerError, "disk")
		return
	}
	reply(w, http.StatusOK, map[string]string{"id": o.ID})
}

type command struct {
	Site string   `json:"site"`
	Do   string   `json:"do"`
	ID   string   `json:"id"`
	IDs  []string `json:"ids"`
	Name string   `json:"name"`
	Path string   `json:"path"`
	From string   `json:"from"`
	Yes  bool     `json:"yes"`
}

func (d *Dashboard) api(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if err != nil {
		refuse(w, http.StatusBadRequest, "bad-request")
		return
	}
	id := r.Header.Get("X-Owner")
	d.mu.Lock()
	o := d.st.Owners[id]
	key, name := "", ""
	if o != nil {
		key, name = o.Key, o.Name
	}
	d.mu.Unlock()
	sum := sha256.Sum256(raw)
	if key == "" || !d.proven("api", key, id, r.Header.Get("X-Nonce"), b64.EncodeToString(sum[:]), r.Header.Get("X-Sig"), r.Host) {
		refuse(w, http.StatusForbidden, "not-owner")
		return
	}
	var c command
	if json.Unmarshal(raw, &c) != nil {
		refuse(w, http.StatusBadRequest, "bad-request")
		return
	}
	d.mu.Lock()
	o.LastSeen = d.now()
	d.mu.Unlock()

	switch c.Do {
	case "sites":
		d.listSites(w, id)
		return
	case "owner-invite":
		code, err := NewOwnerCode(d.dir)
		if err != nil {
			refuse(w, http.StatusInternalServerError, "disk")
			return
		}
		reply(w, http.StatusOK, map[string]string{"code": code})
		return
	case "owner-remove":
		d.mu.Lock()
		defer d.mu.Unlock()
		if len(d.st.Owners) < 2 || d.st.Owners[c.ID] == nil {
			refuse(w, http.StatusConflict, "last-owner")
			return
		}
		gone := d.st.Owners[c.ID]
		delete(d.st.Owners, c.ID)
		if saveJSON(d.path(), &d.st) != nil {
			d.st.Owners[c.ID] = gone
			refuse(w, http.StatusInternalServerError, "disk")
			return
		}
		reply(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}
	for _, s := range d.sites {
		if s.cfg.Host == c.Site {
			s.command(w, c, name)
			return
		}
	}
	refuse(w, http.StatusNotFound, "no-site")
}

func (d *Dashboard) listSites(w http.ResponseWriter, me string) {
	type row struct {
		Host     string `json:"host"`
		Mode     Mode   `json:"mode"`
		Requests int    `json:"requests"`
	}
	out := struct {
		Me     string  `json:"me"`
		Sites  []row   `json:"sites"`
		Owners []Owner `json:"owners"`
	}{Me: me}
	for _, s := range d.sites {
		s.mu.RLock()
		out.Sites = append(out.Sites, row{s.cfg.Host, s.st.Mode, len(s.st.Requests)})
		s.mu.RUnlock()
	}
	d.mu.Lock()
	for _, o := range d.st.Owners {
		c := *o
		c.Key = ""
		out.Owners = append(out.Owners, c)
	}
	d.mu.Unlock()
	sort.Slice(out.Owners, func(i, j int) bool { return out.Owners[i].Created.Before(out.Owners[j].Created) })
	reply(w, http.StatusOK, out)
}

type deviceView struct {
	Device
	HasSeal bool     `json:"hasSeal"`
	Notes   []string `json:"notes"`
}

type siteView struct {
	Host         string        `json:"host"`
	Address      string        `json:"address"`
	Mode         Mode          `json:"mode"`
	Since        time.Time     `json:"since"`
	Now          time.Time     `json:"now"`
	NewestAt     time.Time     `json:"newestDeviceAt"`
	DirectClosed bool          `json:"directClosed"`
	Blocked      int           `json:"blocked"`
	Strangers    int           `json:"strangers"`
	Attacking    int           `json:"attacking"`
	Devices      []deviceView  `json:"devices"`
	Requests     []JoinRequest `json:"requests"`
	Windows      []Window      `json:"windows"`
	Machines     []Machine     `json:"machines"`
	Visitors     []Visitor     `json:"visitors"`
	Events       []Event       `json:"events"`
	Ports        []Port        `json:"ports"`
}

func (s *Site) view() siteView {
	s.mu.RLock()
	defer s.mu.RUnlock()
	st := &s.st
	v := siteView{Host: s.cfg.Host, Address: s.scheme + "://" + s.cfg.Host, Mode: st.Mode, Since: st.Since, Now: s.now(), NewestAt: st.NewestAt,
		DirectClosed: st.Sealed, Blocked: st.Blocked, Strangers: len(st.Visitors), Windows: append([]Window{}, st.Windows...), Ports: s.cfg.Ports,
		Devices: []deviceView{}, Requests: []JoinRequest{}, Machines: []Machine{}, Visitors: []Visitor{}, Events: []Event{}}
	users := map[string]int{} // how many devices were seen on each network
	for _, d := range st.Devices {
		if !d.Revoked {
			for n := range d.Nets {
				users[n]++
			}
		}
	}
	for _, d := range st.Devices {
		if d.Revoked {
			continue
		}
		x := deviceView{Device: *d, HasSeal: d.Sealed != "", Notes: []string{}}
		x.Key, x.Sealed = "", ""
		x.Nets = nil
		alone := len(users) > 1
		for n := range d.Nets {
			alone = alone && users[n] == 1
		}
		if d.Label == "?" {
			x.Notes = append(x.Notes, "no-name")
		}
		if alone {
			x.Notes = append(x.Notes, "alone-on-network")
		}
		if d.How == "login" || d.How == "sso" {
			x.Notes = append(x.Notes, "not-confirmed")
		}
		v.Devices = append(v.Devices, x)
	}
	sort.Slice(v.Devices, func(i, j int) bool { return v.Devices[i].Created.After(v.Devices[j].Created) })
	for _, q := range st.Requests {
		c := *q
		c.Key = ""
		v.Requests = append(v.Requests, c)
	}
	sort.Slice(v.Requests, func(i, j int) bool { return v.Requests[i].At.After(v.Requests[j].At) })
	for _, m := range st.Machines {
		v.Machines = append(v.Machines, *m)
	}
	sort.Slice(v.Machines, func(i, j int) bool { return v.Machines[i].Count > v.Machines[j].Count })
	for _, x := range st.Visitors {
		if x.Attack != "" {
			v.Attacking++
		}
		v.Visitors = append(v.Visitors, *x)
	}
	sort.Slice(v.Visitors, func(i, j int) bool {
		a, b := v.Visitors[i], v.Visitors[j]
		if (a.Attack != "") != (b.Attack != "") {
			return a.Attack != ""
		}
		return a.Last.After(b.Last)
	})
	if len(v.Visitors) > 100 {
		v.Visitors = v.Visitors[:100]
	}
	for i := len(st.Events) - 1; i >= 0 && len(v.Events) < 100; i-- {
		v.Events = append(v.Events, st.Events[i])
	}
	return v
}

func (s *Site) command(w http.ResponseWriter, c command, by string) {
	if c.Do == "view" {
		reply(w, http.StatusOK, s.view())
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.by = by
	defer func() { s.by = "" }()
	var out any = map[string]bool{"ok": true}
	bad := func(code int, why string) { refuse(w, code, why) }
	switch c.Do {
	case "lock":
		left := 0
		drop := map[string]bool{}
		for _, id := range c.IDs {
			drop[id] = true
		}
		for id, d := range s.st.Devices {
			if !d.Revoked && !drop[id] {
				left++
			}
		}
		if left == 0 {
			bad(http.StatusConflict, "nobody-left")
			return
		}
		for id := range drop {
			s.revokeLocked(id)
		}
		s.setModeLocked(Locked)
	case "learn":
		s.setModeLocked(Learning)
	case "remove":
		if s.st.Devices[c.ID] == nil {
			bad(http.StatusNotFound, "gone")
			return
		}
		s.revokeLocked(c.ID)
	case "rename":
		d := s.st.Devices[c.ID]
		if d == nil || clean(c.Name, 80) == "" {
			bad(http.StatusNotFound, "gone")
			return
		}
		d.Label = clean(c.Name, 80)
	case "invite":
		label := clean(c.Name, 80)
		if label == "" {
			bad(http.StatusBadRequest, "need-name")
			return
		}
		code := newCode()
		s.st.Invites[hashCode(code)] = Invite{Label: label, Expires: s.now().Add(inviteLife)}
		s.event("invited", label, "")
		out = map[string]string{"code": code, "link": s.scheme + "://" + s.cfg.Host + base + "join#" + code}
	case "approve":
		q := s.st.Requests[c.ID]
		if q == nil {
			bad(http.StatusNotFound, "gone")
			return
		}
		delete(s.st.Requests, c.ID)
		if !s.addDeviceLocked(&Device{ID: q.ID, Label: q.Name, Browser: q.Browser, Key: q.Key, How: "request"}) {
			bad(http.StatusInternalServerError, "disk")
			return
		}
	case "deny":
		delete(s.st.Requests, c.ID)
	case "window-add":
		if !strings.HasPrefix(c.Path, "/") || len(strings.Trim(c.Path, "/")) == 0 || len(c.Path) > 200 {
			bad(http.StatusBadRequest, "bad-path")
			return
		}
		from := strings.TrimSpace(c.From)
		if from != "" {
			if !strings.Contains(from, "/") {
				if a, err := netip.ParseAddr(from); err == nil {
					from = netip.PrefixFrom(a, a.BitLen()).String()
				}
			}
			p, err := netip.ParsePrefix(from)
			if err != nil {
				bad(http.StatusBadRequest, "bad-address")
				return
			}
			from = p.Masked().String()
		}
		s.st.Windows = append(s.st.Windows, Window{ID: randomID(8), Path: c.Path, From: from, Note: clean(c.Name, 80), Created: s.now()})
		s.event("window-opened", c.Path, from)
	case "window-remove":
		for i, x := range s.st.Windows {
			if x.ID == c.ID {
				s.st.Windows = append(s.st.Windows[:i:i], s.st.Windows[i+1:]...)
				s.event("window-closed", x.Path, x.From)
				break
			}
		}
	case "direct-closed":
		s.st.Sealed = c.Yes
	default:
		bad(http.StatusBadRequest, "bad-request")
		return
	}
	if s.saveLocked() != nil {
		bad(http.StatusInternalServerError, "disk")
		return
	}
	reply(w, http.StatusOK, out)
}

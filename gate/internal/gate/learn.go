package gate

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
)

// Learning mode: everything passes, and the gate watches who already manages
// to sign in to the system with the system's own login. Those browsers get a
// key. Nobody has to install or register anything.

const maxPeek = 64 << 10

type observation struct {
	login     string // user name typed into the app's login, when this request is one
	isLogin   bool
	isSSO     bool
	navigates bool
	compare   bool
	req       *http.Request
}

var (
	passField = regexp.MustCompile(`(?i)(pass(word|wd|phrase|code)?|pwd|passwort|motdepasse|contrasena)\]?$`)
	userField = regexp.MustCompile(`(?i)(user_?(name|id|login)?|e?-?mail|login(name|id)?|log|account|uid)\]?$`)
	passInput = regexp.MustCompile(`(?i)<input[^>]+type\s*=\s*["']?password`)
	badWords  = regexp.MustCompile(`(?i)(error|fail|invalid|denied|incorrect|locked)`)
	signUp    = regexp.MustCompile(`(?i)(register|sign-?up|reset|forgot|invite)`)
)

func (s *Site) learn(w http.ResponseWriter, r *http.Request, info *reqInfo, strange context.Context) {
	now := s.now()
	if isNavigation(r) {
		if c, err := r.Cookie(cookiePending); err == nil {
			if _, err := s.sign().open(kindPending, c.Value, now, pendingLife); err == nil {
				s.door(w) // creates the key, then returns the person to this page
				return
			}
		}
	}
	obs := &observation{navigates: isNavigation(r)}
	info.observe = obs
	if r.Method == http.MethodPost {
		peekLogin(r, obs)
	} else if q := r.URL.Query(); obs.navigates && q.Get("code") != "" && q.Get("state") != "" {
		obs.isSSO = true
	}
	if obs.navigates && !obs.isSSO && hasForeignCookie(r) {
		if c, err := r.Cookie(cookieChecked); err != nil {
			obs.compare = true
		} else if _, err := s.sign().open(kindChecked, c.Value, now, ticketGrace/12); err != nil {
			obs.compare = true
		}
	}
	obs.req = r
	s.recordStranger(r, info.ip)
	s.forward(w, r, info, strange)
}

func hasForeignCookie(r *http.Request) bool {
	for _, c := range r.Cookies() {
		if !ownCookie(c.Name) {
			return true
		}
	}
	return false
}

// peekLogin looks at a POST to see whether it is a sign-in, and remembers only
// the user name. The password is never stored, logged or compared.
func peekLogin(r *http.Request, obs *observation) {
	if r.Body == nil || r.ContentLength > maxPeek || signUp.MatchString(r.URL.Path) {
		return
	}
	ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if ct != "application/x-www-form-urlencoded" && ct != "application/json" {
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxPeek+1))
	r.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(body), r.Body), r.Body}
	if err != nil || len(body) > maxPeek {
		return
	}
	fields := map[string]string{}
	if ct == "application/json" {
		var m map[string]any
		if json.Unmarshal(body, &m) != nil {
			return
		}
		for k, v := range m {
			if t, ok := v.(string); ok {
				fields[k] = t
			}
		}
	} else {
		q, err := url.ParseQuery(string(body))
		if err != nil {
			return
		}
		for k, v := range q {
			fields[k] = v[0]
		}
	}
	if fields["SAMLResponse"] != "" || fields["id_token"] != "" || fields["code"] != "" && fields["state"] != "" {
		obs.isSSO = true
		return
	}
	pass := 0
	for k, v := range fields {
		if passField.MatchString(k) && v != "" {
			pass++
		}
	}
	if pass != 1 {
		return // zero: not a login. Two or more: signing up or changing a password.
	}
	obs.isLogin = true
	best := ""
	for k, v := range fields {
		if v != "" && userField.MatchString(k) && !passField.MatchString(k) && (best == "" || k < best) {
			best, obs.login = k, clean(v, 80)
		}
	}
}

// observed runs on the way back, when the system has answered.
func (s *Site) observed(res *http.Response, info *reqInfo) {
	obs := info.observe
	now := s.now()
	give := func(kind, cookie, how, label string, life int) {
		c := http.Cookie{Name: cookie, Value: s.sign().make(kind, claims{Label: label, How: how, Issued: now.Unix()}),
			Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: life}
		res.Header.Add("Set-Cookie", c.String())
	}
	switch {
	case obs.isLogin && loginWorked(res, obs.req):
		give(kindPending, cookiePending, "login", obs.login, int(pendingLife.Seconds()))
	case obs.isSSO && res.StatusCode < 400 && len(res.Header.Values("Set-Cookie")) > 0:
		give(kindPending, cookiePending, "sso", "", int(pendingLife.Seconds()))
	case obs.compare && res.StatusCode == http.StatusOK && strings.HasPrefix(res.Header.Get("Content-Type"), "text/html"):
		give(kindChecked, cookieChecked, "", "", int((ticketGrace / 12).Seconds()))
		if s.compare(obs.req, info.ip) == signedIn {
			give(kindPending, cookiePending, "session", "", int(pendingLife.Seconds()))
		}
	}
	if !isBrowser(obs.req) && res.StatusCode < 300 {
		s.recordMachine(obs.req, info.ip)
	}
}

// loginWorked reads the system's answer to a login. Systems differ, so it
// looks for every common way of saying no. What passes here is checked again
// by compare before a key is accepted.
func loginWorked(res *http.Response, req *http.Request) bool {
	switch {
	case res.StatusCode >= 400:
		return false
	case res.StatusCode >= 300:
		loc, err := url.Parse(res.Header.Get("Location"))
		if err != nil {
			return false
		}
		target := req.URL.ResolveReference(loc)
		return target.Path != req.URL.Path && !badWords.MatchString(loc.RawQuery) && !strings.Contains(strings.ToLower(target.Path), "login")
	}
	if res.Header.Get("Content-Encoding") != "" || res.Body == nil {
		return false
	}
	start, err := io.ReadAll(io.LimitReader(res.Body, maxPeek))
	res.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(start), res.Body), res.Body}
	if err != nil || passInput.Match(start) {
		return false
	}
	var m map[string]any
	if json.Unmarshal(start, &m) == nil {
		for _, k := range []string{"success", "ok", "authenticated", "Success", "result"} {
			if v, ok := m[k].(bool); ok && !v {
				return false
			}
		}
		for _, k := range []string{"error", "errors", "Error"} {
			if v, ok := m[k]; ok && v != nil && v != false && v != "" {
				return false
			}
		}
		return true
	}
	return len(res.Header.Values("Set-Cookie")) > 0
}

type sameness int

const (
	cannotTell sameness = iota
	signedIn
	notSignedIn
)

// compare asks the system for the same page twice, once with this browser's
// cookies and once without. If a visitor without cookies is sent to a login
// and this browser isn't, then this browser is signed in. This works without
// knowing anything about the system.
func (s *Site) compare(r *http.Request, ip netip.Addr) sameness {
	if r.Method != http.MethodGet {
		return cannotTell
	}
	with, ok1 := s.look(r, ip, true)
	if !ok1 {
		return cannotTell
	}
	if with.closed {
		return notSignedIn
	}
	without, ok2 := s.look(r, ip, false)
	if !ok2 {
		return cannotTell
	}
	if without.closed {
		return signedIn
	}
	return cannotTell
}

type view struct{ closed bool }

func (s *Site) look(r *http.Request, ip netip.Addr, cookies bool) (view, bool) {
	ctx, cancel := context.WithTimeout(r.Context(), s.client.Timeout)
	defer cancel()
	u := *s.upstream
	u.Path = strings.TrimSuffix(u.Path, "/") + r.URL.Path
	u.RawQuery = r.URL.RawQuery
	q, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return view{}, false
	}
	q.Host = r.Host
	for _, h := range []string{"User-Agent", "Accept", "Accept-Language"} {
		if v := r.Header.Get(h); v != "" {
			q.Header.Set(h, v)
		}
	}
	q.Header.Set("X-Forwarded-Proto", s.scheme)
	q.Header.Set("X-Forwarded-For", ip.String())
	if cookies {
		q.Header["Cookie"] = r.Header.Values("Cookie")
		stripCookies(q.Header)
	}
	res, err := s.client.Do(q)
	if err != nil {
		return view{}, false
	}
	defer res.Body.Close()
	if res.StatusCode >= 500 || res.StatusCode == http.StatusNotFound {
		return view{}, false
	}
	body, _ := io.ReadAll(io.LimitReader(res.Body, 4*maxPeek))
	closed := res.StatusCode >= 300 && res.StatusCode != http.StatusNotModified || passInput.Match(body)
	return view{closed}, true
}

// recordMachine remembers programs that talk to the system, so the owner can
// keep them working after locking. Only ones the system answered are shown.
func (s *Site) recordMachine(r *http.Request, ip netip.Addr) {
	if !plainPath(r) {
		return
	}
	segs := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/"), "/", 3)
	p := "/" + segs[0]
	if len(segs) > 1 && segs[1] != "" {
		p += "/" + segs[1]
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	k := ip.String() + " " + p
	m := s.st.Machines[k]
	if m == nil {
		if len(s.st.Machines) >= maxMachines {
			return
		}
		m = &Machine{IP: ip.String(), Path: clean(p, 120), Agent: clean(r.UserAgent(), 80)}
		s.st.Machines[k] = m
	}
	m.Count++
	m.Last = s.now()
	s.dirty = true
}

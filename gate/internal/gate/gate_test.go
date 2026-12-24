package gate

import (
	"bufio"
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	testHost = "erp.test"
	homeIP   = "198.51.100.7"
	awayIP   = "203.0.113.9"
)

// lab is a gate in front of a small system with a login, with a clock the test
// controls. Visitors choose their address through X-Forwarded-For, which the
// gate believes here because the test itself is listed as a proxy.
type lab struct {
	t     *testing.T
	site  *Site
	dash  *Dashboard
	srv   *httptest.Server
	clock time.Time
	dir   string
	hits  []*http.Request // what reached the system
}

func newLab(t *testing.T, app http.HandlerFunc) *lab {
	l := &lab{t: t, clock: time.Now(), dir: t.TempDir()}
	if app == nil {
		app = l.app
	}
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		l.hits = append(l.hits, r)
		app(w, r)
	}))
	t.Cleanup(up.Close)
	trusted := []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
	lg := log.New(io.Discard, "", 0)
	s, err := newSite(SiteConfig{Host: testHost, Upstream: up.URL}, l.dir, trusted, lg)
	if err != nil {
		t.Fatal(err)
	}
	s.now = func() time.Time { return l.clock }
	d, err := newDashboard(l.dir, []*Site{s}, trusted, "https", lg)
	if err != nil {
		t.Fatal(err)
	}
	d.now = s.now
	l.site, l.dash = s, d
	l.srv = httptest.NewServer(s)
	t.Cleanup(l.srv.Close)
	return l
}

func (l *lab) app(w http.ResponseWriter, r *http.Request) {
	c, err := r.Cookie("app")
	in := err == nil && c.Value == "dana"
	switch r.URL.Path {
	case "/login":
		if r.Method == http.MethodPost {
			if r.PostFormValue("user") == "dana" && r.PostFormValue("password") == "right" {
				http.SetCookie(w, &http.Cookie{Name: "app", Value: "dana", Path: "/"})
				http.Redirect(w, r, "/", http.StatusFound)
				return
			}
			http.SetCookie(w, &http.Cookie{Name: "app", Value: "guest", Path: "/"})
		}
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, `<html><head></head><form method=post><input name=user><input type="password" name=password></form>`)
	case "/stream":
		w.WriteHeader(200)
		for r.Context().Err() == nil {
			if _, err := io.WriteString(w, "tick\n"); err != nil {
				return
			}
			w.(http.Flusher).Flush()
			time.Sleep(10 * time.Millisecond)
		}
	default:
		if !in {
			http.Redirect(w, r, "/login", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, `<!doctype html><html><head><title>ERP</title></head><body>secret</body></html>`)
	}
}

type person struct {
	l    *lab
	ip   string
	key  *ecdsa.PrivateKey
	id   string
	c    *http.Client
	last http.Header
}

func newKey() *ecdsa.PrivateKey {
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	return k
}

func pubText(k *ecdsa.PrivateKey) string {
	raw, _ := k.PublicKey.Bytes()
	return b64.EncodeToString(raw)
}

func signText(k *ecdsa.PrivateKey, msg []byte) string {
	h := sha256.Sum256(msg)
	r, s, _ := ecdsa.Sign(rand.Reader, k, h[:])
	return b64.EncodeToString(append(r.FillBytes(make([]byte, 32)), s.FillBytes(make([]byte, 32))...))
}

func (l *lab) person(ip string) *person {
	jar, _ := cookiejar.New(nil)
	return &person{l: l, ip: ip, key: newKey(), c: &http.Client{Jar: secureJar{jar}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

// secureJar stores Secure cookies although the test server speaks http.
type secureJar struct{ http.CookieJar }

func (j secureJar) up(u *url.URL) *url.URL                  { c := *u; c.Scheme = "https"; return &c }
func (j secureJar) SetCookies(u *url.URL, c []*http.Cookie) { j.CookieJar.SetCookies(j.up(u), c) }
func (j secureJar) Cookies(u *url.URL) []*http.Cookie       { return j.CookieJar.Cookies(j.up(u)) }

func (p *person) do(method, path, body string, h ...string) (int, string) {
	p.l.t.Helper()
	r, err := http.NewRequest(method, p.l.srv.URL+path, strings.NewReader(body))
	if err != nil {
		p.l.t.Fatal(err)
	}
	r.Host = testHost
	r.Header.Set("X-Forwarded-For", p.ip)
	r.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0) Chrome/150.0")
	r.Header.Set("Sec-Fetch-Mode", "cors")
	for i := 0; i+1 < len(h); i += 2 {
		r.Header.Set(h[i], h[i+1])
	}
	res, err := p.c.Do(r)
	if err != nil {
		p.l.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	p.last = res.Header
	return res.StatusCode, string(raw)
}

func (p *person) page(path string) (int, string) {
	p.l.t.Helper()
	return p.do("GET", path, "", "Sec-Fetch-Mode", "navigate", "Accept", "text/html")
}

func (p *person) login(pass string) int {
	p.l.t.Helper()
	code, _ := p.do("POST", "/login", "user=dana&password="+pass, "Content-Type", "application/x-www-form-urlencoded", "Sec-Fetch-Mode", "navigate")
	return code
}

func (p *person) own(what string, b proofBody, purpose, id, detail string) (int, map[string]string) {
	p.l.t.Helper()
	if b.Nonce == "" {
		_, raw := p.do("POST", base+"nonce", "")
		var n map[string]string
		json.Unmarshal([]byte(raw), &n)
		b.Nonce = n["nonce"]
	}
	if b.Sig == "" {
		b.Sig = signText(p.key, proofMessage(purpose, testHost, id, b.Nonce, detail))
	}
	raw, _ := json.Marshal(b)
	code, out := p.do("POST", base+what, string(raw))
	m := map[string]string{}
	json.Unmarshal([]byte(out), &m)
	return code, m
}

func (p *person) enroll() (int, map[string]string) {
	p.l.t.Helper()
	code, m := p.own("enroll", proofBody{Key: pubText(p.key), Page: "/"}, "enroll", "", "")
	p.id = m["id"]
	return code, m
}

func (p *person) prove() (int, map[string]string) {
	p.l.t.Helper()
	return p.own("prove", proofBody{ID: p.id}, "prove", p.id, "")
}

// known returns a person who signed in while the gate was learning.
func (l *lab) known(ip string) *person {
	l.t.Helper()
	p := l.person(ip)
	if c := p.login("right"); c != 302 {
		l.t.Fatalf("login: %d", c)
	}
	if c, m := p.enroll(); c != 200 {
		l.t.Fatalf("enroll: %d %v", c, m)
	}
	return p
}

func (l *lab) lock() {
	l.site.mu.Lock()
	l.site.setModeLocked(Locked)
	l.site.mu.Unlock()
}

func both(a, b any) string { return fmt.Sprintf("%v %v", a, b) }

func want(t *testing.T, what string, got, want any) {
	t.Helper()
	if got != want {
		t.Errorf("%s: got %v, want %v", what, got, want)
	}
}

func TestLearnThenLock(t *testing.T) {
	l := newLab(t, nil)
	dana := l.known(homeIP)
	d := l.site.st.Devices[dana.id]
	want(t, "name", d.Label, "dana")
	want(t, "how", d.How, "login-confirmed")

	stranger := l.person(awayIP)
	c, _ := stranger.page("/login")
	want(t, "stranger while learning", c, 200)
	l.lock()
	before := len(l.hits)
	for _, path := range []string{"/", "/login", "/login/../login", "//login", "/%2e%2e/login", "/.ovxa/../login", "/(S(x))/login"} {
		c, body := stranger.page(path)
		if c == 200 || strings.Contains(body, "password") {
			t.Errorf("stranger got %d for %s", c, path)
		}
	}
	want(t, "right password, no device", stranger.login("right"), 403)
	want(t, "requests that reached the system", len(l.hits), before)
	c, body := dana.page("/")
	want(t, "dana", c, 200)
	want(t, "dana sees the page", strings.Contains(body, "secret"), true)
	if raw, _ := os.ReadFile(l.site.path); bytes.Contains(raw, []byte("right")) {
		t.Error("the password was written to disk")
	}
}

func TestWrongPasswordGivesNoKey(t *testing.T) {
	l := newLab(t, nil)
	p := l.person(homeIP)
	want(t, "login page again", p.login("wrong"), 200)
	c, _ := p.enroll()
	want(t, "enroll", c, 403)
	want(t, "devices", len(l.site.st.Devices), 0)
}

func TestSystemThatLiesAboutLogin(t *testing.T) {
	// This one answers a wrong password with a redirect to the front page, as
	// if it had worked. Only the comparison catches it.
	l := newLab(t, nil)
	app := l.app
	l2 := newLab(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			http.SetCookie(w, &http.Cookie{Name: "app", Value: "guest", Path: "/"})
			http.Redirect(w, r, "/", http.StatusFound)
			return
		}
		app(w, r)
	})
	p := l2.person(homeIP)
	p.login("wrong")
	c, m := p.enroll()
	want(t, "enroll", both(c, m["error"]), "403 not-signed-in")
}

func TestLoginAnswers(t *testing.T) {
	for _, x := range []struct {
		name, loc, body string
		code            int
		cookie, ok      bool
	}{
		{"json yes", "", `{"message":"Logged in"}`, 200, true, true},
		{"json no", "", `{"success":false}`, 200, true, false},
		{"json error", "", `{"error":"wrong password"}`, 200, true, false},
		{"401", "", `{}`, 401, false, false},
		{"back to login", "/login?failed=1", "", 302, true, false},
		{"other login page", "/account/login", "", 302, true, false},
		{"error in address", "/home?error=1", "", 302, true, false},
		{"home", "/home", "", 302, true, true},
		{"form again", "", `<input type='password'>`, 200, true, false},
		{"page without cookie", "", `<p>hello`, 200, false, false},
	} {
		res := &http.Response{StatusCode: x.code, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(x.body))}
		if x.loc != "" {
			res.Header.Set("Location", x.loc)
		}
		if x.cookie {
			res.Header.Set("Set-Cookie", "a=b")
		}
		req := httptest.NewRequest("POST", "https://erp.test/login", nil)
		want(t, x.name, loginWorked(res, req), x.ok)
		if raw, _ := io.ReadAll(res.Body); string(raw) != x.body {
			t.Errorf("%s: the answer was changed on the way", x.name)
		}
	}
}

func TestAlreadySignedIn(t *testing.T) {
	l := newLab(t, nil)
	p := l.person(homeIP)
	u, _ := url.Parse("http://" + testHost)
	p.c.Jar.SetCookies(u, []*http.Cookie{{Name: "app", Value: "dana", Path: "/"}})
	c, _ := p.page("/")
	want(t, "page", c, 200)
	c, _ = p.enroll()
	want(t, "enroll", c, 200)
	want(t, "how", l.site.st.Devices[p.id].How, "session-confirmed")

	guest := l.person(awayIP)
	guest.c.Jar.SetCookies(u, []*http.Cookie{{Name: "app", Value: "guest", Path: "/"}})
	guest.page("/")
	c, _ = guest.enroll()
	want(t, "guest", c, 403)
}

func TestCopiedCookies(t *testing.T) {
	l := newLab(t, nil)
	dana := l.known(homeIP)
	l.lock()
	thief := l.person(awayIP)
	u, _ := url.Parse("http://" + testHost)
	thief.c.Jar.SetCookies(u, dana.c.Jar.Cookies(u))
	c, _ := thief.do("GET", "/", "")
	want(t, "thief script", c, 403)
	c, body := thief.page("/")
	want(t, "thief page", both(c, strings.Contains(body, "secret")), "403 false")
	thief.id = dana.id
	c, _ = thief.prove()
	want(t, "thief with a different key", c, 403)
	l.clock = l.clock.Add(time.Minute)
	l.site.housekeep()
	last := l.site.st.Events[len(l.site.st.Events)-1]
	want(t, "event", last.What, "copied-ticket")

	dana.ip = "192.0.2.50" // dana goes home
	c, _ = dana.page("/")
	want(t, "new network, before proving", c, 403)
	c, _ = dana.prove()
	want(t, "prove", c, 200)
	c, _ = dana.page("/")
	want(t, "new network", c, 200)
}

func TestTicketAges(t *testing.T) {
	l := newLab(t, nil)
	dana := l.known(homeIP)
	l.lock()
	l.clock = l.clock.Add(ticketFresh + time.Minute)
	c, _ := dana.page("/")
	want(t, "page after 16 minutes", c, 403)
	c, _ = dana.do("GET", "/", "")
	want(t, "background request after 16 minutes", c, 200)
	l.clock = l.clock.Add(ticketGrace)
	c, _ = dana.do("GET", "/", "")
	want(t, "background request after 12 hours", c, 403)
	dana.prove()
	c, _ = dana.page("/")
	want(t, "after proving", c, 200)
}

func TestProofsWorkOnce(t *testing.T) {
	l := newLab(t, nil)
	dana := l.known(homeIP)
	n := l.site.newNonce()
	b := proofBody{ID: dana.id, Nonce: n, Sig: signText(dana.key, proofMessage("prove", testHost, dana.id, n, ""))}
	c, _ := dana.own("prove", b, "", "", "")
	want(t, "first", c, 200)
	c, _ = dana.own("prove", b, "", "", "")
	want(t, "again", c, 403)
	for name, msg := range map[string][]byte{
		"other site":    proofMessage("prove", "evil.test", dana.id, "N", ""),
		"other purpose": proofMessage("enroll", testHost, dana.id, "N", ""),
		"other device":  proofMessage("prove", testHost, "x", "N", ""),
	} {
		n := l.site.newNonce()
		sig := signText(dana.key, bytes.Replace(msg, []byte("\nN\n"), []byte("\n"+n+"\n"), 1))
		c, _ := dana.own("prove", proofBody{ID: dana.id, Nonce: n, Sig: sig}, "", "", "")
		want(t, name, c, 403)
	}
	n = l.site.newNonce()
	l.clock = l.clock.Add(nonceLife + time.Second)
	c, _ = dana.own("prove", proofBody{ID: dana.id, Nonce: n}, "prove", dana.id, "")
	want(t, "old challenge", c, 403)
	c, _ = dana.do("POST", base+"nonce", "", "Sec-Fetch-Site", "cross-site")
	want(t, "from another website", c, 403)
}

func TestRemovedDeviceIsCutOff(t *testing.T) {
	l := newLab(t, nil)
	dana := l.known(homeIP)
	l.lock()
	r, _ := http.NewRequest("GET", l.srv.URL+"/stream", nil)
	r.Host = testHost
	r.Header.Set("X-Forwarded-For", homeIP)
	res, err := dana.c.Do(r)
	if err != nil || res.StatusCode != 200 {
		t.Fatal(err, res)
	}
	defer res.Body.Close()
	br := bufio.NewReader(res.Body)
	if _, err := br.ReadString('\n'); err != nil {
		t.Fatal(err)
	}
	l.site.mu.Lock()
	l.site.revokeLocked(dana.id)
	l.site.mu.Unlock()
	done := make(chan error, 1)
	go func() { _, err := io.Copy(io.Discard, br); done <- err }()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("an open connection survived removing the device")
	}
	c, _ := dana.page("/")
	want(t, "page", c, 403)
	c, _ = dana.prove()
	want(t, "prove", c, 403)
}

func TestLockCutsStrangers(t *testing.T) {
	l := newLab(t, nil)
	r, _ := http.NewRequest("GET", l.srv.URL+"/stream", nil)
	r.Host = testHost
	res, err := http.DefaultTransport.RoundTrip(r)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	l.lock()
	done := make(chan struct{})
	go func() { io.Copy(io.Discard, res.Body); close(done) }()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("a stranger's open connection survived locking")
	}
}

func jwt(k *ecdsa.PrivateKey, challenge string, withKey bool) string {
	head := map[string]any{"alg": "ES256", "typ": "dbsc+jwt"}
	if withKey {
		raw, _ := k.PublicKey.Bytes()
		head["jwk"] = map[string]string{"kty": "EC", "crv": "P-256", "x": b64.EncodeToString(raw[1:33]), "y": b64.EncodeToString(raw[33:])}
	}
	h, _ := json.Marshal(head)
	b, _ := json.Marshal(map[string]string{"jti": challenge})
	m := b64.EncodeToString(h) + "." + b64.EncodeToString(b)
	return `"` + m + "." + signText(k, []byte(m)) + `"`
}

func TestCopiedBrowserProfile(t *testing.T) {
	l := newLab(t, nil)
	dana := l.known(homeIP)
	l.lock()
	dana.page("/")
	offer := dana.last.Get("Secure-Session-Registration")
	_, ch, ok := strings.Cut(offer, `challenge="`)
	if !ok {
		t.Fatalf("no offer: %q", offer)
	}
	chip := newKey()
	c, body := dana.do("POST", base+"seal", "", "Secure-Session-Response", jwt(chip, strings.TrimSuffix(ch, `"`), true))
	want(t, "seal", c, 200)
	want(t, "session", strings.Contains(body, dana.id), true)

	// The thief has everything the browser stored on disk: cookies from last
	// week and the browser's own key. The key in the chip stayed behind.
	l.clock = l.clock.Add(sealedLife + time.Minute)
	thief := l.person(awayIP)
	thief.key, thief.id, thief.c.Jar = dana.key, dana.id, dana.c.Jar
	c, m := thief.prove()
	want(t, "thief", both(c, m["error"]), "403 sealed")
	want(t, "event", l.site.st.Events[len(l.site.st.Events)-1].What, "copied-profile")

	// Dana on a new network has the chip, so the browser renews first.
	dana.ip = awayIP
	c, _ = dana.do("POST", base+"seal/refresh", "", "Sec-Secure-Session-Id", `"`+dana.id+`"`)
	want(t, "refresh asks for a signature", c, 403)
	_, rest, _ := strings.Cut(dana.last.Get("Secure-Session-Challenge"), `"`)
	ch, _, _ = strings.Cut(rest, `"`)
	c, _ = dana.do("POST", base+"seal/refresh", "", "Sec-Secure-Session-Id", dana.id, "Secure-Session-Response", jwt(newKey(), ch, false))
	want(t, "refresh with a wrong chip", c, 403)
	c, _ = dana.do("POST", base+"seal/refresh", "", "Sec-Secure-Session-Id", dana.id, "Secure-Session-Response", jwt(chip, ch, false))
	want(t, "refresh", c, 200)
	c, _ = dana.prove()
	want(t, "dana away", c, 200)
}

func TestInvitesAndRequests(t *testing.T) {
	l := newLab(t, nil)
	l.known(homeIP)
	l.lock()
	l.site.st.Invites[hashCode("ABCD-EFGH-JKMN")] = Invite{Label: "Noa", Expires: l.clock.Add(time.Hour)}
	noa := l.person(awayIP)
	join := func(p *person, code string) int {
		c, m := p.own("join", proofBody{Key: pubText(p.key), Code: code}, "join", "", code)
		p.id = m["id"]
		return c
	}
	want(t, "wrong code", join(noa, "ABCD-EFGH-JKMX"), 403)
	want(t, "code typed loosely", join(noa, "abcdefgh jkmn"), 200)
	want(t, "again", join(l.person(awayIP), "ABCD-EFGH-JKMN"), 403)
	c, _ := noa.page("/login")
	want(t, "noa", c, 200)

	l.site.st.Invites[hashCode("BBBB-BBBB-BBBB")] = Invite{Label: "Late", Expires: l.clock.Add(-time.Second)}
	want(t, "expired", join(l.person(awayIP), "BBBB-BBBB-BBBB"), 403)

	yossi := l.person("192.0.2.77")
	c, m := yossi.own("request", proofBody{Key: pubText(yossi.key), Name: "Yossi\u202e"}, "request", "", "Yossi\u202e")
	want(t, "ask", c, 200)
	yossi.id = m["id"]
	want(t, "direction marks removed", l.site.st.Requests[yossi.id].Name, "Yossi")
	c, m = yossi.prove()
	want(t, "before approval", both(c, m["error"]), "403 waiting")
	c, _ = yossi.page("/login")
	want(t, "page before approval", c, 403)
	for i := 0; i < 10; i++ {
		c, _ = yossi.own("request", proofBody{Key: pubText(yossi.key), Name: "x"}, "request", "", "x")
	}
	want(t, "flood of requests", c, 429)
}

func TestWindows(t *testing.T) {
	l := newLab(t, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "app") })
	l.lock()
	l.site.st.Windows = []Window{{Path: "/api/hooks"}, {Path: "/feed", From: "203.0.113.0/24"}}
	p, far := l.person(awayIP), l.person(homeIP)
	for path, code := range map[string]int{
		"/api/hooks": 200, "/api/hooks/7": 200, "/api/hooksx": 403, "/api": 403, "/feed": 200,
		"/api/hooks/../admin": 403, "/api/hooks/..%2fadmin": 403, "/api/hooks/%2e%2e/admin": 403, "/api/hooks/..;/admin": 403,
		"/api/hooks//admin": 403, "/api/hooks/%252e%252e/admin": 403, `/api/hooks/..\admin`: 403, "/api/hooks/(S(a))/admin": 403,
	} {
		conn, err := net.Dial("tcp", l.srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nHost: %s\r\nX-Forwarded-For: %s\r\nConnection: close\r\n\r\n", path, testHost, p.ip)
		res, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatal(path, err)
		}
		conn.Close()
		want(t, path, res.StatusCode, code)
	}
	c, _ := far.do("GET", "/feed", "")
	want(t, "feed from elsewhere", c, 403)
}

func TestSystemCannotTouchGateCookies(t *testing.T) {
	l := newLab(t, nil)
	app := l.app
	l2 := newLab(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Set-Cookie", "__Host-ovxa=stolen; Path=/; Secure")
		w.Header().Set("Secure-Session-Registration", "x")
		app(w, r)
	})
	dana := l2.known(homeIP)
	c, _ := dana.do("GET", "/", "", "X-Real-Ip", "10.0.0.1", "X-Original-Url", "/admin")
	want(t, "page", c, 200)
	for _, v := range dana.last.Values("Set-Cookie") {
		if strings.HasPrefix(v, "__Host-ovxa=stolen") {
			t.Error("the system set a gate cookie")
		}
	}
	got := l2.hits[len(l2.hits)-1]
	if strings.Contains(got.Header.Get("Cookie"), "ovxa") {
		t.Error("the system can read gate cookies")
	}
	want(t, "app cookie kept", got.Header.Get("Cookie"), "app=dana")
	want(t, "address", got.Header.Get("X-Forwarded-For"), homeIP)
	want(t, "spoofed address", got.Header.Get("X-Real-Ip"), "")
	want(t, "spoofed path", got.Header.Get("X-Original-Url"), "")
}

func TestClientAddress(t *testing.T) {
	proxy := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	for _, x := range []struct{ peer, xff, want string }{
		{"203.0.113.9:1", "198.51.100.7", "203.0.113.9"}, // a stranger can't claim an address
		{"10.0.0.1:1", "198.51.100.7", "198.51.100.7"},
		{"10.0.0.1:1", "1.1.1.1, 198.51.100.7, 10.0.0.2", "198.51.100.7"},
		{"10.0.0.1:1", "junk", "10.0.0.1"},
		{"[::ffff:203.0.113.9]:1", "", "203.0.113.9"},
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = x.peer
		r.Header.Set("X-Forwarded-For", x.xff)
		want(t, x.peer+" "+x.xff, clientIP(r, proxy).String(), x.want)
	}
}

func TestKeepaliveScript(t *testing.T) {
	page := "<!doctype html><html><head><title>x</title></head><header>hi</header></html>"
	for name, x := range map[string]struct {
		h      []string
		body   string
		change bool
	}{
		"plain":       {nil, page, true},
		"own scripts": {[]string{"Content-Security-Policy", "script-src 'self'"}, page, true},
		"no scripts":  {[]string{"Content-Security-Policy", "default-src 'none'"}, page, false},
		"compressed":  {[]string{"Content-Encoding", "gzip"}, page, false},
		"json":        {[]string{"Content-Type", "application/json"}, page, false},
		"no head":     {nil, "<header>hi</header>", false},
	} {
		res := &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/html; charset=utf-8"}, "Content-Length": {fmt.Sprint(len(x.body))}}, Body: io.NopCloser(strings.NewReader(x.body))}
		for i := 0; i+1 < len(x.h); i += 2 {
			res.Header.Set(x.h[i], x.h[i+1])
		}
		if err := injectKeepalive(res); err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(res.Body)
		want(t, name, strings.Contains(string(raw), keepTag), x.change)
		want(t, name+" without the tag", strings.Replace(string(raw), keepTag, "", 1), x.body)
		want(t, name+" length", res.Header.Get("Content-Length"), fmt.Sprint(len(raw)))
	}
}

func TestRestartRemembers(t *testing.T) {
	l := newLab(t, nil)
	dana := l.known(homeIP)
	l.lock()
	if err := l.site.save(); err != nil {
		t.Fatal(err)
	}
	s2, err := newSite(l.site.cfg, l.dir, l.site.trusted, l.site.log)
	if err != nil {
		t.Fatal(err)
	}
	want(t, "mode", s2.st.Mode, Locked)
	want(t, "device", s2.st.Devices[dana.id].Label, "dana")
	fi, _ := os.Stat(s2.path)
	want(t, "file mode", fi.Mode().Perm(), os.FileMode(0o600))
	os.WriteFile(s2.path, []byte("{"), 0o600)
	if _, err := newSite(l.site.cfg, l.dir, l.site.trusted, l.site.log); err == nil {
		t.Error("a damaged file was accepted; the door would have opened to everyone")
	}
}

func TestPortDoor(t *testing.T) {
	l := newLab(t, nil)
	echo, _ := net.Listen("tcp", "127.0.0.1:0")
	defer echo.Close()
	go func() {
		for {
			c, err := echo.Accept()
			if err != nil {
				return
			}
			go func() { io.Copy(c, c); c.Close() }()
		}
	}()
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	defer ln.Close()
	go l.site.acceptPort(t.Context(), ln, echo.Addr().String())
	try := func() (net.Conn, bool) {
		c, err := net.Dial("tcp", ln.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		c.SetDeadline(time.Now().Add(2 * time.Second))
		c.Write([]byte("hi"))
		b := make([]byte, 2)
		_, err = io.ReadFull(c, b)
		return c, err == nil
	}
	dana := l.known("127.0.0.1")
	l.lock()
	c, ok := try()
	want(t, "address with a known device", ok, true)
	l.site.mu.Lock()
	l.site.revokeLocked(dana.id)
	l.site.mu.Unlock()
	if _, err := c.Read(make([]byte, 1)); err == nil {
		t.Error("the connection survived removing the device")
	} else if ne, ok := err.(net.Error); ok && ne.Timeout() {
		t.Error("the connection stayed open after removing the device")
	}
	_, ok = try()
	want(t, "address without one", ok, false)
}

type boss struct {
	l    *lab
	key  *ecdsa.PrivateKey
	id   string
	edit func(r *http.Request)
}

func (b *boss) send(path string, body any, h map[string]string) (int, map[string]any) {
	raw, _ := json.Marshal(body)
	r := httptest.NewRequest("POST", "https://"+testHost+":8443"+path, bytes.NewReader(raw))
	for k, v := range h {
		r.Header.Set(k, v)
	}
	if b.edit != nil {
		b.edit(r)
	}
	w := httptest.NewRecorder()
	b.l.dash.ServeHTTP(w, r)
	m := map[string]any{}
	json.Unmarshal(w.Body.Bytes(), &m)
	return w.Code, m
}

func (b *boss) nonce() string { _, m := b.send("/nonce", nil, nil); return m["nonce"].(string) }

func (b *boss) call(c command) (int, map[string]any) {
	raw, _ := json.Marshal(c)
	sum := sha256.Sum256(raw)
	n := b.nonce()
	return b.send("/api", c, map[string]string{"X-Owner": b.id, "X-Nonce": n,
		"X-Sig": signText(b.key, proofMessage("api", testHost+":8443", b.id, n, b64.EncodeToString(sum[:])))})
}

func TestDashboard(t *testing.T) {
	l := newLab(t, nil)
	dana := l.known(homeIP)
	code, err := NewOwnerCode(l.dir)
	if err != nil {
		t.Fatal(err)
	}
	own := func(code string) (*boss, int) {
		b := &boss{l: l, key: newKey()}
		n := b.nonce()
		c, m := b.send("/own", proofBody{Key: pubText(b.key), Code: code, Name: "Ben", Nonce: n, Sig: signText(b.key, proofMessage("own", testHost+":8443", "", n, code))}, nil)
		b.id, _ = m["id"].(string)
		return b, c
	}
	_, c := own("WRONG")
	want(t, "wrong code", c, 403)
	b, c := own(code)
	want(t, "owner", c, 200)
	_, c = own(code)
	want(t, "code again", c, 403)

	c, m := b.call(command{Site: testHost, Do: "view"})
	want(t, "view", c, 200)
	raw, _ := json.Marshal(m)
	if bytes.Contains(raw, []byte(pubText(dana.key))) || bytes.Contains(raw, []byte(b64.EncodeToString(l.site.st.Secret))) {
		t.Error("the view shows keys")
	}
	c, m = b.call(command{Site: testHost, Do: "lock", IDs: []string{dana.id}})
	want(t, "lock with nobody inside", both(c, m["error"]), "409 nobody-left")
	want(t, "still learning", l.site.st.Mode, Learning)
	c, _ = b.call(command{Site: testHost, Do: "lock"})
	want(t, "lock", both(c, l.site.st.Mode), "200 locked")
	last := l.site.st.Events[len(l.site.st.Events)-1]
	want(t, "who locked", last.By, "Ben")
	c, m = b.call(command{Do: "owner-remove", ID: b.id})
	want(t, "last owner", both(c, m["error"]), "409 last-owner")
	c, _ = b.call(command{Site: testHost, Do: "window-add", Path: "/"})
	want(t, "window over everything", c, 400)
	c, _ = b.call(command{Site: testHost, Do: "window-add", Path: "/api", From: "10.0.0.5"})
	want(t, "window", both(c, l.site.st.Windows[0].From), "200 10.0.0.5/32")

	// Signed for one command, sent with another.
	b.edit = func(r *http.Request) {
		if r.URL.Path == "/api" {
			r.Body = io.NopCloser(strings.NewReader(`{"site":"erp.test","do":"learn"}`))
		}
	}
	c, _ = b.call(command{Site: testHost, Do: "view"})
	want(t, "swapped command", c, 403)
	b.edit = func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "same-site") }
	c, _ = b.send("/nonce", nil, nil)
	want(t, "from the protected system's pages", c, 403)
	b.edit = nil
	(&boss{l: l, key: newKey(), id: b.id}).call(command{Site: testHost, Do: "learn"})
	want(t, "someone else's key", l.site.st.Mode, Locked)
	if _, err := os.Stat(filepath.Join(l.dir, "owner-invite.json")); err == nil {
		t.Error("a used owner code is still on disk")
	}
}

func FuzzTokensAndProofs(f *testing.F) {
	s := signer{newSecret()}
	f.Add(s.make(kindTicket, claims{Device: "a", Issued: 1}))
	f.Add(jwt(newKey(), "c", true))
	f.Fuzz(func(t *testing.T, in string) {
		if c, err := s.open(kindSealed, in, time.Unix(1, 0), time.Hour); err == nil {
			t.Fatalf("accepted %q as %v", in, c)
		}
		if p, err := parseDBSC(in); err == nil && p.Key != "" {
			p.verify(p.Key)
		}
	})
}

func FuzzPlainPath(f *testing.F) {
	for _, s := range []string{"/hooks/a", "/hooks/../x", "/hooks/%2e%2e/x", "/hooks/..;/x"} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, p string) {
		u, err := url.ParseRequestURI(p)
		if err != nil {
			return
		}
		r := &http.Request{URL: u}
		if plainPath(r) && underPath(u.Path, "/hooks") {
			// Decode as many times as a careless server might, then clean.
			q := u.Path
			for i := 0; i < 3; i++ {
				if d, err := url.PathUnescape(q); err == nil {
					q = d
				}
			}
			if c := filepath.ToSlash(filepath.Clean(strings.ReplaceAll(q, `\`, "/"))); c != "/hooks" && !strings.HasPrefix(c, "/hooks/") {
				t.Fatalf("%q can leave the window: %q", p, c)
			}
		}
	})
}

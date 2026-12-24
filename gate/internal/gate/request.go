package gate

import (
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"strings"
)

// clientIP is the address a request came from. X-Forwarded-For is believed only
// when the direct peer is a proxy the operator listed.
func clientIP(r *http.Request, trusted []netip.Prefix) netip.Addr {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}
	}
	ip = ip.Unmap().WithZone("")
	if !inAny(ip, trusted) {
		return ip
	}
	hops := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
	for i := len(hops) - 1; i >= 0; i-- {
		hop, err := netip.ParseAddr(strings.TrimSpace(hops[i]))
		if err != nil {
			return ip
		}
		ip = hop.Unmap().WithZone("")
		if !inAny(ip, trusted) {
			return ip
		}
	}
	return ip
}

func inAny(ip netip.Addr, list []netip.Prefix) bool {
	for _, p := range list {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// network groups addresses that normally belong to one office or home.
func network(ip netip.Addr) string {
	bits := 24
	if ip.Is6() {
		bits = 48
	}
	p, err := ip.Prefix(bits)
	if err != nil {
		return "?"
	}
	return p.String()
}

// isNavigation reports whether a person is loading a page, as opposed to a
// script, image or program making a request.
func isNavigation(r *http.Request) bool {
	if r.Method != http.MethodGet {
		return false
	}
	if m := r.Header.Get("Sec-Fetch-Mode"); m != "" {
		return m == "navigate"
	}
	return strings.Contains(r.Header.Get("Accept"), "text/html")
}

// showsPage reports whether the answer will be shown as a page, which also
// covers forms, like a company login page posting back.
func showsPage(r *http.Request) bool {
	return isNavigation(r) || r.Header.Get("Sec-Fetch-Mode") == "navigate"
}

func isBrowser(r *http.Request) bool {
	return r.Header.Get("Sec-Fetch-Mode") != "" ||
		strings.Contains(r.Header.Get("Accept"), "text/html") && strings.HasPrefix(r.UserAgent(), "Mozilla/5.0")
}

func browserName(ua string) string {
	name, system := "Browser", ""
	for _, k := range [][2]string{{"Edg", "Edge"}, {"OPR/", "Opera"}, {"Firefox/", "Firefox"}, {"FxiOS", "Firefox"}, {"CriOS", "Chrome"}, {"Chrome/", "Chrome"}, {"Safari/", "Safari"}} {
		if strings.Contains(ua, k[0]) {
			name = k[1]
			break
		}
	}
	for _, k := range [][2]string{{"iPhone", "iPhone"}, {"iPad", "iPad"}, {"Android", "Android"}, {"Windows", "Windows"}, {"Mac OS X", "Mac"}, {"CrOS", "ChromeOS"}, {"Linux", "Linux"}} {
		if strings.Contains(ua, k[0]) {
			system = " · " + k[1]
			break
		}
	}
	return name + system
}

// plainPath reports whether every server would read this path the same way.
// A window for /hooks must not be a way to reach /hooks/..%2fadmin.
func plainPath(r *http.Request) bool {
	raw := r.URL.EscapedPath()
	low := strings.ToLower(raw)
	for _, bad := range []string{"%2f", "%5c", "%2e", "%25", "%00", "%3b", "\\", ";", "//", "(", ")"} {
		if strings.Contains(low, bad) {
			return false
		}
	}
	for _, seg := range strings.Split(raw, "/") {
		if seg == "." || seg == ".." {
			return false
		}
	}
	return strings.HasPrefix(raw, "/")
}

func underPath(path, prefix string) bool {
	prefix = strings.TrimSuffix(prefix, "/")
	return prefix != "" && (path == prefix || strings.HasPrefix(path, prefix+"/"))
}

var attackSigns = []struct {
	name string
	re   *regexp.Regexp
}{
	{"path tricks", regexp.MustCompile(`(?i)(\.\./|\.\.\\|%2e%2e|\.\.%2f|\.\.%5c|%252e|\.\.;|\(s\()`)},
	{"looking for secrets", regexp.MustCompile(`(?i)/(\.env|\.git|\.aws|\.ssh|wp-config|web\.config|id_rsa|backup\.(zip|sql|tar))`)},
	{"code injection", regexp.MustCompile(`(?i)(\$\{jndi|%24%7bjndi|\$\{|%24%7b|<\?php|cmd\.exe|powershell|/bin/(ba)?sh|union(\+|%20|\s)+select|;\s*(wget|curl|id)\b|%3b(wget|curl|id)\b|\|(wget|curl|id)\b)`)},
	{"looking for admin pages", regexp.MustCompile(`(?i)/(wp-login|wp-admin|xmlrpc\.php|phpmyadmin|manager/html|cgi-bin|actuator|_layouts/|owa/|autodiscover|remote/login|dana-na|global-protect|geoserver|solr/|boaform)`)},
}

// attackSign names what a request looks like. It is only a label in the
// dashboard: strangers are kept out whether or not a pattern matches.
func attackSign(r *http.Request) string {
	s := r.URL.EscapedPath() + "?" + r.URL.RawQuery
	for _, a := range attackSigns {
		if a.re.MatchString(s) {
			return a.name
		}
	}
	return ""
}

// clean makes text from strangers safe to store and show.
func clean(s string, max int) string {
	s = strings.Map(func(r rune) rune {
		// control characters, and marks that flip text direction or hide text
		if r < 32 || r == 127 || r >= 0x202A && r <= 0x202E || r >= 0x2066 && r <= 0x2069 || r == 0x200B || r == 0xFFFD {
			return -1
		}
		return r
	}, strings.TrimSpace(s))
	if rs := []rune(s); len(rs) > max {
		s = string(rs[:max]) + "…"
	}
	return s
}

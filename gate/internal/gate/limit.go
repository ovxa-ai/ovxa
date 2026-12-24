package gate

import (
	"net/netip"
	"sync"
	"time"
)

// limiter allows max calls per minute for each network and kind of action.
type limiter struct {
	mu    sync.Mutex
	start time.Time
	n     map[string]int
}

func (l *limiter) allow(kind string, ip netip.Addr, max int, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.n == nil || now.Sub(l.start) >= time.Minute || now.Before(l.start) {
		l.start, l.n = now, map[string]int{}
	}
	k := kind + "|" + network(ip)
	if l.n[k] >= max || len(l.n) > 100_000 {
		return false
	}
	l.n[k]++
	return true
}

package gate

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync"
	"time"
)

// Port protects something that isn't a web page, like Remote Desktop. It opens
// for an address only while a known device from that address is active. This is
// weaker than the web door: everyone behind the same address shares it.
type Port struct {
	Listen string `json:"listen"` // ":3389"
	To     string `json:"to"`     // "10.0.0.5:3389"
}

func (s *Site) servePort(ctx context.Context, p Port) error {
	ln, err := net.Listen("tcp", p.Listen)
	if err != nil {
		return fmt.Errorf("port %s: %w", p.Listen, err)
	}
	context.AfterFunc(ctx, func() { ln.Close() })
	go s.acceptPort(ctx, ln, p.To)
	return nil
}

func (s *Site) acceptPort(ctx context.Context, ln net.Listener, to string) {
	for {
		c, err := ln.Accept()
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			time.Sleep(50 * time.Millisecond)
			continue
		}
		go s.pipe(ctx, c, to)
	}
}

func (s *Site) pipe(ctx context.Context, c net.Conn, to string) {
	defer c.Close()
	ap, err := netip.ParseAddrPort(c.RemoteAddr().String())
	if err != nil {
		return
	}
	until := s.portOpen(ap.Addr().Unmap().WithZone(""))
	if until == nil {
		return
	}
	up, err := net.DialTimeout("tcp", to, 10*time.Second)
	if err != nil {
		s.log.Printf("%s: %s did not answer: %v", s.cfg.Host, to, err)
		return
	}
	defer up.Close()
	shut := func() { c.Close(); up.Close() }
	defer context.AfterFunc(until, shut)()
	defer context.AfterFunc(ctx, shut)()
	var wg sync.WaitGroup
	wg.Go(func() { io.Copy(up, c); halfClose(up) })
	wg.Go(func() { io.Copy(c, up); halfClose(c) })
	wg.Wait()
}

func halfClose(c net.Conn) {
	if t, ok := c.(*net.TCPConn); ok {
		t.CloseWrite()
	}
}

// portOpen returns nil when the address may not connect, or a context that
// ends when the permission does.
func (s *Site) portOpen(ip netip.Addr) context.Context {
	s.mu.Lock()
	defer s.mu.Unlock()
	if u, ok := s.unlocked[ip]; ok && s.now().Sub(u.at) <= unlockLife {
		return s.deviceContextLocked(u.device)
	}
	if s.st.Mode == Learning {
		return s.strangeC
	}
	s.st.Blocked++
	s.dirty = true
	return nil
}

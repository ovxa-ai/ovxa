package gate

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// Token kinds. The kind is part of the MAC, so a token made for one purpose is
// never accepted for another.
const (
	kindTicket  = "ticket"  // this browser proved its key
	kindSealed  = "sealed"  // this browser proved its hardware key (DBSC)
	kindPending = "pending" // learning: this browser just signed in to the app
	kindChecked = "checked" // learning: already compared with an anonymous request
	kindNonce   = "nonce"
)

var b64 = base64.RawURLEncoding

var errToken = errors.New("invalid token")

type claims struct {
	Device string `json:"d,omitempty"`
	Epoch  int    `json:"e,omitempty"`
	Net    string `json:"n,omitempty"`
	Label  string `json:"l,omitempty"`
	How    string `json:"h,omitempty"`
	Rand   string `json:"r,omitempty"`
	Issued int64  `json:"t"`
}

func (c claims) age(now time.Time) time.Duration { return now.Sub(time.Unix(c.Issued, 0)) }

// signer makes and checks short tokens with HMAC-SHA256.
type signer struct{ key []byte }

func (s signer) mac(kind, payload string) []byte {
	m := hmac.New(sha256.New, s.key)
	m.Write([]byte("ovxa-gate/1/" + kind + "\x00" + payload))
	return m.Sum(nil)
}

func (s signer) make(kind string, c claims) string {
	raw, err := json.Marshal(c)
	if err != nil {
		panic(err) // claims holds only strings and numbers
	}
	p := b64.EncodeToString(raw)
	return p + "." + b64.EncodeToString(s.mac(kind, p))
}

func (s signer) open(kind, tok string, now time.Time, maxAge time.Duration) (claims, error) {
	var c claims
	if len(tok) > 2048 {
		return c, errToken
	}
	p, sig, ok := strings.Cut(tok, ".")
	if !ok {
		return c, errToken
	}
	got, err := b64.DecodeString(sig)
	if err != nil || !hmac.Equal(got, s.mac(kind, p)) {
		return c, errToken
	}
	raw, err := b64.DecodeString(p)
	if err != nil || json.Unmarshal(raw, &c) != nil {
		return c, errToken
	}
	if a := c.age(now); a > maxAge || a < -time.Minute {
		return c, errToken
	}
	return c, nil
}

func randomID(n int) string {
	b := make([]byte, n)
	rand.Read(b) // never fails; crashes the program if the system has no randomness
	return b64.EncodeToString(b)
}

const codeAlphabet = "23456789ABCDEFGHJKMNPQRSTVWXYZ"

// newCode returns a one-time code a person can read aloud: about 58 bits.
func newCode() string {
	out := make([]byte, 0, 14)
	for len(out) < 14 {
		if len(out) == 4 || len(out) == 9 {
			out = append(out, '-')
			continue
		}
		var b [1]byte
		rand.Read(b[:])
		if int(b[0]) < 256-256%len(codeAlphabet) {
			out = append(out, codeAlphabet[int(b[0])%len(codeAlphabet)])
		}
	}
	return string(out)
}

func hashCode(code string) string {
	clean := strings.Map(func(r rune) rune {
		if r == '-' || r == ' ' {
			return -1
		}
		return r
	}, strings.ToUpper(strings.TrimSpace(code)))
	h := sha256.Sum256([]byte("ovxa-gate/code/" + clean))
	return b64.EncodeToString(h[:])
}

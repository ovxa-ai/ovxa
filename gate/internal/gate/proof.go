package gate

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"math/big"
	"strings"
	"sync"
	"time"
)

const nonceLife = 2 * time.Minute

var errProof = errors.New("proof rejected")

// parseKey reads an uncompressed P-256 point: 0x04 || X || Y, base64url.
func parseKey(s string) (*ecdsa.PublicKey, error) {
	raw, err := b64.DecodeString(s)
	if err != nil {
		return nil, errProof
	}
	return ecdsa.ParseUncompressedPublicKey(elliptic.P256(), raw)
}

// verifySig checks a WebCrypto / JWS style signature (r || s) over msg.
func verifySig(pub *ecdsa.PublicKey, msg []byte, sig string) bool {
	raw, err := b64.DecodeString(sig)
	if err != nil || len(raw) != 64 {
		return false
	}
	h := sha256.Sum256(msg)
	return ecdsa.Verify(pub, h[:], new(big.Int).SetBytes(raw[:32]), new(big.Int).SetBytes(raw[32:]))
}

// proofMessage is what a browser signs. Host and purpose are inside, so a
// signature made for one site or action can't be used for another.
func proofMessage(purpose, host, id, nonce, detail string) []byte {
	return []byte(strings.Join([]string{"OVXA-GATE-1", purpose, host, id, nonce, detail}, "\n"))
}

// nonces makes sure each challenge is used once. Only challenges that came with
// a valid signature are remembered, so strangers can't fill the memory.
type nonces struct {
	mu   sync.Mutex
	used map[string]time.Time
}

func (n *nonces) spend(nonce string, now time.Time) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.used == nil {
		n.used = map[string]time.Time{}
	}
	for k, t := range n.used {
		if now.Sub(t) > 2*nonceLife {
			delete(n.used, k)
		}
	}
	if _, seen := n.used[nonce]; seen {
		return false
	}
	n.used[nonce] = now
	return true
}

// dbscProof is the part of a "dbsc+jwt" that the gate needs.
// Format: https://www.w3.org/TR/dbsc/ section "DBSC Proof JWT Syntax".
type dbscProof struct {
	Challenge string
	Key       string // set on registration only, same encoding as parseKey
	signed    []byte
	sig       string
}

func parseDBSC(header string) (dbscProof, error) {
	var p dbscProof
	tok := strings.Trim(strings.TrimSpace(header), `"`)
	if len(tok) > 4096 {
		return p, errProof
	}
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return p, errProof
	}
	var head struct {
		Alg string `json:"alg"`
		Typ string `json:"typ"`
		JWK *struct {
			Kty string `json:"kty"`
			Crv string `json:"crv"`
			X   string `json:"x"`
			Y   string `json:"y"`
		} `json:"jwk"`
	}
	var body struct {
		JTI string `json:"jti"`
	}
	h, err1 := b64.DecodeString(parts[0])
	b, err2 := b64.DecodeString(parts[1])
	if err1 != nil || err2 != nil || json.Unmarshal(h, &head) != nil || json.Unmarshal(b, &body) != nil {
		return p, errProof
	}
	if head.Alg != "ES256" || head.Typ != "dbsc+jwt" {
		return p, errProof
	}
	if head.JWK != nil {
		x, err1 := b64.DecodeString(head.JWK.X)
		y, err2 := b64.DecodeString(head.JWK.Y)
		if err1 != nil || err2 != nil || head.JWK.Kty != "EC" || head.JWK.Crv != "P-256" || len(x) != 32 || len(y) != 32 {
			return p, errProof
		}
		p.Key = b64.EncodeToString(append(append([]byte{4}, x...), y...))
	}
	p.Challenge, p.signed, p.sig = body.JTI, []byte(parts[0]+"."+parts[1]), parts[2]
	return p, nil
}

func (p dbscProof) verify(key string) bool {
	pub, err := parseKey(key)
	return err == nil && verifySig(pub, p.signed, p.sig)
}

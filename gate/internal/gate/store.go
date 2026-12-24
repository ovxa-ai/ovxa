package gate

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

type Mode string

const (
	Learning Mode = "learning"
	Locked   Mode = "locked"
)

// Device is one browser on one computer or phone.
type Device struct {
	ID       string    `json:"id"`
	Label    string    `json:"label"`   // the name typed into the app's own login, or by an owner
	Browser  string    `json:"browser"` // "Chrome · Windows"
	Key      string    `json:"key"`
	Sealed   string    `json:"sealed,omitempty"` // public half of a key held in the device's hardware
	How      string    `json:"how"`              // login, login-confirmed, session, invite, request
	Revoked  bool      `json:"revoked,omitempty"`
	Epoch    int       `json:"epoch"`
	Created  time.Time `json:"created"`
	LastSeen time.Time `json:"lastSeen"`
	LastIP   string    `json:"lastIP"`
	// Networks where this device has already proved itself.
	Nets map[string]time.Time `json:"nets"`
}

type Owner struct {
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	Browser  string    `json:"browser"`
	Key      string    `json:"key"`
	Created  time.Time `json:"created"`
	LastSeen time.Time `json:"lastSeen"`
}

type Invite struct {
	Label   string    `json:"label"`
	Expires time.Time `json:"expires"`
}

type JoinRequest struct {
	ID      string    `json:"id"`
	Name    string    `json:"name"`
	Browser string    `json:"browser"`
	Key     string    `json:"key"`
	IP      string    `json:"ip"`
	Match   string    `json:"match"` // shown on both screens
	At      time.Time `json:"at"`
}

// Window is a deliberate opening for a machine that can't hold a device key.
type Window struct {
	ID      string    `json:"id"`
	Path    string    `json:"path"`           // path prefix, on whole segments
	From    string    `json:"from,omitempty"` // CIDR; empty means everyone
	Note    string    `json:"note,omitempty"`
	Created time.Time `json:"created"`
}

// Machine is a program (not a browser) seen while learning.
type Machine struct {
	IP    string    `json:"ip"`
	Path  string    `json:"path"`
	Agent string    `json:"agent"`
	Count int       `json:"count"`
	Last  time.Time `json:"last"`
}

// Visitor is an address that never showed a known device.
type Visitor struct {
	IP     string    `json:"ip"`
	First  time.Time `json:"first"`
	Last   time.Time `json:"last"`
	Count  int       `json:"count"`
	Paths  []string  `json:"paths"`
	Attack string    `json:"attack,omitempty"`
}

type Event struct {
	At   time.Time `json:"at"`
	What string    `json:"what"`
	Who  string    `json:"who,omitempty"`
	More string    `json:"more,omitempty"`
	By   string    `json:"by,omitempty"`
}

type siteState struct {
	Secret   []byte                  `json:"secret"`
	Mode     Mode                    `json:"mode"`
	Since    time.Time               `json:"since"`
	Devices  map[string]*Device      `json:"devices"`
	Invites  map[string]Invite       `json:"invites"`
	Requests map[string]*JoinRequest `json:"requests"`
	Windows  []Window                `json:"windows"`
	Machines map[string]*Machine     `json:"machines"`
	Visitors map[string]*Visitor     `json:"visitors"`
	Blocked  int                     `json:"blocked"`
	Events   []Event                 `json:"events"`
	NewestAt time.Time               `json:"newestDeviceAt"`
	Sealed   bool                    `json:"directAccessClosed"` // owner confirmed the app can't be reached around the gate
}

type ownerState struct {
	Secret []byte            `json:"secret"`
	Owners map[string]*Owner `json:"owners"`
}

func newSecret() []byte {
	b := make([]byte, 32)
	rand.Read(b)
	return b
}

// loadJSON reads path into v. A missing file is fine; a damaged one is not,
// because starting empty would silently forget who is allowed in.
func loadJSON(path string, v any) error {
	raw, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := json.Unmarshal(raw, v); err != nil {
		return fmt.Errorf("%s is damaged: %w", path, err)
	}
	return nil
}

// saveJSON replaces path in one step, so a crash leaves the old or the new
// file and never half of one.
func saveJSON(path string, v any) error {
	raw, err := json.MarshalIndent(v, "", " ")
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".tmp-*") // created with mode 0600
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(raw)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

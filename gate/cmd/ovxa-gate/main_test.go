package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestOptions(t *testing.T) {
	c, err := options("run", []string{"-site", "erp.example.com", "-to", "http://10.0.0.5", "-port", ":3389=10.0.0.5:3389", "-behind-proxy", "10.0.0.1"})
	if err != nil || c.Sites[0].Host != "erp.example.com" || c.Sites[0].Ports[0].To != "10.0.0.5:3389" || c.BehindProxy[0] != "10.0.0.1" {
		t.Fatal(c, err)
	}
	for name, a := range map[string][]string{
		"nothing": {}, "no address": {"-site", "x"}, "bad port": {"-site", "x", "-to", "http://y", "-port", "3389"}, "stray word": {"-site", "x", "-to", "http://y", "lock"},
	} {
		if _, err := options("run", a); err == nil {
			t.Error(name, "was accepted")
		}
	}
	f := filepath.Join(t.TempDir(), "c.json")
	os.WriteFile(f, []byte(`{"sites":[{"site":"a.test","to":"http://x"}],"lissten":":1"}`), 0o600)
	if _, err := options("run", []string{"-config", f}); err == nil {
		t.Error("a misspelled option was accepted")
	}
}

func TestUnitFile(t *testing.T) {
	bin, err := exec.LookPath("systemd-analyze")
	if err != nil {
		t.Skip("systemd-analyze is not here")
	}
	f := filepath.Join(t.TempDir(), "ovxa-gate.service")
	u := strings.Replace(unit, "@CREDENTIALS@", "LoadCredential=cert:/etc/cert.pem\n", 1)
	os.WriteFile(f, []byte(strings.Replace(u, "/usr/local/bin/ovxa-gate", "/bin/true", 1)), 0o644)
	out, err := exec.Command(bin, "verify", f).CombinedOutput()
	if err != nil || strings.Contains(string(out), "Unknown") {
		t.Errorf("%v\n%s", err, out)
	}
}

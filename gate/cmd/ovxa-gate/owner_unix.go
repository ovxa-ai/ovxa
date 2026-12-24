//go:build unix

package main

import (
	"os"
	"path/filepath"
	"syscall"
)

// matchOwner gives the new invite to the user the service runs as, because the
// command is usually typed by root.
func matchOwner(data string) error {
	st, err := os.Stat(filepath.Join(data, "owners.json"))
	if err != nil {
		return err
	}
	u, ok := st.Sys().(*syscall.Stat_t)
	if !ok || int(u.Uid) == os.Geteuid() {
		return nil
	}
	return os.Chown(filepath.Join(data, "owner-invite.json"), int(u.Uid), int(u.Gid))
}

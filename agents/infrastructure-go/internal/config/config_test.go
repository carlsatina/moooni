package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func env(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func TestDefaultsAndOverrides(t *testing.T) {
	c, err := Load(env(map[string]string{"MOOONI_URL": "https://m.test/", "MOOONI_API_KEY": "k", "MOOONI_HOST_ID": "h1",
		"MOOONI_INTERVAL": "15s", "MOOONI_DOCKER": "false", "MOOONI_BUFFER_MAX_MB": "8"}))
	if err != nil {
		t.Fatal(err)
	}
	if c.Endpoint != "https://m.test" || c.HostID != "h1" || c.Interval != 15*time.Second || c.Docker || c.BufferMaxBytes != 8<<20 || c.HeartbeatEvery != time.Minute {
		t.Fatalf("%+v", c)
	}
}

func TestValidation(t *testing.T) {
	_, err := Load(env(map[string]string{"MOOONI_URL": "ftp://x", "MOOONI_INTERVAL": "1s"}))
	for _, want := range []string{"http://", "MOOONI_API_KEY", "MOOONI_INTERVAL"} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("missing %q in %v", want, err)
		}
	}
}

func TestHostRootIdentity(t *testing.T) {
	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "etc"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "etc/hostname"), []byte("web-1\n"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "etc/machine-id"), []byte("abc123\n"), 0o644)
	c, err := Load(env(map[string]string{"MOOONI_URL": "http://m", "MOOONI_API_KEY": "k", "MOOONI_HOST_ROOT": root}))
	if err != nil || c.Hostname != "web-1" || c.HostID != "abc123" {
		t.Fatalf("%+v %v", c, err)
	}
}

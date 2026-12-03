package collect

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
)

func TestCPUPercentFromDeltas(t *testing.T) {
	a := cpu.TimesStat{User: 100, System: 50, Idle: 800, Iowait: 50}
	b := cpu.TimesStat{User: 130, System: 60, Idle: 850, Iowait: 60}
	c := cpuPercent(a, b) // Δ: user 30, system 10, idle 50, iowait 10 → total 100
	if c.UsagePct != 40 || c.UserPct != 30 || c.SystemPct != 10 || c.IowaitPct != 10 {
		t.Fatalf("%+v", c)
	}
}

func TestCounterResetIsNotNegative(t *testing.T) {
	if delta(100, 10) != 0 || rate(100, 10, 5) != 0 || rate(0, 500, 5) != 100 {
		t.Fatal("delta/rate")
	}
}

// fakeDocker serves the three Engine API endpoints the collector uses on a real Unix socket.
func fakeDocker(t *testing.T, cpuTotal *uint64, sysTotal *uint64, rx *uint64) string {
	sock := filepath.Join(t.TempDir(), "docker.sock")
	l, err := net.Listen("unix", sock)
	if err != nil {
		t.Skip("unix sockets unavailable:", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/version", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"Version":"27.1.0"}`)) })
	mux.HandleFunc("/containers/json", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`[{"Id":"aaa","Names":["/web"],"Image":"nginx","State":"running","Labels":{"com.docker.compose.project":"shop","com.docker.compose.service":"web"}},
		                     {"Id":"bbb","Names":["/old"],"Image":"redis","State":"exited","Labels":{}}]`))
	})
	mux.HandleFunc("/containers/", func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/json"):
			_, _ = w.Write([]byte(`{"RestartCount":2,"State":{"StartedAt":"2026-12-01T00:00:00Z","Health":{"Status":"healthy"}}}`))
		case strings.HasSuffix(r.URL.Path, "/stats"):
			if r.URL.Query().Get("one-shot") != "true" {
				t.Error("stats must be one-shot")
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"cpu_stats":    map[string]any{"cpu_usage": map[string]any{"total_usage": *cpuTotal}, "system_cpu_usage": *sysTotal, "online_cpus": 2},
				"memory_stats": map[string]any{"usage": 300 << 20, "limit": 1 << 30, "stats": map[string]any{"inactive_file": 100 << 20}},
				"networks":     map[string]any{"eth0": map[string]any{"rx_bytes": *rx, "tx_bytes": 0}},
				"blkio_stats":  map[string]any{"io_service_bytes_recursive": []any{map[string]any{"op": "Read", "value": 0}}},
			})
		}
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { _ = srv.Close() })
	return sock
}

func TestDockerCollector(t *testing.T) {
	cpuTotal, sysTotal, rx := uint64(1_000), uint64(100_000), uint64(0)
	d := NewDocker(fakeDocker(t, &cpuTotal, &sysTotal, &rx))
	ctx := context.Background()
	if v, err := d.Version(ctx); err != nil || v != "27.1.0" {
		t.Fatalf("version %q %v", v, err)
	}
	if _, err := d.Collect(ctx); err != nil { // first sample primes deltas
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	cpuTotal, sysTotal, rx = 11_000, 200_000, 5_000 // container used 10k of 100k system ticks on 2 CPUs → 20 %
	m, err := d.Collect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(m.Containers) != 2 || m.DockerVersion != "27.1.0" {
		t.Fatalf("%+v", m)
	}
	old, web := m.Containers[0], m.Containers[1] // sorted by name
	if web.Name != "web" || web.CPUPct != 20 || web.MemUsed != 200<<20 || web.MemPct != 19.53 || web.Restarts != 2 ||
		web.Health != "healthy" || web.ComposeProject != "shop" || web.ComposeService != "web" || web.NetRxBps <= 0 {
		t.Fatalf("web: %+v", web)
	}
	if old.State != "exited" || old.CPUPct != 0 || old.Health != "" || old.StartedAt != "" {
		t.Fatalf("exited container: %+v", old)
	}
}

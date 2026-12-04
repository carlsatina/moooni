package collect

import (
	"context"
	"encoding/binary"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func frame(stream byte, s string) []byte {
	h := make([]byte, 8)
	h[0] = stream
	binary.BigEndian.PutUint32(h[4:], uint32(len(s)))
	return append(h, s...)
}

// fakeLogs serves /containers/{id}/logs from an in-memory list of (time, stream, text) honoring `since`.
type fakeLogs struct {
	mu    sync.Mutex
	lines map[string][]struct {
		t      time.Time
		stream byte
		text   string
	}
	tty    map[string]bool
	sinces []string
}

func (f *fakeLogs) add(id string, t time.Time, stream byte, text string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lines[id] = append(f.lines[id], struct {
		t      time.Time
		stream byte
		text   string
	}{t, stream, text})
}

func (f *fakeLogs) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/") // containers/{id}/logs
	if len(parts) != 3 || parts[2] != "logs" {
		http.NotFound(w, r)
		return
	}
	id := parts[1]
	since := r.URL.Query().Get("since")
	f.mu.Lock()
	f.sinces = append(f.sinces, since)
	sec, _ := strconv.ParseFloat(since, 64)
	// Docker compares `since` at second granularity: return everything from the start of that second.
	from := time.Unix(int64(sec), 0)
	var body []byte
	for _, l := range f.lines[id] {
		if l.t.Before(from) {
			continue
		}
		line := l.t.UTC().Format(time.RFC3339Nano) + " " + l.text + "\n"
		if f.tty[id] {
			body = append(body, line...)
		} else if len(line) > 40 { // long lines arrive split over two frames
			body = append(body, frame(l.stream, line[:20])...)
			body = append(body, frame(l.stream, line[20:])...)
		} else {
			body = append(body, frame(l.stream, line)...)
		}
	}
	f.mu.Unlock()
	_, _ = w.Write(body)
}

func TestContainerLogs(t *testing.T) {
	f := &fakeLogs{lines: map[string][]struct {
		t      time.Time
		stream byte
		text   string
	}{}, tty: map[string]bool{"tty1": true}}
	srv := httptest.NewServer(f)
	defer srv.Close()
	d := NewDocker(srv.URL)
	d.inspect["tty1"] = inspectInfo{state: "running", tty: true}
	cs := []Container{
		{ID: "web1", Name: "web", State: "running", ComposeService: "web"},
		{ID: "tty1", Name: "shell", State: "running"},
		{ID: "gone", Name: "old", State: "exited"},
		{ID: "agt", Name: "moooni-agent", State: "running"},
	}
	opts := LogOptions{Exclude: []string{"moooni-agent"}}
	ctx := context.Background()
	before := time.Now().Add(-time.Minute)
	f.add("web1", before, 1, "history must not be replayed")

	if got := d.Logs(ctx, cs, opts); len(got) != 0 { // first poll registers containers only
		t.Fatalf("first poll: %+v", got)
	}
	time.Sleep(5 * time.Millisecond)
	t1 := time.Now()
	f.add("web1", t1, 1, `{"level":"info","msg":"listening on :8080"}`)
	f.add("web1", t1.Add(time.Millisecond), 2, "ERROR could not connect to database at postgres:5432 (connection refused)")
	f.add("tty1", t1, 1, "WARNING: low disk space")
	f.add("agt", t1, 1, "agent line")
	got := d.Logs(ctx, cs, opts)
	if len(got) != 3 {
		t.Fatalf("second poll: %d lines %+v", len(got), got)
	}
	byMsg := map[string]LogLine{}
	for _, l := range got {
		byMsg[l.Message] = l
	}
	if l := byMsg[`{"level":"info","msg":"listening on :8080"}`]; l.Severity != "INFO" || l.Stream != "stdout" || l.Container.Name != "web" {
		t.Fatalf("info line: %+v", l)
	}
	if l := byMsg["ERROR could not connect to database at postgres:5432 (connection refused)"]; l.Severity != "ERROR" || l.Stream != "stderr" {
		t.Fatalf("split error line: %+v", l)
	}
	if l := byMsg["WARNING: low disk space"]; l.Severity != "WARN" || l.Container.ID != "tty1" {
		t.Fatalf("tty line: %+v", l)
	}
	// Same-second overlap is not duplicated; only the new line arrives.
	t2 := t1.Add(2 * time.Millisecond)
	f.add("web1", t2, 1, "level=debug cache warmed")
	got = d.Logs(ctx, cs, opts)
	if len(got) != 1 || got[0].Severity != "DEBUG" {
		t.Fatalf("third poll: %+v", got)
	}
	if !strings.Contains(f.sinces[len(f.sinces)-1], fmt.Sprint(t2.Unix())) {
		t.Fatalf("since %v", f.sinces)
	}
	// A container that stopped is forgotten.
	d.Logs(ctx, cs[:1], opts)
	if _, ok := d.logPos["tty1"]; ok {
		t.Fatal("stopped container position kept")
	}
}

func TestSeverity(t *testing.T) {
	for msg, want := range map[string]string{
		"GET /health 200":                          "INFO",
		`{"level":"error","msg":"boom"}`:           "ERROR",
		"level=warn msg=slow":                      "WARN",
		"panic: runtime error: index out of range": "ERROR",
		"[debug] cache miss":                       "DEBUG",
		"user errorless flow":                      "INFO",
	} {
		if got := Severity(msg); got != want {
			t.Errorf("%q: %s, want %s", msg, got, want)
		}
	}
}

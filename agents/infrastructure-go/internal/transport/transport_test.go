package transport

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"moooni/agent/internal/event"
)

type fakeServer struct {
	mu       sync.Mutex
	status   int
	received []string // event ids, in arrival order
	auth     []string
}

func (f *fakeServer) handler(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.auth = append(f.auth, r.Header.Get("Authorization"))
	if f.status != http.StatusAccepted {
		if f.status == http.StatusTooManyRequests {
			w.Header().Set("Retry-After", "1")
		}
		w.WriteHeader(f.status)
		return
	}
	zr, err := gzip.NewReader(r.Body)
	if err != nil || r.Header.Get("Content-Encoding") != "gzip" {
		w.WriteHeader(400)
		return
	}
	var body struct{ Events []event.Event }
	_ = json.NewDecoder(zr).Decode(&body)
	for _, e := range body.Events {
		f.received = append(f.received, e.EventID)
	}
	w.WriteHeader(http.StatusAccepted)
	_, _ = w.Write([]byte(`{"accepted":1,"rejected":[]}`))
}

func (f *fakeServer) set(s int) { f.mu.Lock(); f.status = s; f.mu.Unlock() }
func (f *fakeServer) ids() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.received...)
}

func events(n int) []event.Event {
	out := make([]event.Event, n)
	for i := range out {
		out[i] = event.New("METRIC", time.Now(), map[string]int{"i": i})
	}
	return out
}

func setup(t *testing.T, maxBytes int64) (*fakeServer, *Transport, *DiskBuffer) {
	f := &fakeServer{status: http.StatusAccepted}
	srv := httptest.NewServer(http.HandlerFunc(f.handler))
	t.Cleanup(srv.Close)
	buf, err := NewDiskBuffer(t.TempDir(), maxBytes)
	if err != nil {
		t.Fatal(err)
	}
	tr := New(Options{Endpoint: srv.URL, APIKey: "mk_agt_test", Buffer: buf, MinBackoff: time.Millisecond, MaxBackoff: 5 * time.Millisecond})
	return f, tr, buf
}

func TestDeliversGzipWithKey(t *testing.T) {
	f, tr, _ := setup(t, 1<<20)
	ev := events(3)
	tr.Deliver(context.Background(), ev)
	if got := f.ids(); len(got) != 3 || got[0] != ev[0].EventID {
		t.Fatalf("received %v", got)
	}
	if f.auth[0] != "Bearer mk_agt_test" {
		t.Fatalf("auth header %q", f.auth[0])
	}
}

func TestSplitsLargeBatches(t *testing.T) {
	f, tr, _ := setup(t, 1<<20)
	tr.Deliver(context.Background(), events(1200))
	if len(f.ids()) != 1200 || len(f.auth) != 3 {
		t.Fatalf("got %d events in %d requests", len(f.ids()), len(f.auth))
	}
}

func TestOutageBuffersToDiskAndBackfillsInOrder(t *testing.T) {
	f, tr, buf := setup(t, 1<<20)
	f.set(http.StatusServiceUnavailable)
	var sent []string
	for i := 0; i < 5; i++ { // five collection cycles during an outage
		ev := events(2)
		for _, e := range ev {
			sent = append(sent, e.EventID)
		}
		tr.Deliver(context.Background(), ev)
		time.Sleep(6 * time.Millisecond)
	}
	if n, _ := buf.Stats(); n != 5 {
		t.Fatalf("expected 5 buffered batches, got %d", n)
	}
	f.set(http.StatusAccepted)
	time.Sleep(6 * time.Millisecond)
	live := events(1)
	tr.Deliver(context.Background(), live) // reconnect: live batch first, then backfill oldest-first
	got := f.ids()
	if len(got) != 11 || got[0] != live[0].EventID {
		t.Fatalf("got %d events, first %v", len(got), got[:1])
	}
	for i, id := range sent {
		if got[i+1] != id {
			t.Fatalf("backfill out of order at %d", i)
		}
	}
	if n, _ := buf.Stats(); n != 0 {
		t.Fatalf("buffer not drained: %d", n)
	}
}

func TestBufferCapDropsOldest(t *testing.T) {
	dir := t.TempDir()
	buf, _ := NewDiskBuffer(dir, 1000)
	for i := 0; i < 10; i++ {
		if err := buf.Put(make([]byte, 300)); err != nil {
			t.Fatal(err)
		}
	}
	n, bytes := buf.Stats()
	if n != 3 || bytes != 900 || buf.Dropped.Load() != 7 {
		t.Fatalf("n=%d bytes=%d dropped=%d", n, bytes, buf.Dropped.Load())
	}
	_ = buf.Put(make([]byte, 2000)) // larger than the cap: dropped, nothing evicted
	if n2, _ := buf.Stats(); n2 != 3 || buf.Dropped.Load() != 8 {
		t.Fatalf("oversized batch handling: n=%d dropped=%d", n2, buf.Dropped.Load())
	}
}

func TestBufferSurvivesRestartAndCleansPartialWrites(t *testing.T) {
	dir := t.TempDir()
	b1, _ := NewDiskBuffer(dir, 1<<20)
	_ = b1.Put([]byte("one"))
	_ = os.WriteFile(filepath.Join(dir, "x.batch.gz.tmp"), []byte("partial"), 0o600)
	b2, _ := NewDiskBuffer(dir, 1<<20)
	body, done, ok := b2.Oldest()
	if !ok || string(body) != "one" {
		t.Fatalf("got %q %v", body, ok)
	}
	done()
	if _, err := os.Stat(filepath.Join(dir, "x.batch.gz.tmp")); !os.IsNotExist(err) {
		t.Fatal("partial write not removed")
	}
	if n, _ := b2.Stats(); n != 0 {
		t.Fatal("not deleted after delivery")
	}
}

func TestRejectedKeyDropsAndPauses(t *testing.T) {
	f, tr, buf := setup(t, 1<<20)
	f.set(http.StatusUnauthorized)
	tr.Deliver(context.Background(), events(2))
	if n, _ := buf.Stats(); n != 0 {
		t.Fatal("401 must not fill the buffer")
	}
	if !tr.backingOff() {
		t.Fatal("expected a pause after 401")
	}
}

func TestRetryAfterIsHonoured(t *testing.T) {
	f, tr, _ := setup(t, 1<<20)
	f.set(http.StatusTooManyRequests)
	tr.Deliver(context.Background(), events(1))
	tr.mu.Lock()
	wait := time.Until(tr.retryAt)
	tr.mu.Unlock()
	if wait < 900*time.Millisecond {
		t.Fatalf("Retry-After ignored: %v", wait)
	}
}

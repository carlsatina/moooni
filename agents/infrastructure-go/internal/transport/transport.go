// Package transport delivers events to Moooni: batches, gzip, exponential backoff with jitter, Retry-After,
// and a bounded on-disk buffer that is replayed (oldest first) when the server is reachable again.
package transport

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strconv"
	"sync"
	"time"

	"moooni/agent/internal/event"
)

const maxPerRequest = 500

type Options struct {
	Endpoint   string
	APIKey     string
	UserAgent  string
	Buffer     *DiskBuffer
	Client     *http.Client
	Logger     *slog.Logger
	MinBackoff time.Duration // default 1s
	MaxBackoff time.Duration // default 5m
}

type Transport struct {
	o        Options
	url      string
	mu       sync.Mutex
	retryAt  time.Time
	failures int
	sdk      map[string]string

	Sent     int64 // events delivered (including replayed ones)
	Buffered int64 // batches written to the disk buffer
}

func New(o Options) *Transport {
	if o.Client == nil {
		o.Client = &http.Client{Timeout: 30 * time.Second}
	}
	if o.MinBackoff == 0 {
		o.MinBackoff = time.Second
	}
	if o.MaxBackoff == 0 {
		o.MaxBackoff = 5 * time.Minute
	}
	if o.Logger == nil {
		o.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Transport{o: o, url: o.Endpoint + "/api/v1/ingest/events", sdk: map[string]string{"name": "moooni-agent", "version": o.UserAgent}}
}

func (t *Transport) encode(events []event.Event) ([]byte, error) {
	var buf bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
	if err := json.NewEncoder(zw).Encode(map[string]any{"sdk": t.sdk, "events": events}); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// Deliver sends events now if possible; otherwise (backing off, or delivery fails retryably) they go to the buffer.
// It never blocks longer than one HTTP request per chunk and never returns events to the caller.
func (t *Transport) Deliver(ctx context.Context, events []event.Event) {
	for len(events) > 0 {
		n := min(len(events), maxPerRequest)
		chunk := events[:n]
		events = events[n:]
		body, err := t.encode(chunk)
		if err != nil {
			t.o.Logger.Error("encode batch", "err", err)
			continue
		}
		if t.backingOff() {
			t.buffer(body)
			continue
		}
		switch res := t.post(ctx, body); res.outcome {
		case delivered:
			t.mu.Lock()
			t.Sent += int64(n)
			t.mu.Unlock()
		case retry:
			t.buffer(body)
		case drop:
			t.o.Logger.Warn("batch rejected by server; dropped", "status", res.status)
		}
	}
	t.Replay(ctx, 20)
}

// Replay sends up to max buffered batches, oldest first, while the server accepts them.
func (t *Transport) Replay(ctx context.Context, max int) {
	if t.o.Buffer == nil {
		return
	}
	for i := 0; i < max && !t.backingOff() && ctx.Err() == nil; i++ {
		body, done, ok := t.o.Buffer.Oldest()
		if !ok {
			return
		}
		switch res := t.post(ctx, body); res.outcome {
		case delivered, drop:
			done()
		case retry:
			return
		}
	}
}

func (t *Transport) backingOff() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return time.Now().Before(t.retryAt)
}

func (t *Transport) buffer(body []byte) {
	if t.o.Buffer == nil {
		return
	}
	if err := t.o.Buffer.Put(body); err != nil {
		t.o.Logger.Error("buffer batch", "err", err)
		return
	}
	t.mu.Lock()
	t.Buffered++
	t.mu.Unlock()
}

type outcome int

const (
	delivered outcome = iota
	retry
	drop
)

type result struct {
	outcome outcome
	status  int
}

func (t *Transport) post(ctx context.Context, body []byte) result {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.url, bytes.NewReader(body))
	if err != nil {
		return result{drop, 0}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Content-Encoding", "gzip")
	req.Header.Set("Authorization", "Bearer "+t.o.APIKey)
	req.Header.Set("User-Agent", "moooni-agent/"+t.o.UserAgent)
	res, err := t.o.Client.Do(req)
	if err != nil {
		t.backoff(0)
		if !errors.Is(err, context.Canceled) {
			t.o.Logger.Debug("send failed", "err", err)
		}
		return result{retry, 0}
	}
	defer res.Body.Close()
	payload, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	switch {
	case res.StatusCode == http.StatusAccepted || res.StatusCode == http.StatusOK:
		t.mu.Lock()
		t.failures = 0
		t.mu.Unlock()
		var r struct {
			Rejected []struct {
				Index     int    `json:"index"`
				Reason    string `json:"reason"`
				Retryable bool   `json:"retryable"`
			} `json:"rejected"`
		}
		if json.Unmarshal(payload, &r) == nil && len(r.Rejected) > 0 {
			t.o.Logger.Warn("events rejected", "count", len(r.Rejected), "first", r.Rejected[0].Reason)
		}
		return result{delivered, res.StatusCode}
	case res.StatusCode == http.StatusTooManyRequests || res.StatusCode >= 500:
		t.backoff(retryAfter(res.Header.Get("Retry-After")))
		return result{retry, res.StatusCode}
	case res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden:
		// Revoked/expired key: don't hammer the server, don't fill the disk. Try again later.
		t.mu.Lock()
		t.retryAt = time.Now().Add(5 * time.Minute)
		t.mu.Unlock()
		t.o.Logger.Error("ingestion key rejected; check MOOONI_API_KEY", "status", res.StatusCode)
		return result{drop, res.StatusCode}
	default:
		return result{drop, res.StatusCode} // 400/413/415: retrying won't help
	}
}

func retryAfter(v string) time.Duration {
	if s, err := strconv.Atoi(v); err == nil && s > 0 {
		return time.Duration(s) * time.Second
	}
	return 0
}

func (t *Transport) backoff(server time.Duration) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.failures++
	exp := t.o.MinBackoff << min(t.failures-1, 16)
	if exp > t.o.MaxBackoff || exp <= 0 {
		exp = t.o.MaxBackoff
	}
	wait := time.Duration(rand.Int64N(int64(exp)) + 1) // full jitter
	if server > wait {
		wait = server
	}
	t.retryAt = time.Now().Add(wait)
}

// Status for logs and the agent's own heartbeat.
func (t *Transport) Status() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	s := fmt.Sprintf("sent=%d buffered_batches=%d failures=%d", t.Sent, t.Buffered, t.failures)
	if t.o.Buffer != nil {
		n, b := t.o.Buffer.Stats()
		s += fmt.Sprintf(" on_disk=%d (%d bytes) dropped=%d", n, b, t.o.Buffer.Dropped.Load())
	}
	return s
}

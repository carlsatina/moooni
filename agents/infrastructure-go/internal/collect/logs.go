package collect

import (
	"bufio"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// LogLine is one line of a container's stdout/stderr, sent as a LOG event.
type LogLine struct {
	Time      time.Time
	Container Container
	Stream    string // stdout | stderr
	Message   string
	Severity  string
}

// LogOptions limit what is read per poll. Container log collection is opt-in (MOOONI_DOCKER_LOGS).
type LogOptions struct {
	Include        []string // container name prefixes; empty = all running containers
	Exclude        []string // container name prefixes to skip (e.g. the agent itself)
	MaxLinesPerRun int      // per container per poll
	MaxLineBytes   int
}

const defaultMaxLineBytes = 16 << 10

var (
	levelError = regexp.MustCompile(`(?i)\b(error|err|fatal|panic|crit(ical)?|emerg(ency)?|alert)\b|"level":\s*"(error|fatal|panic)"|level=(error|fatal|panic)`)
	levelWarn  = regexp.MustCompile(`(?i)\b(warn(ing)?)\b|"level":\s*"warn(ing)?"|level=warn(ing)?`)
	levelDebug = regexp.MustCompile(`(?i)"level":\s*"(debug|trace)"|level=(debug|trace)|^\s*\[?(debug|trace)\]?\b`)
)

// Severity guesses the level of an application log line (structured fields first, then keywords). Stream is not
// used: many programs log everything to stderr.
func Severity(msg string) string {
	switch {
	case levelError.MatchString(msg):
		return "ERROR"
	case levelWarn.MatchString(msg):
		return "WARN"
	case levelDebug.MatchString(msg):
		return "DEBUG"
	}
	return "INFO"
}

func (o LogOptions) wants(name string) bool {
	for _, p := range o.Exclude {
		if strings.HasPrefix(name, p) {
			return false
		}
	}
	if len(o.Include) == 0 {
		return true
	}
	for _, p := range o.Include {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

// Logs returns new log lines of the running containers in `cs` since the previous call. A container seen for the
// first time starts at "now" (no history is replayed); lines with a timestamp not after the last one read are
// skipped, so the overlap of Docker's second-granularity `since` never duplicates lines.
func (d *Docker) Logs(ctx context.Context, cs []Container, o LogOptions) []LogLine {
	if o.MaxLinesPerRun <= 0 {
		o.MaxLinesPerRun = 1000
	}
	if o.MaxLineBytes <= 0 {
		o.MaxLineBytes = defaultMaxLineBytes
	}
	now := time.Now()
	var out []LogLine
	live := map[string]bool{}
	for _, c := range cs {
		if c.State != "running" || !o.wants(c.Name) {
			continue
		}
		live[c.ID] = true
		d.mu.Lock()
		last, seen := d.logPos[c.ID]
		tty := d.inspect[c.ID].tty
		d.mu.Unlock()
		if !seen {
			d.mu.Lock()
			d.logPos[c.ID] = now
			d.mu.Unlock()
			continue
		}
		lines, newest, err := d.readLogs(ctx, c, last, tty, o)
		if err != nil {
			continue
		}
		out = append(out, lines...)
		if newest.After(last) {
			d.mu.Lock()
			d.logPos[c.ID] = newest
			d.mu.Unlock()
		}
	}
	d.mu.Lock()
	for id := range d.logPos {
		if !live[id] {
			delete(d.logPos, id)
		}
	}
	d.mu.Unlock()
	return out
}

func (d *Docker) readLogs(ctx context.Context, c Container, last time.Time, tty bool, o LogOptions) ([]LogLine, time.Time, error) {
	since := fmt.Sprintf("%d.%09d", last.Unix(), last.Nanosecond())
	path := fmt.Sprintf("/containers/%s/logs?stdout=1&stderr=1&timestamps=1&since=%s&tail=%d", c.ID, since, o.MaxLinesPerRun)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, d.base+path, nil)
	if err != nil {
		return nil, last, err
	}
	res, err := d.client.Do(req)
	if err != nil {
		return nil, last, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
		return nil, last, fmt.Errorf("docker logs %s: %s", c.Name, res.Status)
	}
	body := io.LimitReader(res.Body, 32<<20)
	var out []LogLine
	newest := last
	add := func(stream, raw string) {
		raw = strings.TrimRight(raw, "\r\n")
		ts, msg, ok := strings.Cut(raw, " ")
		if !ok {
			return
		}
		t, err := time.Parse(time.RFC3339Nano, ts)
		if err != nil || !t.After(last) || strings.TrimSpace(msg) == "" {
			return
		}
		if len(msg) > o.MaxLineBytes {
			msg = msg[:o.MaxLineBytes]
		}
		if t.After(newest) {
			newest = t
		}
		out = append(out, LogLine{Time: t, Container: c, Stream: stream, Message: msg, Severity: Severity(msg)})
	}
	if tty {
		sc := bufio.NewScanner(body)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			add("stdout", sc.Text())
		}
		return out, newest, nil
	}
	// Multiplexed stream: 8-byte frame header (stream, 0, 0, 0, uint32 big-endian size), then the payload. A frame
	// normally holds one line (with its timestamp), but long lines may span frames; reassemble per stream.
	pending := map[string]*strings.Builder{"stdout": {}, "stderr": {}}
	hdr := make([]byte, 8)
	for {
		if _, err := io.ReadFull(body, hdr); err != nil {
			break
		}
		stream := "stdout"
		if hdr[0] == 2 {
			stream = "stderr"
		}
		size := binary.BigEndian.Uint32(hdr[4:])
		buf := make([]byte, size)
		if _, err := io.ReadFull(body, buf); err != nil {
			break
		}
		b := pending[stream]
		b.Write(buf)
		for {
			s := b.String()
			i := strings.IndexByte(s, '\n')
			if i < 0 {
				if b.Len() > 1<<20 { // runaway line without newline
					add(stream, s)
					b.Reset()
				}
				break
			}
			add(stream, s[:i])
			rest := s[i+1:]
			b.Reset()
			b.WriteString(rest)
		}
	}
	for stream, b := range pending {
		if b.Len() > 0 {
			add(stream, b.String())
		}
	}
	return out, newest, nil
}

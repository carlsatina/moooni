package transport

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync/atomic"
	"time"
)

// DiskBuffer keeps gzip-encoded batches as files while the server is unreachable, oldest first,
// capped in total size: when full, the oldest batches are deleted (and counted as dropped).
type DiskBuffer struct {
	dir     string
	max     int64
	seq     atomic.Uint64
	Dropped atomic.Int64 // batches dropped because the buffer was full
}

const suffix = ".batch.gz"

func NewDiskBuffer(dir string, maxBytes int64) (*DiskBuffer, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	// Remove partial writes from a crash.
	tmp, _ := filepath.Glob(filepath.Join(dir, "*.tmp"))
	for _, f := range tmp {
		_ = os.Remove(f)
	}
	return &DiskBuffer{dir: dir, max: maxBytes}, nil
}

type file struct {
	name string
	size int64
}

func (b *DiskBuffer) list() []file {
	entries, err := os.ReadDir(b.dir)
	if err != nil {
		return nil
	}
	out := make([]file, 0, len(entries))
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), suffix) {
			continue
		}
		if info, err := e.Info(); err == nil {
			out = append(out, file{e.Name(), info.Size()})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].name < out[j].name }) // names start with a timestamp
	return out
}

// Put stores one batch (atomically: temp file + rename) and enforces the size cap.
func (b *DiskBuffer) Put(body []byte) error {
	if int64(len(body)) > b.max {
		b.Dropped.Add(1)
		return nil
	}
	name := fmt.Sprintf("%020d-%06d%s", time.Now().UnixNano(), b.seq.Add(1)%1_000_000, suffix)
	tmp := filepath.Join(b.dir, name+".tmp")
	if err := os.WriteFile(tmp, body, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, filepath.Join(b.dir, name)); err != nil {
		return err
	}
	files := b.list()
	var total int64
	for _, f := range files {
		total += f.size
	}
	for i := 0; total > b.max && i < len(files); i++ {
		if os.Remove(filepath.Join(b.dir, files[i].name)) == nil {
			total -= files[i].size
			b.Dropped.Add(1)
		}
	}
	return nil
}

// Oldest returns the oldest batch and a function that deletes it once delivered.
func (b *DiskBuffer) Oldest() (body []byte, done func(), ok bool) {
	for _, f := range b.list() {
		p := filepath.Join(b.dir, f.name)
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		return data, func() { _ = os.Remove(p) }, true
	}
	return nil, nil, false
}

// Stats: number of batches and bytes currently buffered.
func (b *DiskBuffer) Stats() (n int, bytes int64) {
	for _, f := range b.list() {
		n++
		bytes += f.size
	}
	return
}

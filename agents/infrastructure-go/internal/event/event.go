// Package event is the Moooni telemetry envelope (docs/protocol/telemetry-v1.md).
package event

import (
	"crypto/rand"
	"fmt"
	"time"
)

type Event struct {
	SchemaVersion int            `json:"schema_version"`
	EventID       string         `json:"event_id"`
	EventType     string         `json:"event_type"`
	Timestamp     string         `json:"timestamp"`
	Environment   string         `json:"environment,omitempty"`
	HostID        string         `json:"host_id,omitempty"`
	ContainerID   string         `json:"container_id,omitempty"`
	Service       string         `json:"service,omitempty"`
	Severity      string         `json:"severity,omitempty"`
	Data          any            `json:"data"`
	Attributes    map[string]any `json:"attributes,omitempty"`
}

func New(eventType string, ts time.Time, data any) Event {
	return Event{SchemaVersion: 1, EventID: UUIDv7(ts), EventType: eventType, Timestamp: ts.UTC().Format(time.RFC3339Nano), Data: data}
}

// UUIDv7 (time-ordered) as recommended by the protocol.
func UUIDv7(ts time.Time) string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	ms := uint64(ts.UnixMilli())
	b[0], b[1], b[2], b[3], b[4], b[5] = byte(ms>>40), byte(ms>>32), byte(ms>>24), byte(ms>>16), byte(ms>>8), byte(ms)
	b[6] = (b[6] & 0x0f) | 0x70
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

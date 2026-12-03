package event

import (
	"regexp"
	"testing"
	"time"
)

func TestUUIDv7(t *testing.T) {
	re := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	a, b := UUIDv7(time.UnixMilli(1000)), UUIDv7(time.UnixMilli(2000))
	if !re.MatchString(a) || a >= b {
		t.Fatalf("%s %s", a, b)
	}
}

// Package config reads the agent configuration from environment variables (MOOONI_*), so the same binary is
// configured identically by systemd (EnvironmentFile), Docker (-e / env_file) and Kubernetes.
package config

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Endpoint          string        // MOOONI_URL, e.g. https://monitor.example.com
	APIKey            string        // MOOONI_API_KEY (an Agent ingestion key, mk_agt_…)
	HostID            string        // MOOONI_HOST_ID; default: machine id, else hostname
	Hostname          string        // MOOONI_HOSTNAME; default: os.Hostname()
	Environment       string        // MOOONI_ENVIRONMENT
	Interval          time.Duration // MOOONI_INTERVAL; metrics collection interval (default 30s, min 5s)
	HeartbeatEvery    time.Duration // MOOONI_HEARTBEAT_INTERVAL (default 60s)
	Docker            bool          // MOOONI_DOCKER (default true; skipped silently when the socket is missing)
	DockerSocket      string        // MOOONI_DOCKER_SOCKET (default /var/run/docker.sock); http(s)://host:port for a socket proxy
	BufferDir         string        // MOOONI_BUFFER_DIR; on-disk buffer while the server is unreachable
	BufferMaxBytes    int64         // MOOONI_BUFFER_MAX_MB (default 64)
	HostRoot          string        // MOOONI_HOST_ROOT; mount point of the host's / when running in a container (e.g. /host)
	ExcludeFS         []string      // MOOONI_EXCLUDE_FS; filesystem types to skip
	Debug             bool          // MOOONI_DEBUG
	DockerLogs        bool          // MOOONI_DOCKER_LOGS (default false): ship container stdout/stderr as logs
	DockerLogsEvery   time.Duration // MOOONI_DOCKER_LOGS_INTERVAL (default 10s, min 2s)
	DockerLogsInclude []string      // MOOONI_DOCKER_LOGS_INCLUDE: container name prefixes (comma-separated); empty = all
	DockerLogsExclude []string      // MOOONI_DOCKER_LOGS_EXCLUDE: container name prefixes to skip
}

func Load(getenv func(string) string) (Config, error) {
	c := Config{
		Endpoint:        strings.TrimRight(getenv("MOOONI_URL"), "/"),
		APIKey:          getenv("MOOONI_API_KEY"),
		HostID:          getenv("MOOONI_HOST_ID"),
		Hostname:        getenv("MOOONI_HOSTNAME"),
		Environment:     getenv("MOOONI_ENVIRONMENT"),
		Interval:        30 * time.Second,
		HeartbeatEvery:  60 * time.Second,
		Docker:          true,
		DockerSocket:    "/var/run/docker.sock",
		DockerLogsEvery: 10 * time.Second,
		BufferDir:       getenv("MOOONI_BUFFER_DIR"),
		BufferMaxBytes:  64 << 20,
		HostRoot:        getenv("MOOONI_HOST_ROOT"),
		ExcludeFS: []string{"tmpfs", "devtmpfs", "overlay", "squashfs", "proc", "sysfs", "cgroup", "cgroup2", "nsfs",
			"autofs", "devpts", "mqueue", "tracefs", "debugfs", "securityfs", "pstore", "bpf", "fusectl", "configfs",
			"binfmt_misc", "hugetlbfs", "rpc_pipefs", "fuse.lxcfs", "efivarfs", "ramfs", "nfsd"},
	}
	var errs []error
	if c.Endpoint == "" {
		errs = append(errs, errors.New("MOOONI_URL is required"))
	} else if !strings.HasPrefix(c.Endpoint, "http://") && !strings.HasPrefix(c.Endpoint, "https://") {
		errs = append(errs, errors.New("MOOONI_URL must start with http:// or https://"))
	}
	if c.APIKey == "" {
		errs = append(errs, errors.New("MOOONI_API_KEY is required"))
	}
	dur := func(key string, def, min time.Duration) time.Duration {
		v := getenv(key)
		if v == "" {
			return def
		}
		d, err := time.ParseDuration(v)
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", key, err))
			return def
		}
		if d < min {
			errs = append(errs, fmt.Errorf("%s must be at least %s", key, min))
			return def
		}
		return d
	}
	c.Interval = dur("MOOONI_INTERVAL", c.Interval, 5*time.Second)
	c.HeartbeatEvery = dur("MOOONI_HEARTBEAT_INTERVAL", c.HeartbeatEvery, 10*time.Second)
	if v := getenv("MOOONI_DOCKER"); v != "" {
		c.Docker = v == "1" || strings.EqualFold(v, "true") || strings.EqualFold(v, "yes")
	}
	c.DockerLogs = getenv("MOOONI_DOCKER_LOGS") == "1" || strings.EqualFold(getenv("MOOONI_DOCKER_LOGS"), "true")
	c.DockerLogsEvery = dur("MOOONI_DOCKER_LOGS_INTERVAL", c.DockerLogsEvery, 2*time.Second)
	c.DockerLogsInclude = list(getenv("MOOONI_DOCKER_LOGS_INCLUDE"))
	c.DockerLogsExclude = list(getenv("MOOONI_DOCKER_LOGS_EXCLUDE"))
	if v := getenv("MOOONI_DOCKER_SOCKET"); v != "" {
		c.DockerSocket = v
	}
	if v := getenv("MOOONI_BUFFER_MAX_MB"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 1 || n > 10240 {
			errs = append(errs, errors.New("MOOONI_BUFFER_MAX_MB must be 1-10240"))
		} else {
			c.BufferMaxBytes = n << 20
		}
	}
	if v := getenv("MOOONI_EXCLUDE_FS"); v != "" {
		c.ExcludeFS = strings.Split(v, ",")
	}
	c.Debug = getenv("MOOONI_DEBUG") == "1" || strings.EqualFold(getenv("MOOONI_DEBUG"), "true")
	if c.Hostname == "" && c.HostRoot != "" {
		// In a container os.Hostname() is the container's; the host's name is in its /etc/hostname.
		if b, err := os.ReadFile(c.HostRoot + "/etc/hostname"); err == nil {
			c.Hostname = strings.TrimSpace(string(b))
		}
	}
	if c.Hostname == "" {
		c.Hostname, _ = os.Hostname()
	}
	if c.HostID == "" {
		c.HostID = machineID(c.HostRoot)
	}
	if c.HostID == "" {
		c.HostID = c.Hostname
	}
	if len(c.HostID) > 128 {
		c.HostID = c.HostID[:128]
	}
	return c, errors.Join(errs...)
}

// machineID returns the systemd/dbus machine id (stable across reboots and hostname changes).
func machineID(root string) string {
	for _, p := range []string{"/etc/machine-id", "/var/lib/dbus/machine-id"} {
		if b, err := os.ReadFile(root + p); err == nil {
			if id := strings.TrimSpace(string(b)); id != "" {
				return id
			}
		}
	}
	return ""
}

func list(v string) []string {
	var out []string
	for _, p := range strings.Split(v, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

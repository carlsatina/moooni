// moooni-agent: host and container metrics for Moooni. Configuration: MOOONI_* environment variables
// (see internal/config). Runs as an unprivileged user; Docker access via the docker group or a socket proxy.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"moooni/agent/internal/collect"
	"moooni/agent/internal/config"
	"moooni/agent/internal/event"
	"moooni/agent/internal/transport"
)

var version = "dev" // set with -ldflags "-X main.version=…"

func main() {
	showVersion := flag.Bool("version", false, "print the version and exit")
	once := flag.Bool("once", false, "collect one sample, print it as JSON and exit (no sending)")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}
	cfg, err := config.Load(os.Getenv)
	if err != nil && !*once {
		fmt.Fprintln(os.Stderr, "configuration error:", err)
		os.Exit(2)
	}
	level := slog.LevelInfo
	if cfg.Debug {
		level = slog.LevelDebug
	}
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
	if cfg.HostRoot != "" {
		// gopsutil reads /proc, /sys, /etc… of the host when the agent runs in a container.
		for k, p := range map[string]string{"HOST_PROC": "/proc", "HOST_SYS": "/sys", "HOST_ETC": "/etc", "HOST_VAR": "/var", "HOST_RUN": "/run", "HOST_DEV": "/dev", "HOST_ROOT": ""} {
			if os.Getenv(k) == "" {
				_ = os.Setenv(k, cfg.HostRoot+p)
			}
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	host := collect.NewHost(cfg.HostRoot, cfg.ExcludeFS)
	var docker *collect.Docker
	if cfg.Docker {
		docker = collect.NewDocker(cfg.DockerSocket)
	}
	if *once {
		host.Collect(ctx)
		if docker != nil {
			_, _ = docker.Version(ctx)
			_, _ = docker.Collect(ctx)
		}
		time.Sleep(2 * time.Second)
		out := map[string]any{"host": host.Collect(ctx), "inventory": collect.Inventor(ctx, cfg.Hostname)}
		if docker != nil {
			if c, err := docker.Collect(ctx); err == nil {
				out["containers"] = c
			} else {
				out["docker_error"] = err.Error()
			}
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(out)
		return
	}

	buf, err := transport.NewDiskBuffer(bufferDir(cfg.BufferDir), cfg.BufferMaxBytes)
	if err != nil {
		logger.Warn("disk buffer unavailable; events are dropped while the server is unreachable", "err", err)
	}
	tr := transport.New(transport.Options{Endpoint: cfg.Endpoint, APIKey: cfg.APIKey, UserAgent: version, Buffer: buf, Logger: logger})
	logger.Info("moooni-agent started", "version", version, "endpoint", cfg.Endpoint, "host_id", cfg.HostID, "interval", cfg.Interval, "docker", cfg.Docker, "docker_logs", cfg.DockerLogs)

	a := &agent{cfg: cfg, host: host, docker: docker, tr: tr, buf: buf, logger: logger}
	a.run(ctx)
	logger.Info("moooni-agent stopped", "status", tr.Status())
}

type agent struct {
	cfg          config.Config
	host         *collect.Host
	docker       *collect.Docker
	dockerOK     bool
	dockerTried  time.Time
	tr           *transport.Transport
	buf          *transport.DiskBuffer
	logger       *slog.Logger
	lastStatusAt time.Time
	containers   []collect.Container // from the newest container sample (log collection reads these)
}

func (a *agent) run(ctx context.Context) {
	a.host.Collect(ctx) // prime rate counters
	a.checkDocker(ctx)
	if a.dockerOK {
		_, _ = a.docker.Collect(ctx)
	}
	a.heartbeat(ctx)
	metrics := time.NewTicker(a.cfg.Interval)
	beats := time.NewTicker(a.cfg.HeartbeatEvery)
	defer metrics.Stop()
	defer beats.Stop()
	var logTick <-chan time.Time
	if a.docker != nil && a.cfg.DockerLogs {
		t := time.NewTicker(a.cfg.DockerLogsEvery)
		defer t.Stop()
		logTick = t.C
		a.logs(ctx) // registers running containers; lines are read from now on
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-beats.C:
			a.heartbeat(ctx)
		case <-metrics.C:
			a.collect(ctx)
		case <-logTick:
			a.logs(ctx)
		}
	}
}

// logs ships new container stdout/stderr lines as LOG events (MOOONI_DOCKER_LOGS).
func (a *agent) logs(ctx context.Context) {
	if !a.dockerOK {
		return
	}
	if a.containers == nil {
		c, err := a.docker.Collect(ctx)
		if err != nil {
			return
		}
		a.containers = c.Containers
	}
	lines := a.docker.Logs(ctx, a.containers, collect.LogOptions{Include: a.cfg.DockerLogsInclude, Exclude: a.cfg.DockerLogsExclude})
	if len(lines) == 0 {
		return
	}
	events := make([]event.Event, 0, len(lines))
	for _, l := range lines {
		e := a.stamp(event.New("LOG", l.Time, map[string]any{"message": l.Message, "logger": l.Container.Name}))
		e.ContainerID, e.Severity = l.Container.ID, l.Severity
		e.Service = l.Container.ComposeService
		if e.Service == "" {
			e.Service = l.Container.Name
		}
		e.Attributes = map[string]any{"container.name": l.Container.Name, "container.image": l.Container.Image, "log.stream": l.Stream}
		if l.Container.ComposeProject != "" {
			e.Attributes["compose.project"] = l.Container.ComposeProject
		}
		events = append(events, e)
	}
	a.tr.Deliver(ctx, events)
}

func (a *agent) stamp(e event.Event) event.Event {
	e.HostID, e.Environment = a.cfg.HostID, a.cfg.Environment
	return e
}

func (a *agent) collect(ctx context.Context) {
	now := time.Now()
	events := []event.Event{a.stamp(event.New("METRIC", now, a.host.Collect(ctx)))}
	if a.docker != nil {
		if !a.dockerOK && time.Since(a.dockerTried) > 5*time.Minute {
			a.checkDocker(ctx)
		}
		if a.dockerOK {
			if c, err := a.docker.Collect(ctx); err == nil {
				a.containers = c.Containers
				events = append(events, a.stamp(event.New("METRIC", now, c)))
			} else {
				a.dockerOK = false
				a.logger.Warn("docker collection failed", "err", err)
			}
		}
	}
	a.tr.Deliver(ctx, events)
	if a.cfg.Debug || time.Since(a.lastStatusAt) > time.Hour {
		a.logger.Info("status", "transport", a.tr.Status())
		a.lastStatusAt = time.Now()
	}
}

func (a *agent) checkDocker(ctx context.Context) {
	if a.docker == nil {
		return
	}
	a.dockerTried = time.Now()
	v, err := a.docker.Version(ctx)
	a.dockerOK = err == nil
	if err != nil {
		a.logger.Info("docker not available; container metrics disabled (retrying every 5 min)", "socket", a.cfg.DockerSocket, "err", err)
	} else {
		a.logger.Info("docker detected", "version", v)
	}
}

func (a *agent) heartbeat(ctx context.Context) {
	data := map[string]any{
		"agent_version": version,
		"interval_sec":  int(a.cfg.Interval.Seconds()),
		"heartbeat_sec": int(a.cfg.HeartbeatEvery.Seconds()),
		"inventory":     collect.Inventor(ctx, a.cfg.Hostname),
		"docker":        map[string]any{"enabled": a.cfg.Docker, "available": a.dockerOK},
	}
	if a.buf != nil {
		n, b := a.buf.Stats()
		data["buffer"] = map[string]any{"batches": n, "bytes": b, "dropped": a.buf.Dropped.Load()}
	}
	a.tr.Deliver(ctx, []event.Event{a.stamp(event.New("HEARTBEAT", time.Now(), data))})
}

func bufferDir(configured string) string {
	if configured != "" {
		return configured
	}
	if d := os.Getenv("STATE_DIRECTORY"); d != "" { // systemd StateDirectory=
		return filepath.Join(d, "buffer")
	}
	if err := os.MkdirAll("/var/lib/moooni-agent/buffer", 0o700); err == nil {
		return "/var/lib/moooni-agent/buffer"
	}
	return filepath.Join(os.TempDir(), "moooni-agent-buffer")
}

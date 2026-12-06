package collect

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// Container is one container in a METRIC event with kind "containers".
type Container struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Image     string `json:"image"`
	State     string `json:"state"`
	Health    string `json:"health,omitempty"`
	Restarts  int    `json:"restarts"`
	StartedAt string `json:"started_at,omitempty"`
	// Last run's outcome, for containers that are not running (exited, dead): exit code, killed for running out of
	// memory, and when it ended.
	ExitCode       *int    `json:"exit_code,omitempty"`
	OOMKilled      bool    `json:"oom_killed,omitempty"`
	FinishedAt     string  `json:"finished_at,omitempty"`
	ComposeProject string  `json:"compose_project,omitempty"`
	ComposeService string  `json:"compose_service,omitempty"`
	CPUPct         float64 `json:"cpu_pct"`
	MemUsed        uint64  `json:"mem_used"`
	MemLimit       uint64  `json:"mem_limit"`
	MemPct         float64 `json:"mem_pct"`
	NetRxBps       float64 `json:"net_rx_bps"`
	NetTxBps       float64 `json:"net_tx_bps"`
	BlkReadBps     float64 `json:"blk_read_bps"`
	BlkWriteBps    float64 `json:"blk_write_bps"`
}

type ContainerMetrics struct {
	Kind          string      `json:"kind"`
	DockerVersion string      `json:"docker_version"`
	Containers    []Container `json:"containers"`
}

// Docker reads the Docker Engine API over a Unix socket (or a socket proxy URL). Read-only endpoints only.
type Docker struct {
	base    string
	client  *http.Client
	version string
	prev    map[string]sample
	inspect map[string]inspectInfo // cached per container id + state
	logPos  map[string]time.Time   // newest log line read per container
	mu      sync.Mutex
}

type sample struct {
	at                 time.Time
	cpuTotal, sysTotal uint64
	rx, tx, rd, wr     uint64
}
type inspectInfo struct {
	state, health, startedAt string
	restarts                 int
	tty                      bool
	exitCode                 int
	oomKilled                bool
	finishedAt               string
	at                       time.Time // when it was inspected
}

// A stopped container can run and stop again between two samples without its listed state changing (for example a
// one-off job), so its inspect data is refreshed after this long.
const stoppedInspectTTL = 5 * time.Minute

const maxContainers = 200

func NewDocker(socket string) *Docker {
	d := &Docker{prev: map[string]sample{}, inspect: map[string]inspectInfo{}, logPos: map[string]time.Time{}}
	if strings.HasPrefix(socket, "http://") || strings.HasPrefix(socket, "https://") {
		d.base = strings.TrimRight(socket, "/")
		d.client = &http.Client{Timeout: 10 * time.Second}
	} else {
		d.base = "http://docker"
		d.client = &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", socket)
			},
			MaxIdleConns: 4,
		}}
	}
	return d
}

func (d *Docker) get(ctx context.Context, path string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, d.base+path, nil)
	if err != nil {
		return err
	}
	res, err := d.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
		return fmt.Errorf("docker %s: %s", path, res.Status)
	}
	return json.NewDecoder(io.LimitReader(res.Body, 16<<20)).Decode(out)
}

// Version returns the engine version, or an error when Docker is not reachable.
func (d *Docker) Version(ctx context.Context) (string, error) {
	var v struct{ Version string }
	if err := d.get(ctx, "/version", &v); err != nil {
		return "", err
	}
	d.version = v.Version
	return v.Version, nil
}

type listItem struct {
	ID     string            `json:"Id"`
	Names  []string          `json:"Names"`
	Image  string            `json:"Image"`
	State  string            `json:"State"`
	Labels map[string]string `json:"Labels"`
}

type statsResp struct {
	CPUStats struct {
		CPUUsage struct {
			TotalUsage uint64 `json:"total_usage"`
		} `json:"cpu_usage"`
		SystemCPUUsage uint64 `json:"system_cpu_usage"`
		OnlineCPUs     int    `json:"online_cpus"`
	} `json:"cpu_stats"`
	MemoryStats struct {
		Usage uint64            `json:"usage"`
		Limit uint64            `json:"limit"`
		Stats map[string]uint64 `json:"stats"`
	} `json:"memory_stats"`
	Networks map[string]struct {
		RxBytes uint64 `json:"rx_bytes"`
		TxBytes uint64 `json:"tx_bytes"`
	} `json:"networks"`
	BlkioStats struct {
		IOServiceBytesRecursive []struct {
			Op    string `json:"op"`
			Value uint64 `json:"value"`
		} `json:"io_service_bytes_recursive"`
	} `json:"blkio_stats"`
}

func (d *Docker) Collect(ctx context.Context) (ContainerMetrics, error) {
	var list []listItem
	if err := d.get(ctx, "/containers/json?all=1", &list); err != nil {
		return ContainerMetrics{}, err
	}
	if len(list) > maxContainers {
		list = list[:maxContainers]
	}
	out := make([]Container, len(list))
	sem := make(chan struct{}, 4)
	var wg sync.WaitGroup
	live := map[string]bool{}
	for i, c := range list {
		live[c.ID] = true
		out[i] = Container{ID: c.ID, Name: strings.TrimPrefix(first(c.Names), "/"), Image: c.Image, State: c.State,
			ComposeProject: c.Labels["com.docker.compose.project"], ComposeService: c.Labels["com.docker.compose.service"]}
		wg.Add(1)
		go func(i int, c listItem) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			d.fill(ctx, &out[i], c)
		}(i, c)
	}
	wg.Wait()
	d.mu.Lock()
	for id := range d.prev {
		if !live[id] {
			delete(d.prev, id)
			delete(d.inspect, id)
		}
	}
	d.mu.Unlock()
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return ContainerMetrics{Kind: "containers", DockerVersion: d.version, Containers: out}, nil
}

func (d *Docker) fill(ctx context.Context, c *Container, item listItem) {
	d.mu.Lock()
	info, ok := d.inspect[item.ID]
	d.mu.Unlock()
	if !ok || info.state != item.State || (item.State != "running" && time.Since(info.at) > stoppedInspectTTL) {
		var in struct {
			RestartCount int `json:"RestartCount"`
			Config       struct {
				Tty bool `json:"Tty"`
			} `json:"Config"`
			State struct {
				StartedAt  string `json:"StartedAt"`
				FinishedAt string `json:"FinishedAt"`
				ExitCode   int    `json:"ExitCode"`
				OOMKilled  bool   `json:"OOMKilled"`
				Health     *struct {
					Status string `json:"Status"`
				} `json:"Health"`
			} `json:"State"`
		}
		if err := d.get(ctx, "/containers/"+item.ID+"/json", &in); err == nil {
			info = inspectInfo{state: item.State, restarts: in.RestartCount, startedAt: in.State.StartedAt, tty: in.Config.Tty,
				exitCode: in.State.ExitCode, oomKilled: in.State.OOMKilled, finishedAt: in.State.FinishedAt, at: time.Now()}
			if in.State.Health != nil {
				info.health = in.State.Health.Status
			}
			d.mu.Lock()
			d.inspect[item.ID] = info
			d.mu.Unlock()
		}
	}
	c.Restarts = info.restarts
	if item.State == "running" { // health and start time describe the current run only
		c.StartedAt, c.Health = info.startedAt, info.health
	}
	if (item.State == "exited" || item.State == "dead") && inspected(info) { // the last run's outcome; created containers never ran
		code := info.exitCode
		c.ExitCode, c.OOMKilled, c.FinishedAt = &code, info.oomKilled, info.finishedAt
	}
	if item.State != "running" {
		return
	}
	var s statsResp
	if err := d.get(ctx, "/containers/"+item.ID+"/stats?stream=false&one-shot=true", &s); err != nil {
		return
	}
	applyStats(c, s, d, item.ID, time.Now())
}

func applyStats(c *Container, s statsResp, d *Docker, id string, now time.Time) {
	cache := s.MemoryStats.Stats["inactive_file"] // cgroup v2
	if cache == 0 {
		cache = s.MemoryStats.Stats["total_inactive_file"] // cgroup v1
	}
	c.MemUsed = s.MemoryStats.Usage - min(cache, s.MemoryStats.Usage)
	c.MemLimit = s.MemoryStats.Limit
	if c.MemLimit > 0 {
		c.MemPct = round(float64(c.MemUsed) / float64(c.MemLimit) * 100)
	}
	cur := sample{at: now, cpuTotal: s.CPUStats.CPUUsage.TotalUsage, sysTotal: s.CPUStats.SystemCPUUsage}
	for _, n := range s.Networks {
		cur.rx += n.RxBytes
		cur.tx += n.TxBytes
	}
	for _, b := range s.BlkioStats.IOServiceBytesRecursive {
		switch strings.ToLower(b.Op) {
		case "read":
			cur.rd += b.Value
		case "write":
			cur.wr += b.Value
		}
	}
	d.mu.Lock()
	p, ok := d.prev[id]
	d.prev[id] = cur
	d.mu.Unlock()
	if !ok {
		return
	}
	cpus := s.CPUStats.OnlineCPUs
	if cpus == 0 {
		cpus = 1
	}
	if sysD := delta(p.sysTotal, cur.sysTotal); sysD > 0 {
		c.CPUPct = round(float64(delta(p.cpuTotal, cur.cpuTotal)) / float64(sysD) * float64(cpus) * 100)
	}
	if sec := now.Sub(p.at).Seconds(); sec > 0 {
		c.NetRxBps, c.NetTxBps = rate(p.rx, cur.rx, sec), rate(p.tx, cur.tx, sec)
		c.BlkReadBps, c.BlkWriteBps = rate(p.rd, cur.rd, sec), rate(p.wr, cur.wr, sec)
	}
}

func first(s []string) string {
	if len(s) == 0 {
		return ""
	}
	return s[0]
}

// inspected reports whether inspect data was read (a failed inspect leaves the zero value, which must not read as exit 0).
func inspected(i inspectInfo) bool { return !i.at.IsZero() }

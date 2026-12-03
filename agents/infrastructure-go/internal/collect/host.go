// Package collect gathers host and container metrics. Rates are computed from deltas between two samples,
// so the first sample after start reports levels only (no rates).
package collect

import (
	"context"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/load"
	"github.com/shirou/gopsutil/v4/mem"
	"github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/sensors"
)

type CPU struct {
	UsagePct  float64 `json:"usage_pct"`
	UserPct   float64 `json:"user_pct"`
	SystemPct float64 `json:"system_pct"`
	IowaitPct float64 `json:"iowait_pct"`
	StealPct  float64 `json:"steal_pct"`
	Cores     int     `json:"cores"`
}
type Load struct {
	L1  float64 `json:"l1"`
	L5  float64 `json:"l5"`
	L15 float64 `json:"l15"`
}
type Mem struct {
	Total     uint64  `json:"total"`
	Used      uint64  `json:"used"`
	Available uint64  `json:"available"`
	UsedPct   float64 `json:"used_pct"`
	SwapTotal uint64  `json:"swap_total"`
	SwapUsed  uint64  `json:"swap_used"`
}
type Disk struct {
	Mount         string  `json:"mount"`
	Device        string  `json:"device"`
	FSType        string  `json:"fstype"`
	Total         uint64  `json:"total"`
	Used          uint64  `json:"used"`
	UsedPct       float64 `json:"used_pct"`
	InodesUsedPct float64 `json:"inodes_used_pct"`
}
type DiskIO struct {
	Device    string  `json:"device"`
	ReadBps   float64 `json:"read_bps"`
	WriteBps  float64 `json:"write_bps"`
	ReadIops  float64 `json:"read_iops"`
	WriteIops float64 `json:"write_iops"`
}
type NetIO struct {
	Iface    string  `json:"iface"`
	RxBps    float64 `json:"rx_bps"`
	TxBps    float64 `json:"tx_bps"`
	RxErrors uint64  `json:"rx_errors"`
	TxErrors uint64  `json:"tx_errors"`
}
type Temp struct {
	Sensor  string  `json:"sensor"`
	Celsius float64 `json:"celsius"`
}

// HostMetrics is the data of a METRIC event with kind "host".
type HostMetrics struct {
	Kind      string   `json:"kind"`
	CPU       *CPU     `json:"cpu,omitempty"`
	Load      *Load    `json:"load,omitempty"`
	Mem       *Mem     `json:"mem,omitempty"`
	Disks     []Disk   `json:"disks"`
	DiskIO    []DiskIO `json:"disk_io"`
	Net       []NetIO  `json:"net"`
	Temps     []Temp   `json:"temps,omitempty"`
	Processes uint64   `json:"processes"`
	UptimeSec uint64   `json:"uptime_sec"`
}

// Inventory is reported with every heartbeat (server registration).
type Inventory struct {
	Hostname        string `json:"hostname"`
	OS              string `json:"os"`
	Platform        string `json:"platform"`
	PlatformVersion string `json:"platform_version"`
	Kernel          string `json:"kernel"`
	Arch            string `json:"arch"`
	CPUModel        string `json:"cpu_model"`
	Cores           int    `json:"cores"`
	MemTotal        uint64 `json:"mem_total"`
	BootTime        uint64 `json:"boot_time"`
	Virtualization  string `json:"virtualization,omitempty"`
}

type Host struct {
	root      string
	excludeFS map[string]bool
	prevCPU   *cpu.TimesStat
	prevDisk  map[string]disk.IOCountersStat
	prevNet   map[string]net.IOCountersStat
	prevAt    time.Time
}

func NewHost(root string, excludeFS []string) *Host {
	ex := map[string]bool{}
	for _, f := range excludeFS {
		ex[strings.TrimSpace(f)] = true
	}
	return &Host{root: strings.TrimRight(root, "/"), excludeFS: ex}
}

const maxDevices = 32

func (h *Host) Collect(ctx context.Context) HostMetrics {
	now := time.Now()
	m := HostMetrics{Kind: "host", Disks: []Disk{}, DiskIO: []DiskIO{}, Net: []NetIO{}}
	elapsed := now.Sub(h.prevAt).Seconds()
	havePrev := !h.prevAt.IsZero() && elapsed > 0

	if t, err := cpu.TimesWithContext(ctx, false); err == nil && len(t) == 1 {
		cur := t[0]
		if h.prevCPU != nil {
			m.CPU = cpuPercent(*h.prevCPU, cur)
		}
		h.prevCPU = &cur
	}
	if m.CPU != nil {
		m.CPU.Cores = runtime.NumCPU()
		if n, err := cpu.CountsWithContext(ctx, true); err == nil && n > 0 {
			m.CPU.Cores = n
		}
	}
	if l, err := load.AvgWithContext(ctx); err == nil {
		m.Load = &Load{round(l.Load1), round(l.Load5), round(l.Load15)}
	}
	if v, err := mem.VirtualMemoryWithContext(ctx); err == nil {
		m.Mem = &Mem{Total: v.Total, Used: v.Total - v.Available, Available: v.Available}
		if v.Total > 0 {
			m.Mem.UsedPct = round(float64(v.Total-v.Available) / float64(v.Total) * 100)
		}
		if s, err := mem.SwapMemoryWithContext(ctx); err == nil {
			m.Mem.SwapTotal, m.Mem.SwapUsed = s.Total, s.Used
		}
	}
	if parts, err := disk.PartitionsWithContext(ctx, false); err == nil {
		seen := map[string]bool{}
		for _, p := range parts {
			if h.excludeFS[p.Fstype] || seen[p.Device] || len(m.Disks) >= maxDevices {
				continue
			}
			u, err := disk.UsageWithContext(ctx, h.root+p.Mountpoint)
			if err != nil || u.Total == 0 {
				continue
			}
			seen[p.Device] = true
			m.Disks = append(m.Disks, Disk{Mount: p.Mountpoint, Device: p.Device, FSType: p.Fstype, Total: u.Total, Used: u.Used,
				UsedPct: round(u.UsedPercent), InodesUsedPct: round(u.InodesUsedPercent)})
		}
	}
	if io, err := disk.IOCountersWithContext(ctx); err == nil {
		if havePrev {
			m.DiskIO = diskRates(h.prevDisk, io, elapsed)
		}
		h.prevDisk = io
	}
	if nio, err := net.IOCountersWithContext(ctx, true); err == nil {
		cur := map[string]net.IOCountersStat{}
		for _, n := range nio {
			if n.Name == "lo" || strings.HasPrefix(n.Name, "veth") || strings.HasPrefix(n.Name, "lo0") {
				continue
			}
			cur[n.Name] = n
		}
		if havePrev {
			m.Net = netRates(h.prevNet, cur, elapsed)
		}
		h.prevNet = cur
	}
	if temps, err := sensors.TemperaturesWithContext(ctx); err == nil {
		for _, t := range temps {
			if t.Temperature > 0 && t.Temperature < 150 && len(m.Temps) < 20 {
				m.Temps = append(m.Temps, Temp{t.SensorKey, round(t.Temperature)})
			}
		}
	}
	if info, err := host.InfoWithContext(ctx); err == nil {
		m.Processes, m.UptimeSec = info.Procs, info.Uptime
	}
	h.prevAt = now
	return m
}

func Inventor(ctx context.Context, hostname string) Inventory {
	inv := Inventory{Hostname: hostname, Arch: runtime.GOARCH, Cores: runtime.NumCPU()}
	if i, err := host.InfoWithContext(ctx); err == nil {
		inv.OS, inv.Platform, inv.PlatformVersion, inv.Kernel, inv.BootTime = i.OS, i.Platform, i.PlatformVersion, i.KernelVersion, i.BootTime
		if i.VirtualizationRole == "guest" {
			inv.Virtualization = i.VirtualizationSystem
		}
		if i.KernelArch != "" {
			inv.Arch = i.KernelArch
		}
	}
	if c, err := cpu.InfoWithContext(ctx); err == nil && len(c) > 0 {
		inv.CPUModel = c[0].ModelName
	}
	if v, err := mem.VirtualMemoryWithContext(ctx); err == nil {
		inv.MemTotal = v.Total
	}
	return inv
}

func cpuPercent(a, b cpu.TimesStat) *CPU {
	total := func(t cpu.TimesStat) float64 {
		return t.User + t.System + t.Idle + t.Nice + t.Iowait + t.Irq + t.Softirq + t.Steal
	}
	d := total(b) - total(a)
	if d <= 0 {
		return &CPU{}
	}
	pct := func(x, y float64) float64 { return round(max(0, y-x) / d * 100) }
	idle := (b.Idle + b.Iowait) - (a.Idle + a.Iowait)
	return &CPU{
		UsagePct:  round(max(0, d-idle) / d * 100),
		UserPct:   pct(a.User+a.Nice, b.User+b.Nice),
		SystemPct: pct(a.System+a.Irq+a.Softirq, b.System+b.Irq+b.Softirq),
		IowaitPct: pct(a.Iowait, b.Iowait),
		StealPct:  pct(a.Steal, b.Steal),
	}
}

func diskRates(prev, cur map[string]disk.IOCountersStat, sec float64) []DiskIO {
	out := []DiskIO{}
	for name, c := range cur {
		p, ok := prev[name]
		if !ok || strings.HasPrefix(name, "loop") || strings.HasPrefix(name, "ram") {
			continue
		}
		out = append(out, DiskIO{Device: name, ReadBps: rate(p.ReadBytes, c.ReadBytes, sec), WriteBps: rate(p.WriteBytes, c.WriteBytes, sec),
			ReadIops: rate(p.ReadCount, c.ReadCount, sec), WriteIops: rate(p.WriteCount, c.WriteCount, sec)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Device < out[j].Device })
	if len(out) > maxDevices {
		out = out[:maxDevices]
	}
	return out
}

func netRates(prev, cur map[string]net.IOCountersStat, sec float64) []NetIO {
	out := []NetIO{}
	for name, c := range cur {
		p, ok := prev[name]
		if !ok {
			continue
		}
		out = append(out, NetIO{Iface: name, RxBps: rate(p.BytesRecv, c.BytesRecv, sec), TxBps: rate(p.BytesSent, c.BytesSent, sec),
			RxErrors: delta(p.Errin, c.Errin), TxErrors: delta(p.Errout, c.Errout)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Iface < out[j].Iface })
	if len(out) > maxDevices {
		out = out[:maxDevices]
	}
	return out
}

// delta handles counter resets (reboot, interface re-created): a decrease counts as 0.
func delta(a, b uint64) uint64 {
	if b < a {
		return 0
	}
	return b - a
}
func rate(a, b uint64, sec float64) float64 { return round(float64(delta(a, b)) / sec) }
func round(f float64) float64            { return float64(int64(f*100+0.5)) / 100 }

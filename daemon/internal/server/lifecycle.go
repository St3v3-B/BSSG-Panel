package server

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"panel/daemon/internal/engine"
	"panel/daemon/internal/mcproto"
	"panel/daemon/internal/metrics"
	"panel/daemon/internal/spec"
)

// ContainerName is de naam van de servercontainer.
func ContainerName(uuid string) string { return "panel-" + uuid }

func installName(uuid string) string { return "panel-" + uuid + "-install" }

// stopTimeout: stop.timeout_seconds uit de spec, anders de standaard van de daemon.
func stopTimeout(sp spec.ServerSpec, def time.Duration) time.Duration {
	if sp.Stop.TimeoutSeconds > 0 {
		return time.Duration(sp.Stop.TimeoutSeconds) * time.Second
	}
	return def
}

const mib = 1024 * 1024

func resources(l spec.Limits) engine.Resources {
	r := engine.Resources{
		NanoCPUs:  int64(l.CPUPct) * 10_000_000,
		Memory:    int64(l.MemoryMB) * mib,
		PidsLimit: int64(l.PidsOrDefault()),
	}
	switch {
	case l.SwapMB < 0:
		r.MemorySwap = -1
	default:
		r.MemorySwap = r.Memory + int64(l.SwapMB)*mib
	}
	return r
}

func (s *Server) containerConfig(sp spec.ServerSpec) engine.ContainerConfig {
	vars := sp.Vars()
	env := map[string]string{"HOME": spec.ContainerHome}
	for k, v := range vars {
		env[k] = v
	}
	var ports []engine.PortBinding
	for _, a := range sp.Allocations {
		for _, proto := range a.Protocols() {
			ports = append(ports, engine.PortBinding{HostIP: a.IP, HostPort: a.Port, ContainerPort: a.Port, Proto: proto})
		}
	}
	// Eigen netwerk per server (zie netiso.go); websites publiceren geen poorten.
	netMode := SiteNetwork(sp.UUID)
	if sp.Type == "web" {
		ports = nil
	}
	return engine.ContainerConfig{
		Name:           ContainerName(sp.UUID),
		Image:          sp.Image,
		Entrypoint:     []string{"/bin/sh", "-c"},
		Cmd:            []string{spec.Expand(sp.Startup, vars)},
		Env:            spec.EnvList(env),
		Labels:         s.m.labels(sp.UUID, RoleServer),
		User:           fmt.Sprintf("%d:%d", s.m.cfg.UID, s.m.cfg.GID),
		WorkingDir:     spec.ContainerHome,
		OpenStdin:      true,
		Mounts:         []engine.Mount{{Source: s.m.volume(sp.UUID), Target: spec.ContainerHome}},
		ReadOnlyRootfs: true,
		Tmpfs:          map[string]string{"/tmp": "rw,exec,nosuid,nodev,size=256m,mode=1777"},
		CapDrop:        []string{"ALL"},
		SecurityOpt:    []string{"no-new-privileges"},
		Resources:      resources(sp.Limits),
		Ports:          ports,
		NetworkMode:    netMode,
		Init:           true,
	}
}

// InstallCaps zijn de enige capabilities van de install-container (root, na CapDrop ALL).
// Install-scripts draaien als root in een eigen rootfs: apk/dpkg pakken uit met eigenaar en
// rechten (CHOWN, FOWNER), schrijven in /home/container dat van uid 1000 is (DAC_OVERRIDE) en
// sommige pakketscripts wisselen van gebruiker (SETUID, SETGID). Niet nodig en dus weg o.a.:
// NET_RAW (ping/raw sockets), NET_BIND_SERVICE, MKNOD, SYS_CHROOT, AUDIT_WRITE, KILL, SETPCAP,
// SETFCAP en FSETID. De PID-limiet komt uit limits.pids (zoals de server zelf).
var InstallCaps = []string{"CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID"}

func (s *Server) installConfig(sp spec.ServerSpec) engine.ContainerConfig {
	vars := sp.Vars()
	env := map[string]string{"HOME": spec.ContainerHome}
	for k, v := range vars {
		env[k] = v
	}
	r := resources(sp.Limits)
	if r.Memory < 1024*mib {
		r.Memory = 1024 * mib
	}
	r.MemorySwap = r.Memory
	return engine.ContainerConfig{
		Name:        installName(sp.UUID),
		Image:       sp.Install.Image,
		Entrypoint:  []string{"/bin/sh", "-c"},
		Cmd:         []string{sp.Install.Script},
		Env:         spec.EnvList(env),
		Labels:      s.m.labels(sp.UUID, RoleInstall),
		User:        "0:0",
		WorkingDir:  spec.ContainerHome,
		Mounts:      []engine.Mount{{Source: s.m.volume(sp.UUID), Target: spec.ContainerHome}},
		CapDrop:     []string{"ALL"},
		CapAdd:      InstallCaps,
		SecurityOpt: []string{"no-new-privileges"},
		Resources:   r,
		NetworkMode: SiteNetwork(sp.UUID),
		Init:        true,
	}
}

func (s *Server) ensureVolume() error {
	vol := s.m.volume(s.uuid)
	if err := os.MkdirAll(vol, 0o750); err != nil {
		return err
	}
	return os.Lchown(vol, s.m.cfg.UID, s.m.cfg.GID)
}

// chownTree zet de eigenaar van alles onder root op uid:gid (symlinks zelf, niet het doel).
func chownTree(root string, uid, gid int) error {
	return filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		return os.Lchown(p, uid, gid)
	})
}

// ---------- power ----------

// Power voert start/stop/restart/kill uit. De statuscontrole is synchroon; de actie zelf
// loopt op de achtergrond (202 in de API).
func (s *Server) Power(action string) error {
	s.cancelAutoRestart()
	s.mu.Lock()
	st := s.state
	installing := s.installing
	deleted := s.deleted
	s.mu.Unlock()
	if deleted {
		return ErrNotFound
	}
	switch action {
	case "start", "restart":
		if installing || st == StateInstalling {
			return &StateError{st, "installatie loopt"}
		}
		if st == StateInstallFailed {
			return &StateError{st, "installation failed; reinstall"}
		}
		if s.DiskExceeded() {
			s.measureDisk() // misschien is er intussen opgeruimd
			if s.DiskExceeded() {
				return ErrDiskExceeded
			}
		}
	case "stop", "kill":
		if installing || st == StateInstalling {
			return &StateError{st, "installatie loopt"}
		}
	default:
		return fmt.Errorf("unknown action %q", action)
	}
	go func() {
		s.opMu.Lock()
		defer s.opMu.Unlock()
		var err error
		switch action {
		case "start":
			err = s.doStart()
		case "stop":
			err = s.doStop(false)
		case "kill":
			err = s.doStop(true)
		case "restart":
			if err = s.doStop(false); err == nil {
				err = s.doStart()
			}
		}
		if err != nil && s.ctx.Err() == nil {
			s.m.log.Warn("power action failed", "uuid", s.uuid, "action", action, "err", err)
			s.DaemonMessage("error", fmt.Sprintf("%s failed: %v", action, err))
		}
	}()
	return nil
}

// doStart start de server (opMu vastgehouden).
func (s *Server) doStart() error {
	s.mu.Lock()
	st := s.state
	sp := s.spec
	running := s.run != nil
	s.mu.Unlock()
	if running || st == StateStarting || st == StateOnline || st == StateStopping {
		return nil
	}
	if st == StateInstalling || st == StateInstallFailed {
		return &StateError{st, "kan niet starten in staat " + st}
	}
	s.measureDisk()
	if s.DiskExceeded() {
		return ErrDiskExceeded
	}
	s.stopSleepListener() // poort vrijgeven vóór de container hem bindt
	s.setState(StateStarting)
	if err := s.launch(sp); err != nil {
		s.setState(StateOffline)
		return err
	}
	return nil
}

func (s *Server) launch(sp spec.ServerSpec) error {
	ctx := s.ctx
	eng := s.m.eng
	if err := s.ensureVolume(); err != nil {
		return fmt.Errorf("data-map: %w", err)
	}
	if err := spec.ApplyConfigFiles(s.m.volume(sp.UUID), sp.ConfigFiles, sp.Vars(), s.m.cfg.UID, s.m.cfg.GID); err != nil {
		return err
	}
	if err := s.m.ensureImage(ctx, sp.Image, func(l string) { s.DaemonMessage("info", l) }); err != nil {
		return fmt.Errorf("image %s: %w", sp.Image, err)
	}
	if err := eng.Remove(ctx, ContainerName(sp.UUID)); err != nil && !errors.Is(err, engine.ErrNotFound) {
		return fmt.Errorf("oude container verwijderen: %w", err)
	}
	if sp.Type == "web" {
		if err := s.m.ensureSiteNetwork(ctx, sp.UUID); err != nil {
			return err
		}
	} else if err := s.m.ensureServerNetwork(ctx, sp.UUID); err != nil {
		return err
	}
	id, err := eng.Create(ctx, s.containerConfig(sp))
	if err != nil {
		return fmt.Errorf("container aanmaken: %w", err)
	}
	if sp.Type != "web" {
		// Velocity-netwerk vóór de start, zodat de proxy zijn backends meteen bereikt.
		if err := s.m.attachProxyNetworks(ctx, sp.UUID); err != nil {
			s.DaemonMessage("warning", err.Error())
		}
	}
	att, err := eng.AttachStdin(ctx, id)
	if err != nil {
		_ = eng.Remove(context.Background(), id)
		return fmt.Errorf("stdin koppelen: %w", err)
	}
	s.mu.Lock()
	s.console.Reset()
	s.mu.Unlock()
	if err := eng.Start(ctx, id); err != nil {
		att.Close()
		_ = eng.Remove(context.Background(), id)
		return fmt.Errorf("container starten: %w", err)
	}
	if sp.Type != "web" {
		if err := s.m.connectGameContainer(ctx, sp.UUID); err != nil {
			s.DaemonMessage("warning", err.Error())
		}
	}
	info, err := eng.Inspect(ctx, id)
	if err != nil {
		info.StartedAt = time.Now()
	}
	s.attachRun(id, att, info.StartedAt)
	return nil
}

// attachRun koppelt logs, stats en het exit-signaal van een draaiende container.
func (s *Server) attachRun(id string, att engine.Attachment, startedAt time.Time) *run {
	runCtx, cancel := context.WithCancel(s.ctx)
	r := &run{id: id, att: att, cancel: cancel, done: make(chan struct{})}
	if startedAt.IsZero() {
		startedAt = time.Now()
	}
	t := startedAt.UTC()
	s.mu.Lock()
	s.run = r
	s.startedAt = &t
	s.sample = engine.StatsSample{}
	s.idleSince = time.Time{}
	s.mu.Unlock()

	logsDone := make(chan struct{})
	go func() {
		defer close(logsDone)
		rc, err := s.m.eng.Logs(runCtx, id, true)
		if err != nil {
			s.m.log.Warn("following logs failed", "uuid", s.uuid, "err", err)
			return
		}
		defer rc.Close()
		go func() { <-runCtx.Done(); rc.Close() }()
		readLines(rc, func(l string) { s.onLine(r, l) })
	}()
	go s.pumpStats(runCtx, r)
	go func() {
		defer close(r.done)
		code, err := s.m.eng.Wait(runCtx, id)
		if runCtx.Err() != nil {
			return // daemon stopt of server verwijderd: container met rust laten
		}
		oom := false
		if info, ierr := s.m.eng.Inspect(s.ctx, id); ierr == nil {
			oom = info.OOMKilled
		}
		select {
		case <-logsDone:
		case <-time.After(2 * time.Second):
		}
		cancel()
		att.Close()
		s.mu.Lock()
		var crashTail []string
		crashed := false
		stopReason := ""
		if s.run == r {
			s.run = nil
			s.startedAt = nil
			s.sample = engine.StatsSample{}
			wasStopping := s.state == StateStopping
			crashed = isCrash(wasStopping, s.sleepPending, s.diskExceeded, s.deleted, code, err, oom)
			if crashed {
				crashTail = s.console.Last(crashLogLines)
			}
			switch {
			case crashed:
				stopReason = "crash"
			case s.sleepPending:
				stopReason = "sleep"
			default:
				stopReason = "server_stop"
			}
			if s.diskExceeded {
				s.setStateLocked(StateDiskExceeded)
			} else if s.sleepPending {
				s.setStateLocked(StateSleeping)
			} else {
				s.setStateLocked(StateOffline)
			}
			if !wasStopping && (code != 0 || err != nil) {
				s.publishLocked(Msg{"event": "daemon_message", "level": "warning", "line": fmt.Sprintf("server stopped with exit code %d", code)})
			}
		}
		s.mu.Unlock()
		if stopReason != "" {
			s.reportStopped(stopReason)
		}
		if crashed {
			s.onCrash(code, oom, crashTail, t)
		}
	}()
	return r
}

func (s *Server) pumpStats(ctx context.Context, r *run) {
	for ctx.Err() == nil {
		err := s.m.eng.Stats(ctx, r.id, func(sm engine.StatsSample) {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.run != r {
				return
			}
			s.sample = sm
			metrics.StatsTicks.Add(1)
			if time.Since(s.lastStatsPub) >= s.m.cfg.StatsInterval-100*time.Millisecond {
				s.lastStatsPub = time.Now()
				s.publishLocked(statsMsg(s.statsLocked()))
			}
		})
		if err != nil && ctx.Err() == nil {
			s.m.log.Debug("stats-stream", "uuid", s.uuid, "err", err)
		}
		select {
		case <-ctx.Done():
		case <-time.After(2 * time.Second):
		}
	}
}

// doStop stopt de server (opMu vastgehouden). kill = direct SIGKILL.
func (s *Server) doStop(kill bool) error {
	s.mu.Lock()
	r := s.run
	sp := s.spec
	s.mu.Unlock()
	if r == nil {
		if s.State() == StateSleeping {
			s.stopSleepListener()
			s.setState(StateOffline)
		}
		return nil
	}
	eng := s.m.eng
	if !kill {
		s.setState(StateStopping)
		var err error
		switch {
		case sp.Stop.Type == "signal":
			err = eng.Kill(s.ctx, r.id, sp.Stop.Value)
		case sp.Stop.Value == "^C":
			err = eng.Kill(s.ctx, r.id, "SIGINT")
		default:
			err = r.write([]byte(sp.Stop.Value + "\n"))
		}
		if err == nil {
			select {
			case <-r.done:
				return nil
			case <-s.ctx.Done():
				return s.ctx.Err()
			case <-time.After(stopTimeout(sp, s.m.cfg.StopTimeout)):
				s.DaemonMessage("warning", "server did not stop in time; it will be killed")
			}
		}
	} else {
		s.setState(StateStopping)
	}
	if err := eng.Kill(s.ctx, r.id, "SIGKILL"); err != nil && !errors.Is(err, engine.ErrNotFound) {
		s.m.log.Warn("kill failed", "uuid", s.uuid, "err", err)
	}
	select {
	case <-r.done:
		return nil
	case <-time.After(30 * time.Second):
		return errors.New("container does not stop")
	}
}

// ---------- installatie ----------

// Reinstall stopt de server en draait het install-script opnieuw.
func (s *Server) Reinstall() error {
	s.mu.Lock()
	if s.installing || s.state == StateInstalling {
		s.mu.Unlock()
		return &StateError{s.state, "installatie loopt al"}
	}
	s.installing = true
	s.mu.Unlock()
	go func() {
		s.opMu.Lock()
		defer s.opMu.Unlock()
		if err := s.doStop(false); err != nil {
			s.m.log.Warn("stopping for reinstall failed", "uuid", s.uuid, "err", err)
		}
		s.doInstall(false)
	}()
	return nil
}

// doInstall draait het install-script (opMu vastgehouden).
func (s *Server) doInstall(startAfter bool) {
	s.mu.Lock()
	timeout := s.m.cfg.InstallTimeout
	if m := s.spec.Install.TimeoutMinutes; m > 0 {
		timeout = time.Duration(m) * time.Minute
	}
	s.mu.Unlock()
	ctx, cancel := context.WithTimeout(s.ctx, timeout)
	defer cancel()
	s.mu.Lock()
	s.installing = true
	s.installCancel = cancel
	s.installFailed = false
	s.installError = ""
	s.installLog.Reset()
	sp := s.spec
	s.setStateLocked(StateInstalling)
	s.mu.Unlock()
	s.persist()

	err := s.runInstall(ctx, sp)
	if s.m.ctx.Err() != nil {
		return // daemon stopt; bij de volgende start wordt dit install_failed
	}
	if cerr := chownTree(s.m.volume(s.uuid), s.m.cfg.UID, s.m.cfg.GID); cerr != nil && err == nil {
		err = fmt.Errorf("chown: %w", cerr)
	}
	s.mu.Lock()
	s.installing = false
	s.installCancel = nil
	deleted := s.deleted
	if err != nil {
		s.installFailed = true
		s.installError = err.Error()
		s.setStateLocked(StateInstallFailed)
	} else {
		now := time.Now().UTC()
		s.installedAt = &now
		s.setStateLocked(StateOffline)
	}
	s.mu.Unlock()
	if deleted {
		return
	}
	s.persist()
	if err != nil {
		s.installLine("installation failed: " + err.Error())
		s.m.rep.ReportInstall(s.uuid, false, err.Error())
		return
	}
	if sp.ServerIcon == "bssg" {
		s.seedIcon()
	}
	s.installLine("installatie klaar")
	s.m.rep.ReportInstall(s.uuid, true, "")
	go s.measureDisk()
	if startAfter {
		if err := s.doStart(); err != nil {
			s.DaemonMessage("error", "starten na installation failed: "+err.Error())
		}
	}
}

func (s *Server) runInstall(ctx context.Context, sp spec.ServerSpec) error {
	eng := s.m.eng
	if err := s.ensureVolume(); err != nil {
		return fmt.Errorf("data-map: %w", err)
	}
	if err := s.m.ensureImage(ctx, sp.Install.Image, s.installLine); err != nil {
		return fmt.Errorf("image %s: %w", sp.Install.Image, err)
	}
	name := installName(sp.UUID)
	if err := eng.Remove(ctx, name); err != nil && !errors.Is(err, engine.ErrNotFound) {
		return err
	}
	if err := s.m.ensureServerNetwork(ctx, sp.UUID); err != nil {
		return err
	}
	id, err := eng.Create(ctx, s.installConfig(sp))
	if err != nil {
		return fmt.Errorf("install-container aanmaken: %w", err)
	}
	defer func() { _ = eng.Remove(context.Background(), id) }()
	if err := eng.Start(ctx, id); err != nil {
		return fmt.Errorf("install-container starten: %w", err)
	}
	logsDone := make(chan struct{})
	go func() {
		defer close(logsDone)
		rc, err := eng.Logs(ctx, id, true)
		if err != nil {
			return
		}
		defer rc.Close()
		readLines(rc, s.installLine)
	}()
	code, err := eng.Wait(ctx, id)
	if ctx.Err() != nil {
		_ = eng.Kill(context.Background(), id, "SIGKILL")
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return errors.New("installatie duurde te lang")
		}
		return errors.New("installatie afgebroken")
	}
	select {
	case <-logsDone:
	case <-time.After(5 * time.Second):
	}
	if err != nil {
		return err
	}
	if code != 0 {
		return fmt.Errorf("install script exited with code %d", code)
	}
	return nil
}

// ---------- bijwerken en verwijderen ----------

// Update vervangt de spec. Limieten gaan direct in; de rest bij de volgende start.
func (s *Server) Update(sp spec.ServerSpec) error {
	s.mu.Lock()
	// Een spec zonder image_update (of zonder policy) laat de bestaande keuze van de eigenaar staan.
	if old := s.spec.ImageUpdate; old != nil {
		if sp.ImageUpdate == nil {
			iu := *old
			sp.ImageUpdate = &iu
		} else if sp.ImageUpdate.Policy == "" {
			sp.ImageUpdate.Policy = old.Policy
		}
	}
	s.spec = sp
	s.ready = compileReady(sp.ReadyPattern)
	s.playerMatch = CompilePlayerEvents(sp.PlayerEvents)
	r := s.run
	err := s.persistLocked()
	stop := s.evaluateDiskLocked()
	s.mu.Unlock()
	if err != nil {
		return err
	}
	if stop {
		go s.stopForDisk()
	}
	if s.State() == StateSleeping {
		go func() {
			s.opMu.Lock()
			defer s.opMu.Unlock()
			s.stopSleepListener()
			if s.Spec().Sleep == nil {
				s.setState(StateOffline)
			} else {
				s.startSleepListener() // eventueel nieuwe poort of teksten
			}
		}()
	}
	if r != nil {
		if err := s.m.eng.Update(s.ctx, r.id, resources(sp.Limits)); err != nil {
			s.m.log.Warn("updating limits failed", "uuid", s.uuid, "err", err)
		}
	}
	return nil
}

// destroy verwijdert containers, data en staat. Websockets sluiten met 4004.
func (s *Server) destroy() error {
	s.mu.Lock()
	s.deleted = true
	if s.installCancel != nil {
		s.installCancel()
	}
	s.mu.Unlock()

	s.opMu.Lock()
	defer s.opMu.Unlock()
	s.stopSleepListener()
	s.mu.Lock()
	r := s.run
	s.run = nil
	for sub := range s.subs {
		sub.Close(4004, "server verwijderd")
	}
	s.subs = map[*Sub]struct{}{}
	s.mu.Unlock()
	if r != nil {
		r.cancel()
		r.att.Close()
	}
	s.cancel()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	for _, n := range []string{ContainerName(s.uuid), installName(s.uuid)} {
		if err := s.m.eng.Remove(ctx, n); err != nil && !errors.Is(err, engine.ErrNotFound) {
			return fmt.Errorf("container %s verwijderen: %w", n, err)
		}
	}
	if err := s.m.removeSiteNetwork(ctx, s.uuid, s.IsWeb()); err != nil {
		s.m.log.Warn("site-netwerk opruimen", "uuid", s.uuid, "err", err)
	}
	s.m.forgetProxyNetworks(ctx, s.uuid)
	if err := os.RemoveAll(s.m.volume(s.uuid)); err != nil {
		return fmt.Errorf("data verwijderen: %w", err)
	}
	if err := os.Remove(s.m.statePath(s.uuid)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// seedIcon zet het Harbor-logo als server-icon.png in de servermap, alleen als er nog geen is.
// Na chownTree van de install, dus het bestand krijgt zelf de juiste eigenaar.
func (s *Server) seedIcon() {
	dir := s.m.volume(s.uuid)
	p := filepath.Join(dir, "server-icon.png")
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o644)
	if err != nil {
		return // bestaat al (of onbereikbaar): niet overschrijven
	}
	_, werr := f.Write(mcproto.LogoPNG())
	_ = f.Chown(s.m.cfg.UID, s.m.cfg.GID)
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	if werr != nil {
		_ = os.Remove(p)
	}
}

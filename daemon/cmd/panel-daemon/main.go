// Command panel-daemon is de node-daemon. Het contract staat in packages/api/openapi.yaml,
// de taak in daemon/CLAUDE.md.
package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"
	_ "time/tzdata" // Europe/Amsterdam ook in minimale containers

	"panel/daemon/internal/backup"
	"panel/daemon/internal/config"
	"panel/daemon/internal/daemon"
	"panel/daemon/internal/engine"
	"panel/daemon/internal/paneldr"
	"panel/daemon/proxy"
)

var version = "0.1.0-dev"

// commit wordt bij het bouwen gezet door install.sh (-X main.commit=<sha>).
var commit = ""

func main() {
	if len(os.Args) > 1 && os.Args[1] == "version" {
		fmt.Println(version)
		return
	}
	// Commit waaruit deze binary gebouwd is (leeg bij een ontwikkelbuild); deploy/node-update.sh wacht tot de daemon
	// na de herstart precies deze commit meldt.
	if len(os.Args) > 1 && os.Args[1] == "commit" {
		fmt.Println(commit)
		return
	}
	// Hulpprogramma's voor backups (ontsleutelen met de herstelsleutel, hersteltest in de testcontainer).
	if len(os.Args) > 1 && os.Args[1] == "backup-tool" {
		os.Exit(backup.ToolMain(os.Args[2:], os.Stdin, os.Stdout, os.Stderr))
	}
	// Panelbackups (disaster recovery): deploy/panel-backup.sh en deploy/panel-restore.sh gebruiken dit.
	if len(os.Args) > 1 && os.Args[1] == "dr" {
		os.Exit(paneldr.Main(os.Args[2:], os.Stdin, os.Stdout, os.Stderr))
	}
	level := slog.LevelInfo
	if os.Getenv("DAEMON_DEBUG") == "1" {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
	if err := run(log); err != nil {
		log.Error("daemon stopt", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return err
	}
	eng, err := engine.NewDocker()
	if err != nil {
		return fmt.Errorf("docker: %w", err)
	}
	var router proxy.Router
	if cfg.CaddyAdminURL == "" {
		log.Warn("CADDY_ADMIN_URL leeg: routes gaan naar een fake router")
		router = proxy.NewFake()
	} else {
		pc := proxy.Config{AdminURL: cfg.CaddyAdminURL, CaddyContainer: cfg.CaddyContainer, Instance: cfg.Instance, TLSAddr: cfg.CaddyTLSAddr}
		router, err = proxy.NewCaddy(pc)
		if err != nil {
			return fmt.Errorf("caddy: %w", err)
		}
	}
	d, err := daemon.New(cfg, daemon.Deps{Engine: eng, Router: router, Log: log, Version: version, Commit: commit})
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	startCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	err = d.Start(startCtx)
	cancel()
	if err != nil {
		return err
	}
	<-ctx.Done()
	log.Info("daemon stopt; containers blijven draaien")
	shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	d.Shutdown(shutCtx)
	return nil
}

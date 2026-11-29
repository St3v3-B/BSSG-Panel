package backup

// Incrementele backups naar SFTP, FTP(S) en SMB.
//
// SFTP: restic praat zelf sftp via ssh. ssh krijgt een eigen config met de vastgelegde host-sleutel
// (StrictHostKeyChecking yes, alleen dat sleuteltype), wachtwoord-auth via een askpass-script dat het
// wachtwoord uit de omgeving leest (het staat nooit in een bestand of argument), en een passwd-regel voor
// uid 1000 (ssh weigert te starten zonder). Die bestanden staan in een tijdelijke hostmap die read-only
// wordt gemount en na het commando weg is.
//
// FTP en SMB: restic heeft daar geen backend voor. Ernaast draait een kortlevende rclone-container
// (officiële image, vastgepind) met `rclone serve restic` op 127.0.0.1 in zijn eigen netwerk-namespace;
// de restic-container deelt die namespace (NetworkMode container:<id>), zodat de REST-server voor niets
// anders bereikbaar is, ook niet voor de server zelf op panel-site-<uuid>. De rclone-config staat alleen in
// de omgeving van die container (RCLONE_CONFIG_PANEL_*; het wachtwoord wordt binnen de container met
// `rclone obscure` omgezet, zoals rclone het verwacht) en nergens op schijf.

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	"panel/daemon/internal/engine"
)

// DefaultRcloneImage is de vastgepinde rclone-image (multi-arch index-digest van 1.76.0).
const DefaultRcloneImage = "rclone/rclone:1.76.0@sha256:7cbeec24a44f206067597c0368be4de90ae19a64d5113c7d1938bd737a81e466"

const (
	sshMount   = "/panel-ssh"     // ssh-bestanden in de restic-container (read-only)
	sshAlias   = "panel-backup"   // Host-naam in de ssh-config en in known_hosts (HostKeyAlias)
	rcloneAddr = "127.0.0.1:8000" // REST-server van rclone in de gedeelde netwerk-namespace
	rcloneWait = 60 * time.Second
)

var (
	reRemoteHost = regexp.MustCompile(`^[A-Za-z0-9._:\[\]-]{1,253}$`)
	reRemoteUser = regexp.MustCompile(`^[A-Za-z0-9._@\\-]{1,128}$`)
	reRemotePath = regexp.MustCompile(`^[^\x00-\x1f%"'\\]*$`)
)

// validRemote controleert een SFTP-, FTP- of SMB-locatie voor restic. Alles wat in de ssh-config of in
// rclone-argumenten terechtkomt, moet daar letterlijk blijven (geen spaties, regeleinden of %-tokens).
func validRemote(c S3) error {
	if !c.Valid() {
		return errors.New("invalid backup location")
	}
	if !reRemoteHost.MatchString(c.Host) || strings.HasPrefix(c.Host, "-") {
		return errors.New("invalid backup location host")
	}
	// SFTP: de gebruiker komt in de ssh-config; FTP/SMB: alleen in de omgeving van rclone.
	if c.Kind == "sftp" && !reRemoteUser.MatchString(c.Username) || strings.HasPrefix(c.Username, "-") || strings.ContainsAny(c.Username, "\x00\r\n") {
		return errors.New("invalid backup location user")
	}
	if c.Port < 0 || c.Port > 65535 {
		return errors.New("invalid backup location port")
	}
	for _, p := range []string{c.Path, c.Share, c.Domain} {
		if len(p) > 1024 || !reRemotePath.MatchString(p) || strings.Contains(p, "..") {
			return errors.New("invalid backup location path")
		}
	}
	if strings.ContainsAny(c.Password, "\x00\r\n") {
		return errors.New("invalid backup location password")
	}
	switch c.Kind {
	case "sftp":
		if c.HostKey == "" {
			return ErrHostKeyRequired
		}
		if _, _, _, _, err := ssh.ParseAuthorizedKey([]byte(c.HostKey)); err != nil {
			return fmt.Errorf("invalid SFTP host key: %w", err)
		}
	case "ftp", "smb":
	default:
		return fmt.Errorf("unknown backup location type %q", c.Kind)
	}
	return nil
}

// remoteDir is de map van de repository op de locatie (SMB: binnen de share).
func remoteDir(c S3, uuid string) string {
	p := path.Join(c.Path, "restic", uuid)
	if c.Kind == "smb" {
		p = path.Join(c.Share, strings.Trim(c.Path, "/"), "restic", uuid)
	}
	return p
}

func remoteRepoURL(c S3, uuid string) (string, error) {
	if err := validRemote(c); err != nil {
		return "", err
	}
	if c.Kind == "sftp" {
		return "sftp:" + sshAlias + ":" + remoteDir(c, uuid), nil
	}
	return "rest:http://" + rcloneAddr + "/", nil
}

// hostKeyAlgorithms: alleen het type van de vastgelegde sleutel (RSA: de SHA-2-handtekeningen).
func hostKeyAlgorithms(k ssh.PublicKey) string {
	if k.Type() == ssh.KeyAlgoRSA {
		return ssh.KeyAlgoRSASHA512 + "," + ssh.KeyAlgoRSASHA256
	}
	return k.Type()
}

// sshFiles zijn de bestanden in SSHDir (naam → inhoud, rechten). Geen geheimen: het wachtwoord leest
// askpass uit de omgeving.
func sshFiles(c S3, uid, gid int) (map[string]string, error) {
	if err := validRemote(c); err != nil {
		return nil, err
	}
	k, _, _, _, err := ssh.ParseAuthorizedKey([]byte(c.HostKey))
	if err != nil {
		return nil, err
	}
	port := c.Port
	if port <= 0 {
		port = 22
	}
	cfg := strings.Join([]string{
		"Host " + sshAlias,
		"  HostName " + strings.Trim(c.Host, "[]"),
		"  Port " + strconv.Itoa(port),
		"  User " + c.Username,
		"  HostKeyAlias " + sshAlias,
		"  HostKeyAlgorithms " + hostKeyAlgorithms(k),
		"  UserKnownHostsFile " + sshMount + "/known_hosts",
		"  GlobalKnownHostsFile /dev/null",
		"  StrictHostKeyChecking yes",
		"  UpdateHostKeys no",
		"  CheckHostIP no",
		"  PubkeyAuthentication no",
		"  PreferredAuthentications password,keyboard-interactive",
		"  NumberOfPasswordPrompts 1",
		"  BatchMode no",
		"  ConnectTimeout 20",
		"  ServerAliveInterval 30",
		"  ServerAliveCountMax 4",
		"  ForwardAgent no",
		"  ForwardX11 no",
		"  ClearAllForwardings yes",
		"  LogLevel ERROR",
		"",
	}, "\n")
	return map[string]string{
		"config":      cfg,
		"known_hosts": sshAlias + " " + strings.TrimSpace(string(ssh.MarshalAuthorizedKey(k))) + "\n",
		"askpass":     "#!/bin/sh\nprintf '%s\\n' \"$PANEL_SSH_PASSWORD\"\n",
		"passwd":      fmt.Sprintf("root:x:0:0::/root:/sbin/nologin\npanel:x:%d:%d::/tmp:/sbin/nologin\n", uid, gid),
	}, nil
}

// writeSSHDir maakt de tijdelijke ssh-map (eigenaar uid:gid, alleen lezen).
func (s *Service) writeSSHDir(c S3, uid, gid int) (string, error) {
	files, err := sshFiles(c, uid, gid)
	if err != nil {
		return "", err
	}
	dir, err := s.tmpDir("restic-ssh-")
	if err != nil {
		return "", err
	}
	for name, body := range files {
		mode := os.FileMode(0o444)
		if name == "askpass" {
			mode = 0o555
		}
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(body), mode); err == nil {
			err = os.Chmod(p, mode)
		}
		if err != nil {
			os.RemoveAll(dir)
			return "", err
		}
	}
	if err := os.Chmod(dir, 0o555); err != nil {
		os.RemoveAll(dir)
		return "", err
	}
	if err := os.Chown(dir, uid, gid); err != nil {
		os.RemoveAll(dir)
		return "", err
	}
	return dir, nil
}

func (s *Service) rcloneImage() string {
	if s.RcloneImage != "" {
		return s.RcloneImage
	}
	return DefaultRcloneImage
}

// rcloneScript zet het wachtwoord om naar rclones obscure-vorm (binnen de container, nooit op schijf)
// en start de REST-server. $0 is het doel (panel:<map>).
const rcloneScript = `set -e
RCLONE_CONFIG_PANEL_PASS=$(printf '%s' "$PANEL_REMOTE_PASSWORD" | rclone obscure -)
export RCLONE_CONFIG_PANEL_PASS
unset PANEL_REMOTE_PASSWORD
exec rclone serve restic --addr ` + rcloneAddr + ` --log-level NOTICE "$0"`

// rcloneContainer is de rclone-container voor een FTP- of SMB-repository.
func rcloneContainer(sp resticSpec, image string) (engine.ContainerConfig, error) {
	c := sp.Repo.S3
	if err := validRemote(c); err != nil {
		return engine.ContainerConfig{}, err
	}
	port := c.Port
	env := []string{"HOME=/tmp", "RCLONE_CONFIG=/dev/null", "TZ=Europe/Amsterdam",
		"RCLONE_CONFIG_PANEL_TYPE=" + c.Kind, "RCLONE_CONFIG_PANEL_HOST=" + strings.Trim(c.Host, "[]"),
		"RCLONE_CONFIG_PANEL_USER=" + c.Username, "PANEL_REMOTE_PASSWORD=" + c.Password}
	switch c.Kind {
	case "ftp":
		if port <= 0 {
			port = 21
		}
		if c.FTPTLS {
			env = append(env, "RCLONE_CONFIG_PANEL_EXPLICIT_TLS=true")
		}
	case "smb":
		if port <= 0 {
			port = 445
		}
		if c.Domain != "" {
			env = append(env, "RCLONE_CONFIG_PANEL_DOMAIN="+c.Domain)
		}
	default:
		return engine.ContainerConfig{}, fmt.Errorf("rclone: unsupported location type %q", c.Kind)
	}
	env = append(env, "RCLONE_CONFIG_PANEL_PORT="+strconv.Itoa(port))
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	return engine.ContainerConfig{
		Name:           "panel-" + sp.UUID + "-restic-" + hex.EncodeToString(rnd[:]) + "-rclone",
		Image:          image,
		Entrypoint:     []string{"/bin/sh", "-c", rcloneScript},
		Cmd:            []string{"panel:" + remoteDir(c, sp.UUID)},
		Env:            env,
		Labels:         sp.Labels,
		User:           strconv.Itoa(sp.UID) + ":" + strconv.Itoa(sp.GID),
		ReadOnlyRootfs: true,
		Tmpfs:          map[string]string{"/tmp": "rw,nosuid,nodev,size=16m"},
		CapDrop:        []string{"ALL"},
		SecurityOpt:    []string{"no-new-privileges"},
		Resources:      engine.Resources{Memory: 512 << 20, MemorySwap: 512 << 20, PidsLimit: 128},
		NetworkMode:    sp.Network,
	}, nil
}

// prepareRemote zet voor SFTP de ssh-map klaar, en start voor FTP/SMB de rclone-container (en wacht tot
// zijn REST-server luistert). done ruimt alles op.
func (s *Service) prepareRemote(ctx context.Context, sp *resticSpec) (func(), error) {
	switch sp.Repo.S3.Kind {
	case "sftp":
		dir, err := s.writeSSHDir(sp.Repo.S3, sp.UID, sp.GID)
		if err != nil {
			return nil, err
		}
		sp.SSHDir = dir
		return func() { os.RemoveAll(dir) }, nil
	case "ftp", "smb":
		eng := s.Mgr.Engine()
		img := s.rcloneImage()
		if err := eng.EnsureImage(ctx, img, nil); err != nil {
			return nil, fmt.Errorf("image %s: %w", img, err)
		}
		cfg, err := rcloneContainer(*sp, img)
		if err != nil {
			return nil, err
		}
		id, err := eng.Create(ctx, cfg)
		if err != nil {
			return nil, err
		}
		done := func() {
			rctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			_ = eng.Remove(rctx, id)
		}
		if err := eng.Start(ctx, id); err != nil {
			done()
			return nil, err
		}
		if err := waitRclone(ctx, eng, id); err != nil {
			done()
			return nil, err
		}
		sp.Network = "container:" + id
		return done, nil
	}
	return nil, fmt.Errorf("unknown backup location type %q", sp.Repo.S3.Kind)
}

// waitRclone wacht op de regel "Serving restic REST API"; stopt de container eerder, dan is zijn laatste
// uitvoer de fout (meestal inloggen of de map).
func waitRclone(ctx context.Context, eng engine.Engine, id string) error {
	wctx, cancel := context.WithTimeout(ctx, rcloneWait)
	defer cancel()
	rc, err := eng.Logs(wctx, id, true)
	if err != nil {
		return err
	}
	defer rc.Close()
	col := &lineCollector{}
	sc := bufio.NewScanner(rc)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		line := sc.Text()
		if strings.Contains(line, "Serving restic REST API") {
			return nil
		}
		col.keep(strings.TrimSpace(line))
	}
	if wctx.Err() != nil && ctx.Err() == nil {
		return fmt.Errorf("rclone did not start within %s: %s", rcloneWait, col.message())
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return fmt.Errorf("rclone: %s", col.message())
}

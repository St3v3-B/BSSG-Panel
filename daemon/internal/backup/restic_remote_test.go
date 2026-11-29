package backup

import (
	"strings"
	"testing"
)

func TestResticRemote(t *testing.T) {
	key := "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEQl99UNXmNv1cvCvM2T09m0Iz7zkGj06pkC2FurhgbT"
	sftp := S3{Kind: "sftp", Host: "sftp.node1.test", Port: 2222, Username: "bk", Password: "geheim-sftp", Path: "/backups", HostKey: key + " comment"}
	if got, err := RepoURL(sftp, testUUID); err != nil || got != "sftp:panel-backup:/backups/restic/"+testUUID {
		t.Fatalf("sftp url: %q %v", got, err)
	}
	ftp := S3{Kind: "ftp", Host: "ftp.node1.test", Username: "bk", Password: "geheim-ftp", Path: "panel", FTPTLS: true}
	if got, _ := RepoURL(ftp, testUUID); got != "rest:http://127.0.0.1:8000/" {
		t.Fatalf("ftp url: %q", got)
	}
	// Zonder host-sleutel of met injectie in de ssh-config: geweigerd.
	for _, bad := range []S3{
		{Kind: "sftp", Host: "h.test", Username: "bk"},
		{Kind: "sftp", Host: "h.test\n  ProxyCommand x", Username: "bk", HostKey: key},
		{Kind: "sftp", Host: "h.test", Username: "bk x", HostKey: key},
		{Kind: "sftp", Host: "-oProxyCommand=x", Username: "bk", HostKey: key},
		{Kind: "sftp", Host: "h.test", Username: "bk", HostKey: "nonsense"},
		{Kind: "ftp", Host: "h.test", Username: "bk", Path: "a/../../b"},
		{Kind: "smb", Host: "h.test", Username: "bk", Share: "s", Password: "x\ny"},
	} {
		if (ResticRepo{S3: bad, Password: strings.Repeat("p", 32)}).Validate() == nil {
			t.Errorf("geaccepteerd: %q %q %q", bad.Host, bad.Username, bad.Path)
		}
	}
	files, err := sshFiles(sftp, 1000, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"HostName sftp.node1.test", "Port 2222", "User bk", "StrictHostKeyChecking yes", "HostKeyAlgorithms ssh-ed25519", "PubkeyAuthentication no"} {
		if !strings.Contains(files["config"], want) {
			t.Errorf("config mist %q:\n%s", want, files["config"])
		}
	}
	if files["known_hosts"] != "panel-backup "+key+"\n" || !strings.Contains(files["passwd"], ":1000:1000:") {
		t.Errorf("known_hosts/passwd: %q %q", files["known_hosts"], files["passwd"])
	}
	for name, body := range files {
		if strings.Contains(body, sftp.Password) {
			t.Errorf("wachtwoord in %s", name)
		}
	}
	cfg, err := resticContainer(resticSpec{UUID: testUUID, Image: "x", Repo: ResticRepo{S3: sftp, Password: strings.Repeat("p", 32)}, SSHDir: "/tmp/ssh"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(cfg.Cmd, " "), "sftp.command=ssh -F /panel-ssh/config panel-backup -s sftp") || strings.Contains(strings.Join(cfg.Cmd, " "), sftp.Password) {
		t.Errorf("sftp cmd: %q", cfg.Cmd)
	}
	if env := strings.Join(cfg.Env, "\n"); !strings.Contains(env, "PANEL_SSH_PASSWORD=geheim-sftp") || !strings.Contains(env, "SSH_ASKPASS_REQUIRE=force") {
		t.Errorf("sftp env: %q", cfg.Env)
	}
	rc, err := rcloneContainer(resticSpec{UUID: testUUID, Repo: ResticRepo{S3: ftp}, UID: 1000, GID: 1000, Network: "panel-site-" + testUUID}, DefaultRcloneImage)
	if err != nil {
		t.Fatal(err)
	}
	env := strings.Join(rc.Env, "\n")
	for _, want := range []string{"RCLONE_CONFIG_PANEL_TYPE=ftp", "RCLONE_CONFIG_PANEL_PORT=21", "RCLONE_CONFIG_PANEL_EXPLICIT_TLS=true", "PANEL_REMOTE_PASSWORD=geheim-ftp"} {
		if !strings.Contains(env, want) {
			t.Errorf("rclone env mist %q", want)
		}
	}
	if !rc.ReadOnlyRootfs || rc.User != "1000:1000" || rc.Cmd[0] != "panel:panel/restic/"+testUUID || strings.Contains(strings.Join(append(rc.Entrypoint, rc.Cmd...), " "), "geheim") || !strings.HasPrefix(rc.Name, "panel-"+testUUID+"-restic-") {
		t.Errorf("rclone container: %+v", rc)
	}
	if !strings.Contains(DefaultRcloneImage, "@sha256:") {
		t.Error("rclone-image niet op digest gepind")
	}
	smb, _ := rcloneContainer(resticSpec{UUID: testUUID, Repo: ResticRepo{S3: S3{Kind: "smb", Host: "nas.node1.test", Username: "bk", Share: "backups", Path: "/panel/", Domain: "WORK"}}}, "x")
	if len(smb.Cmd) == 0 || smb.Cmd[0] != "panel:backups/panel/restic/"+testUUID || !strings.Contains(strings.Join(smb.Env, " "), "RCLONE_CONFIG_PANEL_DOMAIN=WORK") {
		t.Errorf("smb: %q %q", smb.Cmd, smb.Env)
	}
}

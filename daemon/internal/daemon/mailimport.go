package daemon

import (
	"context"
	"io"
	"net/netip"

	"panel/daemon/internal/egress"
	"panel/daemon/internal/engine"
	"panel/daemon/internal/mail"
	"panel/daemon/internal/server"
)

// importEngine koppelt mail.ImportEngine aan Docker, de netwerkpool van de manager en het egress-filter.
type importEngine struct {
	d      *engine.Docker
	mgr    *server.Manager
	egress *egress.Firewall
}

var _ mail.ImportEngine = (*importEngine)(nil)

func (e *importEngine) CreatePoolNetwork(ctx context.Context, name string, labels map[string]string) (netip.Prefix, error) {
	return e.mgr.CreatePoolNetwork(ctx, name, labels)
}
func (e *importEngine) RemoveNetwork(ctx context.Context, name string) error {
	return e.d.RemoveNetwork(ctx, name)
}
func (e *importEngine) ConnectNetwork(ctx context.Context, network, container string) error {
	return e.d.ConnectNetwork(ctx, network, container)
}
func (e *importEngine) DisconnectNetwork(ctx context.Context, network, container string) error {
	return e.d.DisconnectNetwork(ctx, network, container)
}
func (e *importEngine) EnsureImage(ctx context.Context, image string) error {
	return e.mgr.EnsureImage(ctx, image, nil)
}
func (e *importEngine) Create(ctx context.Context, c engine.ContainerConfig) (string, error) {
	return e.d.Create(ctx, c)
}
func (e *importEngine) Start(ctx context.Context, id string) error { return e.d.Start(ctx, id) }
func (e *importEngine) Wait(ctx context.Context, id string) (int, error) {
	return e.d.Wait(ctx, id)
}
func (e *importEngine) Logs(ctx context.Context, id string, follow bool) (io.ReadCloser, error) {
	return e.d.Logs(ctx, id, follow)
}
func (e *importEngine) Remove(ctx context.Context, id string) error { return e.d.Remove(ctx, id) }
func (e *importEngine) RestrictEgress(ctx context.Context, src netip.Prefix, dsts []netip.AddrPort) (func(), error) {
	if e.egress == nil || !src.IsValid() {
		return func() {}, egress.ErrNotRestricted
	}
	return e.egress.RestrictTemp(ctx, src, dsts)
}
func (e *importEngine) ListContainers(ctx context.Context, labels map[string]string) ([]engine.ContainerSummary, error) {
	return e.d.ContainerSummaries(ctx, labels)
}
func (e *importEngine) ListNetworks(ctx context.Context, labels map[string]string) ([]engine.NetworkInfo, error) {
	return e.d.ListNetworks(ctx, labels)
}
func (e *importEngine) Resolve(ctx context.Context, host string) ([]netip.Addr, error) {
	return mail.LookupIPv4(ctx, host)
}

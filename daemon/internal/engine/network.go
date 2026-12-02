package engine

import (
	"context"
	"net/netip"
	"strings"

	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/client"
)

// ErrNetworkNotFound: het netwerk bestaat niet.
var ErrNetworkNotFound = ErrNotFound

// Networks is het netwerkdeel van Docker.
type Networks interface {
	// NetworkLabels geeft de labels van een netwerk; ErrNotFound als het niet bestaat.
	NetworkLabels(ctx context.Context, name string) (map[string]string, error)
	CreateNetwork(ctx context.Context, name string, o NetworkOptions) error
	RemoveNetwork(ctx context.Context, name string) error
	// ConnectNetwork koppelt een container; al gekoppeld is geen fout.
	ConnectNetwork(ctx context.Context, network, container string) error
	// DisconnectNetwork koppelt los; niet gekoppeld is geen fout.
	DisconnectNetwork(ctx context.Context, network, container string) error
	// NetworkSubnets geeft de IPv4-subnets van alle Docker-netwerken (ook die van anderen),
	// om een vrij subnet te kiezen.
	NetworkSubnets(ctx context.Context) ([]netip.Prefix, error)
	// ListNetworks geeft de netwerken met al deze labels, met de namen van de gekoppelde containers.
	ListNetworks(ctx context.Context, labels map[string]string) ([]NetworkInfo, error)
}

// NetworkOptions voor CreateNetwork.
type NetworkOptions struct {
	Labels   map[string]string
	Internal bool
	// Subnet: leeg = Docker kiest uit zijn standaardpools.
	Subnet netip.Prefix
}

// NetworkInfo is een netwerk uit ListNetworks.
type NetworkInfo struct {
	Name       string
	Labels     map[string]string
	Containers []string
	// Subnet: het (eerste) IPv4-subnet; nul als Docker er geen meldt.
	Subnet netip.Prefix
}

func (d *Docker) NetworkLabels(ctx context.Context, name string) (map[string]string, error) {
	res, err := d.cli.NetworkInspect(ctx, name, client.NetworkInspectOptions{})
	if err != nil {
		return nil, wrap(err)
	}
	r := res.Network
	if r.Name != name {
		return nil, ErrNotFound // Docker matcht ook op id-prefix
	}
	if r.Labels == nil {
		r.Labels = map[string]string{}
	}
	return r.Labels, nil
}

func (d *Docker) CreateNetwork(ctx context.Context, name string, o NetworkOptions) error {
	opts := client.NetworkCreateOptions{Driver: "bridge", Internal: o.Internal, Labels: o.Labels}
	if o.Subnet.IsValid() {
		opts.IPAM = &network.IPAM{Driver: "default", Config: []network.IPAMConfig{{Subnet: o.Subnet}}}
	}
	_, err := d.cli.NetworkCreate(ctx, name, opts)
	return wrap(err)
}

func (d *Docker) NetworkSubnets(ctx context.Context) ([]netip.Prefix, error) {
	list, err := d.cli.NetworkList(ctx, client.NetworkListOptions{})
	if err != nil {
		return nil, wrap(err)
	}
	var out []netip.Prefix
	for _, n := range list.Items {
		for _, c := range n.IPAM.Config {
			if p := c.Subnet; p.IsValid() && p.Addr().Is4() {
				out = append(out, p.Masked())
			}
		}
	}
	return out, nil
}

func (d *Docker) ListNetworks(ctx context.Context, labels map[string]string) ([]NetworkInfo, error) {
	f := client.Filters{}
	for k, v := range labels {
		f.Add("label", k+"="+v)
	}
	list, err := d.cli.NetworkList(ctx, client.NetworkListOptions{Filters: f})
	if err != nil {
		return nil, wrap(err)
	}
	out := make([]NetworkInfo, 0, len(list.Items))
	for _, n := range list.Items {
		// NetworkList vult Containers niet; inspect per netwerk.
		res, err := d.cli.NetworkInspect(ctx, n.ID, client.NetworkInspectOptions{})
		if err != nil {
			continue
		}
		r := res.Network
		ni := NetworkInfo{Name: r.Name, Labels: r.Labels}
		for _, c := range r.IPAM.Config {
			if p := c.Subnet; p.IsValid() && p.Addr().Is4() && !ni.Subnet.IsValid() {
				ni.Subnet = p.Masked()
			}
		}
		for _, c := range r.Containers {
			ni.Containers = append(ni.Containers, c.Name)
		}
		out = append(out, ni)
	}
	return out, nil
}

func (d *Docker) RemoveNetwork(ctx context.Context, name string) error {
	_, err := d.cli.NetworkRemove(ctx, name, client.NetworkRemoveOptions{})
	return wrap(err)
}

// ConnectNetwork koppelt met gateway-prioriteit -1: een extra netwerk (panel-net-<proxy>, of een
// site-netwerk voor Caddy/MariaDB) wordt nooit de standaardgateway van de container. Anders kiest
// Docker (gelijke prioriteit) het netwerk met de laagste naam, en "panel-net-…" < "panel-site-…":
// dan verhuizen de gepubliceerde poorten van een backend naar het gedeelde proxy-netwerk en loopt
// de proxy die zijn backend via IP:poort van de host bereikt niet meer via DNAT maar via
// docker-proxy op de host (wat het egress-filter terecht weigert). Oudere Docker negeert het veld.
func (d *Docker) ConnectNetwork(ctx context.Context, net, container string) error {
	_, err := d.cli.NetworkConnect(ctx, net, client.NetworkConnectOptions{Container: container, EndpointConfig: &network.EndpointSettings{GwPriority: -1}})
	if err != nil && strings.Contains(err.Error(), "already exists") {
		return nil
	}
	return wrap(err)
}

func (d *Docker) DisconnectNetwork(ctx context.Context, net, container string) error {
	_, err := d.cli.NetworkDisconnect(ctx, net, client.NetworkDisconnectOptions{Container: container, Force: true})
	if err != nil && (strings.Contains(err.Error(), "is not connected") || strings.Contains(err.Error(), "not found")) {
		return nil
	}
	return wrap(err)
}

package upnp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// Foutcodes uit de UPnP-specificatie (WANIPConnection).
const (
	codeInvalidAction   = 401
	codeActionFailed    = 501
	codeNotAuthorized   = 606
	codeNoSuchEntry     = 714
	codeConflict        = 718
	codeOnlyPermanent   = 725
	maxResponse         = 256 << 10
	descriptionMaxDepth = 8
)

// Fault is een foutantwoord van de router.
type Fault struct {
	Code int
	Text string
}

func (f *Fault) Error() string {
	switch f.Code {
	case codeNotAuthorized:
		return "the router refuses this (UPnP error 606, not authorized)"
	case codeConflict:
		return "the port is already in use in the router (UPnP error 718)"
	}
	if f.Text == "" {
		return fmt.Sprintf("the router answered with UPnP error %d", f.Code)
	}
	return fmt.Sprintf("the router answered with UPnP error %d (%.100s)", f.Code, f.Text)
}

func faultCode(err error) int {
	var f *Fault
	if errors.As(err, &f) {
		return f.Code
	}
	return 0
}

// Entry is een bestaande doorgestuurde poort in de router.
type Entry struct {
	Client      string
	Port        int
	Description string
}

// Gateway is de router.
type Gateway interface {
	Address() string
	ExternalIP(ctx context.Context) (string, error)
	// Get geeft nil als de poort niet doorgestuurd wordt.
	Get(ctx context.Context, proto string, port int) (*Entry, error)
	Add(ctx context.Context, proto string, port int, client, desc string, lease time.Duration) error
	Delete(ctx context.Context, proto string, port int) error
}

// ErrNoGateway: geen router gevonden die UPnP aanbiedt.
var ErrNoGateway = errors.New("no router with UPnP found (is UPnP on in the router?)")

// Discover zoekt de standaardrouter van deze machine. Alleen het adres van de standaardroute wordt vertrouwd: een ander
// apparaat in het netwerk kan zich niet als router voordoen, en de beschrijving en besturing moeten op datzelfde adres staan.
func Discover(ctx context.Context, lan string) (Gateway, error) {
	f, err := os.Open("/proc/net/route")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	gw, ok := defaultGateway(f)
	if !ok {
		return nil, ErrNoGateway
	}
	loc, err := search(ctx, lan, gw.String(), 1900, 3*time.Second)
	if err != nil {
		return nil, err
	}
	return connect(ctx, loc, gw.String())
}

func defaultGateway(r io.Reader) (netip.Addr, bool) {
	best, found := netip.Addr{}, false
	bestMetric := 0
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 8 || f[1] != "00000000" || f[7] != "00000000" {
			continue
		}
		b, err := hex.DecodeString(f[2])
		metric, merr := strconv.Atoi(f[6])
		if err != nil || merr != nil || len(b) != 4 {
			continue
		}
		a := netip.AddrFrom4([4]byte{b[3], b[2], b[1], b[0]})
		if !a.IsPrivate() || (found && metric >= bestMetric) {
			continue
		}
		best, bestMetric, found = a, metric, true
	}
	return best, found
}

// search stuurt SSDP M-SEARCH, zowel multicast als rechtstreeks naar de router. Een firewall met connection tracking
// laat het antwoord op de multicast vaak niet door, dat op het rechtstreekse verzoek wel.
func search(ctx context.Context, lan, gw string, port int, wait time.Duration) (string, error) {
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP(lan)})
	if err != nil {
		return "", err
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Now()) })
	defer stop()
	send := func() {
		for _, st := range []string{"urn:schemas-upnp-org:device:InternetGatewayDevice:1", "urn:schemas-upnp-org:device:InternetGatewayDevice:2"} {
			targets := []string{gw}
			if !net.ParseIP(gw).IsLoopback() { // tests: niets het netwerk op
				targets = append(targets, "239.255.255.250")
			}
			for _, ip := range targets {
				msg := "M-SEARCH * HTTP/1.1\r\nHOST: " + net.JoinHostPort(ip, strconv.Itoa(port)) + "\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: " + st + "\r\n\r\n"
				_, _ = c.WriteToUDP([]byte(msg), &net.UDPAddr{IP: net.ParseIP(ip), Port: port})
			}
		}
	}
	end := time.Now().Add(wait)
	buf := make([]byte, 4096)
	for time.Now().Before(end) && ctx.Err() == nil {
		send()
		next := time.Now().Add(time.Second)
		if next.After(end) {
			next = end
		}
		_ = c.SetReadDeadline(next)
		for {
			n, from, err := c.ReadFromUDP(buf)
			if err != nil {
				break
			}
			if from.IP.String() != gw {
				continue
			}
			res, err := http.ReadResponse(bufio.NewReader(bytes.NewReader(buf[:n])), nil)
			if err != nil {
				continue
			}
			res.Body.Close()
			if loc := res.Header.Get("Location"); res.StatusCode == http.StatusOK && checkURL(loc, gw) == nil {
				return loc, nil
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return "", ErrNoGateway
}

// checkURL: alleen http op het adres van de router zelf.
func checkURL(raw, gw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return err
	}
	if u.Scheme != "http" || u.Hostname() != gw || u.User != nil {
		return errors.New("the router points to a different address; ignored")
	}
	return nil
}

type igd struct {
	gw, control, service string
	http                 *http.Client
}

type xmlDevice struct {
	Services []struct {
		Type    string `xml:"serviceType"`
		Control string `xml:"controlURL"`
	} `xml:"serviceList>service"`
	Devices []xmlDevice `xml:"deviceList>device"`
}

var serviceOrder = []string{
	"urn:schemas-upnp-org:service:WANIPConnection:2",
	"urn:schemas-upnp-org:service:WANIPConnection:1",
	"urn:schemas-upnp-org:service:WANPPPConnection:1",
}

func (d xmlDevice) find(service string, depth int) string {
	if depth > descriptionMaxDepth {
		return ""
	}
	for _, s := range d.Services {
		if strings.TrimSpace(s.Type) == service {
			return strings.TrimSpace(s.Control)
		}
	}
	for _, c := range d.Devices {
		if v := c.find(service, depth+1); v != "" {
			return v
		}
	}
	return ""
}

func connect(ctx context.Context, loc, gw string) (*igd, error) {
	if err := checkURL(loc, gw); err != nil {
		return nil, err
	}
	g := &igd{gw: gw, http: &http.Client{
		Timeout:   5 * time.Second,
		Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, loc, nil)
	if err != nil {
		return nil, err
	}
	res, err := g.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("router description: HTTP %d", res.StatusCode)
	}
	var root struct {
		Base   string    `xml:"URLBase"`
		Device xmlDevice `xml:"device"`
	}
	dec := xml.NewDecoder(io.LimitReader(res.Body, maxResponse))
	dec.CharsetReader = func(_ string, in io.Reader) (io.Reader, error) { return in, nil }
	if err := dec.Decode(&root); err != nil {
		return nil, fmt.Errorf("router description: %w", err)
	}
	base, err := url.Parse(loc)
	if err != nil {
		return nil, err
	}
	if b, err := url.Parse(strings.TrimSpace(root.Base)); err == nil && b.IsAbs() {
		base = b
	}
	for _, s := range serviceOrder {
		ctl := root.Device.find(s, 0)
		if ctl == "" {
			continue
		}
		ref, err := url.Parse(ctl)
		if err != nil {
			continue
		}
		full := base.ResolveReference(ref).String()
		if err := checkURL(full, gw); err != nil {
			return nil, err
		}
		g.control, g.service = full, s
		return g, nil
	}
	return nil, errors.New("the router supports UPnP but cannot forward ports with it")
}

func (g *igd) Address() string { return g.gw }

type arg struct{ name, value string }

func (g *igd) call(ctx context.Context, action string, args ...arg) (map[string]string, error) {
	var b bytes.Buffer
	b.WriteString(`<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:` + action + ` xmlns:u="` + g.service + `">`)
	for _, a := range args {
		b.WriteString("<" + a.name + ">")
		_ = xml.EscapeText(&b, []byte(a.value))
		b.WriteString("</" + a.name + ">")
	}
	b.WriteString("</u:" + action + "></s:Body></s:Envelope>")
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, g.control, &b)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", `text/xml; charset="utf-8"`)
	req.Header.Set("SOAPAction", `"`+g.service+"#"+action+`"`)
	res, err := g.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	vals, perr := leaves(io.LimitReader(res.Body, maxResponse))
	if c := vals["errorCode"]; c != "" {
		n, _ := strconv.Atoi(c)
		return nil, &Fault{Code: n, Text: vals["errorDescription"]}
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("the router answered HTTP %d", res.StatusCode)
	}
	if perr != nil {
		return nil, fmt.Errorf("unreadable answer from the router: %w", perr)
	}
	return vals, nil
}

// leaves leest alle elementen met tekst uit een SOAP-antwoord.
func leaves(r io.Reader) (map[string]string, error) {
	out := map[string]string{}
	dec := xml.NewDecoder(r)
	dec.CharsetReader = func(_ string, in io.Reader) (io.Reader, error) { return in, nil }
	var name, text string
	for {
		t, err := dec.Token()
		if errors.Is(err, io.EOF) {
			return out, nil
		}
		if err != nil {
			return out, err
		}
		switch t := t.(type) {
		case xml.StartElement:
			name, text = t.Name.Local, ""
		case xml.CharData:
			text += string(t)
		case xml.EndElement:
			if t.Name.Local == name {
				out[name] = strings.TrimSpace(text)
			}
			name = ""
		}
	}
}

func (g *igd) ExternalIP(ctx context.Context) (string, error) {
	v, err := g.call(ctx, "GetExternalIPAddress")
	return v["NewExternalIPAddress"], err
}

func (g *igd) Get(ctx context.Context, proto string, port int) (*Entry, error) {
	v, err := g.call(ctx, "GetSpecificPortMappingEntry", arg{"NewRemoteHost", ""}, arg{"NewExternalPort", strconv.Itoa(port)}, arg{"NewProtocol", strings.ToUpper(proto)})
	if faultCode(err) == codeNoSuchEntry {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	p, _ := strconv.Atoi(v["NewInternalPort"])
	return &Entry{Client: v["NewInternalClient"], Port: p, Description: v["NewPortMappingDescription"]}, nil
}

func (g *igd) Add(ctx context.Context, proto string, port int, client, desc string, lease time.Duration) error {
	_, err := g.call(ctx, "AddPortMapping",
		arg{"NewRemoteHost", ""}, arg{"NewExternalPort", strconv.Itoa(port)}, arg{"NewProtocol", strings.ToUpper(proto)},
		arg{"NewInternalPort", strconv.Itoa(port)}, arg{"NewInternalClient", client}, arg{"NewEnabled", "1"},
		arg{"NewPortMappingDescription", desc}, arg{"NewLeaseDuration", strconv.Itoa(int(lease.Seconds()))})
	return err
}

func (g *igd) Delete(ctx context.Context, proto string, port int) error {
	_, err := g.call(ctx, "DeletePortMapping", arg{"NewRemoteHost", ""}, arg{"NewExternalPort", strconv.Itoa(port)}, arg{"NewProtocol", strings.ToUpper(proto)})
	if faultCode(err) == codeNoSuchEntry {
		return nil
	}
	return err
}

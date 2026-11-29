package egress

import (
	"context"
	"errors"
	"net/netip"
	"strings"
	"testing"
)

func TestRestrictTemp(t *testing.T) {
	ipt := &fakeIPT{}
	fw := New(Config{Enabled: true, Pool: pool, Instance: "main"}, ipt.run, nil)
	ctx := context.Background()
	src := netip.MustParsePrefix("10.213.1.0/28")
	rel, err := fw.RestrictTemp(ctx, src, []netip.AddrPort{netip.MustParseAddrPort("203.0.113.7:993")})
	if err != nil {
		t.Fatal(err)
	}
	want := "-A PANEL-EGRESS-main -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN\n" +
		"-A PANEL-EGRESS-main -s 10.213.1.0/28 -d 203.0.113.7/32 -p tcp -m tcp --dport 993 -j RETURN\n" +
		"-A PANEL-EGRESS-main -s 10.213.1.0/28 -d 10.213.0.0/16 -m addrtype ! --dst-type LOCAL -j RETURN\n" +
		"-A PANEL-EGRESS-main -s 10.213.1.0/28 -j REJECT --reject-with icmp-admin-prohibited\n" +
		"-A PANEL-EGRESS-main -m conntrack --ctstate DNAT -j RETURN\n"
	if !strings.Contains(ipt.restore, want) {
		t.Fatalf("restriction missing or not before DNAT/DNS:\n%s", ipt.restore)
	}
	rel()
	rel()
	if strings.Contains(ipt.restore, "10.213.1.0/28") {
		t.Fatalf("restriction not removed:\n%s", ipt.restore)
	}
	// Buiten de pool: fout.
	if _, err := fw.RestrictTemp(ctx, netip.MustParsePrefix("172.17.0.0/16"), nil); err == nil {
		t.Fatal("subnet outside the pool accepted")
	}
	// Filter uit: ErrNotRestricted.
	if _, err := New(Config{Pool: pool}, ipt.run, nil).RestrictTemp(ctx, src, nil); !errors.Is(err, ErrNotRestricted) {
		t.Fatalf("disabled filter: %v", err)
	}
}

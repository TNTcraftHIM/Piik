package mediaedge

import (
	"net"
	"testing"
	"time"
)

// The winning preparation socket already has a live peer tuple before ICE takes ownership.
func TestAdoptedWildcardSocketKeepsLocalCandidatesDistinct(t *testing.T) {
	engine, err := NewEngine(EngineOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = engine.Close() })
	raw, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	remote, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = remote.Close() })
	remoteAddr := remote.LocalAddr().(*net.UDPAddr)
	if _, err = raw.WriteToUDP([]byte{'p'}, remoteAddr); err != nil {
		t.Fatal(err)
	}
	var buf [32]byte
	if err = remote.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	_, initial, err := remote.ReadFromUDP(buf[:])
	if err != nil {
		t.Fatal(err)
	}
	if initial.Port != raw.LocalAddr().(*net.UDPAddr).Port {
		t.Fatal("preparation port mismatch")
	}
	socket, err := engine.adoptICESocket(&PunchedSocket{PacketConn: raw, remote: remoteAddr}, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(socket.close)
	if socket.localPort != initial.Port || socket.punchedPeer.AddrPort() != remoteAddr.AddrPort() {
		t.Fatal("prepared tuple changed")
	}
	localIPs := []net.IP{net.IPv4(127, 0, 0, 1)}
	actual, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range actual {
		if ipnet, ok := a.(*net.IPNet); ok && ipnet.IP.To4() != nil && !ipnet.IP.IsLoopback() {
			localIPs = append(localIPs, ipnet.IP.To4())
			break
		}
	}
	if len(localIPs) < 2 {
		t.Skip("needs two configured IPv4 addresses")
	}
	// Windows strong-host routing requires that each test peer is reachable via its candidate interface.
	second, err := net.ListenUDP("udp4", &net.UDPAddr{IP: localIPs[1]})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = second.Close() })
	remotes := []*net.UDPConn{remote, second}

	var handles []net.PacketConn
	for i, ip := range localIPs {
		remote := remotes[i]
		remoteAddr := remote.LocalAddr().(*net.UDPAddr)
		if err = remote.SetDeadline(time.Now().Add(2 * time.Second)); err != nil {
			t.Fatal(err)
		}
		addr := &net.UDPAddr{IP: ip, Port: initial.Port}
		c, err := socket.mux.GetConn("fixture", addr)
		if err != nil {
			t.Fatal(err)
		}
		handles = append(handles, c)
		t.Cleanup(func() { _ = c.Close() })
		if _, err = c.WriteTo([]byte{byte(i)}, remoteAddr); err != nil {
			t.Fatalf("candidate %d: %v", i, err)
		}
		_, observed, err := remote.ReadFromUDP(buf[:])
		if err != nil {
			t.Fatal(err)
		}
		if !observed.IP.Equal(ip) || observed.Port != initial.Port {
			t.Fatalf("candidate %d used the wrong source tuple", i)
		}
	}
	for i := range localIPs {
		if _, err = remotes[i].WriteToUDP([]byte{byte(i)}, &net.UDPAddr{IP: localIPs[i], Port: initial.Port}); err != nil {
			t.Fatal(err)
		}
	}
	// Read in reverse order. A shared queue would deliver the other candidate's payload.
	for i := len(handles) - 1; i >= 0; i-- {
		if err = handles[i].SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
			t.Fatal(err)
		}
		n, _, err := handles[i].ReadFrom(buf[:])
		if err != nil {
			t.Fatal(err)
		}
		if n != 1 || buf[0] != byte(i) {
			t.Fatalf("candidate %d received another candidate's datagram", i)
		}
	}
}

package app

import (
	"context"
	"errors"
	"net"
	"syscall"
	"testing"
	"time"

	"github.com/TNTcraftHIM/Piik/internal/server/config"
	"github.com/TNTcraftHIM/Piik/internal/server/sfu"
	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

type rejectedPacketInfo struct{ *net.UDPConn }

func (s rejectedPacketInfo) SyscallConn() (syscall.RawConn, error) {
	return rejectedSocketControl{}, nil
}

type rejectedSocketControl struct{ syscall.RawConn }

func (rejectedSocketControl) Control(func(uintptr)) error { return syscall.EINVAL }

func TestSFUPacketInfoFailureReleasesListeners(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	configuration := testConfig(t)
	configuration.SFU = &config.SFUConfig{ListenHost: "0.0.0.0"}
	s := newServer(t, Options{Config: configuration, Listeners: []net.Listener{listener}})
	var udpAddress *net.UDPAddr
	_, err = s.start(t.Context(), func(network, address string) (net.PacketConn, error) {
		sock, err := net.ListenPacket(network, address)
		if err != nil {
			return nil, err
		}
		udp := sock.(*net.UDPConn)
		udpAddress = udp.LocalAddr().(*net.UDPAddr)
		return rejectedPacketInfo{udp}, nil
	})
	if !errors.Is(err, syscall.EINVAL) || udpAddress == nil || s.mediaMux != nil {
		t.Fatalf("SFU packet information failure did not roll back: %v", err)
	}
	assertPortFree(t, listener.Addr().(*net.TCPAddr).Port)
	again, err := net.ListenUDP("udp4", udpAddress)
	if err != nil {
		t.Fatal(err)
	}
	_ = again.Close()
}

func TestSFUPublicRewriteConnectsOnSecondLocalAddress(t *testing.T) {
	configuration := testConfig(t)
	configuration.SFU = &config.SFUConfig{ListenHost: "0.0.0.0", PublicIP: "192.0.2.1"}
	s := start(t, Options{Config: configuration})
	var ips []net.IP
	for _, a := range s.mediaMux.GetListenAddresses() {
		ip := a.(*net.UDPAddr).IP.To4()
		if ip != nil && !ip.IsLoopback() {
			ips = append(ips, ip)
		}
	}
	if len(ips) == 0 {
		t.Skip("needs a non-loopback IPv4 address")
	}
	// Loopback is an additional real destination even with only one LAN interface.
	target := net.IPv4(127, 0, 0, 1)
	if len(ips) > 1 {
		target = ips[1]
	}
	t.Logf("wildcard SFU has %d non-loopback IPv4 addresses, loopback target=%t", len(ips), target.IsLoopback())
	address := target.String()
	s.sfuPublicIP.Store(&address)
	sock, err := net.ListenUDP("udp4", &net.UDPAddr{IP: target})
	if err != nil {
		t.Fatal(err)
	}
	clientMux := ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: sock})
	t.Cleanup(func() { _ = clientMux.Close() })
	var settings webrtc.SettingEngine
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetICEUDPMux(clientMux)
	client, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	connected := make(chan struct{}, 1)
	client.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateConnected {
			select {
			case connected <- struct{}{}:
			default:
			}
		}
	})
	plan := sfu.VoiceConnectionPlan{RoomID: "1234", PeerID: "viewer", SessionID: "session", ConnectionID: "connection", Publish: []sfu.VoicePublication{{ID: "voice", PeerID: "viewer"}}}
	offers := make(chan sfu.VoiceDescription, 1)
	candidates := make(chan webrtc.ICECandidateInit, 4)
	work, err := s.media.ConfigureVoice(plan, func(e sfu.VoiceMediaEvent) {
		if e.Description != nil {
			offers <- *e.Description
		}
		if e.Candidate != nil {
			candidates <- *e.Candidate
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if err = work(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var offer sfu.VoiceDescription
	select {
	case offer = <-offers:
	case <-ctx.Done():
		t.Fatal("SFU offer missing")
	}
	if err = client.SetRemoteDescription(offer.SDP); err != nil {
		t.Fatal(err)
	}
	answer, err := client.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err = client.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	// Withhold client candidates so the SFU must learn this peer from a check
	// addressed to the advertised endpoint, just as after a port forward.
	err = s.media.SignalVoice(plan.RoomID, plan.PeerID, plan.SessionID, plan.ConnectionID, sfu.VoiceSignal{Description: &sfu.VoiceDescription{Revision: offer.Revision, SDP: answer}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case cand := <-candidates:
		parsed, err := ice.UnmarshalCandidate(cand.Candidate)
		if err != nil || parsed.Address() != address {
			t.Fatal("wrong public address in SFU candidate")
		}
		if err = client.AddICECandidate(cand); err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("SFU candidate missing")
	}
	select {
	case <-connected:
	case <-ctx.Done():
		t.Fatal("SFU did not answer checks on its advertised interface")
	}
}

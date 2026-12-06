package mediaedge

import (
	"testing"
	"time"

	"github.com/TNTcraftHIM/Piik/internal/media/inputroute"
	"github.com/pion/webrtc/v4"
)

func TestPublisherReopensOnlyTheClosedInputStream(t *testing.T) {
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	api := webrtc.NewAPI(webrtc.WithSettingEngine(settings))
	newPeer := func() *webrtc.PeerConnection {
		pc, err := api.NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = pc.Close() })
		return pc
	}
	publisher, receiver := newPeer(), newPeer()
	edge := &Edge{connection: publisher}
	remote := make(chan *webrtc.DataChannel, 3)
	receiver.OnDataChannel(func(channel *webrtc.DataChannel) {
		channel.OnOpen(func() { remote <- channel })
	})
	owner := inputroute.New(func(string, inputroute.Packet, func() bool) {})
	t.Cleanup(owner.Close)
	if err := edge.OpenRecoverableDataChannel(inputroute.Label, func(ch *webrtc.DataChannel, closed func(bool)) func() {
		return owner.AttachDownWithClose("publisher", ch, closed)
	}); err != nil {
		t.Fatal(err)
	}
	gather := func(pc *webrtc.PeerConnection, desc webrtc.SessionDescription, err error) webrtc.SessionDescription {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		done := webrtc.GatheringCompletePromise(pc)
		if err := pc.SetLocalDescription(desc); err != nil {
			t.Fatal(err)
		}
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("ICE gathering timed out")
		}
		return *pc.LocalDescription()
	}
	offer, err := publisher.CreateOffer(nil)
	if err := receiver.SetRemoteDescription(gather(publisher, offer, err)); err != nil {
		t.Fatal(err)
	}
	answer, err := receiver.CreateAnswer(nil)
	if err := publisher.SetRemoteDescription(gather(receiver, answer, err)); err != nil {
		t.Fatal(err)
	}
	await := func() *webrtc.DataChannel {
		t.Helper()
		select {
		case ch := <-remote:
			return ch
		case <-time.After(5 * time.Second):
			t.Fatal("missing input channel")
			return nil
		}
	}
	first := await()
	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	replacement := await()
	if first == replacement || publisher.ConnectionState() != webrtc.PeerConnectionStateConnected {
		t.Fatal("input repair did not keep the publisher PC")
	}
	if err := replacement.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case next := <-remote:
		if next == replacement || publisher.SCTP().State() != webrtc.SCTPTransportStateConnected {
			t.Fatal("expected another same-PC stream")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("missing second repair")
	}
	if err := publisher.SCTP().Stop(); err != nil {
		t.Fatal(err)
	}
	if publisher.SCTP().State() != webrtc.SCTPTransportStateClosed {
		t.Fatal("invalid SCTP stop fixture")
	}
	select {
	case <-remote:
		t.Fatal("opened an input stream on dead SCTP")
	case <-time.After(100 * time.Millisecond):
	}
}

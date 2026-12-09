package nativehost

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/TNTcraftHIM/Piik/internal/app/mediaedge"
	"github.com/TNTcraftHIM/Piik/internal/app/nativecapture"
	"github.com/pion/webrtc/v4"
)

func TestMain(tests *testing.M) {
	if os.Getenv("PIIK_NATIVEHOST_PIPE_FIXTURE") == "backend" {
		for _, key := range []string{"PIIK_CAPTURE_STARTING", "PIIK_CAPTURE_ACTIVE"} {
			writeCaptureFixtureFrame(nativecapture.Frame{Kind: nativecapture.FrameStatus, Data: []byte(os.Getenv(key))})
			if layer := os.Getenv("PIIK_CAPTURE_UNAVAILABLE"); key == "PIIK_CAPTURE_STARTING" && layer != "" {
				value, _ := strconv.Atoi(layer)
				writeCaptureFixtureFrame(nativecapture.Frame{Kind: nativecapture.FrameLayerUnavailable, Layer: value, Data: []byte("fixture")})
			}
		}
		if failure := os.Getenv("PIIK_CAPTURE_LIVE_FAILURE"); failure != "" {
			if failure == "control" {
				_ = os.Stdin.Close()
				writeCaptureFixtureFrame(nativecapture.Frame{Kind: nativecapture.FrameBegin, Timestamp: time.Second, Duration: time.Second / 30})
				// A final buffered frame can reach the reader before process exit is joined.
				time.Sleep(50 * time.Millisecond)
			}
			_, _ = io.WriteString(os.Stderr, "stage=windows-runtime\nhresult=0x887a0005\ndetail=private capture detail\n")
			os.Exit(2)
		}
		_, _ = io.Copy(io.Discard, os.Stdin)
		os.Exit(0)
	}
	if os.Getenv("PIIK_NATIVEHOST_PIPE_FIXTURE") == "audio-recovery" {
		runAudioRecoveryCapture()
		os.Exit(0)
	}
	if os.Getenv("PIIK_NATIVEHOST_PIPE_FIXTURE") == "echo" {
		_, _ = io.Copy(os.Stdout, os.Stdin)
		os.Exit(0)
	}
	if os.Getenv("PIIK_NATIVEHOST_PIPE_FIXTURE") == "1" {
		_, _ = io.Copy(io.Discard, os.Stdin)
		os.Exit(0)
	}
	os.Exit(tests.Run())
}

type retiringCapture struct {
	processCapture
	entered, release chan struct{}
}

type videoCaptureFunc struct {
	processCapture
	video func(context.Context, nativecapture.VideoOptions) (CaptureStream, error)
}

func (capture videoCaptureFunc) Video(ctx context.Context, options nativecapture.VideoOptions) (CaptureStream, error) {
	return capture.video(ctx, options)
}

func (capture retiringCapture) Video(ctx context.Context, options nativecapture.VideoOptions) (CaptureStream, error) {
	stream, err := capture.processCapture.Video(ctx, options)
	if err != nil {
		return nil, err
	}
	return &retiringCaptureStream{CaptureStream: stream, entered: capture.entered, release: capture.release}, nil
}

type retiringCaptureStream struct {
	CaptureStream
	entered, release chan struct{}
	once             sync.Once
}

func (stream *retiringCaptureStream) Close() error {
	stream.once.Do(func() { close(stream.entered) })
	<-stream.release
	return stream.CaptureStream.Close()
}

func TestCloseReleasesUpdateLockBeforeWaitingForCaptureRetirement(t *testing.T) {
	t.Setenv("PIIK_NATIVEHOST_PIPE_FIXTURE", "audio-recovery")
	t.Setenv("PIIK_VIDEO_START_GATE", filepath.Join(t.TempDir(), "video"))
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	resume := sync.OnceFunc(func() { close(release) })
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	video := nativecapture.VideoOptions{Codec: "vp8", Profile: audioRecoveryProfile(),
		Target: nativecapture.CaptureTarget{Kind: "display", SourceID: "1", Title: "Fixture"}}
	session, err := Start(ctx, Options{ShareID: "retiring-audio", Video: video,
		Capture:      retiringCapture{processCapture{executable}, entered, release},
		Profile:      QualityProfile{Video: video.Profile, AudioBitrate: 64_000},
		AudioEnabled: true, MicrophoneMixing: true, EdgeCapacity: 1, BindAddress: "127.0.0.1:0"})
	if err != nil {
		resume()
		t.Fatal(err)
	}
	defer func() { resume(); _ = session.Close() }()
	closed := make(chan error, 1)
	go func() { closed <- session.Close() }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("Close did not reach capture retirement")
	}
	// A startup worker awakened by active/cancellation may still need this lock
	// before it can finish. Close cannot retain it while waiting for that worker.
	if session.updateMu.TryLock() {
		session.updateMu.Unlock()
	} else {
		t.Error("Close retained the update lock across blocking retirement")
	}
	resume()
	select {
	case err := <-closed:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("Close did not finish after capture retirement")
	}
}

func TestEdgeReplacementFencesNativeControl(t *testing.T) {
	engine, err := mediaedge.NewEngine(mediaedge.EngineOptions{BindAddress: "127.0.0.1:0", IncludeLoopback: true})
	if err != nil {
		t.Fatal(err)
	}
	defer engine.Close()
	source, err := engine.NewSource("vp8", 1, 1, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	if err = source.SetFormat(0, 320, 180); err != nil {
		t.Fatal(err)
	}
	if err = source.ConfigureOutputs([]uint32{300_000}); err != nil {
		t.Fatal(err)
	}
	events := make(chan Event, 64)
	session := &Session{shareID: "share_12345678", engine: engine, source: source, ctx: t.Context(),
		edges: make(map[string]*mediaedge.Edge), events: func(ctx context.Context, event Event) {
			select {
			case events <- event:
			case <-ctx.Done():
			}
		}}
	const connectionID = "connection_12345678"
	if _, err = session.PrepareEdge(connectionID, nil, false); err != nil {
		t.Fatal(err)
	}
	old := session.edge(connectionID)
	if err = old.Close(); err != nil {
		t.Fatal(err)
	}
	var closed Event
	var observations []Event
	deadline := time.NewTimer(3 * time.Second)
	defer deadline.Stop()
	for closed.Current == nil {
		select {
		case event := <-events:
			observations = append(observations, event)
			if event.Type == "edge-state" && event.State == "closed" {
				if event.Current == nil || !event.Current() {
					t.Fatal("current transport failure lost its delivery authority")
				}
				closed = event
			}
		case <-deadline.C:
			t.Fatal("edge did not emit its terminal state")
		}
	}
	session.CloseEdge(connectionID)
	if _, err = session.PrepareEdge(connectionID, nil, false); err != nil {
		t.Fatal(err)
	}
	defer session.CloseEdge(connectionID)
	if session.edge(connectionID) == old {
		t.Fatal("replacement reused the retired edge")
	}
	for _, event := range observations {
		if event.Current == nil || event.Current() {
			t.Fatal("same-ID replacement accepted a retired edge observation", event.Type)
		}
	}
}

func TestCaptureCommitWaitsForReaderMetadataOrTermination(t *testing.T) {
	t.Setenv("PIIK_NATIVEHOST_PIPE_FIXTURE", "1")
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"installed", "reader-failed", "closed"} {
		t.Run(mode, func(t *testing.T) {
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			engine, err := mediaedge.NewEngine(mediaedge.EngineOptions{BindAddress: "127.0.0.1:0", IncludeLoopback: true})
			check(err)
			defer engine.Close()
			options := nativecapture.VideoOptions{Target: nativecapture.CaptureTarget{Kind: "display", SourceID: "1", Title: "Fixture"}, Codec: "vp8",
				Profile: nativecapture.VideoProfile{Width: 1280, Height: 720, Framerate: 15, Bitrate: 2_000_000, Preference: "balanced"}, OutputGroups: 1}
			previous, err := nativecapture.StartVideo(ctx, executable, options)
			check(err)
			defer previous.Close()
			if len(previous.Outputs()) != 3 {
				t.Fatal("capture did not retain its independent output group")
			}
			source, err := engine.NewSource("vp8", 1, 2, nil)
			check(err)
			defer source.Close()
			check(configureCaptureOutputs(source, previous.Outputs()))
			publication, err := engine.NewPublication(source, mediaedge.EdgeOptions{ConnectionID: "metadata-fixture"})
			check(err)
			session := &Session{ctx: ctx, cancel: cancel, engine: engine, source: source, stream: previous,
				edgeCapacity: 1, ready: make(chan error, 1), done: make(chan error, 1), events: func(context.Context, Event) {}}
			options.Profile.Width, options.Profile.Height = 854, 480
			replacement, err := nativecapture.StartVideo(ctx, executable, options)
			check(err)
			defer replacement.Close()
			committed := make(chan error, 1)
			adapter, encoder := uint32(1), uint32(2)
			go func() {
				session.updateMu.Lock()
				err := session.commitCapture(options, QualityProfile{Video: options.Profile, AudioBitrate: 64_000}, replacement,
					CaptureState{AdapterIndex: &adapter, EncoderIndex: &encoder, unavailableLayers: []int{0}}, nil, false, nil)
				session.updateMu.Unlock()
				committed <- err
			}()
			select {
			case <-previous.Done():
			case <-time.After(5 * time.Second):
				t.Fatal("old fixture did not exit")
			}
			select {
			case err := <-committed:
				t.Fatalf("process exit acknowledged metadata before reader installation: %v", err)
			default:
			}
			if len(publication.Media().Layers) != 2 || publication.Media().Layers[1].Width != 1280 {
				t.Fatal("held reader unexpectedly changed source metadata")
			}
			if mode == "installed" {
				// Hold the reader at its handoff, then run the same installation it uses.
				check(session.installCapture(replacement))
				select {
				case err = <-committed:
					check(err)
				case <-time.After(time.Second):
					t.Fatal("installed metadata did not acknowledge update")
				}
				media := publication.Media()
				if session.videoOptions.AdapterIndex != adapter || session.videoOptions.EncoderIndex != encoder {
					t.Fatal("capture replacement discarded its selected hardware backend")
				}
				if media.Layers[1].Width != 854 || media.Layers[1].Height != 480 || media.Layers[1].Bitrate != 2_000_000 {
					t.Fatalf("acknowledged stale metadata: %+v", media)
				}
				plan, err := source.BeginFrame(time.Second)
				check(err)
				if plan.Bitrates[0] != 0 || plan.Bitrates[1] == 0 || session.captureUnavailable != nil {
					t.Fatalf("replacement lost or retained pending failures: %+v", plan)
				}
				// The next healthy generation must not inherit the failed layer.
				healthy, err := nativecapture.StartVideo(ctx, executable, options)
				check(err)
				defer healthy.Close()
				go func() {
					committed <- session.commitCapture(options, session.profile, healthy, CaptureState{}, nil, false, nil)
				}()
				select {
				case <-replacement.Done():
				case <-time.After(5 * time.Second):
					t.Fatal("replacement fixture did not exit")
				}
				check(session.installCapture(healthy))
				select {
				case err = <-committed:
					check(err)
				case <-time.After(time.Second):
					t.Fatal("healthy replacement remained pending")
				}
				plan, err = source.BeginFrame(time.Second)
				check(err)
				if plan.Bitrates[0] == 0 || plan.Bitrates[1] == 0 {
					t.Fatalf("healthy generation inherited a failed layer: %+v", plan)
				}
				return
			}
			videoDone := make(chan error, 1)
			go func() { videoDone <- session.runVideo() }()
			go session.run(videoDone, nil)
			closed := make(chan error, 1)
			if mode == "closed" {
				go func() { closed <- session.Close() }()
			} else {
				check(replacement.Close())
			}
			select {
			case err = <-committed:
				if err == nil {
					t.Fatal("terminated reader acknowledged an uninstalled stream")
				}
			case <-time.After(5 * time.Second):
				t.Fatal("capture update remained latched after termination")
			}
			if mode == "closed" {
				select {
				case err = <-closed:
					check(err)
				case <-time.After(5 * time.Second):
					t.Fatal("Close deadlocked behind the capture update")
				}
			} else {
				select {
				case err = <-session.Done():
					if err == nil {
						t.Fatal("unexpected reader death did not fail the share")
					}
				case <-time.After(5 * time.Second):
					t.Fatal("reader death did not end the share")
				}
			}
		})
	}
}

func TestCaptureFailurePreservesProcessCause(t *testing.T) {
	for _, mode := range []string{"read", "control"} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv("PIIK_NATIVEHOST_PIPE_FIXTURE", "backend")
			t.Setenv("PIIK_CAPTURE_LIVE_FAILURE", mode)
			t.Setenv("PIIK_CAPTURE_STARTING", string(captureStatePayload(t,
				`{"state":"starting","codec":"vp8","adapterIndex":0,"adapterName":"Fixture","adapterIdentity":"0:0","encoderName":"VP8","encoderIdentity":"vp8"}`)))
			t.Setenv("PIIK_CAPTURE_ACTIVE", string(captureStatePayload(t, `{"state":"active","codec":"vp8","width":1280,"height":720,"fps":30}`)))
			executable, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}
			options := nativecapture.VideoOptions{Target: nativecapture.CaptureTarget{Kind: "display", SourceID: "1", Title: "Fixture"}, Codec: "vp8",
				Profile: nativecapture.VideoProfile{Width: 1280, Height: 720, Framerate: 30, Bitrate: 3_000_000, Preference: "balanced"}, OutputGroups: 4}
			stream, err := nativecapture.StartVideo(t.Context(), executable, options)
			if err != nil {
				t.Fatal(err)
			}
			defer stream.Close()
			engine, err := mediaedge.NewEngine(mediaedge.EngineOptions{BindAddress: "127.0.0.1:0", IncludeLoopback: true})
			if err != nil {
				t.Fatal(err)
			}
			defer engine.Close()
			preparationFailed := errors.New("replacement could not start")
			session := &Session{ctx: t.Context(), engine: engine, stream: stream, videoOptions: options,
				capture: videoCaptureFunc{video: func(context.Context, nativecapture.VideoOptions) (CaptureStream, error) {
					return nil, preparationFailed
				}}, edgeCapacity: 4, ready: make(chan error, 1), events: func(context.Context, Event) {}}
			err = session.runVideo()
			if session.source != nil {
				defer session.source.Close()
			}
			if err == nil || !strings.Contains(err.Error(), "windows-runtime") || !strings.Contains(err.Error(), "0x887a0005") || (mode == "read" && !errors.Is(err, io.EOF)) {
				t.Fatalf("live capture lost its read/process failure: %v", err)
			}
			if mode == "control" && errors.Is(err, io.EOF) {
				t.Fatal("control fixture ended through the reader instead of its closed input pipe")
			}
			failure := nativecapture.FailureDetails(err)
			if failure == nil || failure.Stage != "windows-runtime" || failure.HRESULT != "0x887a0005" || failure.ExitCode != 2 {
				t.Fatalf("failure event lost its typed helper codes: %+v", failure)
			}
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != 2 || strings.Contains(err.Error(), "private") {
				t.Fatalf("live capture changed or exposed its process failure: %v", err)
			}
		})
	}
}

func TestDeviceLossRecoversWithRetainedMedia(t *testing.T) {
	for _, mode := range []string{"read", "control"} {
		t.Run(mode, func(t *testing.T) {
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("PIIK_NATIVEHOST_PIPE_FIXTURE", "audio-recovery")
			failure := filepath.Join(t.TempDir(), "device-failure")
			t.Setenv("PIIK_VIDEO_DEVICE_FAILURE", failure)
			if mode == "control" {
				t.Setenv("PIIK_VIDEO_DEVICE_CONTROL", "1")
			}
			executable, err := os.Executable()
			check(err)
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			events := make(chan Event, 64)
			var active atomic.Uint32
			video := nativecapture.VideoOptions{Codec: "vp8", Profile: audioRecoveryProfile(),
				Target: nativecapture.CaptureTarget{Kind: "display", SourceID: "1", Title: "Device fixture"}}
			session, err := Start(ctx, Options{ShareID: "device-recovery", CaptureProcess: executable,
				Video: video, Profile: QualityProfile{Video: video.Profile, AudioBitrate: 64_000},
				AudioEnabled: true, EdgeCapacity: 1, BindAddress: "127.0.0.1:0", Events: func(_ context.Context, event Event) {
					if event.Type == "capture-state" && event.State == "active" {
						active.Add(1)
					}
					select {
					case events <- event:
					case <-ctx.Done():
					}
				}})
			check(err)
			defer session.Close()
			settings := webrtc.SettingEngine{}
			settings.SetIncludeLoopbackCandidate(true)
			settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
			receiver, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
			check(err)
			defer receiver.Close()
			var audioPackets, videoPackets, videoTracks atomic.Uint32
			var clockBroken atomic.Bool
			receiver.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
				videoTrack := track.Kind() == webrtc.RTPCodecTypeVideo
				if videoTrack {
					videoTracks.Add(1)
				}
				var previous uint32
				for {
					packet, _, err := track.ReadRTP()
					if err != nil {
						return
					}
					if videoTrack {
						if previous != 0 && int32(packet.Timestamp-previous) <= 0 {
							clockBroken.Store(true)
						}
						previous = packet.Timestamp
						videoPackets.Add(1)
					} else {
						audioPackets.Add(1)
					}
				}
			})
			offer, err := session.PrepareLocalEdge("device-edge", "device-offer", false)
			check(err)
			check(receiver.SetRemoteDescription(offer))
			for _, transceiver := range receiver.GetTransceivers() {
				if transceiver.Kind() != webrtc.RTPCodecTypeAudio {
					continue
				}
				for _, codec := range transceiver.Receiver().GetParameters().Codecs {
					if codec.MimeType == webrtc.MimeTypeOpus {
						codec.SDPFmtpLine = "stereo=1;maxaveragebitrate=510000"
						check(transceiver.SetCodecPreferences([]webrtc.RTPCodecParameters{codec}))
						break
					}
				}
			}
			go func() {
				for {
					select {
					case event := <-events:
						if event.Type == "edge-candidate" && event.Candidate != nil {
							_ = receiver.AddICECandidate(*event.Candidate)
						}
					case <-ctx.Done():
						return
					}
				}
			}()
			gathered := webrtc.GatheringCompletePromise(receiver)
			answer, err := receiver.CreateAnswer(nil)
			check(err)
			check(receiver.SetLocalDescription(answer))
			select {
			case <-gathered:
			case <-ctx.Done():
				t.Fatal("receiver gathering timed out")
			}
			check(session.SetAnswer("device-edge", *receiver.LocalDescription(), "device-offer"))
			wait := func(condition func() bool, label string) {
				t.Helper()
				for !condition() {
					select {
					case <-ctx.Done():
						t.Fatal(label)
					case <-session.Done():
						t.Fatal("share ended during", label)
					case <-time.After(10 * time.Millisecond):
					}
				}
			}
			wait(func() bool { return audioPackets.Load() >= 3 && videoPackets.Load() >= 3 }, "initial media")
			stream, audioStream := session.currentStream(), session.currentAudioStream()
			source, audioSource, edge := session.source, session.audioSource, session.edge("device-edge")
			session.mu.Lock()
			selectedOptions := session.videoOptions
			session.mu.Unlock()
			beforeAudio := audioPackets.Load()
			check(os.WriteFile(failure, nil, 0600))
			wait(func() bool { return active.Load() >= 2 }, "replacement installation")
			afterVideo := videoPackets.Load()
			wait(func() bool { return audioPackets.Load() >= beforeAudio+5 && videoPackets.Load() >= afterVideo+5 }, "media after device recovery")
			if session.currentStream() == stream || session.currentAudioStream() != audioStream || session.source != source ||
				session.audioSource != audioSource || session.edge("device-edge") != edge || videoTracks.Load() != 1 || clockBroken.Load() {
				t.Fatal("device recovery replaced media owners or reset the receiver clock")
			}
			session.mu.Lock()
			actualOptions := session.videoOptions
			session.mu.Unlock()
			if !reflect.DeepEqual(actualOptions, selectedOptions) {
				t.Fatal("recovery changed capture source/profile/backend")
			}
		})
	}
}

func TestDeviceLossRecoveryYieldsToCaptureOperations(t *testing.T) {
	for _, mode := range []string{"profile", "stop"} {
		t.Run(mode, func(t *testing.T) {
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("PIIK_NATIVEHOST_PIPE_FIXTURE", "audio-recovery")
			failure := filepath.Join(t.TempDir(), "device-failure")
			t.Setenv("PIIK_VIDEO_DEVICE_FAILURE", failure)
			executable, err := os.Executable()
			check(err)
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			entered, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
			unblock := sync.OnceFunc(func() { close(release) })
			defer unblock()
			var starts atomic.Uint32
			capture := videoCaptureFunc{processCapture: processCapture{executable}}
			capture.video = func(ctx context.Context, options nativecapture.VideoOptions) (CaptureStream, error) {
				if starts.Add(1) == 2 {
					close(entered)
					defer close(finished)
					select {
					case <-release:
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				}
				return capture.processCapture.Video(ctx, options)
			}
			recovering := make(chan struct{}, 1)
			previousLog := slog.Default()
			defer slog.SetDefault(previousLog)
			slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelDebug,
				ReplaceAttr: func(_ []string, attr slog.Attr) slog.Attr {
					if attr.Key == "event" && attr.Value.String() == "capture-device-recovering" {
						select {
						case recovering <- struct{}{}:
						default:
						}
					}
					return attr
				}})))
			video := nativecapture.VideoOptions{Codec: "vp8", Profile: audioRecoveryProfile(),
				Target: nativecapture.CaptureTarget{Kind: "display", SourceID: "1", Title: "Operation fixture"}}
			session, err := Start(ctx, Options{ShareID: "device-operation", Capture: capture,
				Video: video, Profile: QualityProfile{Video: video.Profile, AudioBitrate: 64_000}, EdgeCapacity: 1, BindAddress: "127.0.0.1:0"})
			check(err)
			defer session.Close()
			completed := make(chan error, 1)
			next := QualityProfile{Video: video.Profile, AudioBitrate: 64_000}
			next.Video.Width, next.Video.Height = 640, 360
			if mode == "profile" {
				go func() { completed <- session.UpdateProfile(next) }()
				select {
				case <-entered:
				case <-ctx.Done():
					t.Fatal("profile preparation did not start")
				}
			}
			check(os.WriteFile(failure, nil, 0600))
			select {
			case <-recovering:
			case <-ctx.Done():
				t.Fatal("reader did not identify device loss")
			}
			if mode == "stop" {
				select {
				case <-entered:
				case <-ctx.Done():
					t.Fatal("recovery preparation did not start")
				}
				go func() { completed <- session.Close() }()
			} else {
				unblock()
			}
			select {
			case err := <-completed:
				check(err)
			case <-ctx.Done():
				t.Fatal("capture operation deadlocked with its reader")
			}
			select {
			case <-finished:
			default:
				t.Fatal("capture operation returned before preparation retired")
			}
			if starts.Load() != 2 {
				t.Fatal("recovery replaced a newer user operation")
			}
			if mode == "profile" {
				if session.profile != next || session.videoOptions.Profile != next.Video {
					t.Fatal("recovery overwrote the user's profile")
				}
				select {
				case <-session.Done():
					t.Fatal("profile update ended the share")
				default:
				}
			}
		})
	}
}

func TestCaptureFailureBelongsToSelectedStream(t *testing.T) {
	for _, replace := range []bool{false, true} {
		t.Run(strconv.FormatBool(replace), func(t *testing.T) {
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("PIIK_NATIVEHOST_PIPE_FIXTURE", "backend")
			t.Setenv("PIIK_CAPTURE_STARTING", string(captureStatePayload(t,
				`{"state":"starting","codec":"vp8","adapterIndex":0,"adapterName":"Fixture","adapterIdentity":"0:0","encoderName":"VP8","encoderIdentity":"vp8"}`)))
			t.Setenv("PIIK_CAPTURE_ACTIVE", string(captureStatePayload(t, `{"state":"active","codec":"vp8","width":1280,"height":720,"fps":30}`)))
			t.Setenv("PIIK_CAPTURE_UNAVAILABLE", "0")
			executable, err := os.Executable()
			check(err)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			options := nativecapture.VideoOptions{Target: nativecapture.CaptureTarget{Kind: "display", SourceID: "1", Title: "Fixture"}, Codec: "vp8",
				Profile: nativecapture.VideoProfile{Width: 1280, Height: 720, Framerate: 30, Bitrate: 3_000_000, Preference: "balanced"}, OutputGroups: 4}
			previous, err := nativecapture.StartVideo(ctx, executable, options)
			check(err)
			defer previous.Close()
			t.Setenv("PIIK_CAPTURE_UNAVAILABLE", "")
			replacement, err := nativecapture.StartVideo(ctx, executable, options)
			check(err)
			defer replacement.Close()
			engine, err := mediaedge.NewEngine(mediaedge.EngineOptions{BindAddress: "127.0.0.1:0", IncludeLoopback: true})
			check(err)
			defer engine.Close()
			source, err := engine.NewSource("vp8", 4, 2, nil)
			check(err)
			defer source.Close()
			check(configureCaptureOutputs(source, previous.Outputs()))
			publication, err := engine.NewPublication(source, mediaedge.EdgeOptions{ConnectionID: "capture-failure-owner"})
			check(err)
			active := make(chan struct{}, 1)
			session := &Session{ctx: ctx, cancel: cancel, engine: engine, source: source, stream: previous,
				videoOptions: options, ready: make(chan error, 1), events: func(_ context.Context, event Event) {
					if event.State == "active" {
						select {
						case active <- struct{}{}:
						default:
						}
					}
				}}
			// Delay the actual reader after its first identity check, without a
			// production hook. Log I/O and ordinary scheduling can delay it here.
			entered, release := make(chan struct{}), make(chan struct{})
			unblock := sync.OnceFunc(func() { close(release) })
			previousLog := slog.Default()
			defer slog.SetDefault(previousLog)
			slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{
				Level: slog.LevelDebug, ReplaceAttr: func(_ []string, attr slog.Attr) slog.Attr {
					if attr.Key == "event" && attr.Value.String() == "capture-output-unavailable" {
						close(entered)
						<-release
					}
					return attr
				},
			})))
			readerDone := make(chan error, 1)
			go func() { readerDone <- session.runVideo() }()
			defer func() {
				unblock()
				cancel()
				_ = previous.Close()
				_ = replacement.Close()
				select {
				case <-readerDone:
				case <-time.After(5 * time.Second):
					t.Error("capture reader did not retire")
				}
			}()
			select {
			case <-entered:
			case err = <-readerDone:
				readerDone <- err
				t.Fatalf("reader stopped before output failure: %v", err)
			case <-time.After(5 * time.Second):
				t.Fatal("old output failure did not reach the reader")
			}
			committed := make(chan error, 1)
			if replace {
				go func() {
					committed <- session.commitCapture(options, QualityProfile{Video: options.Profile}, replacement, CaptureState{}, nil, false, nil)
				}()
				deadline := time.Now().Add(5 * time.Second)
				for session.currentStream() != replacement {
					if time.Now().After(deadline) {
						t.Fatal("replacement was not selected")
					}
					time.Sleep(time.Millisecond)
				}
			}
			unblock()
			select {
			case <-active:
			case <-time.After(5 * time.Second):
				t.Fatal("capture reader did not finish the failure or handoff")
			}
			if replace {
				select {
				case err = <-committed:
					check(err)
				case <-time.After(5 * time.Second):
					t.Fatal("replacement installation was not acknowledged")
				}
			}
			if err = publication.SetActiveCount(1); (err == nil) != replace {
				t.Fatalf("publication availability after replacement=%v: %v", replace, err)
			}
		})
	}
}

func TestPreparedCaptureOutlivesItsPermissionOperation(t *testing.T) {
	t.Setenv("PIIK_NATIVEHOST_PIPE_FIXTURE", "backend")
	t.Setenv("PIIK_CAPTURE_STARTING", string(captureStatePayload(t,
		`{"state":"starting","codec":"vp8","adapterIndex":0,"adapterName":"Fixture","adapterIdentity":"0:0","encoderName":"VP8","encoderIdentity":"vp8"}`)))
	t.Setenv("PIIK_CAPTURE_ACTIVE", string(captureStatePayload(t, `{"state":"active","codec":"vp8","width":1280,"height":720,"fps":30}`)))
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	shareContext, stopShare := context.WithCancel(t.Context())
	defer stopShare()
	operationContext, finishOperation := context.WithCancel(shareContext)
	defer finishOperation()
	session := &Session{ctx: shareContext, capture: processCapture{executable}, edgeCapacity: 4}
	stream, _, err := session.prepareVideo(operationContext, nativecapture.VideoOptions{
		Target: nativecapture.CaptureTarget{Kind: "display", SourceID: "1", Title: "Fixture"}, Codec: "vp8",
		Profile: nativecapture.VideoProfile{Width: 1280, Height: 720, Framerate: 30, Bitrate: 3_000_000, Preference: "balanced"},
	}, true, false)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	finishOperation()
	select {
	case <-stream.(*nativecapture.Stream).Done():
		t.Fatal("finishing permission preparation stopped its accepted picture")
	case <-time.After(250 * time.Millisecond):
	}
	stopShare()
	select {
	case <-stream.(*nativecapture.Stream).Done():
	case <-time.After(2 * time.Second):
		t.Fatal("capture outlived its owning share")
	}
}

func TestCaptureProfileRetainsSelectedBackendAndFittedSize(t *testing.T) {
	t.Setenv("PIIK_NATIVEHOST_PIPE_FIXTURE", "backend")
	t.Setenv("PIIK_CAPTURE_STARTING", string(captureStatePayload(t,
		`{"state":"starting","hardwareOnly":true,"codec":"h264","adapterIndex":1,"adapterName":"GPU","adapterIdentity":"0:1","encoderIndex":2,"encoderName":"H264","encoderIdentity":"encoder"}`)))
	var active CaptureState
	if err := json.Unmarshal(captureStatePayload(t,
		`{"state":"active","hardwareOnly":true,"codec":"h264","profileLevelId":"42c01f","width":1280,"height":720,"fps":30}`), &active); err != nil {
		t.Fatal(err)
	}
	active.Width, active.Height = 640, 480
	payload, err := json.Marshal(active)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PIIK_CAPTURE_ACTIVE", string(payload))
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	profile := nativecapture.VideoProfile{Width: 1280, Height: 720, Framerate: 30, Bitrate: 3_000_000, Preference: "balanced"}
	for _, failed := range []string{"", "0", "1", "5", "6"} {
		t.Run("unavailable-"+failed, func(t *testing.T) {
			t.Setenv("PIIK_CAPTURE_UNAVAILABLE", failed)
			stream, err := nativecapture.StartVideo(t.Context(), executable, nativecapture.VideoOptions{
				Target: nativecapture.CaptureTarget{Kind: "display", SourceID: "1", Title: "Fixture"}, Codec: "h264", Profile: profile, OutputGroups: 4,
			})
			if err != nil {
				t.Fatal(err)
			}
			defer stream.Close()
			state, err := waitForCaptureProfile(t.Context(), stream, profile, "h264", false, false)
			if failed == "1" || failed == "6" {
				if err == nil {
					t.Fatal("original or invalid output failure was accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if state.AdapterIndex == nil || *state.AdapterIndex != 1 || state.EncoderIndex == nil || *state.EncoderIndex != 2 {
				t.Fatalf("active profile lost the actual hardware selection: %+v", state)
			}
			if state.Width != 640 || state.Height != 480 {
				t.Fatalf("active profile lost the actual fitted size: %+v", state)
			}
			var unavailable []int
			if failed != "" {
				layer, _ := strconv.Atoi(failed)
				unavailable = []int{layer}
			}
			if !slices.Equal(state.unavailableLayers, unavailable) {
				t.Fatalf("preparation lost optional output failures: %+v", state.unavailableLayers)
			}
		})
	}
}

func TestOutputPlanPreservesOriginalStartupAndIndependentActivation(t *testing.T) {
	t.Setenv("PIIK_NATIVEHOST_PIPE_FIXTURE", "echo")
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	stream, err := nativecapture.StartVideo(ctx, executable, nativecapture.VideoOptions{
		Target: nativecapture.CaptureTarget{Kind: "display", SourceID: "1", Title: "Fixture"}, Codec: "vp8",
		Profile: nativecapture.VideoProfile{Width: 1280, Height: 720, Framerate: 15,
			Bitrate: 2_000_000, Preference: "balanced"}, OutputGroups: 2,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	plan := mediaedge.OutputPlan{Active: []bool{false, true, true, false}, Bitrates: []uint32{0, 0, 250_000, 0}}
	if err = applyOutputPlan(stream, plan, false); err != nil {
		t.Fatal(err)
	}
	plan.RecoveryLayers = []int{2}
	if err = applyOutputPlan(stream, plan, true); err != nil {
		t.Fatal(err)
	}
	clear(plan.Active)
	plan.RecoveryLayers = nil
	if err = applyOutputPlan(stream, plan, true); err != nil {
		t.Fatal(err)
	}
	for _, command := range []string{"B 2 250000", "K 2", "A 0 0", "A 2 1", "A 1 0", "A 2 0"} {
		frame, readErr := stream.Read()
		if readErr != nil || frame.Kind != nativecapture.FrameControl || string(frame.Data) != command {
			t.Fatalf("expected control %q, received %+v, %v", command, frame, readErr)
		}
	}
}

func TestCaptureStateKeepsStartingAndActiveContractsDistinct(t *testing.T) {
	starting, err := decodeCaptureState(captureStatePayload(t,
		`{"state":"starting","hardwareOnly":true,"codec":"h264","adapterIndex":0,"adapterName":"GPU","adapterIdentity":"0:1","encoderIndex":0,"encoderName":"H264","encoderIdentity":"encoder"}`,
	))
	if err != nil || starting.State != "starting" || starting.AdapterIndex == nil {
		t.Fatalf("starting = %+v, %v", starting, err)
	}
	active, err := decodeCaptureState(captureStatePayload(t,
		`{"state":"active","hardwareOnly":true,"codec":"h264","profileLevelId":"42c01f","width":1280,"height":720,"fps":30}`,
	))
	if err != nil || active.State != "active" || active.ProfileLevelID != "42c01f" {
		t.Fatalf("active = %+v, %v", active, err)
	}
	for _, payload := range []string{
		`{"state":"starting","hardwareOnly":false,"codec":"vp8","adapterIndex":0,"adapterName":"GPU","adapterIdentity":"0:1","encoderName":"libvpx VP8","encoderIdentity":"libvpx/v1.17.0"}`,
		`{"state":"active","hardwareOnly":false,"codec":"vp8","width":1280,"height":720,"fps":30}`,
		`{"state":"active","hardwareOnly":true,"codec":"h264","profileLevelId":"42c01e","width":854,"height":480,"fps":15}`,
		`{"state":"active","hardwareOnly":true,"codec":"h264","profileLevelId":"42c033","width":2560,"height":1440,"fps":60,"restoreToken":"portal-token"}`,
	} {
		if _, err = decodeCaptureState(captureStatePayload(t, payload)); err != nil {
			t.Fatalf("valid profile state was rejected: %s: %v", payload, err)
		}
	}
}

func TestCaptureStateRejectsUnknownOrUnattributedState(t *testing.T) {
	for _, payload := range []string{
		`{"state":"active","hardwareOnly":true,"codec":"vp8","width":1280,"height":720,"fps":30}`,
		`{"state":"active","hardwareOnly":false,"codec":"vp8","profileLevelId":"42c01f","width":1280,"height":720,"fps":30}`,
		`{"state":"active","hardwareOnly":false}`,
		`{"state":"ready","hardwareOnly":true}`,
		`{"state":"active","hardwareOnly":true,"codec":"h264","extra":true}`,
	} {
		if _, err := decodeCaptureState(captureStatePayload(t, payload)); err == nil {
			t.Fatalf("invalid state was accepted: %s", payload)
		}
	}
}

func TestCaptureStateValidatesH264ToolsRatherThanConstraintSpelling(t *testing.T) {
	for _, profile := range []string{"42c01f", "42e01f", "42E033", "4d801f", "58c02a", "42c00a", "42c016", "42c034"} {
		state, err := decodeCaptureState(captureStatePayload(t,
			`{"state":"active","hardwareOnly":true,"codec":"h264","profileLevelId":"`+profile+`","width":1280,"height":720,"fps":30}`))
		if err != nil || state.ProfileLevelID != profile {
			t.Fatalf("equivalent Constrained Baseline %q was rejected or rewritten: %+v, %v", profile, state, err)
		}
	}
	for _, profile := range []string{"42001f", "4d001f", "64001f", "42e11f", "42e01", "42e01fg", "42e0gg", "42e000", "42e035", "42e03c"} {
		if _, err := decodeCaptureState(captureStatePayload(t,
			`{"state":"active","hardwareOnly":true,"codec":"h264","profileLevelId":"`+profile+`","width":1280,"height":720,"fps":30}`)); err == nil {
			t.Fatalf("incompatible profile/level %q was admitted", profile)
		}
	}
}

func TestCaptureStateUsesOriginalSlotAndBoundsPhysicalGroups(t *testing.T) {
	state, err := decodeCaptureState(captureStatePayload(t,
		`{"state":"active","hardwareOnly":false,"codec":"vp8","width":1280,"height":720,"fps":30}`))
	if err != nil || len(state.Outputs) != 6 || state.Outputs[5] != state.Outputs[0] {
		t.Fatalf("independent output groups = %+v, %v", state, err)
	}
	oversized := state
	oversized.Width = state.Outputs[1].Width + 2
	tooMany := state
	tooMany.Outputs = append(tooMany.Outputs, tooMany.Outputs[0])
	for _, invalid := range []CaptureState{oversized, tooMany} {
		payload, err := json.Marshal(invalid)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = decodeCaptureState(payload); err == nil {
			t.Fatal("invalid original slot or output count was accepted")
		}
	}
}

func captureStatePayload(t *testing.T, payload string) []byte {
	t.Helper()
	var fields map[string]json.RawMessage
	if err := json.Unmarshal([]byte(payload), &fields); err != nil {
		t.Fatal(err)
	}
	profile := nativecapture.VideoProfile{Width: 1280, Height: 720, Framerate: 30, Bitrate: 3_000_000}
	for key, field := range map[string]*uint32{"width": &profile.Width, "height": &profile.Height, "fps": &profile.Framerate} {
		if value, ok := fields[key]; ok {
			if err := json.Unmarshal(value, field); err != nil {
				t.Fatal(err)
			}
		}
	}
	slots := nativecapture.ScreenShareOutputs(profile)
	for range 4 {
		slots = append(slots, slots[0])
	}
	outputs, err := json.Marshal(slots)
	if err != nil {
		t.Fatal(err)
	}
	fields["outputs"] = outputs
	result, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	return result
}

func TestCandidateForRetiredEdgeIsIgnored(t *testing.T) {
	session := &Session{}
	if err := session.AddCandidate("retired-edge", nil); err != nil {
		t.Fatalf("stale candidate stopped the session: %v", err)
	}
}

func TestCaptureProfileFailurePreservesCauseWithoutCredentials(t *testing.T) {
	previous := slog.Default()
	t.Cleanup(func() { slog.SetDefault(previous) })
	var output bytes.Buffer
	slog.SetDefault(slog.New(slog.NewJSONHandler(&output, &slog.HandlerOptions{Level: slog.LevelDebug})))
	failure := errors.New("profile failed: hresult=0x887a0005 token=private-capture-token")
	profile := nativecapture.VideoProfile{Width: 1280, Height: 720, Framerate: 30, Bitrate: 3_000_000}
	if captureProfileFailure(t.Context(), profile, "wait-timeout", failure) != failure {
		t.Fatal("diagnostic changed the failure result")
	}
	var record map[string]any
	if err := json.Unmarshal(output.Bytes(), &record); err != nil {
		t.Fatal(err)
	}
	if record["event"] != "capture-profile-rejected" || record["stage"] != "wait-timeout" ||
		record["width"] != float64(1280) || record["height"] != float64(720) ||
		record["fps"] != float64(30) || record["bitrate"] != float64(3_000_000) ||
		!strings.Contains(output.String(), "0x887a0005") || strings.Contains(output.String(), "private-capture-token") {
		t.Fatalf("profile diagnostic changed or leaked: %s", output.String())
	}
}

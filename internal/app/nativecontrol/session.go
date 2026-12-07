package nativecontrol

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/TNTcraftHIM/Piik/internal/app/loopback"
	"github.com/TNTcraftHIM/Piik/internal/app/mediaedge"
	"github.com/TNTcraftHIM/Piik/internal/app/nativecapture"
	"github.com/TNTcraftHIM/Piik/internal/app/nativehost"
	"github.com/TNTcraftHIM/Piik/internal/app/nativeviewer"
	"github.com/TNTcraftHIM/Piik/internal/app/remoteinput"
	"github.com/TNTcraftHIM/Piik/internal/diagnostics"
	"github.com/TNTcraftHIM/Piik/internal/server/protocol"
	"github.com/pion/webrtc/v4"
)

const (
	maxSDPUnits       = 48 * 1024
	maxCandidateUnits = 4096
	maxSTUNURLBytes   = 512
	maxICEServers     = 8
	maxURLsPerServer  = 8
	maxEdgeCapacity   = mediaedge.MaxRelayChildren
)

var identityPattern = regexp.MustCompile("^[A-Za-z0-9_-]{8,256}$")

type Session struct {
	captureProcess string
	capture        nativehost.CaptureProvider
	sources        sourceProvider
	capabilities   nativecapture.Capabilities
	portMapping    bool
	remoteInput    *remoteinput.Manager
	ctx            context.Context
	cancel         context.CancelFunc
	events         chan any
	viewerEvents   chan nativeviewer.Event

	mu          sync.Mutex
	host        *nativehost.Session
	viewer      *nativeviewer.Session
	closed      bool
	updateDone  chan struct{}
	punchDone   chan struct{}
	startID     string
	startCancel context.CancelFunc
}

type outboundMediaSession interface {
	SetAnswer(string, webrtc.SessionDescription, string) error
	AddCandidate(string, *webrtc.ICECandidateInit) error
	CloseEdge(string)
	Punch(string) *mediaedge.PunchPreparation
	ClosePunch(string)
}

func New(
	captureProcess string,
	capabilities nativecapture.Capabilities,
	portMapping bool,
	remoteInput *remoteinput.Manager,
) *Session {
	return newSession(captureProcess, capabilities, portMapping, remoteInput, nil, processSources{captureProcess})
}

func newSession(
	captureProcess string,
	capabilities nativecapture.Capabilities,
	portMapping bool,
	remoteInput *remoteinput.Manager,
	capture nativehost.CaptureProvider,
	sources sourceProvider,
) *Session {
	ctx, cancel := context.WithCancel(context.Background())
	session := &Session{
		captureProcess: captureProcess,
		capture:        capture,
		sources:        sources,
		capabilities:   capabilities,
		portMapping:    portMapping,
		remoteInput:    remoteInput,
		ctx:            ctx,
		cancel:         cancel,
		events:         make(chan any, 256),
		viewerEvents:   make(chan nativeviewer.Event, 256),
	}
	go session.relayEvents()
	return session
}

func (session *Session) Events() <-chan any {
	return session.events
}

type protocolViolation string

func (err protocolViolation) Error() string { return string(err) }

// Malformed commands close the control connection. Valid commands that cannot
// complete fail only their request; an already-retired teardown target is ACKed.
func (session *Session) Handle(ctx context.Context, payload []byte) (result any, returnedErr error) {
	var envelope requestEnvelope
	if err := decodeEnvelope(payload, &envelope); err != nil {
		return nil, err
	}
	complete := session.traceRequest(envelope, payload)
	asynchronous := false
	defer func() {
		var invalid protocolViolation
		if returnedErr != nil && !errors.As(returnedErr, &invalid) {
			result = operationFailure(envelope, returnedErr)
			returnedErr = nil
		}
		if !asynchronous {
			complete(result, returnedErr)
		}
	}()
	switch envelope.Type {
	case "prepare-punch", "run-punch", "close-punch":
		result, returnedErr = session.handlePunch(envelope, payload, complete)
		asynchronous = result == nil && returnedErr == nil
		return result, returnedErr
	case "prepare-publication", "publication-media", "publication-answer", "publication-candidate", "publication-layers", "close-publication":
		return session.handlePublication(envelope, payload)
	case "capture-options":
		var request captureOptionsRequest
		if err := decodeStrict(payload, &request); err != nil || request.Type != envelope.Type {
			return nil, protocolViolation("native capture-options request is invalid")
		}
		return captureOptionsResponse{
			responseEnvelope: response(envelope, "capture-options"),
			Adapters:         session.capabilities.Adapters,
		}, nil
	case "list-microphones":
		var request requestEnvelope
		if err := decodeStrict(payload, &request); err != nil {
			return nil, protocolViolation("native microphone list request is invalid")
		}
		if !session.capabilities.Microphone {
			return operationFailure(envelope, errors.New("native microphone is unavailable")), nil
		}
		devices, err := session.sources.ListMicrophones(ctx)
		if err != nil {
			return operationFailure(envelope, err), nil
		}
		return struct {
			responseEnvelope
			Devices []nativecapture.Microphone `json:"devices"`
		}{response(envelope, "microphone-list"), devices}, nil
	case "list-sources":
		var request listSourcesRequest
		if err := decodeStrict(payload, &request); err != nil || request.Type != envelope.Type {
			return nil, protocolViolation("native list-sources request is invalid")
		}
		targets, err := session.sources.ListSources(ctx)
		if err != nil {
			return operationFailure(envelope, err), nil
		}
		return sourceListResponse{
			responseEnvelope: response(envelope, "source-list"),
			Sources:          targets,
		}, nil
	case "source-preview":
		var request sourcePreviewRequest
		if err := decodeStrict(payload, &request); err != nil || request.Type != envelope.Type {
			return nil, protocolViolation("native source-preview request is invalid")
		}
		preview, err := session.sources.PreviewSource(ctx, request.Source)
		data := ""
		if err == nil {
			data = base64.StdEncoding.EncodeToString(preview)
		} else {
			operationFailure(envelope, err)
		}
		return sourcePreviewResponse{
			responseEnvelope: response(envelope, "source-preview"),
			SourceKey:        captureTargetKey(request.Source),
			Mime:             "image/bmp",
			Data:             data,
		}, nil
	case "start-share":
		var request startShareRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!identityPattern.MatchString(request.ShareID) ||
			!request.Source.Valid() ||
			request.EdgeCapacity < 1 || request.EdgeCapacity > maxEdgeCapacity ||
			(request.Codec != "auto" && request.Codec != "h264" && request.Codec != "vp8") {
			return nil, protocolViolation("native start-share request is invalid")
		}
		if !nativeQualityProfile(request.Profile).Valid() {
			return nil, errors.New("native sharing profile is unsupported")
		}
		if err := session.validateAudioExclusion(request.Source, request.Audio, request.ExcludeAudio); err != nil {
			return nil, err
		}
		if request.ExcludeAudio != nil && !request.MicrophoneMixing {
			return nil, errors.New("native audio exclusion requires mixed audio")
		}
		slog.Debug("piik-client", "event", "native-profile-requested", "requestId", envelope.ID,
			"share", diagnostics.ID(request.ShareID), "profile", nativeQualityProfile(request.Profile), "codec", request.Codec, "audio", request.Audio,
			"sourceKind", request.Source.Kind, "adapterIndex", request.AdapterIndex, "encoderIndex", request.EncoderIndex)
		envelope.reportSourceCancellation = request.ReportSourceCancellation
		result = session.beginShare(ctx, envelope, request, complete)
		asynchronous = result == nil
		return result, nil
	case "set-remote-input-peers":
		var request remoteInputPeersRequest
		if err := decodeStrict(payload, &request); err != nil || !validIdentities(request.ShareID) || len(request.Peers) > 20 {
			return nil, protocolViolation("native input endpoints are invalid")
		}
		host := session.current(request.ShareID)
		if host == nil {
			return nil, errors.New("native share does not exist")
		}
		if err := host.SetRemoteInputPeers(request.Peers); err != nil {
			return nil, err
		}
		return response(envelope, "remote-control-set"), nil
	case "set-remote-control-policy":
		var request remoteControlPolicyRequest
		if err := decodeStrict(payload, &request); err != nil || !validIdentities(request.ShareID) {
			return nil, protocolViolation("native remote-control policy is invalid")
		}
		host := session.current(request.ShareID)
		if host == nil {
			return nil, errors.New("native share does not exist")
		}
		// Revocation is independent of capture preparation and its operation slot.
		if request.Mode == "off" {
			apply, err := host.PrepareRemoteInputPolicy(request.Mode, request.Password, request.CoPlay)
			if err != nil {
				return nil, err
			}
			return response(envelope, "remote-control-set"), apply()
		}
		var apply func() error
		result = session.runHostOperation(host, envelope, func() error {
			var err error
			apply, err = host.PrepareRemoteInputPolicy(request.Mode, request.Password, request.CoPlay)
			return err
		}, func() (any, error) {
			err := apply()
			return response(envelope, "remote-control-set"), err
		}, complete)
		asynchronous = result == nil
		return result, nil
	case "set-remote-control":
		var request remoteControlRequest
		if err := decodeStrict(payload, &request); err != nil ||
			!validIdentities(request.ShareID, request.RequestID) || request.Allow == nil {
			return nil, protocolViolation("native remote-control decision is invalid")
		}
		host := session.current(request.ShareID)
		if host == nil {
			return nil, errors.New("native share does not exist")
		}
		if err := host.DecideRemoteInput(request.RequestID, *request.Allow); err != nil {
			return nil, err
		}
		return response(envelope, "remote-control-set"), nil
	case "set-remote-control-simultaneous":
		var request remoteControlSimultaneousRequest
		if err := decodeStrict(payload, &request); err != nil || !validIdentities(request.ShareID) || request.Enabled == nil {
			return nil, protocolViolation("native simultaneous control policy is invalid")
		}
		host := session.current(request.ShareID)
		if host == nil {
			return nil, errors.New("native share does not exist")
		}
		if err := host.SetRemoteInputSimultaneous(*request.Enabled); err != nil {
			return nil, err
		}
		return response(envelope, "remote-control-set"), nil
	case "get-remote-stop-shortcut", "set-remote-stop-shortcut":
		var request remoteStopShortcutRequest
		if err := decodeStrict(payload, &request); err != nil || !validIdentities(request.ShareID) ||
			(envelope.Type == "get-remote-stop-shortcut" && request.Key != 0) ||
			(envelope.Type == "set-remote-stop-shortcut" && !remoteinput.ValidStopKey(request.Key)) {
			return nil, protocolViolation("native remote-control shortcut is invalid")
		}
		if session.current(request.ShareID) == nil || !session.remoteInput.SupportsStopShortcut() {
			return nil, errors.New("native remote-control shortcut is unavailable")
		}
		var state remoteinput.StopShortcut
		var err error
		if envelope.Type == "get-remote-stop-shortcut" {
			state, err = session.remoteInput.ReadStopShortcut()
		} else {
			state, err = session.remoteInput.SetStopShortcut(request.Key)
		}
		return remoteStopShortcutResponse{responseEnvelope{envelope.Version, envelope.ID, "remote-stop-shortcut"}, state}, err
	case "set-share-volume":
		var request shareVolumeRequest
		if err := decodeStrict(payload, &request); err != nil || !validIdentities(request.ShareID) || request.Volume == nil {
			return nil, protocolViolation("native share volume request is invalid")
		}
		host := session.current(request.ShareID)
		if host == nil {
			return nil, errors.New("native share does not exist")
		}
		return response(envelope, "share-volume-set"), host.SetVolume(*request.Volume)
	case "set-microphone":
		var request microphoneRequest
		if err := decodeStrict(payload, &request); err != nil || !validIdentities(request.ShareID) ||
			(request.Enabled == nil && request.Volume == nil && request.DeviceID == nil) ||
			(request.DeviceID != nil && !nativecapture.ValidDeviceID(*request.DeviceID)) ||
			(request.Volume != nil && (math.IsNaN(*request.Volume) || math.IsInf(*request.Volume, 0) || *request.Volume < 0 || *request.Volume > 2)) {
			return nil, protocolViolation("native microphone request is invalid")
		}
		host := session.current(request.ShareID)
		if host == nil {
			return nil, errors.New("native share does not exist")
		}
		// Commit gain in command order; asynchronous device setup must not later
		// overwrite a newer slider value received while permission was pending.
		if request.Volume != nil {
			if err := host.SetMicrophone(nil, request.Volume, nil); err != nil {
				return nil, err
			}
		}
		if request.Enabled == nil && request.DeviceID == nil {
			return response(envelope, "microphone-set"), nil
		}
		result = session.runHostOperation(host, envelope, nil, func() (any, error) {
			err := host.SetMicrophone(request.Enabled, nil, request.DeviceID)
			return response(envelope, "microphone-set"), err
		}, complete)
		asynchronous = result == nil
		return result, nil
	case "update-share":
		var request updateShareRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!validIdentities(request.ShareID) {
			return nil, protocolViolation("native update-share request is invalid")
		}
		profile := nativeQualityProfile(request.Profile)
		if !profile.Valid() {
			return nil, errors.New("native sharing profile is unsupported")
		}
		slog.Debug("piik-client", "event", "native-profile-requested", "requestId", envelope.ID,
			"share", diagnostics.ID(request.ShareID), "profile", profile)
		var err error
		if host := session.current(request.ShareID); host != nil {
			result = session.updateHost(host, envelope, request.ShareID, profile, complete)
			asynchronous = result == nil
			return result, nil
		} else if viewer := session.currentViewer(request.ShareID); viewer != nil {
			err = viewer.UpdateProfile(profile.Video)
		} else {
			return nil, errors.New("native share does not exist")
		}
		return session.shareUpdateResult(envelope, request.ShareID, profile, err), nil
	case "replace-share-source":
		var request replaceShareSourceRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!validIdentities(request.ShareID) || !request.Source.Valid() {
			return nil, protocolViolation("native replace-share-source request is invalid")
		}
		envelope.reportSourceCancellation = request.ReportSourceCancellation
		if err := session.validateAudioExclusion(request.Source, request.Audio, request.ExcludeAudio); err != nil {
			return nil, err
		}
		host := session.current(request.ShareID)
		if host == nil {
			return nil, errors.New("native share does not exist")
		}
		audio := request.Audio && session.capabilities.Summary().AudioFor(
			request.Source.Kind,
		)
		slog.Debug("piik-client", "event", "native-source-requested", "requestId", envelope.ID,
			"share", diagnostics.ID(request.ShareID), "sourceKind", request.Source.Kind, "audio", audio,
			"adapterIndex", request.AdapterIndex, "encoderIndex", request.EncoderIndex)
		result = session.runHostOperation(host, envelope, nil, func() (any, error) {
			err := host.ReplaceSource(nativecapture.VideoOptions{
				PermissionStage:   session.permissionStage(envelope.ID, request.ReportPermissionStages),
				Target:            request.Source,
				ShowCaptureBorder: request.ShowCaptureBorder && session.capabilities.CaptureBorderControl,
				HideCursor:        session.capabilities.CaptureCursorControl && request.ShowCursor != nil && !*request.ShowCursor,
				AdapterIndex:      request.AdapterIndex,
				EncoderIndex:      request.EncoderIndex,
			}, audio, request.ExcludeAudio)
			if err != nil {
				return nil, err
			}
			slog.Debug("piik-client", "event", "native-source-applied", "requestId", envelope.ID,
				"share", diagnostics.ID(request.ShareID), "sourceKind", request.Source.Kind, "audio", audio)
			return shareSourceReplacedResponse{
				responseEnvelope: response(envelope, "share-source-replaced"), ShareID: request.ShareID,
			}, nil
		}, complete)
		asynchronous = result == nil
		return result, nil
	case "prepare-edge":
		var request prepareEdgeRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!validIdentities(request.ShareID, request.ConnectionID) {
			return nil, protocolViolation("native prepare-edge request is invalid")
		}
		return session.prepareEdge(envelope, request)
	case "prepare-local-edge":
		var request prepareLocalEdgeRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!validIdentities(request.ShareID, request.ConnectionID) {
			return nil, protocolViolation("native prepare-local-edge request is invalid")
		}
		return session.prepareLocalEdge(envelope, request)
	case "receive-offer":
		var request receiveOfferRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!validIdentities(request.ShareID, request.ConnectionID) ||
			request.EdgeCapacity < 1 || request.EdgeCapacity > maxEdgeCapacity {
			return nil, protocolViolation("native receive-offer request is invalid")
		}
		if !validSDP(request.SDP) {
			return nil, errors.New("relayed offer is invalid")
		}
		return session.receiveOffer(envelope, request)
	case "receive-candidate":
		var request receiveCandidateRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!validIdentities(request.ShareID, request.ConnectionID) {
			return nil, protocolViolation("native receive-candidate request is invalid")
		}
		if !validCandidate(request.Candidate) {
			return nil, errors.New("relayed candidate is invalid")
		}
		viewer := session.currentViewer(request.ShareID)
		if viewer == nil {
			return nil, errors.New("native Viewer session does not exist")
		}
		if err := viewer.AddReceiverCandidate(request.ConnectionID, request.Candidate); err != nil {
			return nil, err
		}
		return response(envelope, "receive-candidate-accepted"), nil
	case "close-receiver":
		var request closeReceiverRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!validIdentities(request.ShareID, request.ConnectionID) {
			return nil, protocolViolation("native close-receiver request is invalid")
		}
		if viewer := session.currentViewer(request.ShareID); viewer != nil {
			viewer.CloseReceiver(request.ConnectionID)
		}
		return response(envelope, "receiver-closed"), nil
	case "stop-receive":
		var request stopReceiveRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type || !validIdentities(request.ShareID) {
			return nil, protocolViolation("native stop-receive request is invalid")
		}
		session.stopViewer(request.ShareID)
		return response(envelope, "receive-stopped"), nil
	case "edge-answer":
		var request edgeAnswerRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!validIdentities(request.ShareID, request.ConnectionID) ||
			(request.OfferID != "" && !identityPattern.MatchString(request.OfferID)) {
			return nil, protocolViolation("native edge-answer request is invalid")
		}
		if !validSDP(request.SDP) {
			return nil, errors.New("relayed answer is invalid")
		}
		media := session.currentMedia(request.ShareID)
		if media == nil {
			return nil, errors.New("native media session does not exist")
		}
		if err := media.SetAnswer(
			request.ConnectionID,
			webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: request.SDP},
			request.OfferID,
		); err != nil {
			return nil, err
		}
		return response(envelope, "edge-answer-accepted"), nil
	case "edge-candidate":
		var request edgeCandidateRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!validIdentities(request.ShareID, request.ConnectionID) {
			return nil, protocolViolation("native edge-candidate request is invalid")
		}
		if !validCandidate(request.Candidate) {
			return nil, errors.New("relayed candidate is invalid")
		}
		media := session.currentMedia(request.ShareID)
		if media == nil {
			return nil, errors.New("native media session does not exist")
		}
		if err := media.AddCandidate(request.ConnectionID, request.Candidate); err != nil {
			return nil, err
		}
		return response(envelope, "edge-candidate-accepted"), nil
	case "close-edge":
		var request closeEdgeRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!validIdentities(request.ShareID, request.ConnectionID) {
			return nil, protocolViolation("native close-edge request is invalid")
		}
		if media := session.currentMedia(request.ShareID); media != nil {
			media.CloseEdge(request.ConnectionID)
		}
		return response(envelope, "edge-closed"), nil
	case "stop-share":
		var request stopShareRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!identityPattern.MatchString(request.ShareID) {
			return nil, protocolViolation("native stop-share request is invalid")
		}
		err := session.stopShare(request.ShareID)
		if err != nil {
			return nil, err
		}
		return response(envelope, "share-stopped"), nil
	case "pause-share":
		var request pauseShareRequest
		if err := decodeStrict(payload, &request); err != nil ||
			request.Type != envelope.Type ||
			!validIdentities(request.ShareID) {
			return nil, protocolViolation("native pause-share request is invalid")
		}
		host := session.current(request.ShareID)
		if host == nil {
			return nil, errors.New("native share does not exist")
		}
		host.SetPaused(request.Paused)
		slog.Debug("piik-client", "event", "native-share-paused", "requestId", envelope.ID,
			"share", diagnostics.ID(request.ShareID), "paused", request.Paused)
		return response(envelope, "share-paused"), nil
	default:
		return nil, protocolViolation("native control message is unsupported")
	}
}

func (session *Session) Close() error {
	session.mu.Lock()
	if session.closed {
		session.mu.Unlock()
		return nil
	}
	session.closed = true
	if session.startCancel != nil {
		session.startCancel()
	}
	updateDone := session.updateDone
	host := session.host
	viewer := session.viewer
	session.host = nil
	session.viewer = nil
	session.mu.Unlock()
	session.cancel()
	if host != nil {
		_ = host.Close()
	}
	if viewer != nil {
		_ = viewer.Close()
	}
	if updateDone != nil {
		<-updateDone
	}
	return nil
}

func (session *Session) updateHost(host *nativehost.Session, request requestEnvelope, shareID string, profile nativehost.QualityProfile, complete func(any, error)) any {
	return session.runHostOperation(host, request, nil, func() (any, error) {
		err := host.UpdateProfile(profile)
		return session.shareUpdateResult(request, shareID, profile, err), err
	}, complete)
}

// Capture mutations share one bounded operation slot. Stop remains
// synchronous and cancels the owning share before joining this completion.
func (session *Session) runHostOperation(host *nativehost.Session, request requestEnvelope, prepare func() error, operation func() (any, error), complete func(any, error)) any {
	session.mu.Lock()
	if session.closed || session.host != host || session.updateDone != nil || session.startCancel != nil {
		session.mu.Unlock()
		return operationFailure(request, errors.New("native share operation is unavailable or already active"))
	}
	// Register an authority-changing intent before asynchronous work can be
	// overtaken by off/pause. This step never waits for an OS permission dialog.
	if prepare != nil {
		if err := prepare(); err != nil {
			session.mu.Unlock()
			return operationFailure(request, err)
		}
	}
	done := make(chan struct{})
	session.updateDone = done
	session.mu.Unlock()
	go func() {
		result, err := operation()
		session.mu.Lock()
		current := !session.closed && session.host == host
		if !current && err == nil {
			err = errors.New("native share stopped during operation")
		}
		if err != nil {
			result = operationFailure(request, err)
		}
		complete(result, err)
		session.finishOperation(&session.updateDone, done, result)
	}()
	return nil
}

// Startup has no Host yet to cancel. Reserve that same mutation slot, and
// transfer its context to watchHost only after the new Host has been installed.
func (session *Session) beginShare(ctx context.Context, envelope requestEnvelope, request startShareRequest, complete func(any, error)) any {
	session.mu.Lock()
	if session.closed || session.host != nil || session.viewer != nil || session.updateDone != nil || session.startCancel != nil {
		session.mu.Unlock()
		return operationFailure(envelope, errors.New("native share is unavailable or already active"))
	}
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	session.updateDone, session.startID, session.startCancel = done, request.ShareID, cancel
	session.mu.Unlock()
	go func() {
		result, err := session.startShare(ctx, envelope, request, cancel)
		if err != nil {
			cancel()
			result = operationFailure(envelope, err)
		}
		complete(result, err)
		session.mu.Lock()
		session.startID, session.startCancel = "", nil
		session.finishOperation(&session.updateDone, done, result)
	}()
	return nil
}

// Caller holds mu. Queue capacity and worker admission share the response
// lifetime; the writer releases admission before the ACK can trigger a successor.
func (session *Session) finishOperation(slot *chan struct{}, done chan struct{}, result any) {
	close(done)
	if session.closed {
		*slot = nil
		session.mu.Unlock()
		return
	}
	session.mu.Unlock()
	session.emit(loopback.ControlEvent{Value: result, BeforeWrite: func() {
		session.mu.Lock()
		if *slot == done {
			*slot = nil
		}
		session.mu.Unlock()
	}})
}

func (session *Session) validateAudioExclusion(source nativecapture.CaptureTarget, audio bool, excluded *nativecapture.CaptureTarget) error {
	if excluded == nil {
		return nil
	}
	if !audio || source.Kind != "display" || excluded.Kind != "window" || !excluded.Valid() {
		return protocolViolation("native audio exclusion target is invalid")
	}
	if !session.capabilities.Summary().ProcessAudioExclusion || !session.capabilities.SystemAudio {
		return errors.New("native audio exclusion is unavailable")
	}
	return nil
}

func (session *Session) shareUpdateResult(request requestEnvelope, shareID string, profile nativehost.QualityProfile, err error) any {
	if err != nil {
		return operationFailure(request, err)
	}
	slog.Debug("piik-client", "event", "native-profile-applied", "requestId", request.ID,
		"share", diagnostics.ID(shareID), "profile", profile)
	return shareUpdatedResponse{responseEnvelope: response(request, "share-updated"), ShareID: shareID}
}

func (session *Session) startShare(
	ctx context.Context,
	envelope requestEnvelope,
	request startShareRequest,
	cancel context.CancelFunc,
) (any, error) {
	profile := nativeQualityProfile(request.Profile)
	if request.Codec == "vp8" && !session.capabilities.SoftwareVP8 {
		return nil, errors.New("native VP8 encoding is unavailable")
	}
	session.mu.Lock()
	if session.closed || ctx.Err() != nil || session.host != nil || session.viewer != nil {
		session.mu.Unlock()
		return nil, errors.New("native share is already active")
	}
	session.mu.Unlock()
	// Old pages reject unknown events. Only an opted-in page can own input
	// requests; this advertises support, not permission for any Viewer.
	var input *remoteinput.Manager
	if request.RemoteInput {
		input = session.remoteInput
	}
	host, err := nativehost.Start(ctx, nativehost.Options{
		RemoteInput:    input,
		ShareID:        request.ShareID,
		CaptureProcess: session.captureProcess,
		Capture:        session.capture,
		Video: nativecapture.VideoOptions{
			PermissionStage:   session.permissionStage(envelope.ID, request.ReportPermissionStages),
			Target:            request.Source,
			ShowCaptureBorder: request.ShowCaptureBorder && session.capabilities.CaptureBorderControl,
			HideCursor:        session.capabilities.CaptureCursorControl && request.ShowCursor != nil && !*request.ShowCursor,
			Codec:             request.Codec,
			AdapterIndex:      request.AdapterIndex,
			EncoderIndex:      request.EncoderIndex,
			Profile:           profile.Video,
		},
		MicrophoneMixing: request.MicrophoneMixing,
		ExcludeAudio:     request.ExcludeAudio,
		Profile:          profile,
		EdgeCapacity:     request.EdgeCapacity,
		AudioEnabled: request.Audio && session.capabilities.Summary().AudioFor(
			request.Source.Kind,
		),
		PortMapping: session.portMapping,
		Events: func(ctx context.Context, event nativehost.Event) {
			var value any = eventMessage(event)
			if event.Current != nil {
				value = loopback.ControlEvent{Value: value, Current: event.Current}
			}
			select {
			case session.events <- value:
			case <-ctx.Done():
			case <-session.ctx.Done():
			}
		},
	})
	if err != nil {
		return nil, err
	}
	session.mu.Lock()
	if session.closed || ctx.Err() != nil || session.host != nil || session.viewer != nil {
		session.mu.Unlock()
		_ = host.Close()
		return nil, errors.New("native share is unavailable")
	}
	session.host = host
	session.mu.Unlock()
	codec := host.Codec()
	slog.Debug("piik-client", "event", "native-profile-applied", "requestId", envelope.ID,
		"share", diagnostics.ID(request.ShareID), "profile", profile, "codec", codec, "audio", host.HasAudio())
	go func() { defer cancel(); session.watchHost(host, request.ReportCaptureFailure) }()
	return shareStartedResponse{
		responseEnvelope: response(envelope, "share-started"),
		ShareID:          request.ShareID,
		Audio:            host.HasAudio(),
		SourceAudio:      host.SourceAudio(),
		Codec:            codec,
	}, nil
}

func nativeQualityProfile(settings qualitySettings) nativehost.QualityProfile {
	// The wire can express more than this integer capture API. Never truncate a
	// fractional rate or wrap a wider value into an apparently supported profile.
	if settings.MaxFramerate < 1 || settings.MaxFramerate > 0xffff_ffff ||
		settings.MaxFramerate != protocol.Num(uint32(settings.MaxFramerate)) {
		return nativehost.QualityProfile{}
	}
	audioBitrate := int(settings.MaxAudioBitrate)
	if audioBitrate == 0 {
		audioBitrate = int(protocol.DefaultQualitySettings.MaxAudioBitrate)
	}
	return nativehost.QualityProfile{
		Video: nativecapture.VideoProfile{
			Width:      uint32(settings.Resolution.Width),
			Height:     uint32(settings.Resolution.Height),
			Framerate:  uint32(settings.MaxFramerate),
			Bitrate:    uint32(settings.MaxBitrate),
			Preference: settings.DegradationPreference,
		},
		AudioBitrate: audioBitrate,
	}
}

func (session *Session) prepareEdge(
	envelope requestEnvelope,
	request prepareEdgeRequest,
) (any, error) {
	servers, err := pionICEServers(request.ICEServers)
	if err != nil {
		return nil, err
	}
	var offer webrtc.SessionDescription
	if host := session.current(request.ShareID); host != nil && request.SourceConnectionID == "" {
		offer, err = host.PrepareEdge(request.ConnectionID, servers, request.Punched)
	} else if viewer := session.currentViewer(request.ShareID); viewer != nil &&
		identityPattern.MatchString(request.SourceConnectionID) {
		offer, err = viewer.PrepareEdge(
			request.SourceConnectionID,
			request.ConnectionID,
			servers,
			request.Punched,
		)
	} else {
		return nil, errors.New("native media source does not exist")
	}
	if err != nil {
		return nil, err
	}
	return edgeOfferResponse{
		responseEnvelope: response(envelope, "edge-offer"),
		ShareID:          request.ShareID,
		ConnectionID:     request.ConnectionID,
		SDP:              offer.SDP,
	}, nil
}

func (session *Session) prepareLocalEdge(
	envelope requestEnvelope,
	request prepareLocalEdgeRequest,
) (any, error) {
	var offer webrtc.SessionDescription
	var err error
	if host := session.current(request.ShareID); host != nil && request.SourceConnectionID == "" {
		offer, err = host.PrepareLocalEdge(request.ConnectionID, envelope.ID, request.Restart)
	} else if viewer := session.currentViewer(request.ShareID); viewer != nil &&
		identityPattern.MatchString(request.SourceConnectionID) {
		offer, err = viewer.PrepareLocalEdge(
			request.SourceConnectionID,
			request.ConnectionID,
			envelope.ID, request.Restart,
		)
	} else {
		return nil, errors.New("native media source does not exist")
	}
	if err != nil {
		return nil, err
	}
	return edgeOfferResponse{
		responseEnvelope: response(envelope, "edge-offer"),
		ShareID:          request.ShareID,
		ConnectionID:     request.ConnectionID,
		SDP:              offer.SDP,
	}, nil
}

func (session *Session) receiveOffer(
	envelope requestEnvelope,
	request receiveOfferRequest,
) (any, error) {
	servers, err := pionICEServers(request.ICEServers)
	if err != nil {
		return nil, err
	}
	viewer, err := session.ensureViewer(request.ShareID, request.EdgeCapacity)
	if err != nil {
		return nil, err
	}
	result, err := viewer.AcceptOffer(
		request.ConnectionID,
		webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: request.SDP},
		servers,
		request.ReuseReceiver,
		request.Punched,
	)
	if err != nil {
		return nil, err
	}
	response := receiveAnswerResponse{
		responseEnvelope: response(envelope, "receive-answer"),
		ShareID:          request.ShareID,
		ConnectionID:     request.ConnectionID,
		SDP:              result.Answer.SDP,
		Audio:            result.Audio,
		Codec:            result.Codec,
	}
	if request.ReuseReceiver {
		response.Reused = &result.Reused
	}
	return response, nil
}

func (session *Session) stopShare(shareID string) error {
	session.mu.Lock()
	if session.startID == shareID && session.startCancel != nil {
		session.startCancel()
		done := session.updateDone
		session.mu.Unlock()
		<-done
		return session.stopShare(shareID)
	}
	host := session.host
	if host == nil || host.ShareID() != shareID {
		session.mu.Unlock()
		return nil
	}
	session.host = nil
	updateDone := session.updateDone
	session.mu.Unlock()
	err := host.Close()
	if updateDone != nil {
		<-updateDone
	}
	return err
}

func (session *Session) current(shareID string) *nativehost.Session {
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.closed || session.host == nil || session.host.ShareID() != shareID {
		return nil
	}
	return session.host
}

func (session *Session) ensureViewer(
	shareID string,
	edgeCapacity int,
) (*nativeviewer.Session, error) {
	session.mu.Lock()
	if session.closed || session.host != nil || session.startCancel != nil {
		session.mu.Unlock()
		return nil, errors.New("native media role is unavailable")
	}
	if session.viewer != nil {
		viewer := session.viewer
		session.mu.Unlock()
		if viewer.ShareID() != shareID {
			return nil, errors.New("native Viewer session identity changed")
		}
		return viewer, nil
	}
	session.mu.Unlock()
	viewer, err := nativeviewer.Start(session.ctx, nativeviewer.Options{
		ShareID: shareID, EdgeCapacity: edgeCapacity,
		PortMapping: session.portMapping, Events: session.viewerEvents,
		Relay: &mediaedge.RelayOptions{CaptureProcess: session.captureProcess, Capabilities: session.capabilities},
	})
	if err != nil {
		return nil, err
	}
	session.mu.Lock()
	if session.closed || session.host != nil || session.viewer != nil || session.startCancel != nil {
		session.mu.Unlock()
		_ = viewer.Close()
		return nil, errors.New("native media role is unavailable")
	}
	session.viewer = viewer
	session.mu.Unlock()
	return viewer, nil
}

func (session *Session) currentViewer(shareID string) *nativeviewer.Session {
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.closed || session.viewer == nil || session.viewer.ShareID() != shareID {
		return nil
	}
	return session.viewer
}

func (session *Session) currentMedia(shareID string) outboundMediaSession {
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.closed {
		return nil
	}
	if session.host != nil && session.host.ShareID() == shareID {
		return session.host
	}
	if session.viewer != nil && session.viewer.ShareID() == shareID {
		return session.viewer
	}
	return nil
}

func (session *Session) stopViewer(shareID string) {
	session.mu.Lock()
	viewer := session.viewer
	if viewer == nil || viewer.ShareID() != shareID {
		session.mu.Unlock()
		return
	}
	session.viewer = nil
	session.mu.Unlock()
	_ = viewer.Close()
}

func (session *Session) watchHost(host *nativehost.Session, reportFailure bool) {
	for {
		select {
		case <-host.RemoteInputChanges():
			session.emit(loopback.ControlEvent{
				Value: remoteControlStateEvent{
					eventEnvelope: eventEnvelope{Version: loopback.ProtocolVersion, Type: "remote-control-state", ShareID: host.ShareID()},
					State:         host.RemoteInputState(),
				},
				Current: func() bool { return session.current(host.ShareID()) == host },
			})
		case err, open := <-host.Done():
			session.mu.Lock()
			if session.host == host {
				session.host = nil
			}
			session.mu.Unlock()
			if open {
				ended := shareEndedEvent{
					Version: loopback.ProtocolVersion,
					Type:    "share-ended",
					ShareID: host.ShareID(),
					Failed:  err != nil,
				}
				if reportFailure && err != nil {
					ended.Failure = nativecapture.FailureDetails(err)
				}
				session.emit(ended)
			}
			return
		}
	}
}

func (session *Session) relayEvents() {
	for {
		select {
		case event := <-session.viewerEvents:
			session.emit(loopback.ControlEvent{Value: viewerEventMessage(event), Current: event.Current})
		case <-session.ctx.Done():
			return
		}
	}
}

func viewerEventMessage(event nativeviewer.Event) any {
	base := eventEnvelope{
		Version:      loopback.ProtocolVersion,
		Type:         event.Type,
		ShareID:      event.ShareID,
		ConnectionID: event.ConnectionID,
	}
	switch event.Type {
	case "edge-candidate":
		return edgeCandidateEvent{eventEnvelope: base, Candidate: event.Candidate}
	case "edge-state":
		return edgeStateEvent{eventEnvelope: base, State: event.State}
	case "edge-path":
		return edgePathEvent{
			eventEnvelope:    base,
			LocalType:        event.LocalType,
			RemoteType:       event.RemoteType,
			NatTraversalPath: event.NatTraversalPath,
		}
	case "edge-quality":
		return qualityEvent(base, event.Quality)
	default:
		return edgeStateEvent{eventEnvelope: base, State: event.State}
	}
}

func (session *Session) permissionStage(requestID string, enabled bool) func(int64, string) {
	if !enabled {
		return nil
	}
	return func(id int64, stage string) {
		select {
		case session.events <- map[string]any{"version": loopback.ProtocolVersion, "type": "capture-permission-stage",
			"requestId": requestID, "captureId": id, "stage": stage}:
		default:
		}
	}
}

func (session *Session) emit(event any) {
	select {
	case session.events <- event:
	case <-session.ctx.Done():
	}
}

func eventMessage(event nativehost.Event) any {
	base := eventEnvelope{
		Version:               loopback.ProtocolVersion,
		Type:                  event.Type,
		ShareID:               event.ShareID,
		ConnectionID:          event.ConnectionID,
		PublicationGeneration: event.PublicationGeneration,
	}
	switch event.Type {
	case "audio-state":
		return audioStateEvent{eventEnvelope: base, SourceAudio: event.SourceAudio, Microphone: event.Microphone, Failed: event.Failed}
	case "publication-quality":
		return publicationQualityEvent{eventEnvelope: base, PublicationQualitySample: *event.PublicationQuality}
	case "edge-candidate", "publication-candidate":
		return edgeCandidateEvent{eventEnvelope: base, Candidate: event.Candidate}
	case "edge-state", "publication-state":
		return edgeStateEvent{eventEnvelope: base, State: event.State}
	case "edge-path":
		return edgePathEvent{
			eventEnvelope:    base,
			LocalType:        event.LocalType,
			RemoteType:       event.RemoteType,
			NatTraversalPath: event.NatTraversalPath,
		}
	case "edge-quality":
		return qualityEvent(base, event.Quality)
	default:
		return captureStateEvent{eventEnvelope: base, State: event.State}
	}
}

func qualityEvent(base eventEnvelope, quality *mediaedge.QualitySample) edgeQualityEvent {
	return edgeQualityEvent{
		eventEnvelope:         base,
		SampleTimestampMs:     quality.SampleTimestampMs,
		SampleWindowMs:        quality.SampleWindowMs,
		RTPStatsID:            quality.RTPStatsID,
		TrackIdentifier:       quality.TrackIdentifier,
		State:                 quality.State,
		Reason:                quality.Reason,
		IntervalFramesSent:    quality.IntervalFramesSent,
		FramesPerSecond:       quality.FramesPerSecond,
		BitrateKbps:           quality.BitrateKbps,
		AvailableOutgoingKbps: quality.AvailableOutgoingKbps,
		Width:                 quality.Width,
		Height:                quality.Height,
	}
}

func pionICEServers(values []iceServer) ([]webrtc.ICEServer, error) {
	if len(values) > maxICEServers {
		return nil, protocolViolation("native ICE server list is too large")
	}
	result := make([]webrtc.ICEServer, 0, len(values))
	for _, server := range values {
		if len(server.URLs) == 0 || len(server.URLs) > maxURLsPerServer {
			return nil, protocolViolation("native ICE server is invalid")
		}
		urls := make([]string, 0, len(server.URLs))
		for _, value := range server.URLs {
			if !validSTUNURL(value) {
				return nil, protocolViolation("native STUN URL is invalid")
			}
			urls = append(urls, value)
		}
		result = append(result, webrtc.ICEServer{URLs: urls})
	}
	return result, nil
}

func validSTUNURL(value string) bool {
	if len(value) < 6 || len(value) > maxSTUNURLBytes ||
		!strings.EqualFold(value[:5], "stun:") {
		return false
	}
	authority := value[5:]
	if authority == "" || strings.ContainsAny(authority, "/?#@") ||
		strings.IndexFunc(authority, unicode.IsSpace) >= 0 ||
		strings.HasSuffix(authority, ":") {
		return false
	}
	parsed, err := url.Parse("http://" + authority)
	if err != nil || parsed.Hostname() == "" || parsed.User != nil ||
		(parsed.Path != "" && parsed.Path != "/") ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	port := parsed.Port()
	if port == "" {
		return true
	}
	number, err := strconv.Atoi(port)
	return err == nil && number > 0 && number <= 65_535
}

// Relayed media text keeps the Browser/server's UTF-16 limits. Its rejection
// fails one request, not the authenticated Browser's entire native session.
func validSDP(sdp string) bool {
	return sdp != "" && protocol.UTF16Length(sdp) <= maxSDPUnits
}

func validCandidate(candidate *webrtc.ICECandidateInit) bool {
	if candidate == nil {
		return true
	}
	return protocol.UTF16Length(candidate.Candidate) <= maxCandidateUnits &&
		(candidate.SDPMid == nil || protocol.UTF16Length(*candidate.SDPMid) <= 128) &&
		(candidate.SDPMLineIndex == nil || *candidate.SDPMLineIndex <= 255) &&
		(candidate.UsernameFragment == nil || protocol.UTF16Length(*candidate.UsernameFragment) <= 256)
}

func validIdentities(values ...string) bool {
	for _, value := range values {
		if !identityPattern.MatchString(value) {
			return false
		}
	}
	return true
}

func captureTargetKey(target nativecapture.CaptureTarget) string {
	if target.Kind == "window" {
		return "window:" + target.SourceID + ":" +
			strconv.FormatUint(uint64(target.PID), 10) + ":" + target.CreationTime
	}
	return "display:" + target.SourceID
}

func decodeEnvelope(payload []byte, envelope *requestEnvelope) error {
	decoder := json.NewDecoder(bytes.NewReader(payload))
	if err := decoder.Decode(envelope); err != nil || decoder.Decode(&struct{}{}) != io.EOF ||
		envelope.Version != loopback.ProtocolVersion ||
		!identityPattern.MatchString(envelope.ID) || envelope.Type == "" {
		return protocolViolation("native control envelope is invalid")
	}
	return nil
}

func decodeStrict(payload []byte, value any) error {
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil || decoder.Decode(&struct{}{}) != io.EOF {
		return protocolViolation("native control message is invalid")
	}
	return nil
}

func response(request requestEnvelope, responseType string) responseEnvelope {
	return responseEnvelope{
		Version: loopback.ProtocolVersion,
		ID:      request.ID,
		Type:    responseType,
	}
}

func operationFailure(request requestEnvelope, causes ...error) requestFailedResponse {
	if len(causes) > 0 {
		slog.Debug("piik-client", "event", "native-operation-failed", "requestId", request.ID,
			"requestType", diagnostics.SafeText(request.Type), diagnostics.Error(causes[0]))
	}
	code := "operation-failed"
	if request.reportSourceCancellation && len(causes) > 0 && errors.Is(causes[0], nativecapture.ErrSourceCanceled) {
		code = "source-canceled"
	}
	return requestFailedResponse{
		responseEnvelope: response(request, "request-failed"),
		Code:             code,
	}
}

func (session *Session) traceRequest(request requestEnvelope, payload []byte) func(any, error) {
	if !slog.Default().Enabled(session.ctx, slog.LevelDebug) {
		return func(any, error) {}
	}
	// Read only identities: source titles, SDP, candidates and media never enter the log.
	var identity struct {
		ShareID               string `json:"shareId"`
		ConnectionID          string `json:"connectionId"`
		SourceConnectionID    string `json:"sourceConnectionId"`
		PublicationGeneration string `json:"publicationGeneration"`
	}
	_ = json.Unmarshal(payload, &identity)
	logger := slog.Default().With("requestId", request.ID, "requestType", diagnostics.SafeText(request.Type),
		"share", diagnostics.ID(identity.ShareID), "connection", diagnostics.ID(identity.ConnectionID),
		"sourceConnection", diagnostics.ID(identity.SourceConnectionID), "publication", diagnostics.ID(identity.PublicationGeneration))
	started := time.Now()
	logger.Debug("piik-client", "event", "native-request-started")
	return func(result any, err error) {
		failure, rejected := result.(requestFailedResponse)
		logger.Debug("piik-client", "event", "native-request-ended", "durationMs", time.Since(started).Milliseconds(),
			"failed", err != nil || rejected, "code", failure.Code, diagnostics.Error(err))
	}
}

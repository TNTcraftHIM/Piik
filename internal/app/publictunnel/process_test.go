package publictunnel

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	appfailure "github.com/TNTcraftHIM/Piik/internal/app/failure"
)

func TestMain(tests *testing.M) {
	if mode := os.Getenv("PIIK_TUNNEL_FIXTURE"); mode != "" {
		if mode == "deadline-detail" {
			fmt.Fprintln(os.Stderr, `{"level":"error","message":"edge discovery failed","error":"DNS lookup failed token=fixture-secret"}`)
			fmt.Fprintln(os.Stderr, `{"level":"info","message":"retrying"}`)
			for {
				time.Sleep(time.Hour)
			}
		}
		if mode == "plain-exit" {
			fmt.Fprintln(os.Stderr, "failed to request quick Tunnel: connect timeout token=fixture-secret")
			fmt.Fprintln(os.Stdout, "trailing ordinary output")
			os.Exit(7)
		}
		if record := os.Getenv("PIIK_TUNNEL_FIXTURE_ATTEMPTS"); record != "" {
			previous, _ := os.ReadFile(record)
			var paths []string
			if len(previous) > 0 {
				paths = strings.Split(strings.TrimSpace(string(previous)), "\n")
			}
			for _, path := range paths {
				if _, err := os.Stat(strings.TrimSpace(path)); !os.IsNotExist(err) {
					fmt.Fprintln(os.Stderr, "previous attempt was not retired")
					os.Exit(9)
				}
			}
			configIndex := slices.Index(os.Args, "--config")
			if configIndex < 0 || configIndex+1 >= len(os.Args) {
				os.Exit(9)
			}
			file, err := os.OpenFile(record, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
			if err != nil {
				os.Exit(9)
			}
			_, writeErr := fmt.Fprintln(file, os.Args[configIndex+1])
			closeErr := file.Close()
			if writeErr != nil || closeErr != nil {
				os.Exit(9)
			}
			failures, _ := strconv.Atoi(os.Getenv("PIIK_TUNNEL_FIXTURE_FAILURES"))
			if len(paths) < failures {
				if mode == "allocation-429" {
					fmt.Fprintln(os.Stderr, "quick tunnel provisioning failed with status 429: [0] Too Many Requests")
					os.Exit(7)
				}
				if mode == "other-429" {
					fmt.Fprintln(os.Stderr, `{"level":"error","message":"edge request failed","error":"HTTP 429 Too Many Requests"}`)
					os.Exit(7)
				}
				fmt.Fprintln(os.Stderr, `{"level":"error","message":"older recovered failure"}`)
				fmt.Fprintln(os.Stderr, `{"level":"error","message":"fixture allocation unavailable","error":"connect timeout token=fixture-secret"}`)
				fmt.Fprintln(os.Stderr, `{"level":"warn","message":"cleanup warning"}`)
				fmt.Fprintln(os.Stderr, `{"level":"info","message":"cleanup complete"}`)
				code, _ := strconv.Atoi(os.Getenv("PIIK_TUNNEL_FIXTURE_EXIT_CODE"))
				os.Exit(code)
			}
		}
		if mode == "tcp-only" {
			// Model the pinned Quick Tunnel's opt-in protocol fallback. Without
			// both flags, an unavailable UDP edge consumes Piik's startup budget.
			for name, want := range map[string]string{"--protocol": "auto", "--max-edge-addr-retries": "0"} {
				index := slices.Index(os.Args, name)
				if index < 0 || index+1 >= len(os.Args) || os.Args[index+1] != want {
					fmt.Fprintln(os.Stderr, "UDP unavailable; TCP fallback not enabled within startup budget")
					os.Exit(7)
				}
			}
		}
		if mode == "oversized-output" {
			fmt.Fprintln(os.Stdout, strings.Repeat("x", maxLogLineBytes*2)+"https://wrong.trycloudflare.com")
			fmt.Fprintln(os.Stderr, strings.Repeat("y", maxLogLineBytes*2))
		}
		if mode == "ready" || mode == "fail-after-ready" || mode == "tcp-only" || mode == "oversized-output" {
			fmt.Println(`{"message":"https://test-room.trycloudflare.com"}`)
			fmt.Println(`{"message":"Registered tunnel connection"}`)
		}
		if mode == "fail-after-ready" {
			fmt.Println(`{"level":"fatal","message":"fixture exit failure","error":"HTTP 429 Too Many Requests"}`)
			for {
				if _, err := os.Stat(os.Getenv("PIIK_TUNNEL_FIXTURE_EXIT")); err == nil {
					os.Exit(7)
				}
				time.Sleep(time.Millisecond)
			}
		}
		fmt.Fprintln(os.Stderr, "fixture waiting")
		for {
			time.Sleep(time.Hour)
		}
	}
	os.Exit(tests.Run())
}

func TestStartupReadsRegistrationAfterOversizedOutput(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PIIK_TUNNEL_FIXTURE", "oversized-output")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	process, err := startAttempt(ctx, executable, "http://127.0.0.1:8787", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer process.Close()
	if process.origin != "https://test-room.trycloudflare.com" {
		t.Fatalf("unexpected origin: %s", process.origin)
	}
}

func TestStartupRetainsPlainDependencyFailure(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PIIK_TUNNEL_FIXTURE", "plain-exit")
	directory := t.TempDir()
	process, err := startAttempt(t.Context(), executable, "http://127.0.0.1:8787", directory)
	var failure *exec.ExitError
	if process != nil || !errors.Is(err, errStartupExited) || !errors.As(err, &failure) || failure.ExitCode() != 7 {
		t.Fatalf("plain dependency failure lost its exit status: %v, %v", process, err)
	}
	if !strings.Contains(err.Error(), "failed to request quick Tunnel: connect timeout token=[redacted]") ||
		strings.Contains(err.Error(), "fixture-secret") || strings.Contains(err.Error(), "ordinary output") {
		t.Fatalf("plain dependency failure was omitted, unsafe or overwritten: %v", err)
	}
	entries, readErr := os.ReadDir(directory)
	if readErr != nil || len(entries) != 0 {
		t.Fatalf("failed child retained caller config: %v, %v", entries, readErr)
	}
}

func TestStartupDeadlineRetainsSanitizedDependencyCause(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PIIK_TUNNEL_FIXTURE", "deadline-detail")
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	directory := t.TempDir()
	process, err := startAttempt(ctx, executable, "http://127.0.0.1:8787", directory)
	if process != nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("startup deadline was lost: %v, %v", process, err)
	}
	if !strings.Contains(err.Error(), "edge discovery failed\nDNS lookup failed token=[redacted]") ||
		strings.Contains(err.Error(), "fixture-secret") || strings.Contains(err.Error(), "retrying") {
		t.Fatalf("startup deadline lost or exposed dependency cause: %v", err)
	}
	entries, readErr := os.ReadDir(directory)
	if readErr != nil || len(entries) != 0 {
		t.Fatalf("timed-out child retained temporary config: %v, %v", entries, readErr)
	}
}

func TestStartupRetriesOnlyRetiredPreReadyChildren(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, sample := range []struct {
		name               string
		failures, exitCode int
		ready              bool
	}{
		{"fourth attempt succeeds", 3, 7, true},
		{"four failures stop", 9, 7, false},
		{"clean exit is not readiness", 9, 0, false},
	} {
		t.Run(sample.name, func(t *testing.T) {
			record := filepath.Join(t.TempDir(), "attempts")
			t.Setenv("PIIK_TUNNEL_FIXTURE", "ready")
			t.Setenv("PIIK_TUNNEL_FIXTURE_ATTEMPTS", record)
			t.Setenv("PIIK_TUNNEL_FIXTURE_FAILURES", strconv.Itoa(sample.failures))
			t.Setenv("PIIK_TUNNEL_FIXTURE_EXIT_CODE", strconv.Itoa(sample.exitCode))
			process, err := Start(t.Context(), executable, "http://127.0.0.1:8787", "")
			if sample.ready {
				if err != nil || process == nil {
					t.Fatalf("fourth attempt: %v, %v", process, err)
				}
				if err := process.Close(); err != nil {
					t.Fatal(err)
				}
			} else {
				if process != nil || !errors.Is(err, errStartupExited) || appfailure.Of(err) != appfailure.TunnelExited {
					t.Fatalf("exhausted startup: %v, %v", process, err)
				}
				if sample.exitCode != 0 {
					var failure *exec.ExitError
					if !errors.As(err, &failure) || failure.ExitCode() != sample.exitCode {
						t.Fatalf("latest dependency exit was lost: %v", err)
					}
					if !strings.Contains(err.Error(), "fixture allocation unavailable\nconnect timeout token=[redacted]") ||
						strings.Contains(err.Error(), "fixture-secret") || strings.Contains(err.Error(), "older recovered failure") ||
						strings.Contains(err.Error(), "cleanup") {
						t.Fatalf("latest sanitized dependency cause was lost or replaced: %v", err)
					}
				}
			}
			assertRetiredAttempts(t, record, 4)
		})
	}
}

// Child startup has no sub-second timing guarantee on Windows. Trigger
// cancellation at the observed lifecycle boundary, not at an assumed launch time.
type startupCancelLog struct {
	slog.Handler
	key, value string
	cancel     context.CancelFunc
}

func (handler startupCancelLog) Handle(ctx context.Context, record slog.Record) error {
	record.Attrs(func(attr slog.Attr) bool {
		if attr.Key == handler.key && attr.Value.String() == handler.value {
			handler.cancel()
		}
		return true
	})
	return handler.Handler.Handle(ctx, record)
}

func TestStartupRetriesShareCancellationAndDeadline(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, sample := range []struct {
		name, key, value, mode string
		attempts               int
	}{
		{"during retry delay", "event", "startup-retry", "starting", 1},
		{"during allocation backoff", "event", "startup-retry", "allocation-429", 1},
		{"during second child", "message", "fixture waiting", "starting", 2},
		{"during ordinary delay after unrelated HTTP 429", "delay", "1s", "other-429", 1},
	} {
		t.Run(sample.name, func(t *testing.T) {
			record := filepath.Join(t.TempDir(), "attempts")
			t.Setenv("PIIK_TUNNEL_FIXTURE", sample.mode)
			t.Setenv("PIIK_TUNNEL_FIXTURE_ATTEMPTS", record)
			t.Setenv("PIIK_TUNNEL_FIXTURE_FAILURES", "1")
			t.Setenv("PIIK_TUNNEL_FIXTURE_EXIT_CODE", "7")
			bound, stop := context.WithTimeout(t.Context(), 10*time.Second)
			defer stop()
			ctx, cancel := context.WithCancel(bound)
			defer cancel()
			previous := slog.Default()
			slog.SetDefault(slog.New(startupCancelLog{
				Handler: slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelDebug}),
				key:     sample.key, value: sample.value, cancel: cancel,
			}))
			defer slog.SetDefault(previous)
			process, err := Start(ctx, executable, "http://127.0.0.1:8787", "")
			if process != nil || err != context.Canceled {
				t.Fatalf("startup cancellation: %v, %v", process, err)
			}
			assertRetiredAttempts(t, record, sample.attempts)
		})
	}
	t.Run("shared deadline", func(t *testing.T) {
		record := filepath.Join(t.TempDir(), "attempts")
		t.Setenv("PIIK_TUNNEL_FIXTURE", "starting")
		t.Setenv("PIIK_TUNNEL_FIXTURE_ATTEMPTS", record)
		t.Setenv("PIIK_TUNNEL_FIXTURE_FAILURES", "1")
		t.Setenv("PIIK_TUNNEL_FIXTURE_EXIT_CODE", "7")
		const timeout = 2 * time.Second
		ctx, cancel := context.WithTimeout(t.Context(), timeout)
		defer cancel()
		started := time.Now()
		process, err := Start(ctx, executable, "http://127.0.0.1:8787", "")
		if process != nil || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("startup deadline: %v, %v", process, err)
		}
		if time.Since(started) > timeout+2*time.Second {
			t.Fatal("retry renewed the startup deadline")
		}
		// A slow launch can consume the deadline before reaching the retry or
		// the second child. Check cleanup for the children that actually ran.
		payload, err := os.ReadFile(record)
		if err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		if len(payload) > 0 {
			assertRetiredAttempts(t, record, len(strings.Split(strings.TrimSpace(string(payload)), "\n")))
		}
	})
}

func TestAllocationRateLimitSurvivesStartupDeadline(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	record := filepath.Join(t.TempDir(), "attempts")
	t.Setenv("PIIK_TUNNEL_FIXTURE", "allocation-429")
	t.Setenv("PIIK_TUNNEL_FIXTURE_ATTEMPTS", record)
	t.Setenv("PIIK_TUNNEL_FIXTURE_FAILURES", "3")
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	process, err := Start(ctx, executable, "http://127.0.0.1:8787", "")
	if process != nil || !errors.Is(err, context.DeadlineExceeded) || appfailure.Of(err) != appfailure.TunnelRateLimited {
		t.Fatalf("allocation throttling lost at startup deadline: %v, %v", process, err)
	}
	assertRetiredAttempts(t, record, 1)
}

func assertRetiredAttempts(t *testing.T, record string, count int) {
	t.Helper()
	payload, err := os.ReadFile(record)
	if err != nil {
		t.Fatal(err)
	}
	paths := strings.Split(strings.TrimSpace(string(payload)), "\n")
	if len(paths) != count {
		t.Fatalf("started %d children, want %d", len(paths), count)
	}
	for _, path := range paths {
		if _, err := os.Stat(strings.TrimSpace(path)); !os.IsNotExist(err) {
			t.Fatalf("attempt config was not removed: %v", err)
		}
	}
}

func TestStartupEnablesCloudflaredProtocolFallback(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PIIK_TUNNEL_FIXTURE", "tcp-only")
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	process, err := Start(ctx, executable, "http://127.0.0.1:8787", "")
	if err != nil {
		t.Fatalf("tunnel with TCP available: %v", err)
	}
	if err := process.Close(); err != nil {
		t.Fatal(err)
	}
}

type blockedTunnelLog struct {
	slog.Handler
	entered chan struct{}
	release <-chan struct{}
}

func (handler blockedTunnelLog) Handle(ctx context.Context, record slog.Record) error {
	blocked := false
	record.Attrs(func(attr slog.Attr) bool {
		blocked = blocked || attr.Key == "message" && attr.Value.String() == "fixture exit failure"
		return true
	})
	if blocked {
		close(handler.entered)
		<-handler.release
	}
	return handler.Handler.Handle(ctx, record)
}

func TestCloseKeepsAnObservedFailureWhileLogsDrain(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	exit := filepath.Join(t.TempDir(), "exit")
	t.Setenv("PIIK_TUNNEL_FIXTURE", "fail-after-ready")
	t.Setenv("PIIK_TUNNEL_FIXTURE_EXIT", exit)
	entered, release := make(chan struct{}), make(chan struct{})
	resume := sync.OnceFunc(func() { close(release) })
	previous := slog.Default()
	slog.SetDefault(slog.New(blockedTunnelLog{
		Handler: slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelDebug}),
		entered: entered, release: release,
	}))
	defer slog.SetDefault(previous)
	defer resume()
	process, err := Start(t.Context(), executable, "http://127.0.0.1:8787", "")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { resume(); _ = process.Close() }()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("fixture did not enter its log writer")
	}
	if err := os.WriteFile(exit, nil, 0600); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		process.mu.Lock()
		observed := process.err
		process.mu.Unlock()
		if observed != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("dependency exit was not recorded before draining its logs")
		}
		time.Sleep(time.Millisecond)
	}
	canceled := make(chan struct{})
	cancelProcess := process.cancel
	process.cancel = func() { cancelProcess(); close(canceled) }
	closed := make(chan error, 1)
	go func() { closed <- process.Close() }()
	<-canceled
	resume()
	select {
	case err := <-closed:
		var failure *exec.ExitError
		if !errors.As(err, &failure) || failure.ExitCode() != 7 {
			t.Fatalf("late owner cancellation lost the observed dependency failure: %v", err)
		}
		if !strings.Contains(err.Error(), "fixture exit failure\nHTTP 429 Too Many Requests") || appfailure.Of(err) != "" {
			t.Fatalf("late output lost the dependency detail: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("tunnel did not retire after its logs drained")
	}
}

func TestReadyTunnelWaitsForItsExplicitOrderedClose(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PIIK_TUNNEL_FIXTURE", "ready")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	process, err := Start(ctx, executable, "http://127.0.0.1:8787", "")
	if err != nil {
		t.Fatal(err)
	}
	defer process.Close()
	cancel()
	select {
	case <-process.Done():
		t.Fatal("parent cancellation killed the ready tunnel before its owner closed it")
	case <-time.After(150 * time.Millisecond):
	}
	if err := process.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-process.Done():
	default:
		t.Fatal("Close returned with the tunnel still running")
	}
	if err := process.Close(); err != nil {
		t.Fatalf("repeat Close: %v", err)
	}
}

func TestStartupCancellationStillRetiresTheTunnel(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PIIK_TUNNEL_FIXTURE", "starting")
	ctx, cancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
	defer cancel()
	started := time.Now()
	process, err := Start(ctx, executable, "http://127.0.0.1:8787", "")
	if process != nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("cancelled startup: %v, %v", process, err)
	}
	if time.Since(started) > 2*time.Second {
		t.Fatal("startup cancellation did not join its child promptly")
	}
}

func TestMissingTunnelExplainsHowToRestoreThePackage(t *testing.T) {
	_, err := Start(t.Context(), filepath.Join(t.TempDir(), "missing-tunnel"), "http://127.0.0.1:8787", "")
	var cause *os.PathError
	if !errors.As(err, &cause) || appfailure.Of(err) != appfailure.TunnelUnavailable || !strings.Contains(err.Error(), "extract the complete Piik archive") {
		t.Fatalf("missing tunnel lost its cause or recovery instruction: %v", err)
	}
}

func TestOriginFromCloudflaredLog(t *testing.T) {
	for _, line := range []string{
		`{"level":"info","message":"|  https://small-bright-room.trycloudflare.com  |"}`,
		"Visit HTTPS://SMALL-BRIGHT-ROOM.TRYCLOUDFLARE.COM now",
	} {
		origin, ok := originFromLogLine(line)
		if !ok || origin != "https://small-bright-room.trycloudflare.com" {
			t.Fatalf("originFromLogLine(%q) = %q, %v", line, origin, ok)
		}
	}
	for _, line := range []string{
		"https://example.com",
		"https://trycloudflare.com",
		"https://bad_.trycloudflare.com",
	} {
		if origin, ok := originFromLogLine(line); ok {
			t.Fatalf("unexpected public origin %q from %q", origin, line)
		}
	}
}

func TestRegisteredConnectionFromCloudflaredLog(t *testing.T) {
	if !connectionRegistered(
		`{"level":"info","message":"Registered tunnel connection","protocol":"quic"}`,
	) {
		t.Fatal("registered tunnel connection was not recognized")
	}
	if connectionRegistered(`{"message":"Requesting new quick Tunnel"}`) {
		t.Fatal("pre-connection log was accepted as ready")
	}
}

func TestLocalOriginMustBeLoopbackHTTP(t *testing.T) {
	for _, value := range []string{
		"http://127.0.0.1:8787",
		"http://[::1]:8787",
	} {
		if err := validateLocalOrigin(value); err != nil {
			t.Fatalf("valid Local origin %q: %v", value, err)
		}
	}
	for _, value := range []string{
		"https://127.0.0.1:8787",
		"http://192.168.1.2:8787",
		"http://127.0.0.1:8787/path",
		"http://127.0.0.1",
	} {
		if err := validateLocalOrigin(value); err == nil {
			t.Fatalf("invalid Local origin accepted: %q", value)
		}
	}
}

func TestTemporaryConfigIsMinimal(t *testing.T) {
	directory := t.TempDir()
	path, err := writeTemporaryConfig(directory)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(path) })
	if filepath.Dir(path) != filepath.Clean(directory) {
		t.Fatalf("temporary config escaped caller directory: %s", path)
	}
	payload, err := os.ReadFile(path)
	if err != nil || string(payload) != "metrics: 127.0.0.1:0\n" {
		t.Fatalf("temporary config = %q, %v", payload, err)
	}
}

package publictunnel

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/TNTcraftHIM/Piik/internal/app/failure"
	"github.com/TNTcraftHIM/Piik/internal/diagnostics"
)

const (
	startupTimeout    = 30 * time.Second
	startupAttempts   = 4
	startupRetryDelay = time.Second
	allocationBackoff = 10 * time.Second
	shutdownTimeout   = 5 * time.Second
	maxLogLineBytes   = 64 * 1024
)

var quickOriginPattern = regexp.MustCompile(
	`https://[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.trycloudflare\.com`,
)

var errStartupExited = errors.New("public invitation service exited before connecting; reopen Piik to try again")

type Process struct {
	origin string
	cancel context.CancelFunc
	done   chan struct{}
	once   sync.Once

	mu         sync.Mutex
	err        error
	lastDetail string
}

func PackagedExecutable() string {
	executable, err := os.Executable()
	if err != nil {
		return ""
	}
	name := "cloudflared"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return filepath.Join(filepath.Dir(executable), "runtime", "tunnel", name)
}

func Start(
	parent context.Context,
	executable string,
	localOrigin string,
	temporaryDirectory string,
) (*Process, error) {
	if parent == nil {
		parent = context.Background()
	}
	if err := parent.Err(); err != nil {
		return nil, err
	}
	if err := validateExecutable(executable); err != nil {
		return nil, errors.Join(failure.TunnelUnavailable, err)
	}
	if err := validateLocalOrigin(localOrigin); err != nil {
		return nil, errors.Join(failure.TunnelStart, err)
	}
	startup, cancel := context.WithTimeout(parent, startupTimeout)
	defer cancel()
	var err error
	for attempt := 1; attempt <= startupAttempts; attempt++ {
		var process *Process
		process, err = startAttempt(startup, executable, localOrigin, temporaryDirectory)
		if err == nil {
			return process, nil
		}
		if startup.Err() != nil || !errors.Is(err, errStartupExited) || attempt == startupAttempts {
			break
		}
		// Only a retired, pre-ready child is retried. Ready tunnel recovery
		// remains cloudflared's job; all startup attempts share one deadline.
		delay := startupRetryDelay
		rateLimited := errors.Is(err, failure.TunnelRateLimited)
		if rateLimited {
			backoff := allocationBackoff << (attempt - 1)
			delay = backoff/2 + rand.N(backoff/2)
		}
		slog.Debug("public-tunnel", "event", "startup-retry", "attempt", attempt+1, "total", startupAttempts, "delay", delay)
		timer := time.NewTimer(delay)
		select {
		case <-startup.Done():
			timer.Stop()
		case <-timer.C:
		}
		if startup.Err() != nil {
			// No child is live during the retry pause; stopping here is clean.
			if !rateLimited || errors.Is(startup.Err(), context.Canceled) {
				err = startup.Err()
			}
			break
		}
	}
	if startup.Err() != nil {
		if err != startup.Err() {
			err = errors.Join(startup.Err(), err)
		}
		if parent.Err() == nil && !errors.Is(err, failure.TunnelRateLimited) {
			err = errors.Join(failure.TunnelTimeout, errors.New("public invitation service did not connect within 30 seconds; check your Internet connection and reopen Piik to try again"), err)
		}
	}
	if err != nil && err != parent.Err() && failure.Of(err) == "" {
		reason := failure.TunnelStart
		if errors.Is(err, errStartupExited) {
			reason = failure.TunnelExited
		}
		err = errors.Join(reason, err)
	}
	return nil, err
}

func startAttempt(parent context.Context, executable, localOrigin, temporaryDirectory string) (*Process, error) {
	if err := parent.Err(); err != nil {
		return nil, err
	}
	configPath, err := writeTemporaryConfig(temporaryDirectory)
	if err != nil {
		return nil, err
	}
	// The caller cancels startup, then explicitly closes a ready tunnel after
	// sending room-closed and draining its server. Root cancellation cannot
	// kill that transport ahead of the ordered shutdown.
	ctx, cancel := context.WithCancel(context.WithoutCancel(parent))
	child := exec.CommandContext(
		ctx,
		executable,
		"tunnel",
		"--config", configPath,
		"--no-autoupdate",
		"--loglevel", "info",
		"--output", "json",
		// Quick Tunnels otherwise force QUIC. Let cloudflared try TCP after
		// the first failed edge attempt, within our bounded startup window.
		"--protocol", "auto",
		"--max-edge-addr-retries", "0",
		"--url", localOrigin,
	)
	hideWindow(child)
	stdout, err := child.StdoutPipe()
	if err != nil {
		cancel()
		_ = os.Remove(configPath)
		return nil, fmt.Errorf("public tunnel output is unavailable: %w", err)
	}
	stderr, err := child.StderrPipe()
	if err != nil {
		cancel()
		_ = os.Remove(configPath)
		return nil, fmt.Errorf("public tunnel output is unavailable: %w", err)
	}
	child.WaitDelay = shutdownTimeout
	if err = child.Start(); err != nil {
		cancel()
		_ = os.Remove(configPath)
		return nil, fmt.Errorf("public tunnel could not start: %w", err)
	}
	process := &Process{cancel: cancel, done: make(chan struct{})}
	discovered := make(chan string, 1)
	connected := make(chan struct{}, 1)
	var discoverOnce sync.Once
	var connectOnce sync.Once
	var rateLimited atomic.Bool
	var outputDone sync.WaitGroup
	outputDone.Add(2)
	recordDetail := func(text string) {
		// The reader bounds each record. Redact before UI truncation.
		if text = diagnostics.SafeText(strings.TrimSpace(text)); text != "" {
			process.mu.Lock()
			process.lastDetail = text
			process.mu.Unlock()
		}
	}
	readOutput := func(reader io.Reader, stderr bool) {
		defer outputDone.Done()
		output := bufio.NewReaderSize(reader, maxLogLineBytes)
		for {
			record, err := output.ReadSlice('\n')
			if err == bufio.ErrBufferFull {
				// Discard the whole record, including any marker in its suffix.
				for err == bufio.ErrBufferFull {
					_, err = output.ReadSlice('\n')
				}
				if err == nil {
					continue
				}
				record = nil
			}
			if err != nil && err != io.EOF {
				slog.Debug("public-tunnel", "event", "output-read-failed", diagnostics.Error(err))
				return
			}
			if len(record) == 0 {
				return
			}
			line := strings.TrimSuffix(strings.TrimSuffix(string(record), "\n"), "\r")
			var entry struct {
				Level   string `json:"level"`
				Message string `json:"message"`
				Error   string `json:"error"`
			}
			if json.Unmarshal([]byte(line), &entry) != nil {
				// cloudflared's CLI also returns plain stderr errors, including
				// Quick Tunnel allocation failures before a transport exists.
				limited := allocationRateLimited(line)
				if limited {
					rateLimited.Store(true)
				}
				if stderr || limited {
					recordDetail(line)
				}
				slog.Debug("public-tunnel", "event", "dependency-output", "message", diagnostics.SafeText(line))
			} else if entry.Level == "error" || entry.Level == "warn" || entry.Level == "fatal" {
				if entry.Level != "warn" {
					if allocationRateLimited(entry.Message) || allocationRateLimited(entry.Error) {
						rateLimited.Store(true)
					}
					recordDetail(strings.Join([]string{entry.Message, entry.Error}, "\n"))
				}
				slog.Debug("public-tunnel", "event", "dependency-output", "level", entry.Level,
					"message", diagnostics.SafeText(entry.Message), "cause", diagnostics.SafeText(entry.Error))
			}
			if origin, ok := originFromLogLine(line); ok {
				discoverOnce.Do(func() { discovered <- origin })
			}
			if connectionRegistered(line) {
				connectOnce.Do(func() { connected <- struct{}{} })
			}
		}
	}
	go readOutput(stdout, false)
	go readOutput(stderr, true)
	go func() {
		waitErr := child.Wait()
		// Classify the observed exit before draining logs: later owner cleanup
		// cannot turn a dependency failure into a successful cancellation.
		if ctx.Err() != nil {
			waitErr = nil
		}
		process.mu.Lock()
		process.err = waitErr
		process.mu.Unlock()
		// Wait closes the pipe readers; join them before App closes its recorder.
		// Do not wait before Wait: that would bypass its bounded pipe shutdown.
		outputDone.Wait()
		process.mu.Lock()
		if process.err != nil && process.lastDetail != "" {
			process.err = fmt.Errorf("%w\nlast public invitation detail: %s", process.err, process.lastDetail)
		}
		process.mu.Unlock()
		_ = os.Remove(configPath)
		close(process.done)
	}()

	startupExit := func() error {
		cancel()
		err := errors.Join(errStartupExited, process.Err())
		if rateLimited.Load() {
			err = errors.Join(failure.TunnelRateLimited, err)
		}
		return err
	}
	registered := false
	for process.origin == "" || !registered {
		select {
		case process.origin = <-discovered:
		case <-connected:
			registered = true
		case <-process.done:
			return nil, startupExit()
		case <-parent.Done():
			return nil, process.stopStartup(parent.Err())
		}
	}
	select {
	case <-parent.Done():
		return nil, process.stopStartup(parent.Err())
	case <-process.done:
		return nil, startupExit()
	default:
	}
	return process, nil
}

func allocationRateLimited(line string) bool {
	// cloudflared reports the HTTP status on the Quick Tunnel provisioning error.
	rest, ok := strings.CutPrefix(strings.TrimSpace(line), "quick tunnel provisioning failed with status 429")
	return ok && (rest == "" || strings.HasPrefix(rest, ":"))
}

func (process *Process) stopStartup(cause error) error {
	closeErr := process.Close()
	err := cause
	if closeErr != nil {
		err = errors.Join(cause, closeErr)
	}
	// Killing an unready child at our deadline is clean process shutdown, but
	// its last dependency error still explains why startup did not complete.
	if errors.Is(cause, context.DeadlineExceeded) && closeErr == nil {
		process.mu.Lock()
		detail := process.lastDetail
		process.mu.Unlock()
		if detail != "" {
			err = fmt.Errorf("%w\nlast public invitation detail: %s", err, detail)
		}
	}
	return err
}

func writeTemporaryConfig(directory string) (string, error) {
	file, err := os.CreateTemp(directory, "piik-cloudflared-*.yml")
	if err != nil {
		return "", fmt.Errorf("public tunnel temporary file could not be created: %w", err)
	}
	path := file.Name()
	if _, err = file.WriteString("metrics: 127.0.0.1:0\n"); err != nil {
		_ = file.Close()
		_ = os.Remove(path)
		return "", fmt.Errorf("public tunnel temporary file could not be written: %w", err)
	}
	if err = file.Close(); err != nil {
		_ = os.Remove(path)
		return "", fmt.Errorf("public tunnel temporary file could not be saved: %w", err)
	}
	return path, nil
}

func (process *Process) Origin() string {
	return process.origin
}

func (process *Process) Done() <-chan struct{} {
	return process.done
}

func (process *Process) Err() error {
	select {
	case <-process.done:
		process.mu.Lock()
		defer process.mu.Unlock()
		return process.err
	default:
		return nil
	}
}

func (process *Process) Close() error {
	process.once.Do(process.cancel)
	<-process.done
	return process.Err()
}

func originFromLogLine(line string) (string, bool) {
	line = logMessage(line)
	origin := quickOriginPattern.FindString(strings.ToLower(line))
	if origin == "" {
		return "", false
	}
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Scheme != "https" || parsed.Path != "" ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", false
	}
	return parsed.Scheme + "://" + parsed.Host, true
}

func connectionRegistered(line string) bool {
	return strings.Contains(logMessage(line), "Registered tunnel connection")
}

func logMessage(line string) string {
	var entry struct {
		Message string `json:"message"`
	}
	if json.Unmarshal([]byte(line), &entry) == nil && entry.Message != "" {
		return entry.Message
	}
	return line
}

func validateExecutable(path string) error {
	path = strings.TrimSpace(path)
	metadata, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("packaged public tunnel is unavailable; extract the complete Piik archive again: %w", err)
	}
	if !metadata.Mode().IsRegular() {
		return errors.New("packaged public tunnel is not a file; extract the complete Piik archive again")
	}
	return nil
}

func validateLocalOrigin(raw string) error {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "http" || parsed.User != nil ||
		parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return errors.New("public tunnel Local origin is invalid")
	}
	ip := net.ParseIP(parsed.Hostname())
	if ip == nil || !ip.IsLoopback() || parsed.Port() == "" {
		return errors.New("public tunnel Local origin is invalid")
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil || port < 1 || port > 65_535 {
		return errors.New("public tunnel Local origin is invalid")
	}
	return nil
}

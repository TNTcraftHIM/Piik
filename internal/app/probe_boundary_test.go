package app

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/TNTcraftHIM/Piik/internal/app/lan"
	"github.com/TNTcraftHIM/Piik/internal/app/loopback"
)

func init() {
	if os.Getenv("PIIK_PROBE_BOUNDARY_FIXTURE") == "1" {
		if hold := os.Getenv("PIIK_FIXTURE_HOLD"); hold != "" {
			_ = os.WriteFile(hold+".started", nil, 0600)
			for {
				if _, err := os.Stat(hold); err == nil {
					break
				}
				time.Sleep(20 * time.Millisecond)
			}
		} else {
			time.Sleep(3400 * time.Millisecond)
		}
		fmt.Printf(`{"protocol":7,"platform":%q,"platformBuild":"fixture","videoCapture":true,"processAudio":false,"systemAudio":false,"softwareVP8":true,"adapters":[]}`, runtime.GOOS)
		os.Exit(0)
	}
}

func TestNativeDiscoveryWaitsForTheHelperOrAppCancellation(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PIIK_PROBE_BOUNDARY_FIXTURE", "1")
	t.Run("slow valid probe", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		got := discoverNativeMedia(ctx, exe)
		if got.discoveryErr != nil || !got.capabilities.Video || !got.capabilities.SoftwareVP8 {
			t.Fatalf("valid slow probe lost App capability: %+v", got)
		}
	})
	t.Run("canceled startup", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
		defer cancel()
		got := discoverNativeMedia(ctx, exe)
		if !errors.Is(got.discoveryErr, context.DeadlineExceeded) || got.capabilities.Video {
			t.Fatalf("cancelled probe result: %+v", got)
		}
	})
}

func TestLocalAppServesWebWhileNativeDiscoveryWaits(t *testing.T) {
	addresses, err := lan.Addresses()
	if err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	folder := t.TempDir()
	hold := filepath.Join(folder, "release")
	t.Setenv("PIIK_PROBE_BOUNDARY_FIXTURE", "1")
	t.Setenv("PIIK_FIXTURE_HOLD", hold)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := listener.Addr().(*net.TCPAddr)
	_ = listener.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	done := make(chan error, 1)
	joined := false
	go func() {
		done <- Run(ctx, Options{DisableBrowser: true, Local: true, Port: addr.Port, LANAddress: addresses[0], ConfigPath: filepath.Join(folder, "client.json"), CaptureProcess: exe, Debug: true, LogDir: filepath.Join(folder, "diagnostics")})
	}()
	defer func() {
		cancel()
		if joined {
			return
		}
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	client := &http.Client{Timeout: 400 * time.Millisecond}
	wait := func(fn func() bool) {
		t.Helper()
		for !fn() {
			select {
			case <-ctx.Done():
				t.Fatal("App fixture condition timed out")
			case <-time.After(20 * time.Millisecond):
			}
		}
	}
	wait(func() bool { _, err := os.Stat(hold + ".started"); return err == nil })
	wait(func() bool {
		r, err := client.Get("http://" + addr.String() + "/")
		if err != nil {
			return false
		}
		defer r.Body.Close()
		return r.StatusCode == 200
	})
	origin := "http://" + addr.String()
	read := func(path string) (string, error) {
		for port := loopback.DefaultPortStart; port < loopback.DefaultPortStart+12; port++ {
			req, _ := http.NewRequestWithContext(ctx, "GET", fmt.Sprintf("http://127.0.0.1:%d/%s", port, path), nil)
			req.Header.Set("Origin", origin)
			resp, err := client.Do(req)
			if err != nil {
				continue
			}
			body, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err == nil && resp.StatusCode == 200 && strings.Contains(string(body), "piik") {
				return string(body), nil
			}
		}
		return "", errors.New("no discovery")
	}
	wait(func() bool { _, err := read("connect-discovery"); return err == nil })
	if body, err := read("health"); err == nil {
		t.Fatalf("pending probe published final health: %s", body)
	}
	if err := os.WriteFile(hold, nil, 0600); err != nil {
		t.Fatal(err)
	}
	wait(func() bool { body, err := read("health"); return err == nil && strings.Contains(body, `"video":true`) })
	cancel()
	err = <-done
	joined = true
	if err != nil {
		t.Fatal(err)
	}
	bundles, err := filepath.Glob(filepath.Join(folder, "diagnostics", "*.zip"))
	if err != nil || len(bundles) != 1 {
		t.Fatalf("automatic diagnostic export: %v, %v", bundles, err)
	}
	bundle, err := zip.OpenReader(bundles[0])
	if err != nil {
		t.Fatal(err)
	}
	defer bundle.Close()
	fields := map[string]json.RawMessage{}
	for _, entry := range bundle.File {
		if entry.Name != "context.json" {
			continue
		}
		r, err := entry.Open()
		if err != nil {
			t.Fatal(err)
		}
		err = json.NewDecoder(r).Decode(&fields)
		_ = r.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	if len(fields["capture"]) == 0 || len(fields["captureExecutable"]) == 0 {
		t.Fatal("automatic export lost native capability context")
	}
}

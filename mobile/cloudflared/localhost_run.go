package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/crypto/ssh"
)

func piikLocalhostRun() {
	if len(os.Args) < 2 || os.Args[1] != "piik-localhost-run" {
		return
	}
	if len(os.Args) != 4 || os.Args[2] != "--url" || piikLoopback(os.Args[3]) == "" {
		fmt.Fprintln(os.Stderr, "invalid_loopback")
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := piikTunnel(ctx, piikLoopback(os.Args[3])); err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, "localhost_run_unavailable")
		os.Exit(1)
	}
	os.Exit(0)
}

func piikLoopback(raw string) string {
	const prefix = "http://127.0.0.1:"
	port := strings.TrimPrefix(raw, prefix)
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || n == 0 || raw != prefix+strconv.FormatUint(n, 10) {
		return ""
	}
	return "127.0.0.1:" + port
}

// https://localhost.run/docs/security
func piikHostKey(_ string, _ net.Addr, key ssh.PublicKey) error {
	if key.Type() != ssh.KeyAlgoED25519 || ssh.FingerprintSHA256(key) != "SHA256:pG6qrBxubYfWa1Zadu/V0NUgjEDiBds/7e2xzte/QNM" {
		return errors.New("host key mismatch")
	}
	return nil
}

func piikTunnel(ctx context.Context, local string) error {
	const host = "localhost.run:22"
	dialer := net.Dialer{Timeout: 12 * time.Second}
	raw, err := dialer.DialContext(ctx, "tcp", host)
	if err != nil {
		return err
	}
	defer raw.Close()
	cancel := context.AfterFunc(ctx, func() { raw.Close() })
	defer cancel()
	raw.SetDeadline(time.Now().Add(20 * time.Second))
	conn, chans, reqs, err := ssh.NewClientConn(raw, host, &ssh.ClientConfig{User: "nokey", HostKeyCallback: piikHostKey, HostKeyAlgorithms: []string{ssh.KeyAlgoED25519}})
	if err != nil {
		return err
	}
	client := ssh.NewClient(conn, chans, reqs)
	defer client.Close()
	// The service requires literal localhost. Client.Listen resolves it to a numeric address.
	incoming := client.HandleChannelOpen("forwarded-tcpip")
	ok, _, err := client.SendRequest("tcpip-forward", true, ssh.Marshal(struct {
		Address string
		Port    uint32
	}{"localhost", 80}))
	if err != nil || !ok {
		return errors.New("forward unavailable")
	}
	output, requests, err := client.OpenChannel("session", nil)
	if err != nil {
		return err
	}
	go ssh.DiscardRequests(requests)
	go io.Copy(io.Discard, output.Stderr())
	if _, err = output.SendRequest("exec", false, ssh.Marshal(struct{ Command string }{"--output json"})); err != nil {
		return err
	}
	go func() {
		defer raw.Close()
		slots := make(chan struct{}, 64)
		for request := range incoming {
			remote, requests, err := request.Accept()
			if err != nil {
				continue
			}
			go ssh.DiscardRequests(requests)
			select {
			case slots <- struct{}{}:
				go func() {
					defer func() { <-slots }()
					defer remote.Close()
					localConn, err := dialer.DialContext(ctx, "tcp", local)
					if err != nil {
						return
					}
					defer localConn.Close()
					go func() { io.Copy(remote, localConn); remote.Close() }()
					io.Copy(localConn, remote)
				}()
			default:
				remote.Close()
			}
		}
	}()
	return piikEvents(output, func(origin string) error {
		raw.SetDeadline(time.Time{})
		go func() {
			ticker := time.NewTicker(20 * time.Second)
			defer ticker.Stop()
			for range ticker.C {
				raw.SetDeadline(time.Now().Add(12 * time.Second))
				if _, _, err := client.SendRequest("keepalive@openssh.com", true, nil); err != nil {
					raw.Close()
					return
				}
				raw.SetDeadline(time.Time{})
			}
		}()
		return json.NewEncoder(os.Stdout).Encode(map[string]string{"event": "ready", "origin": origin})
	})
}

func piikEvents(r io.Reader, ready func(string) error) error {
	valid := regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.app\.lhr\.life$`)
	lines := bufio.NewScanner(r)
	var current string
	for lines.Scan() {
		var event struct {
			Type string
			Data struct {
				Address string
				Port    int
			}
		}
		if json.Unmarshal(lines.Bytes(), &event) != nil || !strings.HasPrefix(event.Type, "run.localhost.tunnel.") {
			continue
		}
		if event.Type == "run.localhost.tunnel.notice" {
			continue
		}
		if event.Type != "run.localhost.tunnel.registered" || !valid.MatchString(event.Data.Address) || event.Data.Port != 80 || current != "" && current != event.Data.Address {
			return errors.New("registration changed")
		}
		if current == "" {
			current = event.Data.Address
			if err := ready("https://" + current); err != nil {
				return err
			}
		}
	}
	return io.EOF
}

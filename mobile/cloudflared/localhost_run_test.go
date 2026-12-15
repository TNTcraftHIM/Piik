package main

import (
	"io"
	"strings"
	"testing"
)

func TestPiikLocalhostRun(t *testing.T) {
	if piikLoopback("http://127.0.0.1:8080") != "127.0.0.1:8080" {
		t.Fatal("valid origin rejected")
	}
	for _, url := range []string{"http://localhost:80", "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.1:80/path", "127.0.0.1:80"} {
		if piikLoopback(url) != "" {
			t.Fatal("unexpected origin")
		}
	}
	const event = `{"type":"run.localhost.tunnel.registered","data":{"address":"sample.app.lhr.life","port":80}}` + "\n"
	var ready []string
	const notice = `{"type":"run.localhost.tunnel.notice"}` + "\n"
	err := piikEvents(strings.NewReader(notice+event+event+strings.Replace(event, "sample", "another", 1)), func(o string) error { ready = append(ready, o); return nil })
	if err == nil || err == io.EOF {
		t.Fatal("address change did not end the tunnel")
	}
	if len(ready) != 1 || ready[0] != "https://sample.app.lhr.life" {
		t.Fatal("unexpected readiness")
	}
	_ = piikEvents(strings.NewReader(strings.Replace(event, ".life", ".life.example", 1)), func(string) error { t.Fatal("unexpected hostname"); return nil })
	_ = piikEvents(strings.NewReader(strings.Replace(event, "registered", "denied", 1)+event), func(string) error { t.Fatal("continued after denial"); return nil })
}

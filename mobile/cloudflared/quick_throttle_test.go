//go:build piik_cloudflared

package tunnel

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/rs/zerolog"
)

func TestPiikQuickTunnelThrottle(t *testing.T) {
	now := time.Unix(1700000000, 750000000).UTC()
	for _, tc := range []struct {
		header string
		want   string
	}{
		{"42", "42"},
		{now.Add(2 * time.Second).Format(http.TimeFormat), "2"},
		{now.Format(http.TimeFormat), ""},
		{"", ""},
		{"0", ""},
		{"18446744073709551616", ""},
		{"private-value", ""},
	} {
		var buf bytes.Buffer
		log := zerolog.New(&buf)
		sc := subcommandContext{log: &log}
		resp := &http.Response{Header: make(http.Header), StatusCode: http.StatusServiceUnavailable}
		if tc.header != "" {
			resp.Header.Set("Retry-After", tc.header)
		}
		sc.logQuickTunnelThrottle(resp, now)
		if buf.Len() != 0 {
			t.Fatal("unexpected throttle notice for 503")
		}
		resp.StatusCode = http.StatusTooManyRequests
		sc.logQuickTunnelThrottle(resp, now)
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(buf.Bytes(), &fields); err != nil {
			t.Fatal(err)
		}
		if string(fields["message"]) != `"Quick Tunnel allocation throttled"` ||
			string(fields["retryAfterSeconds"]) != tc.want || bytes.Contains(buf.Bytes(), []byte("private-value")) {
			t.Fatalf("unexpected throttle notice for %q: %s", tc.header, &buf)
		}
	}
}

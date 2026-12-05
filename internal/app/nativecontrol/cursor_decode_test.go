package nativecontrol

import "testing"

func TestCursorOptionStrictDecode(t *testing.T) {
	for _, payload := range []string{`{}`, `{"showCursor":false}`, `{"showCursor":true}`, `{"showCursor":"false"}`, `{"other":false}`} {
		var start startShareRequest
		var replace replaceShareSourceRequest
		wantInvalid := payload == `{"showCursor":"false"}` || payload == `{"other":false}`
		for _, target := range []any{&start, &replace} {
			if got := decodeStrict([]byte(payload), target); (got != nil) != wantInvalid {
				t.Fatalf("%s: decode error = %v", payload, got)
			}
		}
		if wantInvalid {
			continue
		}
		for _, value := range []*bool{start.ShowCursor, replace.ShowCursor} {
			if payload == `{}` && value != nil || payload != `{}` && (value == nil || *value != (payload == `{"showCursor":true}`)) {
				t.Fatalf("%s: unexpected optional cursor value %v", payload, value)
			}
		}
	}
}

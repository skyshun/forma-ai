package crud

import (
	"encoding/json"
	"strings"
	"testing"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestBindValue(t *testing.T) {
	type rules = map[string]any
	for _, tc := range []struct {
		kind, sqlType string
		validation    rules
		input         string
		want          any
		rejected      []string
	}{
		{"text", "text", rules{"required": true, "minLength": 2.0, "maxLength": 3.0, "pattern": "^甲"},
			`"甲乙"`, "甲乙", []string{`""`, `"甲"`, `"甲乙丙丁"`, `"乙甲"`, "null", `"甲\u0000"`}},
		{"longtext", "text", nil, `"a'b;--"`, "a'b;--", []string{"123", "true"}},
		{"enum", "text", rules{"enumOptions": []any{rules{"value": "lead"}}},
			`"lead"`, "lead", []string{`"missing"`, "false"}},
		{"integer", "integer", rules{"min": -10.0, "max": 10.0}, "10", "10",
			[]string{"11", "-11", "2147483648", "1.00000000000000001", `"2"`}},
		{"decimal", "numeric", rules{"max": 1.0}, `"0.99999999999999999"`, "0.99999999999999999",
			[]string{`"1.00000000000000001"`, "0.5", `"1e-3"`, `"NaN"`}},
		{"boolean", "boolean", rules{"required": true}, "false", "false", []string{"0", "null", `"true"`}},
		{"date", "date", nil, `"2024-02-29"`, "2024-02-29", []string{`"2025-02-29"`, `"today"`}},
		{"datetime", "timestamptz", nil, `"2026-12-21T00:00:00Z"`, "2026-12-21T00:00:00Z",
			[]string{`"2026-12-21"`, `"2026-12-21T08:00:00+08:00"`}},
		{"json", "jsonb", nil, `{"id":9007199254740993}`, `{"id":9007199254740993}`,
			[]string{`{"x":}`, `1 2`, `["]`}},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			field := rules{"type": tc.kind, "validation": tc.validation}
			sql, arg, err := bindValue(field, json.RawMessage(tc.input), 7, false)
			if err != nil || sql != "$7::text::"+tc.sqlType || arg != tc.want {
				t.Fatalf("unexpected binding: %s %v %v", sql, arg, err)
			}
			for _, raw := range tc.rejected {
				sql, arg, err := bindValue(field, json.RawMessage(raw), 7, false)
				if status.Code(err) != codes.InvalidArgument || sql != "" || arg != nil {
					t.Errorf("invalid value %s produced %s %v %v", raw, sql, arg, err)
				}
			}
		})
	}
}

func TestBindFilter(t *testing.T) {
	field := map[string]any{"type": "text", "validation": map[string]any{"pattern": "^1[3-9][0-9]{9}$"}}
	if _, arg, err := bindValue(field, []byte(`"138"`), 1, true); err != nil || arg != "138" {
		t.Fatalf("partial filter was rejected: %v", err)
	}
	if _, arg, err := bindValue(field, []byte("null"), 1, false); err != nil || arg != nil {
		t.Fatalf("optional field did not bind SQL NULL: %v", err)
	}
	for _, raw := range []string{"null", "123", `{"value":"secret"}`} {
		_, _, err := bindValue(field, []byte(raw), 1, true)
		if status.Code(err) != codes.InvalidArgument || strings.Contains(err.Error(), "secret") {
			t.Errorf("unexpected filter error: %v", err)
		}
	}
	if _, _, err := bindValue(map[string]any{"type": "invalid"}, []byte("null"), 1, false); err == nil {
		t.Fatal("unknown SQL type accepted")
	}
}

func TestBindJSONLimits(t *testing.T) {
	field := map[string]any{"type": "json"}
	for _, delta := range []int{0, 1} {
		for _, raw := range []string{
			strings.Repeat("[", 32+delta) + `"["` + strings.Repeat("]", 32+delta),
			`"` + strings.Repeat("a", (64<<10)-2+delta) + `"`,
		} {
			if _, _, err := bindValue(field, []byte(raw), 1, false); (err == nil) != (delta == 0) {
				t.Errorf("unexpected JSON limit result at delta %d: %v", delta, err)
			}
		}
	}
}

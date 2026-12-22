package crud

import (
	"bytes"
	"encoding/json"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/forma-ai/forma/services/core-engine/internal/ddl"
	"github.com/forma-ai/forma/services/core-engine/internal/registry"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var invalidValue = status.Error(codes.InvalidArgument, "invalid field value")

// bindValue receives a field from the validated snapshot. Always send text
// parameters so pgx never infers a float codec for exact decimals or JSON.
func bindValue(field map[string]any, raw json.RawMessage, position int, filter bool) (string, any, error) {
	kind, _ := field["type"].(string)
	sqlType := ddl.SQLType(kind)
	if position < 1 || sqlType == "" || !utf8.Valid(raw) || (filter && kind == "json") {
		return "", nil, invalidValue
	}
	placeholder := "$" + strconv.Itoa(position) + "::text::" + sqlType
	rules, _ := field["validation"].(map[string]any)
	raw = bytes.TrimSpace(raw)
	if bytes.Equal(raw, []byte("null")) {
		if filter || rules["required"] == true {
			return "", nil, invalidValue
		}
		return placeholder, nil, nil
	}
	if filter {
		rules = nil
	}
	var value any
	var arg string
	switch kind {
	case "integer":
		// Decode directly to int32 so a fractional token cannot round to
		// an integer between JSON decoding and validation.
		var n int32
		if json.Unmarshal(raw, &n) != nil {
			return "", nil, invalidValue
		}
		value, arg = float64(n), strconv.FormatInt(int64(n), 10)
	case "boolean":
		var b bool
		if json.Unmarshal(raw, &b) != nil {
			return "", nil, invalidValue
		}
		value, arg = b, strconv.FormatBool(b)
	case "json":
		if len(raw) > 64<<10 || !validJSON(raw, 32) {
			return "", nil, invalidValue
		}
		arg = string(raw)
		value = arg
	default:
		if json.Unmarshal(raw, &arg) != nil || strings.IndexByte(arg, 0) >= 0 {
			return "", nil, invalidValue
		}
		value = arg
	}
	if !registry.ValidValue(kind, value, rules) {
		return "", nil, invalidValue
	}
	return placeholder, arg, nil
}

// Reject duplicate keys before decoding into maps, including escaped aliases.
func validJSON(raw []byte, maxDepth int) bool {
	if !utf8.Valid(raw) {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var read func(int) bool
	read = func(depth int) bool {
		token, err := dec.Token()
		if err != nil {
			return false
		}
		delim, nested := token.(json.Delim)
		if !nested {
			return true
		}
		if depth >= maxDepth {
			return false
		}
		seen := make(map[string]bool)
		for dec.More() {
			if delim == '{' {
				key, err := dec.Token()
				name, ok := key.(string)
				if err != nil || !ok || seen[name] {
					return false
				}
				seen[name] = true
			}
			if !read(depth + 1) {
				return false
			}
		}
		_, err = dec.Token()
		return err == nil
	}
	if !read(0) {
		return false
	}
	_, err := dec.Token()
	return err == io.EOF
}

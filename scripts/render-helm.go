// Offline Go text/template renderer for Helm charts when the `helm` binary is not in PATH.
// Reads JSON context {Chart, Values, Release} from stdin, renders all templates/*.yaml, and writes YAML to stdout.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"text/template"
)

func toYAML(v any, indent int) string {
	var b strings.Builder
	writeYAML(&b, v, indent)
	return strings.TrimRight(b.String(), "\n")
}

func writeYAML(b *strings.Builder, v any, indent int) {
	pad := strings.Repeat(" ", indent)
	switch x := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			val := x[k]
			switch val.(type) {
			case map[string]any, []any:
				b.WriteString(pad + formatKey(k) + ":\n")
				writeYAML(b, val, indent+2)
			default:
				b.WriteString(pad + formatKey(k) + ": " + formatScalar(val) + "\n")
			}
		}
	case []any:
		for _, item := range x {
			switch m := item.(type) {
			case map[string]any:
				keys := make([]string, 0, len(m))
				for k := range m {
					keys = append(keys, k)
				}
				sort.Strings(keys)
				for i, k := range keys {
					prefix := pad + "- "
					if i > 0 {
						prefix = pad + "  "
					}
					val := m[k]
					switch val.(type) {
					case map[string]any, []any:
						b.WriteString(prefix + formatKey(k) + ":\n")
						writeYAML(b, val, indent+4)
					default:
						b.WriteString(prefix + formatKey(k) + ": " + formatScalar(val) + "\n")
					}
				}
			default:
				b.WriteString(pad + "- " + formatScalar(item) + "\n")
			}
		}
	default:
		b.WriteString(pad + formatScalar(v) + "\n")
	}
}

func formatKey(k string) string {
	if strings.ContainsAny(k, ":/ ") {
		return fmt.Sprintf("%q", k)
	}
	return k
}

func formatScalar(v any) string {
	switch s := v.(type) {
	case nil:
		return "null"
	case bool:
		if s {
			return "true"
		}
		return "false"
	case float64:
		if s == float64(int64(s)) {
			return fmt.Sprintf("%d", int64(s))
		}
		return fmt.Sprintf("%g", s)
	case string:
		if s == "" || s == "true" || s == "false" || s == "null" || s == "off" || s == "on" || strings.ContainsAny(s, ":#{}[]&*!|>'\"%@`") {
			return fmt.Sprintf("%q", s)
		}
		return s
	default:
		return fmt.Sprintf("%q", fmt.Sprint(v))
	}
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: render-helm.go <chart-dir>")
		os.Exit(2)
	}
	chartDir := os.Args[1]
	var ctx map[string]any
	if err := json.NewDecoder(os.Stdin).Decode(&ctx); err != nil {
		fmt.Fprintf(os.Stderr, "decode context: %v\n", err)
		os.Exit(1)
	}

	var root *template.Template
	funcs := template.FuncMap{
		"default": func(def, val any) any {
			if val == nil || val == "" {
				return def
			}
			return val
		},
		"trunc": func(n int, s string) string {
			if len(s) > n {
				return s[:n]
			}
			return s
		},
		"trimSuffix": func(suf, s string) string { return strings.TrimSuffix(s, suf) },
		"contains":   func(sub, s string) bool { return strings.Contains(s, sub) },
		"replace":    func(old, new, s string) string { return strings.ReplaceAll(s, old, new) },
		"quote":      func(v any) string { return fmt.Sprintf("%q", fmt.Sprint(v)) },
		"nindent": func(spaces int, s string) string {
			pad := strings.Repeat(" ", spaces)
			lines := strings.Split(s, "\n")
			for i, l := range lines {
				if l != "" {
					lines[i] = pad + l
				}
			}
			return "\n" + strings.Join(lines, "\n")
		},
		"toYaml": func(v any) string { return toYAML(v, 0) },
		"dict": func(kv ...any) (map[string]any, error) {
			if len(kv)%2 != 0 {
				return nil, fmt.Errorf("dict requires even args")
			}
			m := make(map[string]any, len(kv)/2)
			for i := 0; i < len(kv); i += 2 {
				m[fmt.Sprint(kv[i])] = kv[i+1]
			}
			return m, nil
		},
		"required": func(msg string, val any) (any, error) {
			if val == nil || val == "" {
				return nil, fmt.Errorf("required: %s", msg)
			}
			return val, nil
		},
		"include": func(name string, data any) (string, error) {
			var buf bytes.Buffer
			if err := root.ExecuteTemplate(&buf, name, data); err != nil {
				return "", err
			}
			return buf.String(), nil
		},
	}

	tplDir := filepath.Join(chartDir, "templates")
	entries, err := os.ReadDir(tplDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "read templates: %v\n", err)
		os.Exit(1)
	}
	root = template.New("chart").Option("missingkey=error").Funcs(funcs)
	var yamlFiles []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if strings.HasSuffix(name, ".tpl") || strings.HasSuffix(name, ".yaml") {
			raw, err := os.ReadFile(filepath.Join(tplDir, name))
			if err != nil {
				fmt.Fprintf(os.Stderr, "read %s: %v\n", name, err)
				os.Exit(1)
			}
			if _, err := root.New(name).Parse(string(raw)); err != nil {
				fmt.Fprintf(os.Stderr, "parse %s: %v\n", name, err)
				os.Exit(1)
			}
			if strings.HasSuffix(name, ".yaml") {
				yamlFiles = append(yamlFiles, name)
			}
		}
	}
	sort.Strings(yamlFiles)
	for _, name := range yamlFiles {
		var buf bytes.Buffer
		if err := root.ExecuteTemplate(&buf, name, ctx); err != nil {
			fmt.Fprintf(os.Stderr, "render %s: %v\n", name, err)
			os.Exit(1)
		}
		out := strings.TrimSpace(buf.String())
		if out != "" {
			fmt.Printf("---\n# Source: forma/templates/%s\n%s\n", name, out)
		}
	}
}

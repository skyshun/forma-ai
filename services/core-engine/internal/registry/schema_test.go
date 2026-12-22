package registry

import (
	"strings"
	"testing"
	"testing/fstest"
)

func TestStartupRejectsBrokenContracts(t *testing.T) {
	for _, src := range []string{
		`{"$schema":"https://json-schema.org/draft/2020-12/schema"}`,
		`{"$schema":"http://json-schema.org/draft-07/schema#","type":"unknown"}`,
	} {
		files := fstest.MapFS{"json-schema/data-schema.json": {Data: []byte(src)}}
		if _, err := compileSchemas(files); err == nil || !strings.Contains(err.Error(), "data-schema") {
			t.Fatalf("bad startup contract was not rejected: %v", err)
		}
	}
}

func TestContractPathsAndIdentity(t *testing.T) {
	v, err := NewValidator()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path   string
		change func(Snapshot)
	}{
		{"data.schemaVersion", func(s Snapshot) { s.Data["schemaVersion"] = "2.0" }},
		{"view.resource", func(s Snapshot) { s.View["resource"] = "orders" }},
		{"action.revision", func(s Snapshot) { s.Action["revision"] = float64(2) }},
		{"view.form.sections[0].fields[0].widget", func(s Snapshot) {
			atPath(s, "view.form.sections[0].fields[0]").(schemaObject)["widget"] = "custom_script"
		}},
		{"view.columns[0]", func(s Snapshot) {
			atPath(s, "view.columns[0]").(schemaObject)["style"] = "hidden"
		}},
	} {
		t.Run(tc.path, func(t *testing.T) {
			t.Parallel()
			s := projectionFixture(t)
			tc.change(s)
			if err := v.Validate("customers", 1, s); err == nil || !strings.HasPrefix(err.Error(), tc.path+":") {
				t.Fatalf("expected validation failure at %s, got %v", tc.path, err)
			}
		})
	}
}

func TestCacheKeyIsolation(t *testing.T) {
	keys := map[string]bool{
		cacheKey("default", "customers", 1): true,
		cacheKey("east", "customers", 1):    true,
		cacheKey("default", "orders", 1):    true,
		cacheKey("default", "customers", 2): true,
	}
	if len(keys) != 4 {
		t.Fatal("workspace, resource and revision must all affect the key")
	}
}

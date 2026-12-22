package registry

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"strconv"

	shared "github.com/forma-ai/forma/contracts"
	"github.com/forma-ai/forma/services/core-engine/internal/contracts"
	"github.com/santhosh-tekuri/jsonschema/v6"
)

// Snapshot belongs to one request. Only the original, unfiltered bytes enter Redis.
type Snapshot struct {
	Data, View, Action map[string]any
}

var layers = [...]string{"data", "view", "action"}

// Validator is immutable after startup and can be shared by concurrent RPCs.
type Validator struct {
	schemas [len(layers)]*contracts.Validator
}

func NewValidator() (*Validator, error) {
	return compileSchemas(shared.Schemas)
}

func compileSchemas(files fs.FS) (*Validator, error) {
	v := new(Validator)
	for i, layer := range layers {
		name := layer + "-schema"
		src, err := fs.ReadFile(files, "json-schema/"+name+".json")
		if err != nil {
			return nil, err
		}
		var meta struct {
			Draft string `json:"$schema"`
		}
		if json.Unmarshal(src, &meta) != nil || meta.Draft != "http://json-schema.org/draft-07/schema#" {
			return nil, fmt.Errorf("%s: expected Draft 7", name)
		}
		v.schemas[i], err = contracts.Compile(name, src)
		if err != nil {
			return nil, fmt.Errorf("compile %s: %w", name, err)
		}
	}
	return v, nil
}

// Validate checks the database/plan identity and fills defaults on owned JSON
// objects. Revision zero is allowed for proposals, never for published rows.
func (v *Validator) Validate(resource string, revision int32, s Snapshot) error {
	for i, doc := range []map[string]any{s.Data, s.View, s.Action} {
		if err := v.schemas[i].ValidateStructure(doc); err != nil {
			path := layers[i]
			if e, ok := err.(*jsonschema.ValidationError); ok {
				for len(e.Causes) != 0 {
					e = e.Causes[0]
				}
				for _, token := range e.InstanceLocation {
					if _, err := strconv.Atoi(token); err == nil {
						path += "[" + token + "]"
					} else {
						path += "." + token
					}
				}
			}
			return fmt.Errorf("%s: %w", path, err)
		}
		if doc["resource"] != resource {
			return fmt.Errorf("%s.resource: does not match resource", layers[i])
		}
		if doc["revision"] != float64(revision) {
			return fmt.Errorf("%s.revision: does not match revision", layers[i])
		}
	}
	return validateSemantics(s)
}

package contracts

import (
	"encoding/json"
	formav1 "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"os"
	"testing"
)

func TestContracts(t *testing.T) {
	const dir = "../../../../contracts/"
	cases, err := os.ReadFile(dir + "fixtures/proposals.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures []struct {
		Name, Schema string
		Input        map[string]any
		Valid        bool
	}
	if err = json.Unmarshal(cases, &fixtures); err != nil || len(fixtures) == 0 {
		t.Fatal("fixtures", err)
	}
	validators := map[string]*Validator{}
	for _, f := range fixtures {
		if validators[f.Schema] == nil {
			src, err := os.ReadFile(dir + "json-schema/" + f.Schema + ".json")
			if err != nil {
				t.Fatal(err)
			}
			validators[f.Schema], err = Compile(f.Schema, src)
			if err != nil {
				t.Fatal(err)
			}
		}
		t.Run(f.Name, func(t *testing.T) {
			err := validators[f.Schema].Validate(f.Input)
			if (err == nil) != f.Valid {
				t.Fatalf("expected valid=%t, got %v", f.Valid, err)
			}
		})
	}
}

func TestProposalMethods(t *testing.T) {
	methods := formav1.File_forma_v1_core_proto.Services().ByName("ProposalService").Methods()
	if methods.ByName("RollbackResource") != nil || methods.ByName("CreateRollbackProposal") == nil || methods.ByName("GetProposal") == nil {
		t.Fatal("invalid proposal API")
	}
}

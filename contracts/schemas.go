// Package contracts embeds the generated schemas directly from the shared contract tree.
package contracts

import "embed"

//go:embed json-schema/*.json
var Schemas embed.FS

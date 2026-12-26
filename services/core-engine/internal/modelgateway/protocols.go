package modelgateway

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
)

const (
	ProtocolChatCompletions = "chat_completions"
	ProtocolResponses       = "responses"

	defaultOutputTokens = 2048
	probeOutputTokens   = 16
	maxResponseBodyBytes = 8 * 1024 * 1024
)

var errProtocolInvalid = errors.New("invalid provider protocol payload")

// EndpointSpec describes the normalized outbound target and protocol.
type EndpointSpec struct {
	BaseURL         string
	EndpointURL     string
	Protocol        string
	PrimaryLimitKey string
	AltLimitKey     string
}

// DetectProtocol determines Chat Completions vs Responses protocol and endpoint URL
// from a validated base URL, matching Python ModelGateway compatibility rules.
func DetectProtocol(rawBase string, explicitAllowed bool) (EndpointSpec, error) {
	u, err := ValidateOutboundEndpoint(rawBase, explicitAllowed)
	if err != nil {
		return EndpointSpec{}, err
	}
	base := strings.TrimRight(strings.TrimSpace(rawBase), "/")
	lowerPath := strings.ToLower(strings.TrimRight(u.Path, "/"))

	if strings.HasSuffix(lowerPath, "/responses") {
		return EndpointSpec{
			BaseURL:     base,
			EndpointURL: base,
			Protocol:    ProtocolResponses,
		}, nil
	}

	sdkBase := base
	endpoint := base + "/chat/completions"
	if strings.HasSuffix(lowerPath, "/chat/completions") {
		sdkBase = strings.TrimSuffix(base, base[len(base)-len("/chat/completions"):])
		endpoint = base
	}

	primaryLimit := "max_tokens"
	altLimit := "max_completion_tokens"
	if strings.EqualFold(sdkBase, "https://api.openai.com/v1") {
		primaryLimit = "max_completion_tokens"
		altLimit = "max_tokens"
	}

	return EndpointSpec{
		BaseURL:         base,
		EndpointURL:     endpoint,
		Protocol:        ProtocolChatCompletions,
		PrimaryLimitKey: primaryLimit,
		AltLimitKey:     altLimit,
	}, nil
}

// ParsedResult holds normalized output from either Chat Completions or Responses.
type ParsedResult struct {
	Text         string
	FinishReason pb.ModelFinishReason
	Usage        *pb.ModelUsage
}

func messageRoleString(role pb.ModelMessageRole) string {
	switch role {
	case pb.ModelMessageRole_MODEL_MESSAGE_ROLE_SYSTEM:
		return "system"
	case pb.ModelMessageRole_MODEL_MESSAGE_ROLE_ASSISTANT:
		return "assistant"
	default:
		return "user"
	}
}

func effectiveMaxTokens(requested int32, fallback int32) int32 {
	if requested > 0 {
		return requested
	}
	return fallback
}

// buildChatRequestBody constructs a Chat Completions JSON payload.
func buildChatRequestBody(
	modelID string,
	messages []*pb.ModelMessage,
	limitKey string,
	maxTokens int32,
	sampling *pb.ModelSamplingParams,
	stream bool,
	includeStreamOptions bool,
) ([]byte, error) {
	wireMsgs := make([]map[string]string, 0, len(messages))
	for _, m := range messages {
		wireMsgs = append(wireMsgs, map[string]string{
			"role":    messageRoleString(m.Role),
			"content": m.Content,
		})
	}
	body := map[string]any{
		"model":    modelID,
		"messages": wireMsgs,
		limitKey:   effectiveMaxTokens(maxTokens, defaultOutputTokens),
	}
	if sampling != nil {
		body["temperature"] = sampling.Temperature
	}
	if stream {
		body["stream"] = true
		if includeStreamOptions {
			body["stream_options"] = map[string]any{"include_usage": true}
		}
	}
	return json.Marshal(body)
}

// buildResponsesRequestBodies constructs primary and minimal-fallback payloads for /responses.
func buildResponsesRequestBodies(
	modelID string,
	messages []*pb.ModelMessage,
	maxTokens int32,
	sampling *pb.ModelSamplingParams,
	stream bool,
) ([]byte, []byte, error) {
	var sysParts []string
	var nonSys []*pb.ModelMessage
	for _, m := range messages {
		if m.Role == pb.ModelMessageRole_MODEL_MESSAGE_ROLE_SYSTEM {
			sysParts = append(sysParts, m.Content)
		} else {
			nonSys = append(nonSys, m)
		}
	}
	instructions := strings.Join(sysParts, "\n\n")

	var primaryInput any
	var flatPayloadParts []string
	if len(nonSys) == 1 && nonSys[0].Role == pb.ModelMessageRole_MODEL_MESSAGE_ROLE_USER {
		primaryInput = nonSys[0].Content
		flatPayloadParts = append(flatPayloadParts, nonSys[0].Content)
	} else {
		items := make([]map[string]string, 0, len(nonSys))
		for _, m := range nonSys {
			role := messageRoleString(m.Role)
			items = append(items, map[string]string{"role": role, "content": m.Content})
			flatPayloadParts = append(flatPayloadParts, role+": "+m.Content)
		}
		primaryInput = items
	}

	primary := map[string]any{
		"model":             modelID,
		"input":             primaryInput,
		"max_output_tokens": effectiveMaxTokens(maxTokens, defaultOutputTokens),
	}
	if instructions != "" {
		primary["instructions"] = instructions
	}
	if sampling != nil {
		primary["temperature"] = sampling.Temperature
	}
	if stream {
		primary["stream"] = true
	}

	flatText := strings.Join(flatPayloadParts, "\n\n")
	if instructions != "" {
		if flatText != "" {
			flatText = instructions + "\n\n" + flatText
		} else {
			flatText = instructions
		}
	}
	minimal := map[string]any{
		"model": modelID,
		"input": flatText,
	}
	if stream {
		minimal["stream"] = true
	}

	pBytes, err := json.Marshal(primary)
	if err != nil {
		return nil, nil, err
	}
	mBytes, err := json.Marshal(minimal)
	if err != nil {
		return nil, nil, err
	}
	return pBytes, mBytes, nil
}

func isSSEContent(contentType string, sample []byte) bool {
	if strings.Contains(strings.ToLower(contentType), "text/event-stream") {
		return true
	}
	trimmed := strings.TrimLeft(string(sample), " \t\r\n")
	return strings.HasPrefix(trimmed, "event:") || strings.HasPrefix(trimmed, "data:")
}

func mapFinishReason(raw string) pb.ModelFinishReason {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "stop", "completed", "end_turn":
		return pb.ModelFinishReason_MODEL_FINISH_REASON_STOP
	case "length", "max_tokens", "max_output_tokens", "incomplete":
		return pb.ModelFinishReason_MODEL_FINISH_REASON_LENGTH
	case "content_filter":
		return pb.ModelFinishReason_MODEL_FINISH_REASON_CONTENT_FILTER
	case "cancelled", "canceled":
		return pb.ModelFinishReason_MODEL_FINISH_REASON_CANCELLED
	default:
		return pb.ModelFinishReason_MODEL_FINISH_REASON_ERROR
	}
}

func parseUsageMap(raw map[string]any) *pb.ModelUsage {
	if len(raw) == 0 {
		return NormalizeUsage(nil)
	}
	getInt := func(keys ...string) (int32, bool) {
		for _, k := range keys {
			v, ok := raw[k]
			if !ok || v == nil {
				continue
			}
			switch n := v.(type) {
			case float64:
				if n >= 0 {
					return int32(n), true
				}
			case json.Number:
				if parsed, err := n.Int64(); err == nil && parsed >= 0 {
					return int32(parsed), true
				}
			}
		}
		return 0, false
	}

	inTok, hasIn := getInt("prompt_tokens", "input_tokens")
	outTok, hasOut := getInt("completion_tokens", "output_tokens")
	totTok, hasTot := getInt("total_tokens")
	if !hasIn && !hasOut && !hasTot {
		return NormalizeUsage(nil)
	}
	if hasIn && hasOut && !hasTot {
		totTok = inTok + outTok
		hasTot = true
	}
	status := pb.ModelUsageStatus_MODEL_USAGE_STATUS_PARTIAL
	if hasIn && hasOut && hasTot {
		status = pb.ModelUsageStatus_MODEL_USAGE_STATUS_KNOWN
	}
	return NormalizeUsage(&pb.ModelUsage{
		Status:           status,
		PromptTokens:     inTok,
		CompletionTokens: outTok,
		TotalTokens:      totTok,
	})
}

// ParseChatJSON decodes a Chat Completions JSON response body, stripping hidden
// reasoning fields and rejecting tool_calls or empty outputs.
func ParseChatJSON(raw []byte) (ParsedResult, error) {
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil || data == nil {
		return ParsedResult{}, errProtocolInvalid
	}
	usageMap, _ := data["usage"].(map[string]any)
	usage := parseUsageMap(usageMap)

	choices, _ := data["choices"].([]any)
	if len(choices) == 0 {
		return ParsedResult{}, errProtocolInvalid
	}
	first, _ := choices[0].(map[string]any)
	if first == nil {
		return ParsedResult{}, errProtocolInvalid
	}
	msg, _ := first["message"].(map[string]any)
	if msg == nil {
		return ParsedResult{}, errProtocolInvalid
	}
	if tc, ok := msg["tool_calls"].([]any); ok && len(tc) > 0 {
		return ParsedResult{}, errProtocolInvalid
	}
	content, ok := msg["content"].(string)
	if !ok || strings.TrimSpace(content) == "" {
		// Never fall back to reasoning_content!
		return ParsedResult{}, errProtocolInvalid
	}
	finishRaw, _ := first["finish_reason"].(string)
	finish := mapFinishReason(finishRaw)
	if finish != pb.ModelFinishReason_MODEL_FINISH_REASON_STOP &&
		finish != pb.ModelFinishReason_MODEL_FINISH_REASON_LENGTH &&
		finish != pb.ModelFinishReason_MODEL_FINISH_REASON_CONTENT_FILTER {
		return ParsedResult{}, errProtocolInvalid
	}
	return ParsedResult{
		Text:         content,
		FinishReason: finish,
		Usage:        usage,
	}, nil
}

// ParseResponsesJSON decodes an OpenAI Responses JSON payload (with hybrid
// Chat Completions fallback), skipping all "reasoning" items.
func ParseResponsesJSON(raw []byte) (ParsedResult, error) {
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil || data == nil {
		return ParsedResult{}, errProtocolInvalid
	}
	return extractResponsesMap(data)
}

func extractResponsesMap(data map[string]any) (ParsedResult, error) {
	usageMap, _ := data["usage"].(map[string]any)
	usage := parseUsageMap(usageMap)

	finish := pb.ModelFinishReason_MODEL_FINISH_REASON_STOP
	if statusStr, ok := data["status"].(string); ok {
		switch strings.ToLower(strings.TrimSpace(statusStr)) {
		case "failed", "cancelled", "canceled":
			return ParsedResult{}, errProtocolInvalid
		case "incomplete":
			finish = pb.ModelFinishReason_MODEL_FINISH_REASON_LENGTH
			if details, ok := data["incomplete_details"].(map[string]any); ok {
				if reason, ok := details["reason"].(string); ok && strings.EqualFold(reason, "content_filter") {
					finish = pb.ModelFinishReason_MODEL_FINISH_REASON_CONTENT_FILTER
				}
			}
		}
	}

	if outText, ok := data["output_text"].(string); ok && strings.TrimSpace(outText) != "" {
		return ParsedResult{Text: outText, FinishReason: finish, Usage: usage}, nil
	}

	var parts []string
	if outputItems, ok := data["output"].([]any); ok {
		for _, rawItem := range outputItems {
			item, ok := rawItem.(map[string]any)
			if !ok {
				continue
			}
			itemType := strings.ToLower(stringField(item, "type"))
			// Strictly omit internal reasoning blocks.
			if itemType == "reasoning" {
				continue
			}
			switch c := item["content"].(type) {
			case string:
				if strings.TrimSpace(c) != "" {
					parts = append(parts, c)
				}
			case []any:
				for _, rawBlock := range c {
					block, ok := rawBlock.(map[string]any)
					if !ok {
						continue
					}
					bType := strings.ToLower(stringField(block, "type"))
					if bType != "" && bType != "output_text" && bType != "text" {
						continue
					}
					if text, ok := block["text"].(string); ok && text != "" {
						parts = append(parts, text)
					}
				}
			}
		}
	}
	if len(parts) > 0 {
		joined := strings.Join(parts, "")
		if strings.TrimSpace(joined) != "" {
			return ParsedResult{Text: joined, FinishReason: finish, Usage: usage}, nil
		}
	}

	// Hybrid relay fallback returning Chat Completions shape on /responses.
	if choices, ok := data["choices"].([]any); ok && len(choices) > 0 {
		if first, ok := choices[0].(map[string]any); ok {
			if msg, ok := first["message"].(map[string]any); ok {
				if content, ok := msg["content"].(string); ok && strings.TrimSpace(content) != "" {
					return ParsedResult{Text: content, FinishReason: finish, Usage: usage}, nil
				}
			}
		}
	}

	return ParsedResult{}, errProtocolInvalid
}

func stringField(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return s
}

// ParseSSEStream consumes either Chat Completions or Responses SSE lines
// progressively, invoking onDelta for every verified non-reasoning text chunk.
func ParseSSEStream(r io.Reader, protocol string, onDelta func(string) error) (ParsedResult, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)

	var textBuf strings.Builder
	var completedResp map[string]any
	usage := NormalizeUsage(nil)
	finish := pb.ModelFinishReason_MODEL_FINISH_REASON_STOP

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		chunk := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if chunk == "" || chunk == "[DONE]" {
			continue
		}
		var ev map[string]any
		if err := json.Unmarshal([]byte(chunk), &ev); err != nil || ev == nil {
			continue
		}

		// Top-level usage (Chat Completions stream_options.include_usage).
		if uMap, ok := ev["usage"].(map[string]any); ok && len(uMap) > 0 {
			usage = parseUsageMap(uMap)
		}

		evType := strings.ToLower(stringField(ev, "type"))
		switch evType {
		case "response.output_text.delta":
			if d, ok := ev["delta"].(string); ok && d != "" {
				textBuf.WriteString(d)
				if onDelta != nil {
					if err := onDelta(d); err != nil {
						return ParsedResult{}, err
					}
				}
			}
			continue
		case "response.completed", "response.incomplete":
			if respObj, ok := ev["response"].(map[string]any); ok {
				completedResp = respObj
			}
			continue
		case "response.failed", "error":
			return ParsedResult{}, errProtocolInvalid
		case "response.reasoning_text.delta", "response.reasoning_summary_text.delta", "response.reasoning_summary_part.added":
			// Never emit hidden reasoning deltas.
			continue
		}

		// Chat Completions SSE chunk (or hybrid relay on /responses).
		if choices, ok := ev["choices"].([]any); ok && len(choices) > 0 {
			first, _ := choices[0].(map[string]any)
			if first != nil {
				if fr, ok := first["finish_reason"].(string); ok && fr != "" {
					finish = mapFinishReason(fr)
				}
				if deltaObj, ok := first["delta"].(map[string]any); ok {
					// Ignore delta.reasoning_content / delta.reasoning.
					if content, ok := deltaObj["content"].(string); ok && content != "" {
						textBuf.WriteString(content)
						if onDelta != nil {
							if err := onDelta(content); err != nil {
								return ParsedResult{}, err
							}
						}
					}
				}
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return ParsedResult{}, err
	}

	if completedResp != nil {
		if parsed, err := extractResponsesMap(completedResp); err == nil {
			if parsed.Usage.Status == pb.ModelUsageStatus_MODEL_USAGE_STATUS_UNKNOWN && usage.Status != pb.ModelUsageStatus_MODEL_USAGE_STATUS_UNKNOWN {
				parsed.Usage = usage
			}
			return parsed, nil
		}
	}

	joined := textBuf.String()
	if strings.TrimSpace(joined) == "" {
		return ParsedResult{}, errProtocolInvalid
	}
	if protocol == ProtocolChatCompletions &&
		finish != pb.ModelFinishReason_MODEL_FINISH_REASON_STOP &&
		finish != pb.ModelFinishReason_MODEL_FINISH_REASON_LENGTH &&
		finish != pb.ModelFinishReason_MODEL_FINISH_REASON_CONTENT_FILTER {
		return ParsedResult{}, errProtocolInvalid
	}
	return ParsedResult{
		Text:         joined,
		FinishReason: finish,
		Usage:        usage,
	}, nil
}

func parseRetryAfterMs(headers http.Header, now time.Time) int32 {
	raw := strings.TrimSpace(headers.Get("Retry-After"))
	if raw == "" {
		return 0
	}
	if secs, err := strconv.Atoi(raw); err == nil && secs > 0 {
		if secs > 120 {
			secs = 120
		}
		return int32(secs * 1000)
	}
	if t, err := http.ParseTime(raw); err == nil && t.After(now) {
		ms := t.Sub(now).Milliseconds()
		if ms > 120_000 {
			ms = 120_000
		}
		return int32(ms)
	}
	return 0
}

func classifyHTTPStatus(code int) pb.ModelErrorCode {
	switch {
	case code == http.StatusUnauthorized || code == http.StatusForbidden:
		return pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_AUTH
	case code == http.StatusTooManyRequests:
		return pb.ModelErrorCode_MODEL_ERROR_CODE_RATE_LIMITED
	case code == http.StatusRequestTimeout || code == http.StatusGatewayTimeout:
		return pb.ModelErrorCode_MODEL_ERROR_CODE_TIMEOUT
	case code >= 500:
		return pb.ModelErrorCode_MODEL_ERROR_CODE_UPSTREAM_UNAVAILABLE
	default:
		return pb.ModelErrorCode_MODEL_ERROR_CODE_PROTOCOL_INVALID
	}
}

func shouldChatCompatFallback(statusCode int, bodySample string) bool {
	if statusCode != http.StatusBadRequest && statusCode != http.StatusUnprocessableEntity {
		return false
	}
	lower := strings.ToLower(bodySample)
	return strings.Contains(lower, "max_tokens") ||
		strings.Contains(lower, "max_completion_tokens") ||
		strings.Contains(lower, "stream_options") ||
		strings.Contains(lower, "unknown parameter") ||
		strings.Contains(lower, "unsupported parameter")
}

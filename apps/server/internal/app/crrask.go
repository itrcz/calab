package app

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/ai"
	"github.com/calaba/calaba/server/internal/search"
)

// crrAsker is the model of answers over the archive (ADR-0186 §5): the workspace's AI integration
// through GPTunneL only, as summaries (ADR-0181 §5.4) — a workspace whose AI is another provider,
// not ready, or not in the plan gets search.ErrNoAI and nothing is sent.
type crrAsker struct {
	ai    *ai.Service
	model string // CRR_ASK_MODEL (else CRR_SUMMARY_MODEL; empty: the workspace's)
}

func noAI(err error) error {
	if errors.Is(err, ai.ErrNotReady) || errors.Is(err, ai.ErrPlanRequired) || errors.Is(err, ai.ErrNotGPTunnel) {
		return search.ErrNoAI
	}
	return err
}

func (a crrAsker) Ready(ctx context.Context, ws uuid.UUID) error {
	return noAI(a.ai.GPTunnelReady(ctx, ws))
}

func (a crrAsker) Answer(ctx context.Context, ws uuid.UUID, system, user string) (search.AskReply, error) {
	out, err := a.ai.AskGPTunnel(ctx, ws, "crr_ask", a.model, search.AskMaxTokens,
		[]ai.Message{{Role: "system", Content: system}, {Role: "user", Content: user}})
	return search.AskReply{Text: out.Text, Model: out.Model, PromptTokens: out.Usage.Prompt, CompletionTokens: out.Usage.Completion}, noAI(err)
}

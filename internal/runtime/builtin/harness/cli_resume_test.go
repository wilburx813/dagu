// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package harness

import (
	"io"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestAgyAndCodexLocalEffortInvocation(t *testing.T) {
	t.Run("agy_builtin_defaults_and_effort", func(t *testing.T) {
		configs, err := buildProviderConfigs(map[string]any{
			"provider": "agy",
			"model":    "gemini-4-carbon-medium",
			"effort":   "high",
		}, nil)
		require.NoError(t, err)
		require.Len(t, configs, 1)
		assert.Equal(t, "agy", configs[0].binaryName())

		args, _, err := configs[0].buildInvocation("analyze perf", "")
		require.NoError(t, err)
		assert.Equal(t, []string{
			"-p", "analyze perf",
			"--effort", "high",
			"--model", "gemini-4-carbon-medium",
			"--sandbox",
		}, args)
	})

	t.Run("codex_local_effort_translates_to_config", func(t *testing.T) {
		configs, err := buildProviderConfigs(map[string]any{
			"provider": "codex",
			"model":    "gpt-6.3-astra",
			"effort":   "xhigh",
		}, nil)
		require.NoError(t, err)
		require.Len(t, configs, 1)

		args, _, err := configs[0].buildInvocation("write benchmark", "")
		require.NoError(t, err)
		assert.Equal(t, []string{
			"exec", "write benchmark",
			"--config", `model_reasoning_effort="xhigh"`,
			"--model", "gpt-6.3-astra",
			"--skip-git-repo-check",
		}, args)
	})
}

func TestStreamExtractAndPushBackResume(t *testing.T) {
	t.Run("codex_stream_and_resume_after_generation_rotation", func(t *testing.T) {
		configs, err := buildProviderConfigs(map[string]any{
			"provider": "codex",
			"effort":   "high",
			"sandbox":  "read-only",
		}, nil)
		require.NoError(t, err)

		exec := &harnessExecutor{prompt: "Initial plan"}
		args, _, managed, err := exec.buildHostInvocation(configs[0], nil, nil)
		require.NoError(t, err)
		assert.True(t, managed)
		assert.Contains(t, args, "--json")

		spool, err := newStdoutSpool()
		require.NoError(t, err)
		_, err = io.WriteString(spool,
			`{"type":"thread.started","thread_id":"11111111-2222-3333-4444-555555555555"}`+"\n"+
				`{"type":"item.completed","item":{"type":"agent_message","text":"# Final Plan\nAll good."}}`+"\n")
		require.NoError(t, err)

		cleaned, err := exec.extractStreamResult("codex", spool)
		require.NoError(t, err)
		defer func() { _ = cleanupStdoutSpool(cleaned) }()
		body, err := io.ReadAll(cleaned)
		require.NoError(t, err)
		assert.Equal(t, "# Final Plan\nAll good.", string(body))

		sess := exec.GetAgentSession()
		require.NotNil(t, sess)
		assert.Equal(t, "11111111-2222-3333-4444-555555555555", sess.SessionID)

		// Simulate runtime clearNodeForRetry rotating SessionID -> DiscardedSessionID
		sess.StartNewGeneration()
		exec.SetAgentSession(sess)
		exec.SetPushBackContext(map[string]string{"feedback": "补充延迟对比实验"}, 1)

		resumeArgs, _, resumeManaged, err := exec.buildHostInvocation(configs[0], nil, nil)
		require.NoError(t, err)
		assert.True(t, resumeManaged)
		assert.Equal(t, []string{
			"exec",
			"--sandbox", "read-only",
			"resume",
			"--config", `model_reasoning_effort="high"`,
			"--skip-git-repo-check",
			"--json",
			"11111111-2222-3333-4444-555555555555",
			"请继续当前任务会话（第 1 轮审核修订），根据以下人工审核意见修改并直接输出完整结果：\n- feedback: 补充延迟对比实验",
		}, resumeArgs)
	})

	t.Run("agy_stream_and_resume", func(t *testing.T) {
		configs, err := buildProviderConfigs(map[string]any{
			"provider": "agy",
			"effort":   "medium",
		}, nil)
		require.NoError(t, err)

		exec := &harnessExecutor{prompt: "Review architecture"}
		spool, err := newStdoutSpool()
		require.NoError(t, err)
		_, err = io.WriteString(spool,
			`{"event":"result","result":{"status":"SUCCESS","conversation_id":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","response":"Review complete."}}`+"\n")
		require.NoError(t, err)

		cleaned, err := exec.extractStreamResult("agy", spool)
		require.NoError(t, err)
		defer func() { _ = cleanupStdoutSpool(cleaned) }()
		body, err := io.ReadAll(cleaned)
		require.NoError(t, err)
		assert.Equal(t, "Review complete.", string(body))

		sess := exec.GetAgentSession()
		sess.StartNewGeneration()
		exec.SetAgentSession(sess)
		exec.SetPushBackContext(map[string]string{"feedback": "检查并发锁竞争"}, 1)

		resumeArgs, _, resumeManaged, err := exec.buildHostInvocation(configs[0], nil, nil)
		require.NoError(t, err)
		assert.True(t, resumeManaged)
		assert.Contains(t, resumeArgs, "--conversation")
		assert.Contains(t, resumeArgs, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
		assert.Contains(t, resumeArgs, "stream-json")
	})
}

// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package frontend

import (
	"context"
	"testing"

	"github.com/dagucloud/dagu/v2/internal/spec"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestBuildStarterSessionYAMLIsValidSpec(t *testing.T) {
	yamlText := buildStarterSessionYAML("MUSA 算子性能排查", "/tmp/session-work")
	dag, err := spec.LoadYAML(context.Background(), []byte(yamlText))
	require.NoError(t, err)
	assert.Equal(t, "MUSA 算子性能排查", dag.Description)
	assert.Equal(t, "/tmp/session-work", dag.WorkingDir)
	require.Len(t, dag.Steps, 2)
}

func TestParsePlannerReply(t *testing.T) {
	raw := "已为你构建双路并行分析 + 人工审核流程。\n\n```yaml\ndescription: 测试任务\ntype: graph\nsteps:\n  - id: s1\n    run: echo ok\n```\n"
	summary, yml := parsePlannerReply(raw)
	assert.Equal(t, "已为你构建双路并行分析 + 人工审核流程。", summary)
	assert.Contains(t, yml, "description: 测试任务")
	_, err := spec.LoadYAML(context.Background(), []byte(yml))
	require.NoError(t, err)
}

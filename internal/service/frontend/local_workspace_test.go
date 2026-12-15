// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package frontend

import (
	"testing"

	"github.com/dagucloud/dagu/v2/internal/sessionflow"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestCleanInitialSessionFlowDirs(t *testing.T) {
	dir := t.TempDir()
	eng, err := sessionflow.NewEngine(dir+"/sessions", dir+"/runs", dir, nil)
	require.NoError(t, err)

	sessions, err := eng.ListSessions()
	require.NoError(t, err)
	assert.Empty(t, sessions)

	templates, err := eng.ListTemplates()
	require.NoError(t, err)
	assert.Empty(t, templates)

	presets, err := eng.ListNodePresets()
	require.NoError(t, err)
	assert.Empty(t, presets)
}

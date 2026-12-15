// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package frontend

import (
	"testing"

	"github.com/dagucloud/dagu/v2/internal/sessionflow"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSeedInitialSessionIfEmpty(t *testing.T) {
	dir := t.TempDir()
	eng, err := sessionflow.NewEngine(dir+"/sessions", dir+"/runs", dir, nil)
	require.NoError(t, err)

	seedInitialSessionIfEmpty(eng, dir+"/sessions", dir)
	list, err := eng.ListSessions()
	require.NoError(t, err)
	require.Len(t, list, 1)
	assert.Equal(t, "example-loop-flow", list[0].ID)
	assert.Equal(t, 2, list[0].LoopCount)
}

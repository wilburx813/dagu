// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import type { AliasMap } from './canvas/paletteModel';

/**
 * Words that users type for an action that has another name. Each word gives
 * the names of the actions to find. Every name must be in the catalog of the
 * DAG schema: a test checks it.
 */
export const ADD_STEP_ALIASES: AliasMap = {
  agent: ['harness.run', 'agent.run'],
  codex: ['harness.run'],
  agy: ['harness.run'],
  claude: ['harness.run'],
  human: ['human.task'],
  review: ['human.task'],
  approve: ['human.task'],
  人类: ['human.task'],
  审核: ['human.task'],
  拍板: ['human.task'],
  命令: ['run'],
  脚本: ['run'],
  bash: ['run'],
  echo: ['run', 'log.write'],
  curl: ['http.request'],
  wget: ['http.request'],
  sleep: ['wait.duration'],
  delay: ['wait.duration'],
  email: ['mail.send'],
  mcp: ['mcp.call'],
  a2a: ['a2a.send', 'a2a.get_task'],
  sql: ['postgres.query', 'sqlite.query', 'clickhouse.query'],
  if: ['router.route', 'decision.evaluate'],
  switch: ['router.route'],
  subworkflow: ['dag.run', 'dag.enqueue'],
};

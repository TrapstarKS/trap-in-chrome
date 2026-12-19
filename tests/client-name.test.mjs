import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientDisplayName } from '../server/src/client-name.js';

test('client names come from the MCP initialize clientInfo', () => {
  assert.equal(clientDisplayName({ name: 'claude-code', version: '2.1.0' }), 'Claude Code');
  assert.equal(clientDisplayName({ name: 'codex-mcp-client', title: 'Codex', version: '0.9' }), 'Codex');
  assert.equal(clientDisplayName({ name: 'codex-mcp-client' }), 'Codex');
  assert.equal(clientDisplayName({ name: 'cursor-vscode' }), 'Cursor');
  assert.equal(clientDisplayName({ name: 'Visual Studio Code' }), 'VS Code');
  assert.equal(clientDisplayName({ name: 'gemini-cli-mcp-client' }), 'Gemini CLI');
  assert.equal(clientDisplayName({ name: 'Zed' }), 'Zed');
});

test('unknown clients keep their own name', () => {
  assert.equal(clientDisplayName({ name: 'acme-agent' }), 'Acme Agent');
  assert.equal(clientDisplayName({ name: 'my_ai_tool' }), 'My AI Tool');
  assert.equal(clientDisplayName({ name: 'x', title: 'Research Assistant' }), 'Research Assistant');
  assert.equal(clientDisplayName({ name: 'Already Pretty' }), 'Already Pretty');
});

test('missing or hostile names fall back safely', () => {
  assert.equal(clientDisplayName(null), 'AI agent');
  assert.equal(clientDisplayName({}), 'AI agent');
  assert.equal(clientDisplayName({ name: 42 }), '42');
  assert.equal(clientDisplayName({ name: '---' }), 'AI agent');
  const long = clientDisplayName({ title: 'A'.repeat(200) });
  assert.equal(long.length, 48);
  assert.doesNotMatch(clientDisplayName({ title: 'Bad\u0000Name\nHere' }), /[\u0000-\u001f]/);
});

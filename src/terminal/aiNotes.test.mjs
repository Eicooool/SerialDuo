import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aiNote, hiddenAiMarker, indexAnnotations, matchesEvidence } from './aiNotes.ts';

const marker = {
  kind: 'marker', source: 'mcp:client:1', client_name: 'Client',
  meta: { ai_kind: 'annotation', target_seq: 18, target_boot_id: 2, quote: 'timeout', label: 'Delayed reply' },
};

test('AI annotations match the same RX line in live and history views without changing the source', () => {
  const line = { kind: 'rx', seq: 18, boot_id: 2, rawText: 'uart: timeout' };
  const history = { kind: 'rx', seq: 18, boot_id: 2, text: line.rawText };
  const notes = indexAnnotations([marker, { ...marker, client_name: 'Reviewer' }]);
  assert.deepEqual(notes(line).map(n => n.client), ['Client', 'Reviewer']);
  assert.deepEqual(notes(history), notes(line));
  for (const patch of [{ kind: 'tx' }, { seq: 19 }, { boot_id: 1 }, { rawText: 'uart: ok' }]) {
    assert.equal(matchesEvidence({ ...line, ...patch }, aiNote(marker)), false);
  }
  assert.equal(line.rawText, 'uart: timeout');
});

test('a coalesced journal record resolves the original live packet without matching nearby repeats', () => {
  const notes = indexAnnotations([{ ...marker, meta: { ...marker.meta, target_first_seq: 16 } }]);
  const rx = { kind: 'rx', boot_id: 2, rawText: 'uart: timeout' };
  for (const seq of [15, 16, 17, 18, 19]) {
    assert.equal(notes({ ...rx, seq }).length, Number(seq >= 16 && seq <= 18));
  }
  assert.equal(notes({ ...rx, seq: 16, rawText: 'uart: ok' }).length, 0);
});

test('ordinary markers, local commands and device output cannot impersonate AI findings', () => {
  for (const source of ['gui', 'cli:local', 'trigger', undefined]) {
    assert.equal(aiNote({ ...marker, source }), undefined);
  }
  assert.equal(aiNote({ ...marker, meta: { label: 'bookmark' } }), undefined);
  assert.equal(aiNote({ ...marker, kind: 'rx' }), undefined);
  const tx = { kind: 'tx', text: 'status', source: marker.source, meta: { purpose: 'Inspect state', expected_result: 'ready' } };
  assert.equal(aiNote(tx).expected, 'ready');
  assert.equal(aiNote(tx, false), undefined);
  assert.equal(aiNote({ ...tx, source: 'gui' }), undefined);
});

test('AI switches only hide the selected kind of MCP marker', () => {
  const finding = { ...marker, meta: { ai_kind: 'finding', label: 'Result' } };
  for (const ai_annotations of [true, false]) {
    for (const ai_findings of [true, false]) {
      const settings = { ai_annotations, ai_findings };
      assert.equal(hiddenAiMarker(marker, settings), !ai_annotations);
      assert.equal(hiddenAiMarker(finding, settings), !ai_findings);
      assert.equal(hiddenAiMarker({ ...marker, source: 'trigger' }, settings), false);
      assert.equal(hiddenAiMarker({ ...marker, meta: { label: 'Bookmark' } }, settings), false);
    }
  }
});

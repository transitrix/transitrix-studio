import { checkTemplate, subjectDigest } from './check-pr-template.mjs';
import assert from 'node:assert/strict';
const good = '## What changed\nClarify the exported label.\n\n## Product outcome\nReaders can distinguish the two states.\n\n## How it is verified\n- Run the snapshot test.\n\nWork item: THQ-123';
const tests = [
  ['complete', good, []],
  ['empty', '', ['missing-change','missing-outcome','missing-verification','invalid-work-item']],
  ['placeholder', good.replace('Readers can distinguish the two states.', '- [ ] **TBD**'), ['missing-outcome']],
  ['comments', good.replace('Clarify the exported label.', '<!-- instructions\nnot a response -->'), ['missing-change']],
  ['fenced heading', good.replace('## Product outcome\nReaders can distinguish the two states.','~~~md\n## Product outcome\nhidden sample\n~~~'), ['missing-outcome']],
  ['fenced reference', good.replace('Work item: THQ-123','~~~\nWork item: THQ-123\n~~~'), ['invalid-work-item']],
  ['duplicate reference', good + '\nWork item: THQ-123', ['invalid-work-item']],
  ['sample reference', good.replace('THQ-123','THQ-NNN'), ['invalid-work-item']],
  ['duplicate heading', good.replace('## Product outcome','## Product outcome\n\n## Product outcome'), ['duplicate-outcome']],
  ['alternate line endings', good.replaceAll('\n','\r\n'), []],
  ['unicode outcome', good.replace('Readers can distinguish the two states.', 'Видно состояние связи.'), []],
  ['punctuation only', good.replace('Clarify the exported label.', '- [ ] ...'), ['missing-change']],
  ['legacy template', good.replace('## Product outcome\nReaders can distinguish the two states.\n\n',''), ['missing-outcome']],
];
for (const [name,body,want] of tests) assert.deepEqual(checkTemplate('Improve label',body),want,name);
assert.deepEqual(checkTemplate('TBD',good),['missing-title']);

const pr = { number: 42, title: 'Improve label', body: good, base: {sha:'a'.repeat(40)}, head:{sha:'b'.repeat(40)} };
const original = subjectDigest(pr);
for (const altered of [
  { ...pr, title: 'Different label' },
  { ...pr, body: good + '\n' },
  { ...pr, head: { sha: 'c'.repeat(40) } },
  { ...pr, base: { sha: 'd'.repeat(40) } },
]) assert.notEqual(subjectDigest(altered), original);
assert.throws(() => subjectDigest({...pr, head:{sha:'mistyped'}}));
console.log('19 template and subject fixtures passed');

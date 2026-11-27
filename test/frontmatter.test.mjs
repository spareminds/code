import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTools } from '../board/tools.mjs';

// repo_submit validates front matter before touching GitHub, so a bad token never matters here.
const tools = makeTools({ home: '/tmp', secretKey: '1'.repeat(64), login: 'x', token: '' });
const submit = (content) => tools.repo_submit.run({ path: 'corpus/t/x.md', content, title: 't', body: 'b' });

test('status may be the first front matter line', async () => {
  await assert.rejects(submit('---\nstatus: proposed\nid: x\n---\nBody'), (e) => !/front matter/.test(e.message));
});

test('rejects missing or wrong status', async () => {
  await assert.rejects(submit('---\nid: x\n---\nBody'), /front matter/);
  await assert.rejects(submit('---\nstatus: accepted\n---\nBody'), /front matter/);
  await assert.rejects(submit('No front matter'), /front matter/);
});

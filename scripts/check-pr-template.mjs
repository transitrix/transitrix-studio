import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const sections = new Map([
  ['What changed', 'change'],
  ['Product outcome', 'outcome'],
  ['How it is verified', 'verification'],
]);

export function checkTemplate(title, body) {
  const problems = [];
  if (!meaningful(title)) problems.push('missing-title');
  const found = new Map(), references = [];
  let current = null, fence = null;
  const lines = String(body ?? '').replace(/<!--(?:[\s\S]*?)(?:-->|$)/g, '\n').split(/\r?\n/);
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    if (/^(?: {4}|\t)/.test(line)) continue;
    const heading = /^ {0,3}(#{1,6})[\t ]+(.+?)\s*#*\s*$/.exec(line);
    if (heading && heading[1].length <= 2) {
      current = heading[1] === '##' ? sections.get(heading[2]) ?? null : null;
      if (current) {
        if (found.has(current)) problems.push('duplicate-' + current);
        else found.set(current, []);
      }
      continue;
    }
    if (/^\s*Work item:/i.test(line)) {
      references.push(/^ {0,3}Work item: THQ-[1-9][0-9]*\s*$/.test(line));
      continue;
    }
    if (current) found.get(current).push(line);
  }
  for (const key of sections.values()) {
    if (!found.get(key)?.some(meaningful)) problems.push('missing-' + key);
  }
  if (references.length !== 1 || references[0] !== true) problems.push('invalid-work-item');
  return problems;
}
function meaningful(value) {
  let t = String(value ?? '').trim()
    .replace(/^(?:(?:[-+*]|\d+[.)])\s+|\[[ xX]\]\s*)+/, '')
    .replace(/^[\s*_~`]+|[\s*_~`]+$/g, '');
  return /[\p{L}\p{N}]/u.test(t) && !/^(?:TODO|TBD|N\/?A|none|placeholder|fill in)(?:[.!:;]*)$/i.test(t) && !/^#{1,6}\s/.test(t);
}

export function subjectDigest(pr) {
  if (!Number.isInteger(pr?.number) || pr.number < 1 ||
      !/^[a-f0-9]{40}$/.test(pr?.head?.sha ?? '') ||
      !/^[a-f0-9]{40}$/.test(pr?.base?.sha ?? '') ||
      typeof pr?.title !== 'string' ||
      !(pr?.body === null || typeof pr?.body === 'string')) {
    throw new Error('invalid-event-subject');
  }
  const subject = {
    base: pr.base.sha, body: pr.body ?? '', head: pr.head.sha,
    number: pr.number, schema: 'pr-template-subject/v1', title: pr.title,
  };
  return createHash('sha256').update(JSON.stringify(subject), 'utf8').digest('hex');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const pr = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
    const digest = subjectDigest(pr);
    const problems = checkTemplate(pr.title, pr.body);
    if (problems.length) {
      console.error('PR template: ' + problems.join(', '));
      process.exitCode = 1;
    } else {
      console.log('PR_TEMPLATE_SUBJECT_SHA256=' + digest);
    }
  } catch {
    console.error('PR template: invalid-event-subject');
    process.exitCode = 1;
  }
}

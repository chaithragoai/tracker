#!/usr/bin/env node
/**
 * Best-effort Phase 3 codemod: add await before db statement terminals
 * and mark functions that take `db` as async.
 * Review manually after running.
 */
import fs from 'node:fs';
import path from 'node:path';

const roots = [
  path.resolve('src/services'),
  path.resolve('src/http.js'),
];

function transform(src) {
  let s = src;
  // await statement terminals (avoid double-await)
  s = s.replace(/(?<!await )(\.prepare\([^;]*?\))\s*\n(\s*)\.(get|all|run)\(/gs, 'await $1\n$2.$3(');
  s = s.replace(/(?<!await )(\.prepare\([^)]*\))\.(get|all|run)\(/g, 'await $1.$2(');

  // export function foo(db -> export async function foo(db
  s = s.replace(/export function ([a-zA-Z0-9_]+)\(\s*db\b/g, 'export async function $1(db');
  // function foo(db -> async function foo(db (internal)
  s = s.replace(/(^|\n)function ([a-zA-Z0-9_]+)\(\s*db\b/g, '$1async function $2(db');

  // transaction runners: tx() / run() after db.transaction — leave for manual; add common patterns
  s = s.replace(/const (tx|run)\s*=\s*db\.transaction\(/g, 'const $1 = db.transaction(');
  s = s.replace(/(?<!await )(\b(?:tx|run)\(\))/g, (m, g1, offset, full) => {
    // only if looks like transaction invoke on own line — heuristic: skip if already await
    return `await ${g1}`;
  });

  return s;
}

function walk(file) {
  if (fs.statSync(file).isDirectory()) {
    for (const name of fs.readdirSync(file)) {
      if (name.endsWith('.js')) walk(path.join(file, name));
    }
    return;
  }
  if (!file.endsWith('.js')) return;
  const before = fs.readFileSync(file, 'utf8');
  if (!before.includes('db.prepare') && !before.includes('function ') ) return;
  if (!before.includes('db.')) return;
  const after = transform(before);
  if (after !== before) {
    fs.writeFileSync(file, after);
    console.log('updated', file);
  }
}

for (const r of roots) walk(r);
console.log('done');

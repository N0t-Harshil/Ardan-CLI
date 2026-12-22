// Ranks source files by how much the rest of the project uses what they
// define, so a model can start with the files that matter. Definitions are
// found with per-language regular expressions instead of parsers: they miss
// unusual formatting but need no dependencies.
import fs from 'node:fs';
import path from 'node:path';

// variables only when exported: other files cannot use the rest
const JS = /^(?:export\s+(?:const|let)\s+|(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum)\s+)([A-Za-z_$][\w$]*)/;
const JVM = /^\s*(?:(?:public|protected|private|internal|static|final|abstract|sealed|partial|data|open)\s+)*(?:class|interface|enum|record|struct|object|fun)\s+([A-Za-z_]\w*)/;
const C = /^(?:(?:typedef\s+)?(?:struct|class|enum|union|namespace)\s+([A-Za-z_]\w*)|[A-Za-z_][\w\s*&:<>,]*?\b([A-Za-z_]\w*)\s*\([^;]*$)/;
const DEFINITIONS: Record<string, RegExp> = {
  ...Object.fromEntries(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].map((ext) => [ext, JS])),
  ...Object.fromEntries(['.java', '.kt', '.cs'].map((ext) => [ext, JVM])),
  ...Object.fromEntries(['.c', '.h', '.cc', '.cpp', '.hpp'].map((ext) => [ext, C])),
  '.py': /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/,
  '.go': /^(?:func\s+(?:\([^)]*\)\s*)?|type\s+)([A-Za-z_]\w*)/,
  '.rs': /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|type|mod)\s+([A-Za-z_]\w*)/,
  '.rb': /^\s*(?:def|class|module)\s+(?:self\.)?([A-Za-z_]\w*)/,
  '.php': /^\s*(?:(?:public|protected|private|static|abstract|final)\s+)*(?:function|class|interface|trait)\s+([A-Za-z_]\w*)/,
};
const MAX_FILES = 3000;
const MAX_BYTES = 300 * 1024;

export function codeMap(root: string, files: string[], maxFiles = 20): string[] {
  const parsed: Array<{ file: string; language: RegExp; defs: Map<string, string>; words: Set<string> }> = [];
  for (const file of files) {
    const pattern = DEFINITIONS[path.extname(file).toLowerCase()];
    if (!pattern) continue;
    if (parsed.length >= MAX_FILES) break;
    let source: string;
    try {
      if (fs.statSync(file).size > MAX_BYTES) continue;
      source = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const defs = new Map<string, string>();
    source.split('\n').forEach((line, index) => {
      const match = pattern.exec(line);
      const name = match?.[1] || match?.[2];
      if (name && !defs.has(name)) defs.set(name, `${index + 1}: ${line.trim().replace(/\s*[{:]\s*$/, '').slice(0, 110)}`);
    });
    parsed.push({ file, language: pattern, defs, words: new Set(source.match(/[A-Za-z_$][\w$]*/g)) });
  }

  // counted per language: a Python `run` says nothing about a TypeScript one
  const usedBy = new Map<RegExp, Map<string, number>>(); // files mentioning a name
  const definedIn = new Map<RegExp, Map<string, number>>();
  const count = (table: typeof usedBy, language: RegExp, names: Iterable<string>) => {
    if (!table.has(language)) table.set(language, new Map());
    const counts = table.get(language)!;
    for (const name of names) counts.set(name, (counts.get(name) || 0) + 1);
  };
  for (const { language, defs, words } of parsed) {
    count(definedIn, language, defs.keys());
    count(usedBy, language, words);
  }

  // names defined in many files (main, run, get) say little about any one of them
  const weight = (language: RegExp, name: string) => {
    const definers = definedIn.get(language)!.get(name)!;
    const users = usedBy.get(language)!.get(name)! - definers;
    // plain words (text, port, test) also appear as locals and in comments
    return (users / definers ** 2) * (/^[a-z]{1,9}$/.test(name) ? 0.1 : 1);
  };
  return parsed
    .map((entry) => {
      const ranked = [...entry.defs].map(([name, line]) => ({ line, uses: Math.max(0, weight(entry.language, name)) }));
      return { file: entry.file, ranked: ranked.sort((a, b) => b.uses - a.uses), score: ranked.reduce((sum, def) => sum + def.uses, 0) };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxFiles)
    .flatMap(({ file, ranked }) => [
      path.relative(root, file).replace(/\\/g, '/'),
      ...ranked.filter((def) => def.uses > 0).slice(0, 6).map((def) => `  ${def.line}`),
    ]);
}

#!/usr/bin/env node
// Convert Node's native LCOV output (coverage/lcov.info) into Cobertura XML
// (coverage/cobertura-coverage.xml) for CodeAnt ingestion.
import fs from 'node:fs';
import path from 'node:path';

const [inputPath = 'coverage/lcov.info', outputPath = 'coverage/cobertura-coverage.xml'] = process.argv.slice(2);

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseLcov(text) {
  const files = [];
  let current = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('SF:')) {
      const filename = line.slice(3).replace(/\\/g, '/');
      current = { filename, lines: new Map(), branches: new Map() };
    } else if (line.startsWith('DA:') && current) {
      const [lineNo, hits] = line.slice(3).split(',');
      const num = Number(lineNo);
      const count = Number(hits);
      current.lines.set(num, (current.lines.get(num) ?? 0) + count);
    } else if (line.startsWith('BRDA:') && current) {
      const [lineNo, , , taken] = line.slice(5).split(',');
      const num = Number(lineNo);
      const entry = current.branches.get(num) ?? { total: 0, covered: 0 };
      entry.total += 1;
      if (taken !== '-' && Number(taken) > 0) entry.covered += 1;
      current.branches.set(num, entry);
    } else if (line === 'end_of_record' && current) {
      files.push(current);
      current = null;
    }
  }
  return files;
}

function rate(covered, valid) {
  return valid === 0 ? '1' : (covered / valid).toFixed(4);
}

const files = parseLcov(fs.readFileSync(inputPath, 'utf8'));
const packages = new Map();
let totalLinesValid = 0;
let totalLinesCovered = 0;
let totalBranchesValid = 0;
let totalBranchesCovered = 0;

for (const file of files) {
  const dir = path.posix.dirname(file.filename);
  const pkgName = dir === '.' ? 'root' : dir.replace(/\//g, '.');
  if (!packages.has(pkgName)) {
    packages.set(pkgName, { name: pkgName, classes: [], linesValid: 0, linesCovered: 0, branchesValid: 0, branchesCovered: 0 });
  }
  const pkg = packages.get(pkgName);
  const lines = [...file.lines.entries()].sort((a, b) => a[0] - b[0]);
  const linesValid = lines.length;
  const linesCovered = lines.filter(([, hits]) => hits > 0).length;
  let branchesValid = 0;
  let branchesCovered = 0;
  for (const b of file.branches.values()) {
    branchesValid += b.total;
    branchesCovered += b.covered;
  }
  pkg.linesValid += linesValid;
  pkg.linesCovered += linesCovered;
  pkg.branchesValid += branchesValid;
  pkg.branchesCovered += branchesCovered;
  totalLinesValid += linesValid;
  totalLinesCovered += linesCovered;
  totalBranchesValid += branchesValid;
  totalBranchesCovered += branchesCovered;

  pkg.classes.push({
    name: path.posix.basename(file.filename),
    filename: file.filename,
    lines,
    branches: file.branches,
    linesValid,
    linesCovered,
    branchesValid,
    branchesCovered,
  });
}

const xml = [
  '<?xml version="1.0" ?>',
  `<coverage lines-valid="${totalLinesValid}" lines-covered="${totalLinesCovered}" line-rate="${rate(totalLinesCovered, totalLinesValid)}" branches-valid="${totalBranchesValid}" branches-covered="${totalBranchesCovered}" branch-rate="${rate(totalBranchesCovered, totalBranchesValid)}" timestamp="${Math.floor(Date.now() / 1000)}" complexity="0" version="0.1">`,
  '  <sources><source>.</source></sources>',
  '  <packages>',
];

for (const pkg of packages.values()) {
  xml.push(`    <package name="${escapeXml(pkg.name)}" line-rate="${rate(pkg.linesCovered, pkg.linesValid)}" branch-rate="${rate(pkg.branchesCovered, pkg.branchesValid)}" complexity="0">`);
  xml.push('      <classes>');
  for (const cls of pkg.classes) {
    xml.push(`        <class name="${escapeXml(cls.name)}" filename="${escapeXml(cls.filename)}" line-rate="${rate(cls.linesCovered, cls.linesValid)}" branch-rate="${rate(cls.branchesCovered, cls.branchesValid)}" complexity="0">`);
    xml.push('          <methods/>');
    xml.push('          <lines>');
    for (const [lineNo, hits] of cls.lines) {
      const b = cls.branches.get(lineNo);
      if (b && b.total > 0) {
        const pct = Math.round((b.covered / b.total) * 100);
        xml.push(`            <line number="${lineNo}" hits="${hits}" branch="true" condition-coverage="${pct}% (${b.covered}/${b.total})"/>`);
      } else {
        xml.push(`            <line number="${lineNo}" hits="${hits}" branch="false"/>`);
      }
    }
    xml.push('          </lines>');
    xml.push('        </class>');
  }
  xml.push('      </classes>');
  xml.push('    </package>');
}

xml.push('  </packages>');
xml.push('</coverage>');
xml.push('');

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, xml.join('\n'), 'utf8');

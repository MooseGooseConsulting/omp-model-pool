#!/usr/bin/env node
// Puts a pull request's own version bump into the pull request, so merging it
// is the release. OMP installs a plugin when its package.json version on main
// goes up; there is no separate release pull request.
//
// The bump is computed from the pull request title (it becomes the squash
// commit message) and from the versions on the base branch, never from the
// branch's earlier bump, so running it again after new commits, a rebase or a
// title edit gives the same result:
//   - a package whose files changed gets base version + bump;
//   - a package that did not change keeps its base version, changelog and lock
//     entry (an earlier bump is undone);
//   - a package that does not exist on the base keeps the version it was
//     added with (its first release).
//
// Usage: node scripts/release/bump.mjs --base <git ref> --title <pr title> [--pr <number>] [--date YYYY-MM-DD]
// Exits 2 when the title is not a conventional commit header.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TITLE = /^(?<type>[a-z]+)(?:\((?<scope>[^)]+)\))?(?<breaking>!)?: (?<subject>\S.*)$/;

/** Parse a conventional commit header, or return null. */
export function parseTitle(title) {
  const m = TITLE.exec(title.trim());
  if (!m) return null;
  return { type: m.groups.type, scope: m.groups.scope ?? null, breaking: m.groups.breaking === "!", subject: m.groups.subject };
}

/** The bump a parsed title asks for: "major", "minor", "patch" or null. */
export function bumpKind(parsed, version) {
  const preMajor = Number(version.split(".")[0]) === 0;
  if (parsed.breaking) return preMajor ? "minor" : "major";
  if (parsed.type === "feat") return "minor";
  if (parsed.type === "fix" || parsed.type === "perf") return "patch";
  return null;
}

/** Apply a bump to a MAJOR.MINOR.PATCH version. */
export function nextVersion(version, kind) {
  const [major, minor, patch] = version.split(".").map(Number);
  if (kind === "major") return `${major + 1}.0.0`;
  if (kind === "minor") return `${major}.${minor + 1}.0`;
  if (kind === "patch") return `${major}.${minor}.${patch + 1}`;
  return version;
}

/** The base changelog with one new section on top. */
export function changelogWith(baseChangelog, version, date, line) {
  const header = "# Changelog\n";
  const body = baseChangelog.startsWith(header) ? baseChangelog.slice(header.length).replace(/^\n+/, "") : baseChangelog;
  return `${header}\n## ${version} (${date})\n\n* ${line}\n\n${body}`.replace(/\n+$/, "\n");
}

/** The changelog section for one version, for release notes. */
export function changelogSection(changelog, version) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => /^## /.test(l) && (l.includes(`## ${version} `) || l.includes(`[${version}]`)));
  if (start === -1) return "";
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end === -1) end = lines.length;
  return lines.slice(start + 1, end).join("\n").trim();
}

/** Set "version" in package.json text without reformatting the file. */
export function withVersion(packageJsonText, version) {
  return packageJsonText.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`);
}

/** Set the version of one workspace entry in package-lock.json text. */
export function lockWithVersion(lockText, dir, version) {
  const lock = JSON.parse(lockText);
  const entry = lock.packages?.[dir];
  if (!entry) return lockText;
  entry.version = version;
  return `${JSON.stringify(lock, null, 2)}\n`;
}

/** package.json contents compared with the version field ignored. */
export function samePackageExceptVersion(a, b) {
  const strip = (t) => { const o = JSON.parse(t); delete o.version; return JSON.stringify(o); };
  return strip(a) === strip(b);
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

function atBase(base, file) {
  try {
    return execFileSync("git", ["show", `${base}:${file}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^--/, "")] = argv[i + 1];
  return out;
}

function main() {
  const opts = args(process.argv.slice(2));
  const parsed = parseTitle(opts.title ?? "");
  if (!parsed) {
    console.error(`Pull request title is not a conventional commit header ("type(scope): subject"): ${opts.title}`);
    process.exit(2);
  }
  const base = opts.base;
  const date = opts.date ?? new Date().toISOString().slice(0, 10);
  const changed = git("diff", "--name-only", `${base}...HEAD`).split("\n").filter(Boolean);
  const results = [];
  let lockText = readFileSync("package-lock.json", "utf8");
  const baseLock = atBase(base, "package-lock.json");

  for (const name of readdirSync("packages")) {
    const dir = `packages/${name}`;
    const pkgPath = `${dir}/package.json`;
    if (!existsSync(pkgPath)) continue;
    const basePkg = atBase(base, pkgPath);
    if (basePkg === null) { results.push(`${dir}: new package, keeps its version`); continue; }
    const headPkg = readFileSync(pkgPath, "utf8");
    const touched = changed.some((f) => f.startsWith(`${dir}/`) && f !== `${dir}/CHANGELOG.md` && f !== pkgPath)
      || !samePackageExceptVersion(basePkg, headPkg);
    const baseVersion = JSON.parse(basePkg).version;
    const kind = touched ? bumpKind(parsed, baseVersion) : null;
    const target = nextVersion(baseVersion, kind);
    const changelogPath = `${dir}/CHANGELOG.md`;
    const baseChangelog = atBase(base, changelogPath) ?? "# Changelog\n";

    writeFileSync(pkgPath, withVersion(headPkg, target));
    if (kind) {
      const line = `${opts.title.trim()}${opts.pr ? ` (#${opts.pr})` : ""}`;
      writeFileSync(changelogPath, changelogWith(baseChangelog, target, date, line));
    } else if (existsSync(changelogPath) || baseChangelog !== "# Changelog\n") {
      writeFileSync(changelogPath, baseChangelog);
    }
    const baseLockVersion = baseLock ? JSON.parse(baseLock).packages?.[dir]?.version : undefined;
    lockText = lockWithVersion(lockText, dir, kind ? target : (baseLockVersion ?? target));
    results.push(`${dir}: ${kind ? `${baseVersion} -> ${target} (${kind})` : `stays ${baseVersion}`}`);
  }
  writeFileSync("package-lock.json", lockText);
  console.log(results.join("\n"));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

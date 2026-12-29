#!/usr/bin/env node
// Puts a pull request's own version bump into the pull request, so merging it
// is the release. OMP installs a plugin when its package.json version on main
// goes up; there is no separate release pull request.
//
// The bump is computed from the pull request title (it becomes the squash
// commit message) and from the versions on the base branch, never from the
// branch's earlier bump, so running it again after new commits, a rebase or a
// title edit gives the same result:
//   - a package whose files the branch changed (measured from where it left
//     main) gets main's version + the bump, and one changelog line;
//   - a package it did not change keeps main's version, and a section this
//     script added earlier for the same pull request is removed;
//   - a version raised by hand (with no section of ours) is kept;
//   - a package that does not exist on main keeps the version it was added
//     with (its first release).
// Other edits to a changelog are left alone, and a section keeps the date it
// was first written on.
//
// Usage: node scripts/release/bump.mjs --base <git ref> --title <pr title> [--pr <number>] [--date YYYY-MM-DD]
//        node scripts/release/bump.mjs --release-notes <version> --changelog <path>
// Exits 2 when the title is not a conventional commit header.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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

/** One new section on top of a changelog. */
export function changelogWith(changelog, version, date, line) {
  const header = "# Changelog\n";
  const body = changelog.startsWith(header) ? changelog.slice(header.length).replace(/^\n+/, "") : changelog;
  return `${header}\n## ${version} (${date})\n\n* ${line}\n\n${body}`.replace(/\n+$/, "\n");
}

/**
 * Remove the sections this script added for one pull request from the top of
 * a changelog: "## X.Y.Z (date)" with a single "* … (#pr)" line. Returns the
 * changelog without them and the version and date of the first one removed.
 */
export function withoutBotSections(changelog, pr) {
  const header = "# Changelog\n";
  if (!pr || !changelog.startsWith(header)) return { changelog, removed: null };
  let rest = changelog.slice(header.length).replace(/^\n+/, "");
  const section = new RegExp(`^## (\\d+\\.\\d+\\.\\d+) \\((\\d{4}-\\d{2}-\\d{2})\\)\\n\\n\\* [^\\n]* \\(#${pr}\\)\\n+`);
  let removed = null;
  for (let m = section.exec(rest); m; m = section.exec(rest)) {
    removed ??= { version: m[1], date: m[2] };
    rest = rest.slice(m[0].length);
  }
  return { changelog: `${header}\n${rest}`.replace(/\n+$/, "\n"), removed };
}

/** Compare two MAJOR.MINOR.PATCH versions. */
export function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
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

/** Release notes for one version: its section, or the first-release fallback when it has none. */
export function releaseNotes(changelog, version) {
  return changelogSection(changelog, version) || "First release.";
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
  if (opts["release-notes"] !== undefined) {
    process.stdout.write(releaseNotes(readFileSync(opts.changelog, "utf8"), opts["release-notes"]));
    return;
  }
  const parsed = parseTitle(opts.title ?? "");
  if (!parsed) {
    console.error(`Pull request title is not a conventional commit header ("type(scope): subject"): ${opts.title}`);
    process.exit(2);
  }
  const base = opts.base;
  // What the branch changed is measured from where it left main; the version
  // it bumps from is main's current one, the latest release.
  const forkPoint = git("merge-base", base, "HEAD").trim();
  const today = opts.date ?? new Date().toISOString().slice(0, 10);
  const changed = git("diff", "--name-only", `${forkPoint}..HEAD`).split("\n").filter(Boolean);
  const results = [];
  let lockText = readFileSync("package-lock.json", "utf8");

  for (const name of readdirSync("packages")) {
    const dir = `packages/${name}`;
    const pkgPath = `${dir}/package.json`;
    if (!existsSync(pkgPath)) continue;
    const mainPkg = atBase(base, pkgPath);
    if (mainPkg === null) { results.push(`${dir}: new package, keeps its version`); continue; }
    const forkPkg = atBase(forkPoint, pkgPath) ?? mainPkg;
    const headPkg = readFileSync(pkgPath, "utf8");
    const changelogPath = `${dir}/CHANGELOG.md`;
    // A package without a changelog gets one, so the next run can find the
    // section it wrote and tell its own bump from a version set by hand.
    const headChangelog = existsSync(changelogPath) ? readFileSync(changelogPath, "utf8") : "# Changelog\n";
    const { changelog: cleanChangelog, removed } = withoutBotSections(headChangelog, opts.pr);

    const baseVersion = JSON.parse(mainPkg).version;
    const headVersion = JSON.parse(headPkg).version;
    // A version raised by hand is kept, with our line under it: one above
    // main's that this script did not write (no section of ours yet), or that
    // no title could have produced from main's version.
    const computable = [nextVersion(baseVersion, "minor"), nextVersion(baseVersion, "patch")];
    if (Number(baseVersion.split(".")[0]) > 0) computable.push(nextVersion(baseVersion, "major"));
    const byHand = compareVersions(headVersion, baseVersion) > 0
      && (removed === null || !computable.includes(headVersion));
    const touched = changed.some((f) => f.startsWith(`${dir}/`) && f !== changelogPath && f !== pkgPath)
      || !samePackageExceptVersion(forkPkg, headPkg);
    const kind = touched ? bumpKind(parsed, baseVersion) : null;
    const target = byHand ? headVersion : nextVersion(baseVersion, kind);
    const releases = target !== baseVersion;

    writeFileSync(pkgPath, withVersion(headPkg, target));
    if (releases || existsSync(changelogPath)) {
      const date = removed?.version === target ? removed.date : today;
      const line = `${opts.title.trim()}${opts.pr ? ` (#${opts.pr})` : ""}`;
      writeFileSync(changelogPath, releases ? changelogWith(cleanChangelog, target, date, line) : cleanChangelog);
    }
    lockText = lockWithVersion(lockText, dir, target);
    results.push(`${dir}: ${byHand ? `${target} set by hand, kept` : kind ? `${baseVersion} -> ${target} (${kind})` : `stays ${baseVersion}`}`);
  }
  writeFileSync("package-lock.json", lockText);
  console.log(results.join("\n"));
}

// Compared by real path: run from a symlinked directory, argv[1] and
// import.meta.url name the same file differently, and main() must still run.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) main();

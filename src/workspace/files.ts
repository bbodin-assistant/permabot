import * as fs from "node:fs";
import * as path from "node:path";

const MAX_FILE_BYTES = 512 * 1024;
const EXCLUDED = new Set([".git", "node_modules", ".venv", "venv", "dist", "out", ".next"]);

export class WorkspaceFiles {
  constructor(private readonly root: string) {}

  listFiles(relative: string): string[] {
    const base = this.resolveWorkspacePath(relative, true);
    const result: string[] = [];
    const visit = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (EXCLUDED.has(entry.name)) continue;
        const absolute = path.join(dir, entry.name);
        const relativePath = path.relative(this.root, absolute).split(path.sep).join("/");
        const stat = fs.lstatSync(absolute);
        if (stat.isSymbolicLink() || this.isGitIgnored(relativePath, stat.isDirectory())) continue;
        if (stat.isDirectory()) visit(absolute);
        else if (stat.isFile()) result.push(relativePath);
        if (result.length >= 2000) return;
      }
    };
    visit(base);
    return result;
  }


  private isGitIgnored(relativePath: string, isDirectory: boolean): boolean {
    const ignoreFile = path.join(this.root, ".gitignore");
    if (!fs.existsSync(ignoreFile)) return false;
    const patterns = fs.readFileSync(ignoreFile, "utf8").split(/\r?\n/);
    let ignored = false;
    for (let pattern of patterns) {
      pattern = pattern.trim();
      if (!pattern || pattern.startsWith("#")) continue;
      const negate = pattern.startsWith("!");
      if (negate) pattern = pattern.slice(1);
      pattern = pattern.replace(/^\//, "").replace(/\/$/, "");
      const escaped = pattern.replace(/[.*+?^$()|[\]{}]/g, (character) => "\\" + character)
        .replace(/\*\*/g, "§§DOUBLESTAR§§").replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]").replace(/§§DOUBLESTAR§§/g, ".*");
      const expression = pattern.includes("/") ? new RegExp("^" + escaped + (isDirectory ? "(?:/.*)?$" : "$")) :
        new RegExp("(?:^|/)" + escaped + (isDirectory ? "(?:/.*)?$" : "$"));
      if (expression.test(relativePath)) ignored = !negate;
    }
    return ignored;
  }

  readFile(relative: string): string {
    const file = this.resolveWorkspacePath(relative, false);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("File is not a supported text file or exceeds 512 KiB.");
    const data = fs.readFileSync(file);
    if (data.includes(0)) throw new Error("Binary files cannot be read as text.");
    return data.toString("utf8");
  }

  searchFiles(query: string): Array<{ path: string; line: number; text: string }> {
    if (!query) throw new Error("Search query must not be empty.");
    const matches: Array<{ path: string; line: number; text: string }> = [];
    for (const file of this.listFiles(".")) {
      try {
        const text = this.readFile(file);
        text.split(/\r?\n/).forEach((line, index) => {
          if (line.toLowerCase().includes(query.toLowerCase()) && matches.length < 200) matches.push({ path: file, line: index + 1, text: line.slice(0, 500) });
        });
      } catch { /* Skip binary, oversized, or unreadable files. */ }
      if (matches.length >= 200) break;
    }
    return matches;
  }

  resolveWorkspacePath(relative: string, allowMissing: boolean): string {
    if (!this.root) throw new Error("No workspace is open.");
    if (!relative || path.isAbsolute(relative) || path.win32.isAbsolute(relative)) throw new Error("Workspace paths must be relative.");
    const candidate = path.resolve(this.root, relative);
    if (candidate !== this.root && !candidate.startsWith(this.root + path.sep)) throw new Error("Path escapes the active workspace.");
    let probe = candidate;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const realProbe = fs.realpathSync(probe);
    if (realProbe !== this.root && !realProbe.startsWith(this.root + path.sep)) throw new Error("Symbolic link resolves outside the workspace.");
    if (!allowMissing && !fs.existsSync(candidate)) throw new Error("File does not exist.");
    if (fs.existsSync(candidate)) {
      const real = fs.realpathSync(candidate);
      if (real !== this.root && !real.startsWith(this.root + path.sep)) throw new Error("Symbolic link resolves outside the workspace.");
      return real;
    }
    return candidate;
  }
}

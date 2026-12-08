import * as crypto from "node:crypto";

export function makeUnifiedDiff(file: string, before: string | null, after: string | null): string {
    const oldLines = (before ?? "").replace(/\r\n/g, "\n").split("\n");
    const newLines = (after ?? "").replace(/\r\n/g, "\n").split("\n");
    const lines = [`--- ${before === null ? "/dev/null" : "a/" + file}`, `+++ ${after === null ? "/dev/null" : "b/" + file}`, "@@ -1," + (before === null ? 0 : oldLines.length) + " +1," + (after === null ? 0 : newLines.length) + " @@"];
    for (const line of oldLines) if (before !== null) lines.push("-" + line);
    for (const line of newLines) if (after !== null) lines.push("+" + line);
    return lines.join("\n");
  }

export function hashContent(value: string): string { return crypto.createHash("sha256").update(value, "utf8").digest("hex"); }

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

async function main() {
  const repoRoot = path.resolve(__dirname, "../..");
  const extensionManifest = path.join(repoRoot, "package.json");

  // This is a test-only change. The product extension is intentionally absent.
  // Once its VS Code package.json exists, CI launches the real extension.
  if (!fs.existsSync(extensionManifest)) {
    console.log("SKIP: Permabot extension is not implemented yet (root package.json is absent).");
    console.log("The E2E contract suite is ready; adding the extension manifest enables it.");
    return;
  }

  const extensionPackage = JSON.parse(fs.readFileSync(extensionManifest, "utf8"));
  if (!extensionPackage.engines || !extensionPackage.engines.vscode) {
    throw new Error("Root package.json is not a VS Code extension manifest (engines.vscode is missing).");
  }

  const { runTests } = require("@vscode/test-electron");
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "permabot-e2e-"));

  try {
    await runTests({
      extensionDevelopmentPath: repoRoot,
      extensionTestsPath: path.join(__dirname, "suite", "index.js"),
      launchArgs: [
        workspace,
        "--disable-workspace-trust",
        "--skip-welcome",
        "--skip-release-notes",
        "--disable-updates",
        "--disable-crash-reporter",
        "--no-sandbox"
      ],
      extensionTestsEnv: { PERMABOT_E2E: "1" }
    });
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

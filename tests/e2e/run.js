const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

async function main() {
  const repoRoot = path.resolve(__dirname, "../..");
  const extensionManifest = path.join(repoRoot, "package.json");

  // Missing product code is a test failure, never a successful skip.
  if (!fs.existsSync(extensionManifest)) {
    throw new Error(
      "Permabot extension is missing: expected a root package.json. " +
      "The E2E suite cannot run until the VS Code extension is implemented."
    );
  }

  let extensionPackage;
  try {
    extensionPackage = JSON.parse(fs.readFileSync(extensionManifest, "utf8"));
  } catch (error) {
    throw new Error(`Root package.json is missing or invalid JSON: ${error.message}`);
  }

  if (!extensionPackage.engines || !extensionPackage.engines.vscode) {
    throw new Error("Root package.json is not a VS Code extension manifest (engines.vscode is missing).");
  }
  const extensionEntry = path.resolve(repoRoot, extensionPackage.main || "out/extension.js");
  if (!fs.existsSync(extensionEntry)) {
    throw new Error(`Compiled extension entry point is missing: ${extensionEntry}. Run npm run compile before the E2E suite.`);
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

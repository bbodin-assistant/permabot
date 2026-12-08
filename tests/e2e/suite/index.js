const path = require("node:path");
const Mocha = require("mocha");

function run() {
  const mocha = new Mocha({ ui: "tdd", color: true, timeout: 120000 });
  mocha.addFile(path.join(__dirname, "fibonacci-agent.test.js"));

  return new Promise((resolve, reject) => {
    try {
      mocha.run((failures) => {
        if (failures > 0) reject(new Error(String(failures) + " Permabot E2E test(s) failed."));
        else resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}

module.exports = { run };

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "lib/index.js");
const markwhen = "timezone: UTC\n2020-01-01 / 2020-01-03: Event\n";

function fixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "mw-auto-center-"));
  const input = path.join(directory, "input.mw");
  writeFileSync(input, markwhen);
  return { directory, input };
}

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

async function getWhenReady(url) {
  let lastError;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(url);
      if (response.ok) return response.text();
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw lastError || new Error(`Server did not become ready at ${url}`);
}

test("--auto-center adds a one-time jump to the full timeline range", () => {
  const { directory, input } = fixture();
  try {
    const centeredOutput = path.join(directory, "centered-timeline.html");
    const centered = run([
      input,
      centeredOutput,
      "--auto-center",
    ]);
    assert.equal(centered.status, 0, centered.stderr);

    const centeredHtml = readFileSync(centeredOutput, "utf8");
    assert.match(
      centeredHtml,
      /__markwhen_initial_state = \{"rawText":.*,"parsed":\{"events":/
    );
    assert.match(centeredHtml, /"type":"jumpToRange"/);
    assert.match(centeredHtml, /"id":"markwhen_auto_center"/);
    assert.match(centeredHtml, /"fromDateTimeIso":"2020-01-01T00:00:00\.000Z"/);

    const plainOutput = path.join(directory, "plain-timeline.html");
    const plain = run([input, plainOutput]);
    assert.equal(plain.status, 0, plain.stderr);
    assert.doesNotMatch(readFileSync(plainOutput, "utf8"), /markwhen_auto_center/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("--auto-center rejects non-timeline output", () => {
  const { directory, input } = fixture();
  try {
    const result = run([
      input,
      "--outputType",
      "calendar",
      "--destination",
      path.join(directory, "calendar.html"),
      "--auto-center",
    ]);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /--auto-center can only be used with timeline output/
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("--auto-center is included in served timeline output", async () => {
  const { directory, input } = fixture();
  const [port, socketPort] = await Promise.all([
    availablePort(),
    availablePort(),
  ]);
  const child = spawn(
    process.execPath,
    [
      cli,
      "serve",
      input,
      "--outputType",
      "timeline",
      "--auto-center",
      "--port",
      String(port),
      "--socketPort",
      String(socketPort),
    ],
    {
      cwd: root,
      env: { ...process.env, PORT: "", SOCKET_PORT: "" },
      stdio: "ignore",
    }
  );

  try {
    const html = await getWhenReady(`http://127.0.0.1:${port}`);
    assert.match(html, /"id":"markwhen_auto_center"/);
  } finally {
    child.kill("SIGTERM");
    rmSync(directory, { recursive: true, force: true });
  }
});
